// Single responsibility: what the s3 disk answers a request with that the provider refused, or whose
// answer it cannot use: the disk misconfigured, the object absent, the read or the write failed,
// each coded and each with the command that shows the provider's own words.

import { isUltimateError, renderFixShellArg } from '@ultimat3/core';
import { isAbsentObject } from './driver-s3-absent';
import { regionMismatch } from './driver-s3-region';
import { isStorageError, objectNotFound, putFailed, readFailed } from './errors';

const DRIVER = 's3';

/** `diskName` is asked at the refusal: `registerAs` names the disk after its driver is built. */
export function s3Refusals(bucket: string, diskName: () => string) {
  /**
   * A refused request as the disk-misconfigured error, when the provider named its own repair (a
   * wrong region). Asked before any call's own verdict, so the fix an operator reads is the one
   * that works rather than one about a grant they already have.
   */
  const throwIfMisconfigured = (error: unknown): void => {
    const mismatch = regionMismatch(bucket, error);
    if (mismatch !== undefined) throw mismatch;
  };
  /**
   * A write the provider refused, coded: a denied `s3:PutObject`, a throttle, an expired
   * credential. The bare `S3Error` used to escape `put()` and `copy()` exactly as it once escaped
   * `list()` — no code, no fix, an anonymous 500.
   */
  const refusedWrite =
    (key: string) =>
    (error: unknown): never => {
      // A refusal this process already coded — a screened header, a missing credential — is its
      // own answer, never re-read as the provider refusing the write.
      if (isUltimateError(error)) throw error;
      throwIfMisconfigured(error);
      throw putFailed(
        DRIVER,
        key,
        error,
        `aws s3api get-bucket-policy --bucket ${renderFixShellArg(bucket, "'<bucket>'")}`,
      );
    };

  /**
   * A read the provider refused, coded — `refusedWrite`'s twin. A 404 is "not found" wherever it
   * arrives: an object deleted between `exists()` and the read is absent, not unreadable.
   */
  const refusedRead =
    (key: string) =>
    (error: unknown): never => {
      if (isStorageError(error)) throw error;
      if (isAbsentObject(error)) throw objectNotFound(diskName(), key);
      throwIfMisconfigured(error);
      throw readFailed(
        DRIVER,
        key,
        error,
        `aws s3api head-object --bucket ${renderFixShellArg(bucket, "'<bucket>'")} --key ${renderFixShellArg(key, "'<key>'")}`,
      );
    };

  /** A ranged GET answered with other bytes than it asked for, or with no word on which they are. */
  const unreadable = (key: string, why: string): never => {
    throw readFailed(
      DRIVER,
      key,
      why,
      `aws s3api get-object --bucket ${renderFixShellArg(bucket, "'<bucket>'")} --key ${renderFixShellArg(key, "'<key>'")} --range bytes=0-0 /dev/null   # what the provider answers a ranged GET`,
    );
  };

  return { throwIfMisconfigured, refusedWrite, refusedRead, unreadable };
}
