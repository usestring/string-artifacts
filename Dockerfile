# The String Artifacts server: the Worker that runs on Cloudflare, under Bun (src/server.ts), over the stores
# STORE_URL and BLOBS_URL name. docs/deploy/docker.md runs it.

# The first two stages run on the builder's own platform: the dependencies are plain JavaScript, so one install
# serves every platform, and the arm64 image builds without emulation.
FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS dependencies
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts && mkdir /data

FROM --platform=$BUILDPLATFORM oven/bun:1.4.5 AS typecheck
WORKDIR /app
COPY package.json bun.lock tsconfig.json ./
# WHY: tsc needs none of the optional packages, which are mostly wrangler's workerd binaries, two thirds of the install.
RUN bun install --frozen-lockfile --ignore-scripts --omit optional
COPY src src
# WHY: `bun run typecheck` runs tsrs, whose binary is itself an optional package, so this stage keeps tsc.
RUN bunx --no-install -p typescript tsc --noEmit

FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY --from=dependencies /app/node_modules node_modules
COPY --from=typecheck /app/src src
COPY package.json LICENSE NOTICE ./
COPY LICENSES LICENSES
COPY migrations migrations
COPY public public
COPY deploy/docker/defaults.toml deploy/docker/defaults.toml
# Where SQLite and a file: BLOBS_URL keep their data. A new named volume mounted here takes this owner.
COPY --from=dependencies --chown=bun:bun /data /data
USER bun
# What a bare docker run uses for any setting neither the environment nor ARTIFACTS_CONFIG gives.
ENV ARTIFACTS_DEFAULTS=/app/deploy/docker/defaults.toml
EXPOSE 8787
# The port from the server's own settings, so a [server] port in the TOML file is the one checked.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --start-interval=2s \
  CMD ["bun", "-e", "const { Settings } = await import('./src/settings.ts'); fetch('http://127.0.0.1:' + (Settings.load().get('PORT') ?? 8787) + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["bun"]
CMD ["src/server.ts"]
