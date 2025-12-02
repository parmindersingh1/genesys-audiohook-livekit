# Multi-stage build: build TypeScript, run only compiled JS
FROM node:18-bullseye-slim AS builder
WORKDIR /usr/src/app

# install system build deps needed for native modules/node-gyp
RUN apt-get update \
  && apt-get install -y --no-install-recommends python3 make g++ \
  && rm -rf /var/lib/apt/lists/*

# copy package files and install deps for build
COPY package.json package-lock.json* ./
RUN npm ci

# copy sources and build
COPY . .
RUN npm run build

# remove devDependencies to keep runtime deps only
RUN npm prune --production

FROM node:18-bullseye-slim AS runner
WORKDIR /usr/src/app
ENV NODE_ENV=production

# copy production node_modules and built output from builder
COPY --from=builder /usr/src/app/node_modules ./node_modules
COPY --from=builder /usr/src/app/dist ./dist
COPY package.json ./

# run as non-root
USER node

CMD ["node", "dist/index.js"]