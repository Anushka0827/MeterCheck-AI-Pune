FROM node:22-slim

WORKDIR /app

COPY package.json ./
COPY config ./config
COPY lib ./lib
COPY public ./public
COPY src ./src

ENV NODE_ENV=production
ENV PORT=8080

EXPOSE 8080

CMD ["node", "src/server.js"]
