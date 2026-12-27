// `x dev` — the app, booted (`dev-boot.ts`), reported and held. Every role in one Bun process,
// embedded Postgres/events/storage started for real, and `@ultimat3/admin`'s `/_x` dashboard
// mounted alongside the app — mounted, never re-implemented — so an agent can introspect it.
// No Docker, no env setup: an unset variable means the embedded default.

// why: Bun ships no path API; `join` builds the host-separator paths under the app root.
import { join } from 'node:path';
import { logger, METRICS_PATH, renderThrowable } from '@ultimat3/core';
import { MANIFEST_FILENAME } from '@ultimat3/manifest';
import { misplacedRouteFindings } from './app-boundaries-route-files';
import { requireAppRoot } from './app-root';
import { runnableHere } from './cli-runner';
import { devSpec } from './cmd-dev-spec';
import type { CliCommand, CommandContext } from './command';
import { type DevServer, startDev } from './dev-boot';
import { startDevChildWatch, supervisorPid } from './dev-child-watch';
import { lostDataDir } from './dev-data-dir-lock';
import { dashboardUrl, devHostFor } from './dev-host';
import { clearLock, preflight, writeLock } from './dev-lock';
import { handOver, holdsLock } from './dev-lock-file';
import { teeDevLog } from './dev-log';
import { strangerFinding, strangersLoopback } from './dev-loopback';
import { devPortFor } from './dev-port';
import { DEV_PORT_TAKEN_EXIT_CODE, endedByAnotherPort, PORT_PICKED } from './dev-port-taken';
import { refreshesTabs, refreshOutcomeText } from './dev-refresh';
import { childRestart, DEV_CHILD_ENV, sayStateDir } from './dev-supervisor';
import { certificateNames } from './dev-tls';
import { devCertificate } from './dev-tls-cache';
import { holdWhileBooting } from './hold';
import { msg } from './messages';
import type { CommandResult, Finding } from './output';
import { renderFinding } from './output';
import { flagString } from './parse';
import { selectRoles } from './role-start';
import { describeServices, reportedUrls, resolveServices } from './runtime-bindings';
import { liveFeedLabel } from './runtime-live-feed';
import { cdnLabel, describeCdn, describeMail, mailLabel } from './runtime-services';
import { writeErrorLine, writeLine } from './write-line';

// The boot moved to `dev-boot.ts`; its names stay importable from here, where every caller and the
// package barrel already reach them.
export type { DevServer, StartDevOptions } from './dev-boot';
export { startDev } from './dev-boot';

/** A finding printed outside `dispatch`, whose printer is what spells `x` as its reader runs it. */
const printed = (finding: Finding): string =>
  renderFinding({ ...finding, fix: runnableHere(finding.fix) });

/** The lock's stamp: how fresh a claim is, never which process holds it. */
const now = (): string => new Date().toISOString();

/**
 * Each route file no scan reads, printed once: at boot, and on the save that wrote it. On fd 2 and
 * beside the verdict, because it is a warning on `main`: the app that has one still boots green.
 */
function misplacedWarner(root: string): () => Promise<void> {
  const told = new Set<string>();
  return async () => {
    try {
      for (const finding of await misplacedRouteFindings(root)) {
        if (told.has(finding.cause)) continue;
        told.add(finding.cause);
        writeErrorLine(printed(finding));
      }
    } catch (error) {
      // A file deleted between the listing and the read. The next save looks again.
      logger.warn('x dev could not look for misplaced route files', {
        cause: renderThrowable(error),
      });
    }
  };
}

export const devCommand: CliCommand = {
  spec: devSpec,
  async run(ctx: CommandContext): Promise<CommandResult> {
    const root = requireAppRoot('dev', ctx.cwd).dir;
    // Validated, not `parseInt`'d: `x dev --port abc` handed `NaN` to `Bun.serve`, which binds an
    // arbitrary port — a dev server reachable at an address nothing printed.
    const port = devPortFor(ctx.args, ctx.env);
    const hostname = devHostFor(ctx.args);
    const roles = selectRoles(flagString(ctx.args, 'role'));
    // BEFORE anything boots. Both failures this catches were reachable and both reported the wrong
    // thing: a taken port surfaced as X_CLI_UNEXPECTED wrapping "Is port 3000 in use?" with a `fix:`
    // naming `x doctor`, and a second `x dev` on one checkout died later on X_DB_UNAVAILABLE whose
    // `fix:` named `x dev`. Neither is discoverable from the message; both are trivial once the
    // preflight has the state directory and the port in front of it.
    const services = resolveServices(root, ctx.env);
    // `--port 0`, picked by the supervisor: a port another process took first is its to pick again.
    // Nothing is printed for a port nobody chose, so `--json` still answers with one document.
    const picked = ctx.env[DEV_CHILD_ENV] === PORT_PICKED;
    const pickAgain = (error: unknown): never => {
      if (picked && endedByAnotherPort(error)) process.exit(DEV_PORT_TAKEN_EXIT_CODE);
      throw error;
    };
    sayStateDir(ctx.env, services.stateDir);
    const { clearedStale, lock, release } = await preflight({
      stateDir: services.stateDir,
      supervisor: supervisorPid(ctx.env),
      port,
      // The address the web role will actually bind, never a wider one: probing `0.0.0.0` would
      // refuse a boot that a neighbour on one LAN interface does not actually block.
      hostname,
      embeddedDb: services.db.mode === 'embedded',
      picked,
    }).catch(pickAgain);
    const strangers = strangersLoopback(port, hostname);
    // Another program's page at half of `localhost`, on a port nobody chose: moved, not warned about.
    if (picked && strangers !== undefined) {
      release('supervisor');
      process.exit(DEV_PORT_TAKEN_EXIT_CODE);
    }
    // The directory is CLAIMED from here down, so a boot that throws has to give it back — the
    // `releaseBoot` shape, with one acquisition. Without it the first failed `x dev` in a shell
    // refuses every later one with a pid that is no longer running.
    // Before the boot, so its own lines are in it: `logs.tail` reads this file, and a dev server
    // that never wrote it answered every agent with X_NOT_IMPLEMENTED.
    const untee = teeDevLog(services.stateDir);
    // Generated before the boot, inside the claim: the pair is cached in the state directory.
    const tls =
      ctx.args.flags.get('tls') === true
        ? await devCertificate({
            stateDir: services.stateDir,
            names: certificateNames(hostname),
            now: new Date(),
          }).catch((error: unknown) => {
            release();
            untee();
            throw error;
          })
        : undefined;
    const restart = childRestart(root, ctx.env, (at, env, gone) =>
      startDevChildWatch(at, env, gone, lostDataDir),
    );
    const warnMisplaced = misplacedWarner(root);
    /** The lock, dated now. Not where `.x` was deleted meanwhile: what is there may be another's. */
    const stamp = async (claimed: typeof lock): Promise<void> => {
      if (holdsLock(services.stateDir)) {
        await writeLock(services.stateDir, { ...claimed, startedAt: now() });
      }
    };
    /**
     * The database closed, then the lock: a lock that went first let another command find no holder
     * and open the directory this process still had. Stamped again before the close, because the
     * port is shut by now: `askDev` waits for a claim this fresh, as it waits for a boot, where an
     * `x db migrate` that met the close under the old stamp would be refused. Given up whatever
     * `stop()` did, or the next boot would refuse for a process that is gone — to the supervisor
     * when it starts another child, so `x stop` and `x db migrate` find an `x dev` in between.
     */
    const giveBack = async (server: DevServer): Promise<void> => {
      const claimed = { ...lock, url: server.url };
      try {
        await stamp(claimed).catch((error: unknown) => {
          logger.warn('x dev could not stamp its lock again', { cause: renderThrowable(error) });
        });
        await server.stop();
      } finally {
        if (restart.restarting()) handOver(services.stateDir, claimed);
        else clearLock(services.stateDir);
        untee();
      }
    };
    const boot = async (): Promise<{ readonly server: DevServer; stop(): Promise<void> }> => {
      const server = await startDev({
        root,
        port,
        hostname,
        ...(tls === undefined ? {} : { tls: { cert: tls.cert, key: tls.key } }),
        roles,
        env: ctx.env,
        refreshTabs: refreshesTabs(ctx.env),
        onReload: (file, durationMs, tabs) => {
          if (!ctx.args.json) {
            writeLine(msg('cli.dev.hmr', { file, ms: durationMs }) + refreshOutcomeText(tabs));
          }
          void warnMisplaced();
        },
        // Fd 2 under `--json` too: fd 1 is that reader's one document, already written.
        onFailed: (finding) => writeErrorLine(printed(finding)),
        // Supervised, a save this process cannot serve is a drain and an exit for a fresh child.
        ...restart.options,
      }).catch((error: unknown) => {
        const again = picked && endedByAnotherPort(error);
        if (again) logger.info('x dev found its port taken and starts on another', { port });
        // Asked, never `isDraining()`: a boot that fails past the web role's bind drains by itself.
        if (restart.stopped()) release('nobody');
        else release(again || restart.restarting() ? 'supervisor' : undefined);
        untee();
        throw error;
      });
      return { server, stop: () => giveBack(server) };
    };
    // Booted under the drain's handlers, or an `x stop` that met the boot was heard by nobody and
    // gave up after 35 s. `--once` holds nothing: it reports and exits.
    const once = ctx.args.flags.get('once') === true;
    const { app, hold } = once
      ? { app: await boot(), hold: undefined }
      : await holdWhileBooting('dev', boot, { exit: restart.exit }).catch(pickAgain);
    const { server } = app;
    // A restart retires this worker before it drains, so a save never cancels a running job.
    restart.adopt(server.running.worker);
    await warnMisplaced();
    if (strangers !== undefined) writeErrorLine(printed(await strangerFinding(strangers, port)));
    // A specific non-loopback bind has no loopback listener, and `/_x` answers loopback only.
    const introspect = dashboardUrl(server.url);
    const result: CommandResult = {
      ok: server.findings.length === 0,
      command: 'dev',
      summary: msg('cli.dev.ready', {
        url: server.url,
        panels: server.panels.length,
        // Rendered text, so the mail and CDN halves come from the catalog; `data` below carries the
        // status values a script parses, which is why the two are different calls and not one.
        services: `${describeServices(server.services)} ${mailLabel(server.runtime)} ${cdnLabel(server.runtime)} ${liveFeedLabel(server.running.liveFeed)}`,
      }),
      findings: server.findings,
      // Every fact `lines` prints is a fact `--json` carries, `manifest` included — or the two
      // renderers have drifted and only one of them can be scripted against.
      data: {
        url: server.url,
        host: hostname,
        // Where the generated certificate is, to trust it (`curl --cacert`, the OS keychain).
        tls: tls === undefined ? null : { certPath: tls.certPath },
        roles: [...server.roles],
        sync: server.running.syncUrl,
        // The scrape target, on its own port for every role: what an operator points a Prometheus
        // at, and the one url here that must NOT be behind the ingress the app's own url is.
        metrics: `${server.running.metricsUrl}${METRICS_PATH}`,
        stateDir: server.services.stateDir,
        // Redacted, for the reason the mail and cdn lines below already give and this line did
        // not: `DATABASE_URL`, `NATS_URL` and `S3_ENDPOINT` all carry a password, and this object
        // is printed, logged and scraped. `reportedUrls` is the one projection that may be shown.
        ...reportedUrls(server.services),
        // The selecting env key, never the credential behind it: `SMTP_URL` carries a password
        // and this line is printed, logged and scraped.
        mail: describeMail(server.runtime),
        cdn: describeCdn(server.runtime),
        // The slot this process holds, or null when the replicator was not selected. Two of these
        // on one database is the one topology mistake that cannot be seen from the outside, so the
        // slot is a scriptable fact rather than a line in a log.
        replicationSlot: server.running.replicator?.slot ?? null,
        // Which change feed the sync node has: `in-process` under the embedded database, where
        // this process's own writes reach subscribers; `replication` with a real one; `none`
        // when no sync role runs here. The label on the ready line is this same fact.
        liveFeed: server.running.liveFeed,
        buildId: server.buildId,
        manifest: join(root, MANIFEST_FILENAME),
        introspect,
        panels: [...server.panels],
        mcp: server.mcp,
        mcpPaths: [...server.mcpPaths],
      },
      lines: [
        // A hard kill leaves the lock behind; clearing it is normal and worth one line, never a
        // finding. First, because it happened before anything else this run reports.
        ...(clearedStale ? [msg('cli.dev.staleLock')] : []),
        msg('cli.dev.roles', { roles: server.roles.join(', ') }),
        msg('cli.dev.panels', { panels: server.panels.join(', ') }),
        msg('cli.dev.manifest', { path: join(root, MANIFEST_FILENAME) }),
        ...(tls === undefined ? [] : [msg('cli.dev.tls', { path: tls.certPath })]),
        introspect === null
          ? msg('cli.dev.introspectUnreachable', { url: server.url })
          : msg('cli.dev.introspect', { url: introspect }),
        // Only when something was mounted: the unmounted case has already said why, once, as a
        // warning with a fix, and a summary line reading `mcp none` would be a second copy of it.
        // One line per endpoint, so an app serving customers, staff and affiliates sees all three.
        ...server.mcpPaths.map((path) => msg('cli.dev.mcp', { path })),
      ],
    };
    await stamp({ ...lock, url: server.url });
    if (hold === undefined) {
      await app.stop();
      return result;
    }
    // Long-running: `dispatch` awaits this instead of exiting, so the watcher keeps reloading and
    // `/_x` stays reachable. Ctrl-C drains the web role through core's phases first and releases
    // the embedded Postgres, the worker and the watcher after — a hard kill leaves the PGlite
    // directory locked by a process that no longer exists.
    return { ...result, hold };
  },
};
