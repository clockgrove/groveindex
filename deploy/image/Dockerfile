# The GroveIndex server. Two targets from one build:
#   full  every default local model
#   slim  its spaces use hosted embedders; one local model embeds the words of searches
# Build with `node scripts/image.ts`, which packs GroveIndex and names its optional packages.

FROM ubuntu:26.04 AS base
# bubblewrap and util-linux run the parser sandbox. The libraries and fonts are the headless browser's.
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bubblewrap ca-certificates fontconfig fonts-liberation fonts-noto-color-emoji util-linux \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
    libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libstdc++6 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/*
ENV PATH=/opt/node/bin:/opt/groveindex/node_modules/.bin:$PATH

FROM base AS build
ARG NODE_VERSION=26.15.0
ARG NODE_SHA256=a531f5c08156828506cb0db029ef0ed4c4411482a2961763bcb1408ff2dbc0c0
ARG PACKAGES
ADD --checksum=sha256:${NODE_SHA256} https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz /tmp/node.tar.gz
RUN mkdir /opt/node && tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1
WORKDIR /opt/groveindex
COPY groveindex.tgz /tmp/
# No package needs an install script: the native ones ship their binaries.
RUN npm install --ignore-scripts --no-audit --no-fund --no-package-lock --omit=dev \
  /tmp/groveindex.tgz ${PACKAGES}

# The local half of a hosted embedder: it embeds the words of searches.
FROM build AS queries
RUN node --input-type=module -e 'import { readFileSync } from "node:fs"; import { setupModel } from "@clockgrove/groveindex"; await setupModel({ modelsDir: "/models", manifest: JSON.parse(readFileSync("node_modules/@clockgrove/groveindex/dist/bge-manifest.json", "utf8")) });'

FROM build AS tools
COPY --from=queries /models /models
RUN gidx setup --no-local-models --models /models > /dev/null

# Every speech model is installed; with no choice recorded, the default one runs.
FROM build AS models
COPY --from=queries /models /models
RUN gidx setup --models /models > /dev/null \
  && node --input-type=module -e 'import { installSpeechModel, speechModelIds } from "@clockgrove/groveindex"; for (const model of speechModelIds) await installSpeechModel({ modelsDir: "/models", model });'

FROM base AS server
RUN useradd --uid 10001 --create-home groveindex && install -d -o groveindex /data
COPY --from=build /opt/node/bin/node /opt/node/bin/node
COPY --from=build /opt/groveindex /opt/groveindex
ENV NODE_ENV=production \
  GROVEINDEX_DEVICE=cpu \
  GROVEINDEX_HOST=0.0.0.0 \
  GROVEINDEX_MODELS=/models \
  GROVEINDEX_PORT=7700 \
  GROVEINDEX_STORE=/data
# The sandbox refuses to run a parser as root.
USER groveindex
WORKDIR /home/groveindex
VOLUME /data
EXPOSE 7700
HEALTHCHECK --start-period=60s \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.GROVEINDEX_PORT}/healthz`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["gidx"]
CMD ["serve"]

FROM server AS slim
COPY --from=tools --chown=groveindex /models /models
ENV GROVEINDEX_VARIANT=slim

FROM server AS full
COPY --from=models --chown=groveindex /models /models
ENV GROVEINDEX_VARIANT=full
