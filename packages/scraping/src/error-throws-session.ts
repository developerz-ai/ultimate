// The failure modes of a SESSION a service is built on: an exit the driver cannot dial, a
// prompt answered over the event bus, a launcher missing a verb, a frame out of reach. Split from
// `error-throws.ts` (at its size ceiling); the codes stay declared in `errors.ts` — one registry.

import { ScrapeError } from './errors';
import { endpointLabel } from './url-secrets';

/**
 * A driver handed an exit it cannot dial. Scheme and host of both exits and nothing else: an exit
 * URL carries the proxy account in its userinfo, and this cause is written to the dead-letter row.
 */
export const egressUnsupported = (input: {
  readonly driver: string;
  readonly egress: string;
  readonly reason: string;
}): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_EGRESS_UNSUPPORTED',
    cause: `the ${input.driver} driver cannot give this session the exit ${endpointLabel(input.egress)}: ${input.reason}`,
    fix: 'remoteBrowser({ cdpUrl: resolver })   // so each run rents a browser on its own exit — or drop egress: from the scrape() definition and set the exit once on the driver: remoteBrowser({ proxy })',
    meta: { driver: input.driver, egress: endpointLabel(input.egress) },
  });

/**
 * The exit `egress` answered carries a credential, and that credential is in the job's own input —
 * so it rode the queue payload and sits in `x_jobs` in the clear (`redactInput` hides a key by
 * NAME for display; the column is untouched). Scheme and host only, like every exit this package
 * prints: the cause is written to the dead-letter row, beside the payload it is about.
 */
export const egressInPayload = (input: {
  readonly scrape: string;
  readonly egress: string;
}): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_EGRESS_IN_PAYLOAD',
    cause: `scrape "${input.scrape}" was given the exit ${endpointLabel(input.egress)} with a credential that is also in the run's input, so the credential is stored in the queue row in the clear`,
    fix: `{ egress: async ({ connectionId }) => (await repo.connectionById(connectionId))?.exit }   // on scrape("${input.scrape}"): enqueue the id of the row that holds the exit and resolve it in the worker — a .sealed() column keeps it encrypted at rest — then rotate the exposed credential`,
    meta: { scrape: input.scrape, egress: endpointLabel(input.egress) },
  });

/**
 * `eventPrompt()` waited its whole budget. The event name is in the cause because it is the one
 * fact the answering side needs and cannot guess: the run id and the prompt's index within it.
 */
export const promptTimedOut = (input: {
  readonly scrape: string;
  readonly label: string;
  readonly event: string;
  readonly waitedMs: number;
}): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_PROMPT_UNANSWERED',
    cause: `scrape "${input.scrape}" asked for "${input.label}" and no answer was published to ${input.event} within ${String(input.waitedMs)}ms`,
    fix: 'answerPrompt({ runId, index, answer })   // the run id and index the event name in the cause ends with, from a process on the same STORED event bus — eventBus: postgresEventBus({ executor }) in apps/<app>/runtime.ts — or raise eventPrompt({ timeout })',
    meta: {
      scrape: input.scrape,
      label: input.label,
      event: input.event,
      waitedMs: input.waitedMs,
    },
  });

/** Something was published to the prompt's event that `answerPrompt()` did not write. */
export const promptAnswerInvalid = (input: {
  readonly scrape: string;
  readonly label: string;
  readonly event: string;
}): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_PROMPT_UNANSWERED',
    cause: `scrape "${input.scrape}" asked for "${input.label}" and the event published to ${input.event} does not carry a sealed answer`,
    fix: 'answerPrompt({ runId, index, answer })   // publish the answer with it, never publishEvent() by hand — the answer is sealed for this one prompt, so a plain payload is refused rather than typed into the site',
    meta: { scrape: input.scrape, label: input.label, event: input.event },
  });

/** Lists every `localBrowser(` call site and every proxy switch in the app — where the edit goes. */
export const LAUNCH_ARGS_FIX =
  "grep -rnE --include='*.ts' -e 'localBrowser\\(' -e '--(no-)?proxy-' .";

/**
 * The caller's launch args set the exit themselves, or are not a list a launcher can take. The
 * switch NAME only, never its value: `--proxy-server=http://user:pass@…` is a credential a caller
 * may well have written, and this cause is written to the dead-letter row.
 */

export const launchArgsInvalid = (reason: string, route: boolean): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_LAUNCH_ARGS_INVALID',
    cause: `localBrowser({ options: { args } }) ${reason} — ${
      route
        ? 'delete the switch from args and pass the exit as localBrowser({ proxy }) or scrape({ egress })'
        : "pass args as a list of strings, e.g. options: { args: ['--no-sandbox'] }"
    }`,
    // One command, the same for both shapes: it lists every call site and every proxy switch.
    fix: LAUNCH_ARGS_FIX,
    meta: { reason },
  });

/**
 * `remoteBrowser({ options })` names the connection itself, or headers the upgrade cannot carry.
 * The same code as the launch args: both are the driver's `options` bag handing the browser
 * something this driver decides. Option and header NAMES only — a value may be a credential.
 */
export const connectOptionsInvalid = (reason: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_LAUNCH_ARGS_INVALID',
    cause: `remoteBrowser({ options }) ${reason} — the cdpUrl (or its resolver) is the one browser this driver attaches to, over its own socket; delete the option, and pass provider headers as options: { headers }`,
    fix: "grep -rnE --include='*.ts' -e 'remoteBrowser\\(' -e 'browserWSEndpoint|browserURL|transport|channel|headers' .",
    meta: { reason },
  });

/**
 * A name a WILDCARD admitted, resolved to an address inside the network. The address CLASS and
 * never the address: the cause reaches the dead-letter row, and the hostname is enough to act on.
 */
export const hostResolvesInward = (url: string, hostname: string, kind: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_HOST_BLOCKED',
    cause: `${url} is admitted by a wildcard in allowHosts, and ${hostname} resolves to ${
      kind === 'unresolvable' ? 'no address' : `a ${kind} address`
    } — a wildcard admits public addresses only`,
    fix: `allowHosts: [${JSON.stringify(hostname)}]   // the host named exactly on the scrape() definition, if it is meant to be reached inside your network`,
    meta: { url, host: hostname, addressClass: kind },
  });

/** An address `fetch` would open some other way than over the web: a bucket, a file, a socket. */
export const schemeRefused = (url: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_HOST_BLOCKED',
    cause: `the HTTP leg was sent to ${url}, by the run or by a redirect of the site, and it opens http: and https: addresses only`,
    fix: "grep -rn --include='*.ts' -e 'http.request(' .   # where the address comes from; a file or a bucket of your own is read with @ultimat3/storage, never through a scrape",
    meta: { url },
  });

/**
 * The launcher's page or browser is missing a method `ScrapeTarget` forwards to. Raised when the
 * session OPENS (`cdp-complete.ts`), before any verb — never on whichever run first reaches it.
 */
export const launcherIncomplete = (driver: string, missing: readonly string[]): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_LAUNCHER_INCOMPLETE',
    cause: `the ${driver} driver's launcher hands back a page or browser with no ${missing.join(', ')} — every page verb forwards to one of them`,
    fix: 'bun add puppeteer-core@latest   # then localBrowser({ launcher: puppeteer }) — a current puppeteer-core carries every one',
    meta: { driver, missing: missing.join(',') },
  });

/**
 * An accessibility read through a frame that site isolation put in its own renderer: the page's
 * protocol session holds no node of that document, so there is nothing to compute it from.
 */
export const frameOutOfProcess = (driver: string, frame: string): ScrapeError =>
  new ScrapeError({
    code: 'X_SCRAPE_FRAME_OUT_OF_PROCESS',
    cause: `${driver} frame ${frame} renders in another process (a cross-site iframe under site isolation), so the page session cannot read its accessibility tree`,
    fix: "localBrowser({ launcher, options: { args: ['--disable-site-isolation-trials'] } })   # keeps a cross-site frame in the page's process; or read it with page.query()",
    meta: { driver, frame },
  });
