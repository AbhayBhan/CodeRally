FROM node:24-bookworm-slim AS source
WORKDIR /code
COPY package*.json ./
COPY packages/shared/package.json packages/shared/
COPY frontend/package.json frontend/
COPY backend/package.json backend/
COPY compiler/package.json compiler/
COPY preview/package.json preview/

FROM source AS web
RUN npm ci --workspace frontend --include-workspace-root
COPY packages/shared packages/shared
COPY frontend frontend
COPY tsconfig.json ./
RUN npm run build -w frontend

FROM source AS compiler
ENV NODE_ENV=production PORT=4000
RUN npm ci --omit=dev --workspace compiler
COPY packages/shared packages/shared
COPY compiler compiler
USER node
EXPOSE 4000
CMD ["npm", "start", "-w", "compiler"]

FROM source AS app
ENV NODE_ENV=production PORT=3000
RUN npm ci --omit=dev --workspace backend
COPY packages/shared packages/shared
COPY backend backend
COPY --from=web /code/frontend/dist frontend/dist
USER node
EXPOSE 3000
CMD ["node", "--import", "tsx", "backend/src/main.ts"]


# Per-project workspace: a Debian toolchain for terminals, package managers and servers,
# plus the runner on port 8800. Projects run as the unprivileged node user.
FROM node:24-bookworm AS workspace
RUN apt-get update \
  && apt-get install -y --no-install-recommends jq less nano ripgrep \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/rally/runner
COPY runner/package.json runner/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY runner/src src
RUN mkdir -p /home/node/workspace /home/node/.rally /home/node/.npm-global \
  && chown -R node:node /home/node \
  && printf '%s\n' 'export PS1="\[\e[32m\]\w\[\e[0m\] \$ "' 'cd ~/workspace 2>/dev/null || true' >> /home/node/.bashrc
ENV HOME=/home/node \
  NPM_CONFIG_PREFIX=/home/node/.npm-global \
  PATH=/home/node/.npm-global/bin:/home/node/workspace/node_modules/.bin:$PATH \
  NODE_ENV=development
USER node
WORKDIR /home/node/workspace
EXPOSE 8800
CMD ["node", "--disable-warning=ExperimentalWarning", "/opt/rally/runner/src/main.ts"]
