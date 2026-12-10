FROM mcr.microsoft.com/playwright:v1.58.0-noble

ENV NODE_ENV=production
ENV PORT=8787
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev && npx playwright install chromium && chmod -R 755 /ms-playwright

COPY spotifymate-worker.mjs ./

USER pwuser

EXPOSE 8787

CMD ["node", "spotifymate-worker.mjs"]
