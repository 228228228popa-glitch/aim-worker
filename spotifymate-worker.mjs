#!/usr/bin/env node
/**
 * Standalone Playwright Worker for SpotifyMate -> direct MP3 stream/binary.
 *
 * Features:
 * - Adaptive input & submit selectors (text/url inputs, placeholder matching, submit/Download/Start/Convert buttons)
 * - Parallel Playwright network interception (page.on('response')) for audio/mpeg, .mp3, attachment, and JSON payloads
 * - Realistic desktop browser fingerprint + subtle human-like input/click pacing
 * - Structured diagnostic error codes: NO_CHROMIUM, TURNSTILE_BLOCKED, SELECTOR_TIMEOUT, INVALID_AUDIO, NETWORK_TIMEOUT
 *
 * Usage on any Node.js host / VPS / local PC:
 *   npm install playwright
 *   npx playwright install chromium
 *   PORT=8787 node worker/spotifymate-worker.mjs
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { URL } from 'node:url';

const PORT = Number(process.env.PORT || 8787);
const WORKER_AUTH_TOKEN = (process.env.WORKER_AUTH_TOKEN || '').trim();
const MIN_AUDIO_BYTES = 51_201; // Strictly > 50 KB to filter HTML stubs and broken fragments
const MAX_AUDIO_BYTES = 120 * 1024 * 1024;
const TRACK_TIMEOUT_MS = 18_500;

const ERROR_CODES = {
  NO_CHROMIUM: 'NO_CHROMIUM',
  TURNSTILE_BLOCKED: 'TURNSTILE_BLOCKED',
  SELECTOR_TIMEOUT: 'SELECTOR_TIMEOUT',
  INVALID_AUDIO: 'INVALID_AUDIO',
  NETWORK_TIMEOUT: 'NETWORK_TIMEOUT',
};

const REALISTIC_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';

let playwrightModPromise = null;
let browserPromise = null;
let activeJobs = 0;
const MAX_CONCURRENT_JOBS = 2;
const waitQueue = [];

async function acquireSlot() {
  if (activeJobs < MAX_CONCURRENT_JOBS) {
    activeJobs += 1;
    return;
  }
  await new Promise((resolve) => waitQueue.push(resolve));
  activeJobs += 1;
}

function releaseSlot() {
  activeJobs = Math.max(0, activeJobs - 1);
  const next = waitQueue.shift();
  if (next) next();
}

function verifyBearerToken(authHeader, expectedToken) {
  if (!expectedToken) return true;
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice(7).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function findSystemChromiumPath() {
  return [
    process.env.CHROME_EXECUTABLE_PATH,
    process.env.PUPPETEER_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ].find((p) => Boolean(p && fs.existsSync(p)));
}

async function checkChromiumAvailability() {
  const sysPath = findSystemChromiumPath();
  try {
    if (!playwrightModPromise) {
      playwrightModPromise = import('playwright');
    }
    const pw = await playwrightModPromise;
    const defaultPath = typeof pw.chromium?.executablePath === 'function' ? pw.chromium.executablePath() : '';
    const hasBundled = Boolean(defaultPath && fs.existsSync(defaultPath));
    return {
      available: Boolean(sysPath || hasBundled),
      executablePath: sysPath || (hasBundled ? defaultPath : null),
      playwrightInstalled: true,
    };
  } catch {
    return {
      available: false,
      executablePath: sysPath || null,
      playwrightInstalled: false,
    };
  }
}

async function getBrowser() {
  if (!playwrightModPromise) {
    playwrightModPromise = import('playwright');
  }
  let pw;
  try {
    pw = await playwrightModPromise;
  } catch {
    const err = new Error('NO_CHROMIUM: пакет playwright не установлен на воркере.');
    err.errorCode = ERROR_CODES.NO_CHROMIUM;
    throw err;
  }

  if (!browserPromise) {
    const executablePath = findSystemChromiumPath();
    browserPromise = pw.chromium
      .launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-blink-features=AutomationControlled',
          '--window-size=1366,768',
        ],
      })
      .catch((launchErr) => {
        browserPromise = null;
        const msg = launchErr instanceof Error ? launchErr.message : String(launchErr);
        if (/executable doesn't exist|failed to launch|browserType\.launch|cannot find/i.test(msg)) {
          const err = new Error('NO_CHROMIUM: на сервере не найден бинарник Chromium для Playwright.');
          err.errorCode = ERROR_CODES.NO_CHROMIUM;
          throw err;
        }
        throw launchErr;
      });
  }
  return browserPromise;
}

function isSafePublicHttpsUrl(rawUrl) {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      return false;
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      const parts = host.split('.').map(Number);
      if (
        parts[0] === 127 ||
        parts[0] === 10 ||
        parts[0] === 0 ||
        (parts[0] === 169 && parts[1] === 254) ||
        (parts[0] === 192 && parts[1] === 168) ||
        (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31)
      ) {
        return false;
      }
    }
    if (host.includes(':') || host.startsWith('[')) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function isValidSpotifyTrackUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  const uri = trimmed.match(/^spotify:track:([a-zA-Z0-9]{10,40})$/i);
  if (uri) return `https://open.spotify.com/track/${uri[1]}`;
  try {
    const parsed = new URL(trimmed);
    if (!parsed.hostname.toLowerCase().includes('spotify.com')) return null;
    const parts = parsed.pathname
      .split('/')
      .filter(Boolean)
      .filter((s) => !/^intl-[a-z-]+$/i.test(s));
    if (parts[0]?.toLowerCase() === 'track' && /^[a-zA-Z0-9]{10,40}$/.test(parts[1] || '')) {
      return `https://open.spotify.com/track/${parts[1]}`;
    }
    return null;
  } catch {
    return null;
  }
}

function isHtmlOrErrorBuffer(buf) {
  const head = buf.subarray(0, Math.min(buf.length, 1024)).toString('utf8').trimStart().toLowerCase();
  return (
    head.startsWith('<!doctype html') ||
    head.startsWith('<html') ||
    head.startsWith('<head') ||
    head.startsWith('<body') ||
    head.includes('just a moment') ||
    head.includes('cf-turnstile') ||
    head.includes('challenges.cloudflare.com') ||
    (head.startsWith('{') && (head.includes('"error"') || head.includes('"found":false')))
  );
}

function filterAudioCandidateUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const candidate = rawUrl.trim();
  if (!isSafePublicHttpsUrl(candidate)) return null;
  if (
    /open\.spotify\.com|spotifymate\.com\/(?:en|ru|privacy|terms|assets|css|js)|challenges\.cloudflare\.com|googletagmanager|google-analytics|doubleclick/i.test(
      candidate
    )
  ) {
    return null;
  }
  if (/\.(css|js|png|jpg|jpeg|webp|svg|woff2?|ico)(\?|$)/i.test(candidate)) {
    return null;
  }
  return candidate;
}

function extractAudioLinksFromPayload(rawText) {
  const trimmed = (rawText || '').trim();
  if (!trimmed) return { links: [], isTurnstile: false };

  const isTurnstile =
    /turnstile\.render|cf-turnstile|challenges\.cloudflare\.com|just a moment|error_captcha|g-recaptcha|hcaptcha|verify you are human/i.test(
      trimmed
    );
  const links = new Set();

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const visit = (node, depth = 0) => {
        if (!node || depth > 5) return;
        if (typeof node === 'string') {
          const okUrl = filterAudioCandidateUrl(node);
          if (okUrl) links.add(okUrl);
          return;
        }
        if (Array.isArray(node)) {
          for (const item of node) visit(item, depth + 1);
          return;
        }
        if (typeof node === 'object') {
          for (const key of [
            'url',
            'download',
            'downloadUrl',
            'download_url',
            'link',
            'audioUrl',
            'audio_url',
            'stream',
            'streamUrl',
            'stream_url',
            'mp3',
            'href',
          ]) {
            const val = node[key];
            if (typeof val === 'string') {
              const okUrl = filterAudioCandidateUrl(val);
              if (okUrl) links.add(okUrl);
            }
          }
          for (const nestedKey of ['data', 'result', 'track', 'audio', 'formats', 'links']) {
            if (node[nestedKey]) visit(node[nestedKey], depth + 1);
          }
        }
      };
      visit(parsed);
    } catch {
      // Ignore JSON syntax issues and check regexes below
    }
  }

  for (const m of trimmed.matchAll(/href=["'](https:\/\/[^"']+)["']/gi)) {
    const okUrl = filterAudioCandidateUrl(m[1]);
    if (okUrl && (/\.mp3|download|cdn|audio|stream|dl/i.test(okUrl) || trimmed.includes('abutton'))) {
      links.add(okUrl);
    }
  }

  for (const m of trimmed.matchAll(/["'](https:\/\/[^"'\s<>]+(?:\.(?:mp3|m4a|flac|ogg|wav)|download|stream)[^"'\s<>]*)["']/gi)) {
    const okUrl = filterAudioCandidateUrl(m[1]);
    if (okUrl) links.add(okUrl);
  }

  return { links: [...links], isTurnstile };
}

async function findAdaptiveInputLocator(page, timeoutMs = 6_500) {
  const deadline = Date.now() + timeoutMs;
  const selectors = [
    'input#url',
    'input[name="url"]',
    'input[type="url"]',
    'input[placeholder*="spotify" i]',
    'input[placeholder*="link" i]',
    'input[placeholder*="url" i]',
    'input[placeholder*="ссылк" i]',
    'input[aria-label*="spotify" i]',
    'input[type="text"]',
    'input:not([type])',
  ];

  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible())) {
          return loc;
        }
      } catch {
        // Ignore transient DOM detachment
      }
    }
    await page.waitForTimeout(180);
  }
  return null;
}

async function findAdaptiveSubmitLocator(page, timeoutMs = 3_500) {
  const deadline = Date.now() + timeoutMs;
  const selectors = [
    '#send',
    'button[type="submit"]',
    'input[type="submit"]',
    'button:has-text("Download")',
    'button:has-text("Start")',
    'button:has-text("Convert")',
    'button:has-text("Скачать")',
    'a[role="button"]:has-text("Download")',
    'form button',
  ];

  while (Date.now() < deadline) {
    for (const sel of selectors) {
      try {
        const loc = page.locator(sel).first();
        if ((await loc.count()) > 0 && (await loc.isVisible()) && (await loc.isEnabled())) {
          return loc;
        }
      } catch {
        // Ignore transient DOM state
      }
    }
    await page.waitForTimeout(150);
  }
  return null;
}

async function inspectPageForTurnstile(page) {
  try {
    const html = await page.content();
    return /challenges\.cloudflare\.com|just a moment|cf-turnstile|verify you are human|error_captcha|turnstile\.render/i.test(
      html
    );
  } catch {
    return false;
  }
}

async function extractDomDownloadLink(page) {
  try {
    const candidate = await page.evaluate(() => {
      const anchors = Array.from(document.querySelectorAll('a[href], button[data-href], [data-url]'));
      for (const el of anchors) {
        const href =
          el.getAttribute('href') ||
          el.getAttribute('data-href') ||
          el.getAttribute('data-url') ||
          '';
        const text = (el.textContent || '').toLowerCase();
        if (!/^https:\/\//i.test(href)) continue;
        if (/spotifymate\.com\/(?:en|ru|privacy|terms)|open\.spotify\.com|challenges\.cloudflare\.com/i.test(href)) {
          continue;
        }
        if (
          el.classList.contains('abutton') ||
          el.hasAttribute('download') ||
          /\.mp3|download|cdn|audio|stream/i.test(href) ||
          /download|mp3|скачать/i.test(text)
        ) {
          return href;
        }
      }
      return '';
    });
    return filterAudioCandidateUrl(candidate);
  } catch {
    return null;
  }
}

async function resolveTrackViaPlaywright(trackUrl, abortState) {
  await acquireSlot();
  let context = null;
  const onAbort = () => {
    if (context) {
      context.close().catch(() => {});
    }
  };
  if (abortState) {
    abortState.onAbort = onAbort;
  }
  try {
    if (abortState?.aborted) {
      return {
        ok: false,
        status: 504,
        errorCode: ERROR_CODES.NETWORK_TIMEOUT,
        reason: 'NETWORK_TIMEOUT: превышен лимит ожидания трека на воркере.',
      };
    }
    let browser;
    try {
      browser = await getBrowser();
    } catch (browserErr) {
      return {
        ok: false,
        status: 503,
        errorCode: browserErr.errorCode || ERROR_CODES.NO_CHROMIUM,
        reason:
          browserErr instanceof Error
            ? browserErr.message
            : 'NO_CHROMIUM: на сервере не найден бинарник Chromium для Playwright.',
      };
    }

    context = await browser.newContext({
      userAgent: REALISTIC_UA,
      viewport: { width: 1366, height: 768 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      acceptDownloads: true,
      extraHTTPHeaders: {
        'Accept-Language': 'en-US,en;q=0.9',
        'Upgrade-Insecure-Requests': '1',
        'Sec-CH-UA': '"Chromium";v="128", "Not;A=Brand";v="24", "Google Chrome";v="128"',
        'Sec-CH-UA-Mobile': '?0',
        'Sec-CH-UA-Platform': '"Windows"',
      },
    });

    await context.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
    });

    const page = await context.newPage();
    page.setDefaultTimeout(TRACK_TIMEOUT_MS);

    const interceptedUrls = [];
    let capturedDirectAudio = null;
    let turnstileSeenInNetwork = false;
    let notifyAudioReady = null;

    const signalReady = () => {
      if (notifyAudioReady) {
        const fn = notifyAudioReady;
        notifyAudioReady = null;
        fn();
      }
    };

    page.on('response', async (response) => {
      try {
        const resUrl = response.url();
        const status = response.status();
        const headers = response.headers();
        const ct = (headers['content-type'] || '').toLowerCase();
        const cd = (headers['content-disposition'] || '').toLowerCase();

        if ((status === 403 || status === 429) && /spotifymate\.com|cloudflare/i.test(resUrl)) {
          turnstileSeenInNetwork = true;
        }

        const looksDirectAudio =
          ct.startsWith('audio/') ||
          (cd.includes('attachment') && !ct.includes('text/html')) ||
          (/\.mp3(\?|$)/i.test(resUrl) && !ct.includes('text/html') && !ct.includes('json'));

        if (looksDirectAudio && status >= 200 && status < 300) {
          const safeUrl = filterAudioCandidateUrl(resUrl);
          if (safeUrl && !interceptedUrls.includes(safeUrl)) {
            interceptedUrls.push(safeUrl);
          }
          const buf = await response.body().catch(() => null);
          if (buf && buf.byteLength >= MIN_AUDIO_BYTES && buf.byteLength <= MAX_AUDIO_BYTES && !isHtmlOrErrorBuffer(buf)) {
            capturedDirectAudio = {
              buffer: buf,
              contentType: ct.startsWith('audio/') ? ct.split(';')[0] : 'audio/mpeg',
            };
          }
          signalReady();
          return;
        }

        if (
          status >= 200 &&
          status < 400 &&
          /spotifymate\.com/i.test(resUrl) &&
          (ct.includes('json') || ct.includes('text/html') || ct.includes('text/plain') || /action|api|convert/i.test(resUrl))
        ) {
          const text = await response.text().catch(() => '');
          if (!text || text.length > 512_000) return;
          const extracted = extractAudioLinksFromPayload(text);
          if (extracted.isTurnstile) {
            turnstileSeenInNetwork = true;
          }
          if (extracted.links.length > 0) {
            for (const link of extracted.links) {
              if (!interceptedUrls.includes(link)) {
                interceptedUrls.push(link);
              }
            }
            signalReady();
          }
        }
      } catch {
        // Ignore non-fatal response inspection errors
      }
    });

    try {
      await page.goto('https://spotifymate.com/en', { waitUntil: 'domcontentloaded', timeout: 10_000 });
    } catch (gotoErr) {
      const msg = gotoErr instanceof Error ? gotoErr.message : String(gotoErr);
      if (/timeout|timed out|net::ERR_TIMED_OUT|net::ERR_CONNECTION/i.test(msg)) {
        return {
          ok: false,
          status: 504,
          errorCode: ERROR_CODES.NETWORK_TIMEOUT,
          reason: 'NETWORK_TIMEOUT: таймаут открытия страницы SpotifyMate.',
        };
      }
      throw gotoErr;
    }

    // Subtle human-like settling before searching for input
    await page.waitForTimeout(180);
    await page.mouse.move(340, 260, { steps: 4 }).catch(() => {});

    const inputLocator = await findAdaptiveInputLocator(page, 6_500);
    if (!inputLocator) {
      const isTurnstile = turnstileSeenInNetwork || (await inspectPageForTurnstile(page));
      if (isTurnstile) {
        return {
          ok: false,
          status: 403,
          challenge: true,
          errorCode: ERROR_CODES.TURNSTILE_BLOCKED,
          reason: 'TURNSTILE_BLOCKED: SpotifyMate заблокировал воркер проверкой Cloudflare Turnstile.',
        };
      }
      return {
        ok: false,
        status: 504,
        errorCode: ERROR_CODES.SELECTOR_TIMEOUT,
        reason: 'SELECTOR_TIMEOUT: не найдено поле ввода ссылки Spotify на SpotifyMate.',
      };
    }

    await inputLocator.click({ timeout: 2_000 }).catch(() => {});
    await page.waitForTimeout(90);
    await inputLocator.fill(trackUrl);
    await page.waitForTimeout(130);

    const submitLocator = await findAdaptiveSubmitLocator(page, 3_500);

    const networkWaitPromise = new Promise((resolve) => {
      if (capturedDirectAudio || interceptedUrls.length > 0) {
        resolve('network');
        return;
      }
      notifyAudioReady = () => resolve('network');
      setTimeout(() => resolve('timeout'), 11_000);
    });

    const domWaitPromise = page
      .waitForSelector(
        'a.abutton, a[download], a[href*=".mp3"], a[href*="download"], a:has-text("Download"), #result a[href^="https://"]',
        { timeout: 11_000 }
      )
      .then(() => 'dom')
      .catch(() => 'timeout');

    const downloadEventPromise = page
      .waitForEvent('download', { timeout: 11_000 })
      .then(async (download) => {
        const dlUrl = filterAudioCandidateUrl(download.url());
        if (dlUrl && !interceptedUrls.includes(dlUrl)) {
          interceptedUrls.push(dlUrl);
        }
        return 'download';
      })
      .catch(() => 'timeout');

    if (submitLocator) {
      await submitLocator.click({ timeout: 2_500 }).catch(async () => {
        await inputLocator.press('Enter').catch(() => {});
      });
    } else {
      await inputLocator.press('Enter').catch(() => {});
    }

    await Promise.race([networkWaitPromise, domWaitPromise, downloadEventPromise]);
    // Give DOM / response listener a brief moment to settle if DOM appeared first
    if (!capturedDirectAudio && interceptedUrls.length === 0) {
      await page.waitForTimeout(350);
    }

    if (capturedDirectAudio) {
      return {
        ok: true,
        buffer: capturedDirectAudio.buffer,
        contentType: capturedDirectAudio.contentType,
      };
    }

    const domHref = await extractDomDownloadLink(page);
    if (domHref && !interceptedUrls.includes(domHref)) {
      interceptedUrls.unshift(domHref);
    }

    if (interceptedUrls.length === 0) {
      const isTurnstile = turnstileSeenInNetwork || (await inspectPageForTurnstile(page));
      if (isTurnstile) {
        return {
          ok: false,
          status: 403,
          challenge: true,
          errorCode: ERROR_CODES.TURNSTILE_BLOCKED,
          reason: 'TURNSTILE_BLOCKED: SpotifyMate потребовал проверку Cloudflare Turnstile после отправки ссылки.',
        };
      }
      return {
        ok: false,
        status: 404,
        errorCode: ERROR_CODES.SELECTOR_TIMEOUT,
        reason: 'SELECTOR_TIMEOUT: не найдена кнопка скачивания или сетевая MP3-ссылка за отведённое время.',
      };
    }

    let lastFetchError = null;
    for (const candidateHref of interceptedUrls) {
      if (!isSafePublicHttpsUrl(candidateHref)) continue;
      try {
        let currentUrl = candidateHref;
        let apiRes = null;
        let blockedRedirectReason = null;

        for (let hop = 0; hop <= 5; hop++) {
          if (!isSafePublicHttpsUrl(currentUrl)) {
            blockedRedirectReason = 'INVALID_AUDIO: перенаправление на небезопасный адрес заблокировано.';
            break;
          }
          const stepRes = await context.request.get(currentUrl, {
            timeout: 12_000,
            maxRedirects: 0,
            headers: { Referer: 'https://spotifymate.com/' },
          });
          const status = stepRes.status();
          if (status >= 300 && status < 400) {
            const loc = stepRes.headers()['location'];
            if (!loc) {
              apiRes = stepRes;
              break;
            }
            const nextUrl = new URL(loc, currentUrl).toString();
            if (!isSafePublicHttpsUrl(nextUrl)) {
              blockedRedirectReason = 'INVALID_AUDIO: перенаправление на небезопасный адрес заблокировано.';
              break;
            }
            currentUrl = nextUrl;
            continue;
          }
          apiRes = stepRes;
          break;
        }

        if (blockedRedirectReason) {
          lastFetchError = {
            status: 422,
            errorCode: ERROR_CODES.INVALID_AUDIO,
            reason: blockedRedirectReason,
          };
          continue;
        }
        if (!apiRes) {
          lastFetchError = {
            status: 504,
            errorCode: ERROR_CODES.NETWORK_TIMEOUT,
            reason: 'NETWORK_TIMEOUT: превышен лимит перенаправлений при загрузке аудио.',
          };
          continue;
        }
        if (!apiRes.ok()) {
          lastFetchError = {
            status: apiRes.status() === 403 ? 403 : 502,
            errorCode: apiRes.status() === 403 ? ERROR_CODES.TURNSTILE_BLOCKED : ERROR_CODES.NETWORK_TIMEOUT,
            reason: `Источник аудио вернул HTTP ${apiRes.status()}.`,
          };
          continue;
        }
        const ct = (apiRes.headers()['content-type'] || 'audio/mpeg').toLowerCase();
        if (ct.includes('text/html') || ct.includes('application/json') || ct.includes('text/plain')) {
          lastFetchError = {
            status: 422,
            errorCode: ERROR_CODES.INVALID_AUDIO,
            reason: 'INVALID_AUDIO: вместо MP3 получена HTML-страница или JSON-ответ.',
          };
          continue;
        }
        const buf = await apiRes.body();
        if (!buf || buf.byteLength < MIN_AUDIO_BYTES || buf.byteLength > MAX_AUDIO_BYTES || isHtmlOrErrorBuffer(buf)) {
          lastFetchError = {
            status: 422,
            errorCode: ERROR_CODES.INVALID_AUDIO,
            reason: 'INVALID_AUDIO: получен HTML или файл <= 50 КБ вместо MP3.',
          };
          continue;
        }

        return {
          ok: true,
          buffer: buf,
          contentType: ct.startsWith('audio/') ? ct.split(';')[0] : 'audio/mpeg',
        };
      } catch (reqErr) {
        const msg = reqErr instanceof Error ? reqErr.message : String(reqErr);
        lastFetchError = {
          status: 504,
          errorCode: /timeout|timed out|aborted/i.test(msg)
            ? ERROR_CODES.NETWORK_TIMEOUT
            : ERROR_CODES.INVALID_AUDIO,
          reason: /timeout|timed out|aborted/i.test(msg)
            ? 'NETWORK_TIMEOUT: таймаут загрузки MP3-потока от SpotifyMate.'
            : 'Ошибка загрузки аудиопотока.',
        };
      }
    }

    return {
      ok: false,
      status: lastFetchError?.status || 422,
      errorCode: lastFetchError?.errorCode || ERROR_CODES.INVALID_AUDIO,
      reason: lastFetchError?.reason || 'INVALID_AUDIO: не удалось получить валидный MP3 (> 50 КБ).',
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const isTimeout = /timeout|timed out|aborted/i.test(msg);
    return {
      ok: false,
      status: 504,
      errorCode: err?.errorCode || (isTimeout ? ERROR_CODES.NETWORK_TIMEOUT : ERROR_CODES.SELECTOR_TIMEOUT),
      reason: msg || 'NETWORK_TIMEOUT: таймаут воркера Playwright при работе со SpotifyMate.',
    };
  } finally {
    if (context) {
      await context.close().catch(() => {});
    }
    releaseSlot();
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

const server = http.createServer(async (req, res) => {
  const reqUrl = new URL(req.url || '/', `http://127.0.0.1:${PORT}`);

  if ((req.method === 'GET' || req.method === 'HEAD') && (reqUrl.pathname === '/health' || reqUrl.pathname === '/')) {
    const chromiumStatus = await checkChromiumAvailability();
    const payload = {
      ok: chromiumStatus.available,
      worker: 'spotifymate-playwright',
      maxConcurrency: MAX_CONCURRENT_JOBS,
      chromiumAvailable: chromiumStatus.available,
      playwrightInstalled: chromiumStatus.playwrightInstalled,
      errorCode: chromiumStatus.available ? null : ERROR_CODES.NO_CHROMIUM,
    };
    if (req.method === 'HEAD') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    sendJson(res, 200, payload);
    return;
  }

  if (WORKER_AUTH_TOKEN && !verifyBearerToken(req.headers.authorization || '', WORKER_AUTH_TOKEN)) {
    sendJson(res, 401, { found: false, reason: 'Unauthorized worker token' });
    return;
  }

  if (reqUrl.pathname === '/resolve' && (req.method === 'POST' || req.method === 'GET')) {
    let rawUrl = reqUrl.searchParams.get('url') || reqUrl.searchParams.get('trackUrl') || '';
    if (req.method === 'POST') {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 64 * 1024) break;
        chunks.push(chunk);
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        rawUrl = body.trackUrl || body.url || rawUrl;
      } catch {
        // Ignore invalid JSON body
      }
    }

    const trackUrl = isValidSpotifyTrackUrl(rawUrl);
    if (!trackUrl) {
      sendJson(res, 400, {
        found: false,
        reason: 'Требуется индивидуальная ссылка на трек Spotify (https://open.spotify.com/track/...).',
      });
      return;
    }

    const abortState = { aborted: false, onAbort: null };
    const timeoutPromise = new Promise((resolve) =>
      setTimeout(() => {
        abortState.aborted = true;
        if (typeof abortState.onAbort === 'function') abortState.onAbort();
        resolve({
          ok: false,
          status: 504,
          errorCode: ERROR_CODES.NETWORK_TIMEOUT,
          reason: 'NETWORK_TIMEOUT: превышен лимит ожидания трека на воркере (18.5 сек).',
        });
      }, TRACK_TIMEOUT_MS)
    );
    const result = await Promise.race([resolveTrackViaPlaywright(trackUrl, abortState), timeoutPromise]);

    if (!result.ok) {
      sendJson(res, result.status || 404, {
        found: false,
        challenge: Boolean(result.challenge),
        errorCode: result.errorCode || ERROR_CODES.SELECTOR_TIMEOUT,
        reason: result.reason,
      });
      return;
    }

    res.writeHead(200, {
      'Content-Type': result.contentType || 'audio/mpeg',
      'Content-Length': String(result.buffer.byteLength),
      'Cache-Control': 'no-store',
    });
    res.end(result.buffer);
    return;
  }

  sendJson(res, 404, { ok: false, reason: 'Not found. Use GET /health or POST /resolve' });
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`AiM SpotifyMate Playwright Worker listening on http://0.0.0.0:${PORT}`);
});
