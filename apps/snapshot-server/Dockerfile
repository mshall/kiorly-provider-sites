# Snapshot data-plane image. Build from the REPOSITORY ROOT:
#   docker build -f apps/snapshot-server/Dockerfile -t kiorly-provider-sites-snapshot-server .
# No third-party runtime dependency exists (workspace packages use Node built-ins only; the S3 adapter signs with node:crypto, no SDK), so the runtime image holds compiled output and nothing else:
# no package manager cache, no source, no secrets. Non-root, writes nothing (read-only root filesystem friendly). NOT deployed by anything in this repo.
FROM node:26-bookworm-slim AS build
WORKDIR /repo
COPY package.json package-lock.json tsconfig.base.json ./
COPY packages packages
COPY apps/snapshot-server apps/snapshot-server
RUN npm ci --no-audit --no-fund \
 && npm run build \
 && npm test -w apps/snapshot-server \
 && npm prune --omit=dev

FROM node:26-bookworm-slim AS run
ENV NODE_ENV=production PORT=4320
WORKDIR /repo
# node_modules holds only the workspace symlinks (@kiorly/*); copy the package directories they point to, compiled output only.
COPY --from=build /repo/node_modules /repo/node_modules
COPY --from=build /repo/package.json /repo/package.json
COPY --from=build /repo/packages/site-model/package.json /repo/packages/site-model/
COPY --from=build /repo/packages/site-model/dist /repo/packages/site-model/dist
COPY --from=build /repo/packages/revocation/package.json /repo/packages/revocation/
COPY --from=build /repo/packages/revocation/dist /repo/packages/revocation/dist
COPY --from=build /repo/packages/signing/package.json /repo/packages/signing/
COPY --from=build /repo/packages/signing/dist /repo/packages/signing/dist
COPY --from=build /repo/packages/snapshot-store/package.json /repo/packages/snapshot-store/
COPY --from=build /repo/packages/snapshot-store/dist /repo/packages/snapshot-store/dist
COPY --from=build /repo/packages/revocation-feed/package.json /repo/packages/revocation-feed/
COPY --from=build /repo/packages/revocation-feed/dist /repo/packages/revocation-feed/dist
COPY --from=build /repo/packages/purge-order/package.json /repo/packages/purge-order/
COPY --from=build /repo/packages/purge-order/dist /repo/packages/purge-order/dist
COPY --from=build /repo/packages/renderer/package.json /repo/packages/renderer/
COPY --from=build /repo/packages/renderer/dist /repo/packages/renderer/dist
COPY --from=build /repo/apps/snapshot-server/package.json /repo/apps/snapshot-server/
COPY --from=build /repo/apps/snapshot-server/dist /repo/apps/snapshot-server/dist
USER node
EXPOSE 4320
HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:'+process.env.PORT+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "/repo/apps/snapshot-server/dist/server.js"]
