// Readers `scripts/input-growth.ts` finds and does not time, each with whose text it is. Only for a
// reader that cannot be called on its own: one that can belongs in a row, where timing it is free.

export const OWN_TEXT_FILE = 'scripts/lib/input-growth-own-text.ts';

export const OWN_TEXT: Readonly<Record<string, string>> = Object.freeze<Record<string, string>>(
  Object.assign(Object.create(null), {
    'packages/auth/src/identity-provider-route-core.ts':
      "the regex reads an error's code, which this process threw",
    'packages/auth/src/saml-test-idp.ts': 'a test identity provider reading its own AuthnRequest',
    'packages/entity/src/storable-text.ts#parseCell':
      "a column's name, as the app's own entity declares it; the value beside it goes to that column's own parse",
    'packages/http/src/compress.ts': 'the content-length this server wrote on its own answer',
    'packages/render/src/navigation-fetch.ts':
      "the content type of the app's own answer, read in the visitor's own tab",
    'packages/scraping/src/session-state.ts#parseSessionState':
      "the key the app's own scrape names; the state beside it is already parsed",
    'packages/storage/src/driver-s3-signed.ts': 'the host of the endpoint the operator configured',
    'packages/storage/src/driver-s3-stream.ts': "a content-range from the app's own bucket",
    'packages/ui/src/catalog/parse-component.ts#parseComponents':
      'component source in this repository, read when the catalogue page is generated',
    'packages/ui/src/catalog/parse-component.ts#parseProps':
      'component source in this repository, read when the catalogue page is generated',
    'packages/ui/src/icons/build-icons.ts#parseIconNodes':
      "an icon package's files, read when the icon module is generated",
  } satisfies Record<string, string>),
);
