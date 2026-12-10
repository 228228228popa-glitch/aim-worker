# Внешний HTTPS-воркер SpotifyMate (Playwright + Chromium) для AiM Player

Автономный сервис `spotifymate-worker.mjs` запускается на любом внешнем сервере (VPS, Cloud Run, Railway, Render, Fly.io или локальный хост за HTTPS-прокси / Cloudflare Tunnel), где доступен **Node.js 20+**, **Playwright** и **Chromium**.

Он принимает запросы `POST /resolve` (с откатом на `GET /resolve`), открывает SpotifyMate в headless Chromium, подставляет ссылку на конкретный трек (`https://open.spotify.com/track/...`), перехватывает сетевые и DOM-ссылки на MP3, проверяет размер (`> 50 КБ`, отсутствие HTML/Turnstile и безопасные HTTPS-редиректы) и отдаёт готовый бинарный аудиопоток.

---

## 1. Быстрый запуск на сервере с Node.js

```bash
cd worker
npm install
npx playwright install chromium
PORT=8787 WORKER_AUTH_TOKEN="придумайте-длинный-секретный-токен" node spotifymate-worker.mjs
```

Если в системе уже установлен Chrome/Chromium (например, `/usr/bin/chromium` или `/usr/bin/google-chrome`), можно указать его явно:

```bash
CHROME_EXECUTABLE_PATH=/usr/bin/chromium PORT=8787 WORKER_AUTH_TOKEN="ваш-токен" node spotifymate-worker.mjs
```

---

## 2. Запуск через Docker (рекомендуется для VPS / Cloud Run)

Образ `Dockerfile` уже содержит Playwright и системный Chromium:

```bash
cd worker
docker build -t aim-spotifymate-worker .
docker run -d --name spotifymate-worker \
  -p 8787:8787 \
  -e WORKER_AUTH_TOKEN="придумайте-длинный-секретный-токен" \
  aim-spotifymate-worker
```

Разместите воркер за любым публичным **HTTPS** адресом (Nginx/Caddy + Let's Encrypt, Cloudflare Tunnel, Cloud Run или Render), например:

`https://your-worker.example.com/resolve`

---

## 3. Переменные окружения

### На стороне внешнего воркера
| Переменная | Обязательна | Описание |
| --- | --- | --- |
| `PORT` | Нет (по умолчанию `8787`) | HTTP-порт воркера внутри контейнера / VPS |
| `WORKER_AUTH_TOKEN` | Рекомендуется | Секретный Bearer-токен для защиты `/resolve` от посторонних запросов |
| `CHROME_EXECUTABLE_PATH` | Нет | Путь к системному бинарнику Chromium/Chrome, если используется системный браузер |

### На стороне сервера AiM Player (Secrets / `.env`)
| Переменная | Описание |
| --- | --- |
| `SPOTIFY_RESOLVER_URL` | Публичный HTTPS-адрес эндпоинта воркера (`https://your-worker.example.com/resolve`) |
| `SPOTIFY_RESOLVER_TOKEN` | Должен совпадать с `WORKER_AUTH_TOKEN` на воркере (хранится только на сервере и передаётся в заголовке `Authorization: Bearer ...`) |

---

## 4. Проверка подключения в AiM Player

1. Откройте **Настройки → Облако и офлайн-кэш** (или **Скачать треки альбома → Дополнительные настройки**).
2. При необходимости вставьте публичный HTTPS-адрес воркера `https://.../resolve` (если не задан в `SPOTIFY_RESOLVER_URL` на сервере).
3. Нажмите **«Проверить»** — сервер выполнит `POST /api/spotify/worker-check`, опросит `/health` внешнего воркера с учётом `SPOTIFY_RESOLVER_TOKEN` и подтвердит готовность Chromium к работе.
