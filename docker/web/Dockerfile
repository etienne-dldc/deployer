# syntax=docker/dockerfile:1

# Static management web app image. It serves the built SPA only; the reverse
# proxy in front of it handles authentication and routes /api/graph.

FROM node:26-slim AS build

RUN npm install -g pnpm@12.14.0

WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/api/package.json ./packages/api/package.json
COPY packages/artifact/package.json ./packages/artifact/package.json
COPY packages/sdk/package.json ./packages/sdk/package.json
COPY packages/controller/package.json ./packages/controller/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY packages/web/package.json ./packages/web/package.json
RUN pnpm install --frozen-lockfile

COPY tsconfig.json ./
COPY packages/api ./packages/api
COPY packages/web ./packages/web
RUN pnpm build:web

FROM nginx:alpine AS runtime

LABEL org.opencontainers.image.title="@dldc/deployer-web" \
      org.opencontainers.image.description="Static management web app for @dldc/deployer" \
      org.opencontainers.image.url="https://github.com/etienne-dldc/deployer" \
      org.opencontainers.image.source="https://github.com/etienne-dldc/deployer" \
      org.opencontainers.image.licenses="MIT"

COPY docker/web/nginx.conf /etc/nginx/conf.d/default.conf
COPY docker/web/security-headers.conf /etc/nginx/security-headers.conf
COPY --from=build /app/packages/web/dist /usr/share/nginx/html

EXPOSE 80
