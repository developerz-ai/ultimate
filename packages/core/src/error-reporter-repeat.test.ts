// One failure is one event, whichever layers it passed on its way out: a tool that a route called
// reports it, and so does the route. Neither may a rule against repeats hide a failure that happened
// again, so each case here has the one beside it that must still be counted.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext } from './context';
import {
  type ErrorSeverity,
  inheritErrorReport,
  installErrorReporter,
  memoryErrorReporter,
  REQUESTS_REMEMBERED,
  reportError,
  resetErrorReporting,
} from './error-reporter';
import { InternalError } from './errors';

afterEach(() => {
  resetErrorReporting();
});

const install = () => {
  const reporter = memoryErrorReporter();
  installErrorReporter(reporter);
  return reporter;
};
const boom = () => new InternalError({ cause: 'boom', fix: 'x doctor --json' });
const inRequest = <T>(requestId: string, run: () => T): T =>
  runWithContext(ctxOf({ requestId }), run);
const say = (error: unknown, operation: string, severity?: ErrorSeverity): void =>
  reportError(error, { source: 'http', severity, scope: { operation } });

describe('reportError · one failure, reported by two layers', () => {
  test.each([false, true])(
    'a sanitized alias keeps original facts, alias first: %s',
    (aliasFirst) => {
      const { events } = install();
      const original = Object.freeze(boom());
      const alias = Object.freeze(new InternalError({ cause: 'safe', fix: 'safe' }));
      inheritErrorReport(alias, original);
      inRequest('req-1', () => {
        say(aliasFirst ? alias : original, 'mcp tools/call');
        say(aliasFirst ? original : alias, 'route');
      });
      expect(events).toHaveLength(1);
      expect(events[0]?.error).toBe(original);
      expect(events[0]?.cause).toBe(original.cause);
      expect(events[0]?.stack).toContain('error-reporter-repeat.test.ts');
      expect(events[0]?.stack).toBe(original.stack);
    },
  );

  test('aliases distinguish identical originals and requests, but not warning escalation', () => {
    const { events } = install();
    const originals = [boom(), boom()];
    const aliases = originals.map((original) => {
      const alias = {};
      inheritErrorReport(alias, original);
      return alias;
    });
    for (const id of ['req-1', 'req-2'])
      inRequest(id, () => {
        for (const alias of aliases) {
          say(alias, 'warning', 'warning');
          say(alias, 'error');
          say(alias, 'repeat');
        }
      });
    expect(events.map((event) => event.severity)).toEqual([
      'warning',
      'error',
      'warning',
      'error',
      'warning',
      'error',
      'warning',
      'error',
    ]);
  });

  test('linking does not count a report, and a reporter failure can retry through an alias', () => {
    const original = boom();
    const alias = {};
    inheritErrorReport(alias, original);
    let attempts = 0;
    const delivered: unknown[] = [];
    installErrorReporter({
      report(event) {
        attempts += 1;
        if (attempts === 1) throw boom();
        delivered.push(event.error);
      },
    });
    inRequest('req-1', () => {
      say(original, 'tool');
      say(alias, 'route');
      say(alias, 'repeat');
    });
    expect(attempts).toBe(2);
    expect(delivered).toEqual([original]);
  });

  test('cycles and self links keep a canonical original, and reset drops provenance', () => {
    const { events } = install();
    const original = boom();
    const alias = new InternalError({ cause: 'safe', fix: 'safe' });
    const outer = {};
    inheritErrorReport(alias, original);
    inheritErrorReport(outer, alias);
    inheritErrorReport(original, outer);
    inheritErrorReport(alias, alias);
    inRequest('req-1', () => {
      for (const error of [outer, alias, original]) say(error, 'a');
    });
    expect(events.map((event) => event.error)).toEqual([original]);
    resetErrorReporting();
    const next = install();
    inRequest('req-1', () => say(alias, 'a'));
    expect(next.events[0]?.error).toBe(alias);
    expect(next.events[0]?.cause).toBe('safe');
  });

  test('is one event, and the first layer is the one it names', () => {
    const { events } = install();
    inRequest('req-1', () => {
      const error = boom();
      say(error, 'mcp tools/call');
      say(error, 'POST /v1/notes');
    });
    expect(events.map((event) => event.scope.operation)).toEqual(['mcp tools/call']);
  });

  test('is one event through a context opened inside the request', () => {
    const { events } = install();
    inRequest('req-1', () => {
      const error = boom();
      inRequest('req-1', () => say(error, 'inner'));
      say(error, 'outer');
    });
    expect(events).toHaveLength(1);
  });

  test('is two when another request throws the same object: that one failed as well', () => {
    const { events } = install();
    const shared = boom();
    for (const id of ['req-1', 'req-2']) inRequest(id, () => say(shared, id));
    expect(events.map((event) => event.scope.operation)).toEqual(['req-1', 'req-2']);
  });

  test('is two when two objects say the same', () => {
    const { events } = install();
    inRequest('req-1', () => {
      say(boom(), 'first');
      say(boom(), 'second');
    });
    expect(events).toHaveLength(2);
  });

  test('a thrown value that is no object is always an event', () => {
    const { events } = install();
    inRequest('req-1', () => {
      for (const thrown of ['boom', 'boom', undefined, undefined, null, null]) say(thrown, 'a');
    });
    expect(events).toHaveLength(6);
  });

  test('with no request around it every report is an event', () => {
    const { events } = install();
    const error = boom();
    say(error, 'boot');
    say(error, 'boot');
    expect(events).toHaveLength(2);
  });

  test('a warning hides no failure after it, and a failure hides the warning', () => {
    const { events } = install();
    inRequest('req-1', () => {
      const error = boom();
      for (const severity of ['warning', 'warning', 'error', 'warning', 'fatal'] as const) {
        say(error, 'job', severity);
      }
    });
    expect(events.map((event) => event.severity)).toEqual(['warning', 'error']);
  });

  test('a frozen error is counted once as well', () => {
    const { events } = install();
    inRequest('req-1', () => {
      const error = Object.freeze(boom());
      say(error, 'inner');
      say(error, 'outer');
    });
    expect(events).toHaveLength(1);
  });

  test('two requests that share the object and overlap are one event each', () => {
    const { events } = install();
    const shared = boom();
    for (const layer of ['inner', 'outer']) {
      for (const id of ['req-1', 'req-2']) inRequest(id, () => say(shared, `${id} ${layer}`));
    }
    expect(events.map((event) => event.scope.operation)).toEqual(['req-1 inner', 'req-2 inner']);
  });

  test('an object thrown for good is remembered for the latest requests only', () => {
    const { events } = install();
    const shared = boom();
    const ids = Array.from({ length: REQUESTS_REMEMBERED + 1 }, (_, n) => `req-${n}`);
    for (const id of ids) inRequest(id, () => say(shared, id));
    for (const id of ['req-1', 'req-0']) inRequest(id, () => say(shared, `${id} again`));
    const again = events.slice(ids.length).map((event) => event.scope.operation);
    expect(again).toEqual(['req-0 again']);
  });

  test('a report the reporter threw on is left to the next layer', () => {
    const delivered: (string | undefined)[] = [];
    let down = true;
    installErrorReporter({
      report: (event) => {
        if (down) throw boom();
        delivered.push(event.scope.operation);
      },
    });
    inRequest('req-1', () => {
      const error = boom();
      say(error, 'inner');
      down = false;
      say(error, 'outer');
    });
    expect(delivered).toEqual(['outer']);
  });

  test('a reset forgets what was reported', () => {
    const error = boom();
    const once = () => {
      const { events } = install();
      inRequest('req-1', () => say(error, 'a'));
      return events.length;
    };
    expect(once()).toBe(1);
    resetErrorReporting();
    expect(once()).toBe(1);
  });
});
