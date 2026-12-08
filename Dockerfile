# One client's server. Built by `npm run client -- deploy <slug>`, which puts only that client's starting
# data in seed/ (never another firm's, never .env: settings are Railway variables).
FROM node:24-bookworm-slim

# Chromium prints the report PDFs; the fonts cover the template and emoji.
RUN apt-get update \
 && apt-get install -y --no-install-recommends chromium fonts-liberation fonts-noto-color-emoji ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV CHROME_PATH=/usr/bin/chromium NODE_ENV=production

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY src ./src
COPY public ./public
COPY seed ./seed

CMD ["node", "src/boot.js"]
