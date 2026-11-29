// What the CLI owes the `/_x` dashboard: the three hooks no registry can answer, the two panels
// that describe this process, and a route per panel. The bug these pin is the one the mount
// replaced — a CLI that re-implemented four JSON endpoints of its own next to the real ones.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises'; // why: Bun has no mkdtemp and no recursive remove.
// why: Bun exposes no tmpdir(), so only node:os answers the platform temp root.
import { tmpdir } from 'node:os';
// why: Bun exposes no path-join primitive; Bun.file and import() take one already joined.
import { join } from 'node:path';
import { resetActions } from '@ultimat3/action';
import type { DevPanel, PanelPayload, TimelinePanelData } from '@ultimat3/admin/dev';
import { DEV_PANELS, panelPayload, staticDevSources } from '@ultimat3/admin/dev';
import { declareTags, invalidateTags, isolateDeclaredTags, tag } from '@ultimat3/cache';
import {
  ctxOf,
  NotImplementedError,
  runWithContext,
  SEMCONV,
  subscribe,
  withSpan,
} from '@ultimat3/core';
import type { MailMessage, MemoryMailDriver, SendResult, SentMail } from '@ultimat3/mail';
import { resetQueries } from '@ultimat3/query';
import { appManifest, writeAppManifest } from './app-manifest';
import type { DevDashboardInput, DevStatus } from './dev-dashboard';
import { devDashboardRoutes, devPanels, devSources } from './dev-dashboard';
import { createInvalidationLog } from './dev-dashboard-invalidations';
import { createStatementLedger } from './dev-n-plus-one';
import { createTraceRecorder } from './dev-traces';
import type { DevServices, ServiceBinding } from './runtime-bindings';
import type { RunningServices } from './runtime-services';

const timelinePanel: DevPanel =
  DEV_PANELS.find((panel) => panel.key === 'timeline') ??
  expect.unreachable('DEV_PANELS lists no timeline panel');

/**
 * The timeline panel's own data, off a payload that has lost its type.
 *
 * `PanelPayload.data` is `unknown` because `panelPayload(panel: DevPanel, …)` takes the NON-generic
 * `DevPanel` — so the timeline panel, which IS a `DevPanel<TimelinePanelData>`, has its `Data` erased
 * at the call. Recovered here against the panel's own exported type, so this cannot claim a shape
 * `@ultimat3/admin` does not publish. The real fix is a generic `panelPayload`, and it lives there.
 */
const timelineData = (payload: PanelPayload): TimelinePanelData => {
  if (!payload.ok) return expect.unreachable(`the timeline panel failed: ${payload.error.code}`);
  return payload.data as TimelinePanelData;
};

/** The nine panels `@ultimat3/admin` ships. Spelled out so a silent drop is a failure here. */
const FRAMEWORK_PANELS = [
  'routes',
  'timeline',
  'live',
  'jobs',
  'db',
  'mail',
  'cache',
  'policy',
  'manifest',
] as const;

const binding = (name: ServiceBinding['name'], url: string): ServiceBinding => ({
  name,
  mode: 'embedded',
  url,
  detail: 'fixture',
});

/** Captured before this file declares `dashboardfixture`; see the cache-log test below. */
const restoreTags = isolateDeclaredTags();
afterAll(restoreTags);

const SERVICES: DevServices = {
  db: binding('db', 'pglite:///tmp/pgdata'),
  events: binding('events', 'inproc://events'),
  storage: binding('storage', 'file:///tmp/storage'),
  stateDir: '/tmp/state',
  root: '/tmp',
};

const STATUS: DevStatus = {
  url: 'http://localhost:3000',
  services: SERVICES,
  roles: ['web', 'worker'],
  findings: [],
  reloads: 0,
};

interface FakeRuntime {
  readonly rows?: readonly Readonly<Record<string, unknown>>[];
  readonly outbox?: readonly SentMail[];
  /** Every statement the dashboard sent, so a test can prove it was not rewritten. */
  readonly seen?: string[];
  /** A credential-selected transport, which retains nothing and so has no outbox to project. */
  readonly transport?: 'smtp' | 'resend';
}

/**
 * A caught outbox with the fixture's own ids and timestamps. Not `memoryMailDriver()` fed through
 * `send()`: that mints a `mem_<nanoid>` and a `new Date()`, and the projection those two fields land
 * in is exactly what the case below asserts. Every member `MemoryMailDriver` declares is real,
 * because `isMemoryDriver` checks all of them — a look-alike carrying `name` and `outbox()` alone
 * makes `sent`, `lastTo()` and `clear()` a promise the object cannot keep, and the panel degrades
 * to its refusal instead of projecting anything.
 */
function caughtOutbox(fixture: readonly SentMail[]): MemoryMailDriver {
  const sent: SentMail[] = [...fixture];
  return {
    name: 'memory',
    sent,
    // The panel narrows on the driver and reads `outbox()`; nothing here delivers. Coded for
    // `panelFor`'s reason: a throw with no code and no fix is not an instruction.
    send: (): Promise<never> =>
      Promise.reject(
        new NotImplementedError({
          cause: 'sending through the caught-outbox fixture is not implemented in this build',
          fix: 'x dev   # boots the memory driver that does catch mail',
        }),
      ),
    // Fixtures are written newest-first, the order the real driver hands back.
    outbox: () => sent,
    lastTo: (address) => sent.find((entry) => entry.message.to.includes(address)),
    clear: () => {
      sent.length = 0;
    },
  };
}

/**
 * Only the two members the hooks touch; a PGlite boot proves nothing about the projection. The
 * database answers `fake.rows` to the one read and records every statement — the read-only
 * transaction around it included, which is what `readOnlySql` adds.
 */
const fakeRuntime = (fake: FakeRuntime = {}): RunningServices =>
  ({
    db: {
      query: (fragment: { text: string }): Promise<readonly unknown[]> => {
        fake.seen?.push(fragment.text);
        return Promise.resolve(fake.rows ?? []);
      },
      one: (): Promise<null> => Promise.resolve(null),
      execute: (fragment: { text: string }): Promise<number> => {
        fake.seen?.push(fragment.text);
        return Promise.resolve(0);
      },
    },
    // `name` is load-bearing, not decoration: `isMemoryDriver` narrows on it before the panel
    // reads an outbox, which is the whole reason a real transport degrades instead of throwing.
    mail:
      fake.transport === undefined
        ? caughtOutbox(fake.outbox ?? [])
        : {
            name: fake.transport,
            // `send` exists only to satisfy `MailDriver` — the panel narrows on `name` and never
            // calls it. Coded even so, for `panelFor`'s reason: a throw with no code and no fix is
            // not an instruction to whoever does reach it.
            send: (): Promise<never> =>
              Promise.reject(
                new NotImplementedError({
                  cause: `sending through the ${fake.transport} fixture transport is not implemented in this build`,
                  fix: 'x dev   # boots the transport the credential selects, which does send',
                }),
              ),
          },
    mailDetail: fake.transport === undefined ? 'caught in memory' : 'SMTP_URL',
  }) as unknown as RunningServices;

const inputFor = (
  fake: FakeRuntime = {},
  extra: { root?: string; status?: () => DevStatus } = {},
): DevDashboardInput => ({
  root: extra.root ?? '/tmp/nonexistent-app',
  runtime: fakeRuntime(fake),
  status: extra.status ?? ((): DevStatus => STATUS),
  // Explicit, so the mount guard reads the fixture's environment and not the test runner's.
  env: 'development',
});

const panelFor = (input: DevDashboardInput, key: string): DevPanel => {
  const panel = devPanels(input).find((candidate) => candidate.key === key);
  // Never a bare Error, tests included: a throw without a code and a fix is not an instruction.
  if (panel === undefined) {
    throw new NotImplementedError({
      cause: `a /_x panel named "${key}" is not implemented in this build`,
      fix: 'x dev --json   # `panels` lists every key devPanels() mounts',
    });
  }
  return panel;
};

const asRecord = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null ? (value as Readonly<Record<string, unknown>>) : {};

const message = (overrides: Partial<MailMessage> = {}): MailMessage => ({
  mailId: 'welcome',
  to: ['ada@x.test', 'grace@x.test'],
  subject: 'Welcome',
  html: '<p>hi</p>',
  text: 'hi',
  locale: 'de-DE',
  tz: 'Europe/Berlin',
  ...overrides,
});

const sendResult = (id: string): SendResult => ({
  id,
  driver: 'memory',
  accepted: ['ada@x.test'],
  queued: false,
  idempotencyKey: id,
});

const withTempApp = async (name: string, run: (root: string) => Promise<void>): Promise<void> => {
  const root = await mkdtemp(join(tmpdir(), 'x-dev-dashboard-'));
  try {
    await Bun.write(join(root, 'package.json'), JSON.stringify({ name, version: '2.0.0' }));
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe('unit · x dev mounts the dashboard', () => {
  test('all nine framework panels are mounted, plus the two only this process can answer', () => {
    const keys = devPanels(inputFor()).map((panel) => panel.key);
    expect(keys).toHaveLength(11);
    expect(keys).toEqual([...DEV_PANELS.map((panel) => panel.key), 'services', 'boundaries']);
    for (const key of FRAMEWORK_PANELS) expect(keys).toContain(key);
  });

  test('one route per panel plus the base path, each with its own meta.name', () => {
    const input = inputFor();
    const routes = devDashboardRoutes(input);
    const keys = devPanels(input).map((panel) => panel.key);

    expect(routes.map((route) => `${route.method} ${route.path}`)).toEqual([
      'GET /_x',
      ...keys.map((key) => `GET /_x/${key}`),
      // The one read that RUNS something is a POST (`dev-dashboard-routes.test.ts` says why).
      'POST /_x/db',
    ]);
    const names = routes.map((route) => route.meta.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain('dev._x');
    expect(names).toContain('dev._x.services');
    expect(routes.every((route) => route.meta.auth === 'public')).toBe(true);
  });

  test('the services panel reads status per request, so a reload shows up without a remount', async () => {
    let reloads = 0;
    const panel = panelFor(
      inputFor({}, { status: (): DevStatus => ({ ...STATUS, reloads }) }),
      'services',
    );
    // `staticDevSources()` is passed and must be ignored: these are process facts, not
    // introspection — a panel that consulted the sources here would answer for the wrong process.
    const before = asRecord(await panel.data(staticDevSources(), new URLSearchParams()));
    reloads = 3;
    const after = asRecord(await panel.data(staticDevSources(), new URLSearchParams()));

    expect(before['reloads']).toBe(0);
    expect(after['reloads']).toBe(3);
    expect(after['roles']).toEqual(['web', 'worker']);
    expect(after['stateDir']).toBe('/tmp/state');
  });

  test('runSql projects rows into columns and tuples, and times the round trip', async () => {
    const seen: string[] = [];
    const sources = devSources(
      inputFor({
        seen,
        rows: [
          { n: 1, label: 'one' },
          { n: 2, label: 'two' },
        ],
      }),
    );
    const result = await sources.runSql('select n, label from t');

    // The server's own refusal around it — `readOnlySql`, never the plain `db.query` that ran
    // whatever the parse guard let through — and the statement itself read through a cursor that
    // fetches at most the panel's row ceiling.
    // The read-only role's DDL may run first (admin's `readOnlySql` provisions it), so the
    // transaction and the role are asserted present, not first.
    expect(seen).toContain('BEGIN READ ONLY');
    expect(seen).toContain('SET LOCAL ROLE "ultimate_readonly"');
    expect(seen.some((text) => text.includes('select n, label from t'))).toBe(true);
    expect(seen.at(-1)).toBe('ROLLBACK');
    expect(result.columns).toEqual(['n', 'label']);
    expect(result.rows).toEqual([
      [1, 'one'],
      [2, 'two'],
    ]);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0);
  });

  test('an empty result names no columns rather than guessing a header', async () => {
    const result = await devSources(inputFor({ rows: [] })).runSql('select 1 where false');
    expect(result.columns).toEqual([]);
    expect(result.rows).toEqual([]);
  });

  test('the mail hook maps the caught outbox onto MailFacts', async () => {
    const at = new Date('2026-08-09T10:11:12.000Z');
    const outbox: readonly SentMail[] = [{ at, message: message(), result: sendResult('mem_abc') }];
    expect(await devSources(inputFor({ outbox })).mail()).toEqual([
      {
        id: 'mem_abc',
        to: 'ada@x.test, grace@x.test',
        subject: 'Welcome',
        locale: 'de-DE',
        html: '<p>hi</p>',
        text: 'hi',
        sentAt: '2026-08-09T10:11:12.000Z',
      },
    ]);
  });

  // An empty outbox would read as "nothing was mailed". The messages went to the provider, so
  // the only honest answer is that this process cannot see them.
  test('a credential-selected transport refuses the mail source instead of claiming an empty outbox', async () => {
    const caught = (await devSources(inputFor({ transport: 'smtp' }))
      .mail()
      .catch((error: unknown) => error)) as { code?: string; cause?: string };
    expect(caught.code).toBe('X_NOT_IMPLEMENTED');
    expect(caught.cause).toContain('mail');
  });

  test('a host that installed no exporter answers with the wiring line, not an empty timeline', async () => {
    const payload = await panelPayload(
      timelinePanel,
      devSources(inputFor()),
      new URLSearchParams(),
    );
    expect(payload.ok).toBe(false);
    const error = payload.ok ? undefined : payload.error;
    expect(error?.code).toBe('X_NOT_IMPLEMENTED');
    // The fix line names the exact hook to supply — an empty array would say "nothing happened".
    expect(error?.fix).toContain('traces');
  });

  test('the recorder x dev installs becomes the timeline source', async () => {
    const recorder = createTraceRecorder();
    const input: DevDashboardInput = { ...inputFor(), traces: recorder };
    const off = subscribe('span.end', (event) => recorder.exporter.export(event.payload));
    try {
      withSpan('GET /feed', (span) => {
        span.setAttributes({
          'ultimate.request_id': 'req_1',
          [SEMCONV.httpResponseStatusCode]: 200,
        });
      });
      const payload = await panelPayload(timelinePanel, devSources(input), new URLSearchParams());
      expect(payload.ok).toBe(true);
      expect(timelineData(payload).requests.map((entry) => entry.requestId)).toEqual(['req_1']);
    } finally {
      off();
    }
  });

  test('a host that installed no ledger refuses the verdicts rather than calling the page clean', async () => {
    const recorder = createTraceRecorder();
    const payload = await panelPayload(
      timelinePanel,
      devSources({ ...inputFor(), traces: recorder }),
      new URLSearchParams(),
    );

    expect(payload.ok).toBe(true);
    // `null`, not `[]`: "nobody counted" and "this request was clean" are different answers, and
    // the panel can only tell them apart because the unwired source rejects.
    expect(timelineData(payload).nPlusOne).toBeNull();
  });

  test("the ledger x dev installs becomes the timeline's verdicts, scoped to the request shown", async () => {
    const recorder = createTraceRecorder();
    const ledger = createStatementLedger({ threshold: 2 });
    const input: DevDashboardInput = { ...inputFor(), traces: recorder, statements: ledger };
    const off = subscribe('span.end', (event) => recorder.exporter.export(event.payload));
    try {
      runWithContext(ctxOf({ requestId: 'req_loop' }), () => {
        withSpan('GET /feed', (span) => {
          span.setAttributes({
            'ultimate.request_id': 'req_loop',
            [SEMCONV.httpResponseStatusCode]: 200,
          });
        });
        for (let sent = 0; sent < 6; sent += 1) {
          ledger.observer.onStatement({
            text: 'select "id" from "members" where "id" = $1',
            values: [],
            durationMs: 1,
            rows: 1,
            attribution: { entity: 'members', op: 'findById' },
          });
        }
      });

      const payload = await panelPayload(
        timelinePanel,
        devSources(input),
        new URLSearchParams([['requestId', 'req_loop']]),
      );
      expect(payload.ok).toBe(true);
      const loops = timelineData(payload).nPlusOne ?? [];
      expect(loops.map((loop) => loop.code)).toEqual(['X_N_PLUS_ONE_QUERY']);
      // The `fix:` is `@ultimat3/entity`'s, so the panel shows the line an author pastes.
      expect(loops[0]?.fix).toContain("db.members.andWhere('id', 'in', ids).inBatches(500)");
      expect(loops[0]?.count).toBe(6);
      expect(loops[0]?.subject).toBe('members.findById');
    } finally {
      off();
    }
  });

  test('the cache log is the bus event invalidateTags emitted, not a second record of it', async () => {
    // `declareTags` is additive and process-global, and leaving it set turned tag validation on for
    // every file that ran after this one; `restoreTags` in the afterAll below undoes it without
    // touching a neighbour's declarations.
    declareTags(['dashboardfixture']);
    const log = createInvalidationLog();
    const off = subscribe('cache.invalidate', (event) => log.record(event.payload));
    try {
      const report = await invalidateTags([tag('dashboardfixture', 'p_1')]);
      const after = await devSources({ ...inputFor(), invalidations: log }).invalidations();
      expect(after).toHaveLength(1);
      expect(after[0]?.tags).toEqual(report.tags);
      // No span is active at this call, so the source is the function's name — never the
      // `cache.invalidate` span the fan-out opens around itself.
      expect(after[0]?.source).toBe('invalidateTags');
      expect(Date.parse(after[0]?.at ?? '')).not.toBeNaN();
    } finally {
      off();
    }
  });

  test('a host that subscribed no cache log refuses, never an empty history', async () => {
    const refused = await devSources(inputFor())
      .invalidations()
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    expect((refused as { code?: string } | undefined)?.code).toBe('X_NOT_IMPLEMENTED');
  });

  test('the policy matrix comes from the app registries, so it is empty before the app loads', async () => {
    // Registries are process-global and this file registers nothing — but an earlier file on a
    // shared worker may have left its actions and queries registered, so the premise is stated.
    // The honest answer for an app with no gated primitive is no cells, an answer and no refusal.
    resetActions();
    resetQueries();
    expect(await devSources(inputFor()).policyMatrix()).toEqual([]);
  });

  test('a manifest that was never generated is all-added, with the committed side undefined', async () => {
    await withTempApp('never-generated', async (root) => {
      const fact = await devSources(inputFor({}, { root })).manifest();
      expect(fact.committed).toBeNull();
      expect(fact.diff.length).toBeGreaterThan(0);
      expect(fact.diff.every((entry) => entry.committed === undefined)).toBe(true);
      expect(fact.diff.map((entry) => entry.path)).toContain('app');
    });
  });

  test('a committed manifest that matches has no diff; one that differs names the key', async () => {
    await withTempApp('dash-fixture', async (root) => {
      const input = inputFor({}, { root });
      const emitted = (await appManifest(root)).manifest;

      await writeAppManifest(root, emitted);
      expect((await devSources(input).manifest()).diff).toEqual([]);

      await writeAppManifest(root, { ...emitted, app: { name: 'dash-fixture', version: '9.9.9' } });
      const drifted = await devSources(input).manifest();
      const app = drifted.diff.find((entry) => entry.path === 'app');
      expect(app?.emitted).toEqual({ name: 'dash-fixture', version: '2.0.0' });
      expect(app?.committed).toEqual({ name: 'dash-fixture', version: '9.9.9' });
    });
  });
});
