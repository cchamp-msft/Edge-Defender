# Edge Defender bridge + built web client in one image (see compose.yaml).
# Loki mode still works from here: kubectl is baked in for the port-forward
# and the recon ingress lookup; the kubeconfig is mounted at run time.

FROM node:22-slim AS web
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY web web
# Origin for the link-preview tags (see web/vite.config.mjs); compose passes it from .env.
ARG EDGE_PUBLIC_URL=
ENV EDGE_PUBLIC_URL=$EDGE_PUBLIC_URL
RUN npm run build -w web

FROM node:22-slim
ARG KUBECTL_VERSION=v1.34.1
ARG TARGETARCH=amd64
ADD --chmod=755 https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${TARGETARCH}/kubectl /usr/local/bin/kubectl
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --no-audit --no-fund -w server && npm cache clean --force
COPY server/src server/src
COPY --from=web /app/web/dist web/dist
USER node
ENV NODE_ENV=production
EXPOSE 8123
CMD ["node", "server/src/index.mjs"]
