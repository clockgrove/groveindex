# The GroveIndex server. Three targets from one build:
#   text  Bekko and the MiniLM reranker
#   full  every default local model
#   slim  its spaces use hosted embedders; one local model embeds the words of searches
# Build with `node scripts/image.ts`, which packs GroveIndex and names its optional packages.

FROM ubuntu:26.04 AS base
# A build takes the security fixes that the base image does not have yet, and leaves out the base
# image's own service manager, which nothing here runs.
# bubblewrap and util-linux run the parser sandbox, and libdav1d is FFmpeg's AV1 decoder. The other
# libraries and fonts are the headless browser's.
RUN apt-get update \
  && apt-get upgrade -y \
  && apt-get install -y --no-install-recommends \
    bubblewrap ca-certificates fontconfig fonts-liberation fonts-noto-color-emoji libdav1d7 util-linux \
    libasound2t64 libatk-bridge2.0-0t64 libatk1.0-0t64 libatspi2.0-0t64 libcairo2 libcups2t64 \
    libdbus-1-3 libdrm2 libgbm1 libglib2.0-0t64 libnspr4 libnss3 libpango-1.0-0 libstdc++6 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 \
  && rm -rf /var/lib/apt/lists/* /usr/bin/pebble
ENV PATH=/opt/node/bin:/opt/groveindex/node_modules/.bin:$PATH

# FFmpeg from its signed release, under the LGPL, with only what GroveIndex opens, reads and writes.
# To raise it, check the new tarball's signature against https://ffmpeg.org/ffmpeg-devel.asc.
# Its libraries are shared, since scanners read FFmpeg's version there and not in the program, and
# under /usr/lib, which the parser sandbox can read.
FROM base AS ffmpeg
ARG FFMPEG_VERSION=9.1
ARG FFMPEG_SHA256=1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433
ARG DEMUXERS=aac,ac3,aiff,amr,amrnb,amrwb,ape,asf,au,avi,caf,dsf,eac3,flac,flv,loas,m4v,matroska,mjpeg,mov,mp3,mpc,mpc8,mpegps,mpegts,mpegvideo,mxf,ogg,rm,tta,w64,wav,wv
ARG AUDIO=aac,aac_latm,ac3,adpcm_g722,adpcm_g726,adpcm_ima_qt,adpcm_ima_wav,adpcm_ms,adpcm_swf,adpcm_yamaha,alac,amrnb,amrwb,ape,atrac3,cook,dca,dsd_lsbf,dsd_lsbf_planar,dsd_msbf,dsd_msbf_planar,eac3,flac,gsm,gsm_ms,mlp,mp1float,mp2float,mp3float,mpc7,mpc8,nellymoser,opus,pcm_*,qdm2,ra_144,ra_288,ralf,s302m,sipr,speex,truehd,tta,vorbis,wavpack,wmalossless,wmapro,wmav1,wmav2,wmavoice
ARG VIDEO=cfhd,cinepak,dnxhd,dvvideo,ffv1,ffvhuff,flv,h261,h263,h263i,h263p,h264,hevc,huffyuv,jpeg2000,libdav1d,mjpeg,mpeg1video,mpeg2video,mpeg4,msmpeg4v1,msmpeg4v2,msmpeg4v3,png,prores,qtrle,rawvideo,rv10,rv20,rv30,rv40,svq1,svq3,theora,utvideo,v210,vc1,vp6,vp6a,vp6f,vp8,vp9,vvc,wmv1,wmv2,wmv3
ARG PARSERS=aac,aac_latm,ac3,amr,av1,cook,dca,dnxhd,dvaudio,flac,gsm,h261,h263,h264,hevc,jpeg2000,mjpeg,mlp,mpeg4video,mpegaudio,mpegvideo,opus,png,prores,rv34,sipr,vc1,vorbis,vp3,vp8,vp9,vvc
ADD --checksum=sha256:${FFMPEG_SHA256} https://ffmpeg.org/releases/ffmpeg-${FFMPEG_VERSION}.tar.xz /tmp/ffmpeg.tar.xz
RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    gcc libc6-dev libdav1d-dev make nasm pkgconf xz-utils zlib1g-dev
WORKDIR /tmp/ffmpeg
# The filters include those FFmpeg adds by itself, to turn a rotated or cropped video.
RUN tar -xJf /tmp/ffmpeg.tar.xz --strip-components=1 \
  && ./configure --prefix=/usr --bindir=/opt/ffmpeg --libdir=/usr/lib/ffmpeg \
    --enable-shared --disable-static --enable-rpath \
    --disable-everything --disable-autodetect --disable-avdevice --disable-debug \
    --disable-doc --disable-ffplay --disable-ffprobe --disable-network \
    --enable-libdav1d --enable-zlib --enable-protocol=file \
    --enable-demuxer="$DEMUXERS" --enable-decoder="$AUDIO,$VIDEO" --enable-parser="$PARSERS" \
    --enable-encoder=mjpeg,pcm_s16le,png,wrapped_avframe --enable-muxer=image2,null,pcm_s16le \
    --enable-filter=aresample,atrim,crop,hflip,rotate,scale,select,showinfo,transpose,vflip \
  && make -j"$(nproc)" \
  && make DESTDIR=/out install-progs install-libs \
  && install -m 644 -t /out/opt/ffmpeg COPYING.LGPLv2.1 \
  && install -m 644 /tmp/ffmpeg.tar.xz "/out/opt/ffmpeg/ffmpeg-${FFMPEG_VERSION}.tar.xz"

FROM base AS build
ARG NODE_VERSION=26.15.1
ARG NODE_SHA256=1866b4e5a0116e006cdffd40c32980429760613406df18fa5e8900efd0a662cd
ARG PACKAGES
ADD --checksum=sha256:${NODE_SHA256} https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.gz /tmp/node.tar.gz
RUN mkdir /opt/node && tar -xzf /tmp/node.tar.gz -C /opt/node --strip-components=1
WORKDIR /opt/groveindex
# Setup leaves out its own FFmpeg when one is named.
COPY --from=ffmpeg /out /
ENV GROVEINDEX_FFMPEG=/opt/ffmpeg/ffmpeg
COPY groveindex.tgz /tmp/
# No package needs an install script: the native ones ship their binaries.
RUN npm install --ignore-scripts --no-audit --no-fund --no-package-lock --omit=dev \
  /tmp/groveindex.tgz ${PACKAGES}

# The local half of a hosted embedder: it embeds the words of searches.
FROM build AS queries
RUN node --input-type=module -e 'import { readFileSync } from "node:fs"; import { setupModel } from "@clockgrove/groveindex"; await setupModel({ modelsDir: "/models", manifest: JSON.parse(readFileSync("node_modules/@clockgrove/groveindex/dist/bge-manifest.json", "utf8")) });'

# Include /models itself in each linked copy so even the parent has a fixed time and owner.
# BuildKit walks each tree in lexical order. Preserve modes (including browser executables)
# and timestamp symlinks themselves as well as every directory after the moves.
COPY <<'EOF' /split-models
set -eu
rm -rf /models/.downloads
for dir in /models/*; do
  root="/layers/${dir##*/}/models"
  mkdir -p "$root"
  mv "$dir" "$root/"
done
rmdir /models
find /layers -exec touch -h -d @0 {} +
EOF

FROM queries AS textmodels
RUN node --input-type=module -e 'import { readFileSync } from "node:fs"; import { setupModel } from "@clockgrove/groveindex"; for (const name of ["text", "reranker"]) await setupModel({ modelsDir: "/models", manifest: JSON.parse(readFileSync(`node_modules/@clockgrove/groveindex/dist/${name}-manifest.json`, "utf8")) });' \
  && sh /split-models

FROM queries AS tools
RUN gidx setup --no-local-models --models /models > /dev/null \
  && sh /split-models

# Every speech model is installed; with no choice recorded, the default one runs.
FROM queries AS models
RUN gidx setup --models /models > /dev/null \
  && node --input-type=module -e 'import { installSpeechModel, speechModelIds } from "@clockgrove/groveindex"; for (const model of speechModelIds) await installSpeechModel({ modelsDir: "/models", model });' \
  && sh /split-models

FROM base AS server
RUN groupadd --gid 10001 groveindex \
  && useradd --uid 10001 --gid 10001 --create-home groveindex \
  && install -d -o groveindex /data
COPY --from=build /opt/node/bin/node /opt/node/bin/node
COPY --from=build /opt/groveindex /opt/groveindex
COPY --from=ffmpeg /out /
ENV NODE_ENV=production \
  GROVEINDEX_DEVICE=cpu \
  GROVEINDEX_FFMPEG=/opt/ffmpeg/ffmpeg \
  GROVEINDEX_HOST=0.0.0.0 \
  GROVEINDEX_INDEX=/data \
  GROVEINDEX_MODELS=/models \
  GROVEINDEX_PORT=7700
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
COPY --link --from=tools --chown=10001:10001 /layers/bge-base-en-v1.5/ /
COPY --link --from=tools --chown=10001:10001 /layers/browsers/ /
ENV GROVEINDEX_VARIANT=slim

FROM server AS text
COPY --link --from=textmodels --chown=10001:10001 /layers/bekko-embedding-v1-a25m/ /
COPY --link --from=textmodels --chown=10001:10001 /layers/ms-marco-MiniLM-L-6-v2/ /
ENV GROVEINDEX_VARIANT=text

FROM server AS full
COPY --link --from=models --chown=10001:10001 /layers/bekko-embedding-v1-a25m/ /
COPY --link --from=models --chown=10001:10001 /layers/bge-base-en-v1.5/ /
COPY --link --from=models --chown=10001:10001 /layers/browsers/ /
COPY --link --from=models --chown=10001:10001 /layers/clap-htsat-unfused/ /
COPY --link --from=models --chown=10001:10001 /layers/cohere-transcribe-2.0-nano/ /
COPY --link --from=models --chown=10001:10001 /layers/ms-marco-MiniLM-L-6-v2/ /
COPY --link --from=models --chown=10001:10001 /layers/parakeet-tdt-0.6b-v3/ /
COPY --link --from=models --chown=10001:10001 /layers/siglip2-base/ /
COPY --link --from=models --chown=10001:10001 /layers/silero-vad/ /
COPY --link --from=models --chown=10001:10001 /layers/whisper-large-v3-turbo/ /
ENV GROVEINDEX_VARIANT=full
