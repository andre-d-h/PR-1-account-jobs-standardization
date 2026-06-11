# syntax=docker/dockerfile:1
# Cloud Run requires linux/amd64; set explicitly so local builds on Apple Silicon
# don't produce an arm64-only manifest that Cloud Run rejects.
FROM --platform=linux/amd64 denoland/deno:2.7.14

WORKDIR /app

COPY --chown=deno:deno _next/ ./_next/

USER deno

WORKDIR /app/_next/jobs/account-position-weight-daily

# Entry is src/main.ts (this job uses the clean src/ + typed env.ts layout).
RUN deno cache src/main.ts

ENTRYPOINT ["deno", "run", "--allow-net", "--allow-env", "--allow-read", "src/main.ts"]
