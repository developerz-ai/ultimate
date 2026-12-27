// The one source of a scaffolded app's Dependabot-maintained image pins: ./pinned/docker-compose.yml.

import pinned from './pinned/docker-compose.yml' with { type: 'yaml' };

const { services } = pinned as {
  services: Record<'postgres' | 'redis' | 'nats' | 's3', { image: string }>;
};

/** The database every scaffolded compose file runs: production, dev and test. */
export const POSTGRES_IMAGE = services.postgres.image;

/** The test stack's Redis. */
export const REDIS_IMAGE = services.redis.image;

/** The dev and test stacks' NATS. */
export const NATS_IMAGE = services.nats.image;

/** The S3 gateway every scaffolded compose file runs. */
export const S3_GATEWAY_IMAGE = services.s3.image;
