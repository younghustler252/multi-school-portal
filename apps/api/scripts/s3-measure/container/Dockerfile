# R2.4 S3 measurement image TEMPLATE. UNVERIFIED: not built anywhere yet (no container daemon was available when it was written).
# Harness only. It is not the production worker image and changes nothing about it or about any deployment configuration.
# Build from the repository root:
#   docker build -f apps/api/scripts/s3-measure/container/Dockerfile --build-arg NODE_IMAGE=<node 22 image, digest-pinned> -t s3-measure:<tag> .
# The base image has no default on purpose: the operator names the exact Node 22 image that is then recorded as worker.image in the operator evidence.
ARG NODE_IMAGE

FROM ${NODE_IMAGE} AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
RUN PUPPETEER_SKIP_DOWNLOAD=1 npm ci --workspace apps/api --include-workspace-root=false
COPY apps/api apps/api
COPY packages/contracts packages/contracts
RUN npm run prisma:generate -w apps/api && npm run s3:build -w apps/api

FROM ${NODE_IMAGE} AS run
ENV NODE_ENV=development
WORKDIR /repo
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates fonts-liberation libasound2 libatk-bridge2.0-0 libatk1.0-0 libcups2 libdrm2 libgbm1 libgtk-3-0 libnss3 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY packages/contracts/package.json packages/contracts/
RUN npm ci --omit=dev --workspace apps/api --include-workspace-root=false
RUN useradd --create-home --uid 10001 measure
COPY --from=build /repo/apps/api/dist-s3 apps/api/dist-s3
COPY --from=build /repo/node_modules/.prisma node_modules/.prisma
RUN mkdir -p /out && chown measure /out
USER measure
WORKDIR /repo/apps/api
# Verify the measured versions before any run:  node dist-s3/scripts/s3-measure/verify-env.js --expect-node-major 22 --expect-chromium-major <n> --expect-puppeteer <x.y.z>
ENTRYPOINT ["node", "dist-s3/scripts/s3-measure/run.js"]
