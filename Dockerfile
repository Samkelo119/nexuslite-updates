FROM node:22-bookworm-slim

WORKDIR /app
RUN corepack enable

COPY panel-website/package.json panel-website/pnpm-lock.yaml panel-website/pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

COPY panel-website/ ./
RUN pnpm build

ENV NODE_ENV=production
EXPOSE 10000
CMD ["pnpm", "start"]
