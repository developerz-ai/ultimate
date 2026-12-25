// One failure is one event, whichever layers it passed on its way out: a tool that a route called
// reports it, and so does the route. Neither may a rule against repeats hide a failure that happened
// again, so each case here has the one beside it that must still be counted.

import { afterEach, describe, expect, test } from 'bun:test';
import { ctxOf, runWithContext } from './context';
import {
  type ErrorSeverity,
  installErrorReporter,
  memoryErrorReporter,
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
    for (const id of ['req-1', 'req-2', 'req-1']) inRequest(id, () => say(shared, id));
    expect(events.map((event) => event.scope.operation)).toEqual(['req-1', 'req-2', 'req-1']);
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
});
