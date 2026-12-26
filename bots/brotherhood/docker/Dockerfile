FROM node:22-bookworm-slim

WORKDIR /app

ENV NODE_ENV=production

COPY package.json package-lock.json ./

RUN npm ci --omit=dev \
    && npm cache clean --force

COPY --chown=node:node shared/ ./shared/
COPY --chown=node:node bots/brotherhood/ ./bots/brotherhood/

USER node

STOPSIGNAL SIGTERM

CMD ["node", "bots/brotherhood/index.js"]
