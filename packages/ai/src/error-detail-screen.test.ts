// What a provider's failure may put in an error: never the credential the request carried, and never
// more than the start of the text — on every road a failure arrives by. A non-2xx, an `error` inside
// a 200, an `error` frame, a frame or a body that is no JSON; both wires, streamed and not.

import { describe, expect, test } from 'bun:test';
import { AiTransportError } from './errors';
import { FIXTURE_MODEL, FIXTURE_OPENAI_IDS, useFixtureModels } from './model-fixture';
import { openAiProvider } from './openai-provider';
import { anthropicProvider, type Provider } from './provider';

// All one identifier, so a JSON parser that quotes the token it stopped at quotes all of it.
const KEY = `skFAKE${'k'.repeat(40)}`;
const LIMIT = 300;
const ECHO = `bad header, got ${KEY} ${'x'.repeat(5000)}`;
/** The key across the cut: cut first and scrubbed after, its first half is still a credential. */
const ACROSS = `${'x'.repeat(LIMIT - 20)}${KEY}`;

useFixtureModels();

const OPENAI_MODEL = FIXTURE_OPENAI_IDS[0];

const request = (provider: Provider) => ({
  model: provider.name === 'openai' ? OPENAI_MODEL : FIXTURE_MODEL,
  messages: [{ role: 'user' as const, content: 'hi' }],
  maxTokens: 10,
});

const answering = (status: number, type: string, body: string) => async (): Promise<Response> =>
  new Response(body, { status, headers: { 'content-type': type } });

const WIRES: Readonly<Record<string, (fetch: () => Promise<Response>) => Provider>> = {
  anthropic: (fetch) => anthropicProvider({ models: [FIXTURE_MODEL], apiKey: KEY, fetch }),
  openai: (fetch) =>
    openAiProvider({
      models: [OPENAI_MODEL],
      apiKey: KEY,
      baseUrl: 'https://llm.example/v1',
      fetch,
    }),
};

const json = (body: unknown, status = 200) =>
  answering(status, 'application/json', JSON.stringify(body));
const frames = (text: string) => answering(200, 'text/event-stream', text);
const frame = (body: unknown): string => `event: error\ndata: ${JSON.stringify(body)}\n\n`;

const generated = async (provider: Provider): Promise<void> => {
  await provider.generate(request(provider));
};
const streamed = async (provider: Provider): Promise<void> => {
  for await (const _chunk of provider.stream(request(provider))) {
    // Drained: only the failure matters.
  }
};

type Road = readonly [name: string, fetch: () => Promise<Response>, call: typeof generated];

const ROADS: readonly Road[] = [
  ['a 400', json({ error: { message: ECHO } }, 400), generated],
  ['a 400, the key across the cut', json({ error: { message: ACROSS } }, 400), generated],
  ['a 502 page, the key across the cut', answering(502, 'text/html', ACROSS), generated],
  ['an error object in a 200', json({ error: { message: ECHO, code: 400 } }), generated],
  ['an error object, the key across the cut', json({ error: { message: ACROSS } }), generated],
  ['an error string in a 200', json({ error: ECHO }), generated],
  ['an error with a type and no message', json({ error: { type: ECHO } }), generated],
  ['a 200 that is no JSON', answering(200, 'application/json', KEY), generated],
  ['an error frame', frames(frame({ type: 'error', error: { message: ECHO } })), streamed],
  ['an error frame, a string', frames(frame({ type: 'error', error: ECHO })), streamed],
  ['a frame that is no JSON', frames(`data: ${KEY}\n\n`), streamed],
  ['a frame named by the echo', frames(`event: ${ECHO}\ndata: [1]\n\n`), streamed],
];

/** The text and everything hung off it: a log line, a span and a problem document read all three. */
const said = (error: AiTransportError): string =>
  `${error.message}\n${String(error.cause)}\n${error.fix}\n${JSON.stringify(error.meta ?? null)}`;

for (const [wire, provider] of Object.entries(WIRES)) {
  describe(`unit · what a failure may say · ${wire}`, () => {
    for (const [name, fetch, call] of ROADS) {
      test(`${name}: no credential, and only the start`, async () => {
        const error = await call(provider(fetch)).then(
          () => undefined,
          (thrown: unknown) => thrown,
        );
        if (!(error instanceof AiTransportError)) {
          return expect.unreachable(`not a transport failure: ${String(error)}`);
        }
        // Eight characters: half a key is a leak too.
        expect(said(error)).not.toContain(KEY.slice(0, 8));
        expect(String(error.cause).length).toBeLessThan(LIMIT + 100);
      });
    }

    test('the choice an error sits on, and the words that are the evidence, are kept', async () => {
      const message = `quota spent for ${KEY}`;
      const body =
        wire === 'openai' ? { choices: [{ error: { message } }] } : { error: { message } };
      const error = await generated(provider(json(body))).then(
        () => undefined,
        (thrown: unknown) => thrown,
      );
      if (!(error instanceof AiTransportError)) return expect.unreachable('it was an answer');
      expect(String(error.cause)).toContain('quota spent for [redacted]');
    });
  });
}
