# S3 MEASUREMENT IMAGE ONLY. Not the production image; never deploy it. Build from the repository root:
#   docker build -f apps/api/s3-measure.Dockerfile --build-arg GIT_SHA="$(git rev-parse HEAD)" -t s3-measure .
#   docker run --rm --init --network none s3-measure          # preflight
# The harness is TypeScript run by tsx, so development dependencies are installed ON PURPOSE, exactly as locked.
# Set NODE_IMAGE to the staging worker's base image (preferably by digest).
ARG NODE_IMAGE=node:22-bookworm-slim
FROM ${NODE_IMAGE}
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates fonts-liberation libasound2 libatk-bridge2.0-0 libatk1.0-0 \
      libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libnspr4 libnss3 libpango-1.0-0 libxcomposite1 libxdamage1 libxfixes3 libxkbcommon0 libxrandr2 openssl unzip \
    && rm -rf /var/lib/apt/lists/*
ENV PUPPETEER_CACHE_DIR=/opt/puppeteer
WORKDIR /app
COPY . .
RUN npm ci --include=dev && npx puppeteer browsers install chrome \
    && DATABASE_URL=postgresql://localhost:5432/unused npm run prisma:generate -w apps/api \
    && mkdir -p apps/api/s3-measure-out && chown -R node:node apps/api/s3-measure-out
ARG GIT_SHA=unknown
ENV GIT_SHA=${GIT_SHA}
USER node
WORKDIR /app/apps/api
CMD ["npm", "run", "--silent", "s3:preflight"]
