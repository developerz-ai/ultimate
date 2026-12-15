// Fixture-only tests for the busy-box setup inputs: the shift is chosen against the published ports,
// never by binding them, and the generated pair keeps the same offsets in URLs and compose bindings.

import { describe, expect, test } from 'bun:test';
// why: temporary fixtures isolate generated files from the checkout.
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
// why: the operating system supplies a temporary root.
import { tmpdir } from 'node:os';
// why: fixture paths are platform-dependent.
import { join } from 'node:path';
import { gateServicesFindings } from '../verify';
import {
  freePortOffset,
  GATE_SERVICES_ENV,
  GATE_SERVICES_OVERRIDE,
  gateServicesCommands,
  gateServicesFiles,
  loopbackListeners,
  prepareGateServices,
  publishedPorts,
  readGateServices,
} from './gate-services-env';

// A small compose fixture with two held ports. Both are published, so a zero offset fails and a
// mechanism that ignored the occupied set would hand the gate the other run's ports.
const COMPOSE = [
  'services:',
  '  postgres:',
  "    ports: ['127.0.0.1:5432:5432']",
  '  nats:',
  "    ports: ['127.0.0.1:4222:4222']",
  '  minio:',
  "    ports: ['127.0.0.1:9000:9000']",
  '',
].join('\n');

const ENV = [
  'TEST_DATABASE_URL=postgres://u:p@127.0.0.1:5432/postgres?sslmode=require',
  'TEST_NATS_URL=nats://user:pass@127.0.0.1:4222',
  'TEST_MINIO_URL=http://user:pass@127.0.0.1:9000',
  '',
].join('\n');

describe('unit · gate-services-env', () => {
  test('reads IPv4 and IPv6 listeners and ignores established connections', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gate-listeners-'));
    try {
      const file = join(root, 'tcp');
      await Bun.write(
        file,
        [
          'header',
          '  0: 0100007F:1538 00000000:0000 0A 00000000:00000000',
          '  1: 00000000000000000000000001000000:5F90 00000000000000000000000000000000:0000 0A 00000000:00000000',
          '  2: 00000000000000000000000001000000:5F91 00000000000000000000000000000000:0000 01 00000000:00000000',
        ].join('\n'),
      );
      expect(await loopbackListeners([file])).toEqual(new Set([5432, 24464]));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('idle setup removes the previously generated pair', async () => {
    const root = await mkdtemp(join(tmpdir(), 'gate-cleanup-'));
    try {
      await mkdir(join(root, 'docker'));
      await Bun.write(join(root, 'docker/docker-compose.test.yml'), COMPOSE);
      await Bun.write(join(root, 'docker/test-services.env'), ENV);
      await prepareGateServices(root, new Set());
      expect(await Bun.file(join(root, GATE_SERVICES_ENV)).exists()).toBe(false);
      expect(await Bun.file(join(root, GATE_SERVICES_OVERRIDE)).exists()).toBe(false);
      const prepared = await prepareGateServices(root, new Set([5432]));
      if (prepared.files === undefined) expect.unreachable('busy setup must generate files');
      expect(await readGateServices(root)).toEqual({
        env: prepared.files.env,
        override: prepared.files.override,
      });
      expect(await Bun.file(join(root, GATE_SERVICES_ENV)).exists()).toBe(true);
      await prepareGateServices(root, new Set());
      expect(await Bun.file(join(root, GATE_SERVICES_ENV)).exists()).toBe(false);
      expect(await Bun.file(join(root, GATE_SERVICES_OVERRIDE)).exists()).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test('project names distinguish paths with the same basename and cannot inject shell syntax', () => {
    const first = gateServicesCommands('/one/unsafe; touch /tmp/pwn')[0];
    const second = gateServicesCommands('/two/unsafe; touch /tmp/pwn')[0];
    expect(first).not.toBe(second);
    expect(first).not.toContain('; touch');
  });
  test('published host ports come from the flow-style bindings, de-duplicated', () => {
    expect(
      publishedPorts(
        [
          '  postgres:',
          "    ports: ['127.0.0.1:5432:5432', '127.0.0.2:5432:5432']",
          '  nats:',
          "    ports: ['127.0.0.1:4222:4222']",
        ].join('\n'),
      ),
    ).toEqual([4222, 5432]);
  });

  test('held fixed ports force a nonzero offset; an idle box keeps zero', () => {
    const ports = publishedPorts(COMPOSE);
    expect(freePortOffset(ports, new Set([5432, 4222]))).toBe(20_000);
    expect(freePortOffset(ports, new Set())).toBe(0);
  });

  test('an offset is skipped while any shifted port is held', () => {
    const ports = publishedPorts(COMPOSE);
    const occupied = new Set([5432, 25432, 24222]);
    expect(freePortOffset(ports, occupied)).toBe(20_001);
  });

  test('shifted URLs keep credentials and query strings', () => {
    const files = gateServicesFiles(COMPOSE, ENV, 20_000);
    expect(files.env.split('\n')).toEqual([
      'TEST_DATABASE_URL=postgres://u:p@127.0.0.1:25432/postgres?sslmode=require',
      'TEST_NATS_URL=nats://user:pass@127.0.0.1:24222',
      'TEST_MINIO_URL=http://user:pass@127.0.0.1:29000',
      '',
    ]);
  });

  test('every chosen shifted port is free and the pair passes the gate validator', () => {
    const ports = publishedPorts(COMPOSE);
    const occupied = new Set([5432, 4222]);
    const offset = freePortOffset(ports, occupied);
    expect(offset).toBeDefined();
    if (offset === undefined) return;
    const files = gateServicesFiles(COMPOSE, ENV, offset);
    for (const port of ports) expect(occupied.has(port + offset)).toBe(false);
    expect(files.override).toContain('ports: !override');
    expect(files.override).toContain(`127.0.0.1:${String(5432 + offset)}:5432`);
    expect(gateServicesFindings(files.env, files.override, occupied)).toEqual([]);
  });

  test('the two generated paths are the ones the validator reads', () => {
    expect(GATE_SERVICES_ENV).toBe('docker/gate-services.env');
    expect(GATE_SERVICES_OVERRIDE).toBe('docker/.local-gate.override.yml');
  });
});
