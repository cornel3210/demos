FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm install --registry="$NPM_REGISTRY" --omit=dev --no-audit --no-fund
COPY server.js ./
USER node
EXPOSE 465 8025
CMD ["node","server.js"]
