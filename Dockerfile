FROM mcr.microsoft.com/playwright:v1.50.0-noble

WORKDIR /app

COPY package.json ./
RUN npm install --omit=dev

COPY spotifymate-worker.mjs ./

USER pwuser

ENV NODE_ENV=production
ENV PORT=8787

EXPOSE 8787

CMD ["node", "spotifymate-worker.mjs"]
