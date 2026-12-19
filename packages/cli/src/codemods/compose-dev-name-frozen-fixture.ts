// FROZEN at v32.0.0: `docker/docker-compose.dev.yml` as `x new shop` wrote it, with no `name:`.
// The compose-dev-name codemod's input; test support, never rendered from today's template.

export const FROZEN_DEV_COMPOSE_SHOP = `# Optional: x dev needs none of this. Use it when you want a real Postgres, NATS and S3 locally:
#
#   docker compose -f docker/docker-compose.dev.yml up -d
#   DATABASE_URL=postgres://postgres:shop@127.0.0.1:5432/shop NATS_URL=nats://127.0.0.1:4222 \\
#   S3_ENDPOINT=http://127.0.0.1:9000 S3_BUCKET=shop S3_FORCE_PATH_STYLE=1 \\
#   S3_ACCESS_KEY_ID=shop S3_SECRET_ACCESS_KEY=shop-dev x dev
#
# Every published port binds 127.0.0.1, not 0.0.0.0. This stack ships its credentials in the file,
# as a dev stack reasonably does — so the short form \`'5432:5432'\` would put an authenticated
# database and an open object store on every interface this machine has, including the café wifi.
# Docker publishes a port by writing DNAT rules, so a host firewall does not stop it. To reach this
# stack from another machine, put a tunnel in front of it (\`ssh -L\`) rather than widening the bind;
# production topology is docker-compose.prod.yml, and it is a different file for a reason.
services:
  db:
    image: postgres:18-alpine
    environment:
      POSTGRES_PASSWORD: shop
      POSTGRES_DB: shop
    ports: ['127.0.0.1:5432:5432']
    healthcheck:
      test: ['CMD-SHELL', 'pg_isready -U postgres']
      interval: 5s
  nats:
    image: nats:2-alpine
    command: ['-js']
    ports: ['127.0.0.1:4222:4222']
  # Versity S3 Gateway over a directory: a directory under /data is a bucket, so the volume mounted
  # at /data/shop IS the bucket — ready on the first \`up\`, no CreateBucket call. It checks
  # the region a request was signed for, and an app that sets no S3_REGION signs for \`auto\` — so
  # that is this gateway's region. A server for a laptop; production is any S3-compatible endpoint.
  s3:
    image: versity/versitygw:v1.11.0@sha256:8319a530d08d537426e2f855bae5280709795dc73a3f0c347973ef915d6343c5
    environment:
      VGW_BACKEND: posix
      VGW_BACKEND_ARG: /data
      VGW_PORT: ':9000'
      VGW_REGION: auto
      ROOT_ACCESS_KEY: shop
      ROOT_SECRET_KEY: shop-dev
    ports: ['127.0.0.1:9000:9000']
    volumes: ['s3bucket:/data/shop']

volumes:
  s3bucket:
`;
