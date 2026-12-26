FROM node:22-bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/server

COPY server/package*.json ./
RUN npm ci

COPY server/ ./
COPY shared/ /app/shared/

RUN DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" \
    DIRECT_DATABASE_URL="postgresql://build:build@127.0.0.1:5432/build" \
    npm run build

ENV NODE_ENV=production
ENV PORT=4000

EXPOSE 4000

CMD ["npm", "start"]
