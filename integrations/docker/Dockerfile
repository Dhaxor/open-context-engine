# Build from an inspected, locally packed release. Use this folder as context.
ARG BASE=node:22-bookworm-slim
FROM ${BASE}
RUN apt-get update && apt-get install --no-install-recommends -y git tar ca-certificates python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
COPY trace.tgz /tmp/trace.tgz
RUN npm install -g /tmp/trace.tgz && rm /tmp/trace.tgz && oce --version
USER 1000:1000
WORKDIR /work
