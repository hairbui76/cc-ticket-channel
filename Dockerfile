FROM oven/bun:1.4.5-slim
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --production --frozen-lockfile
COPY ts ./ts
COPY dashboard ./dashboard
USER 65532:65532
EXPOSE 8765
ENTRYPOINT ["bun", "/app/ts/broker.ts"]
