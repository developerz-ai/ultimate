// The mark of a test template as text, spelled out here and never imported: two versions of the
// framework share one server, so it is a format, not a detail of `template-db-mark.ts`.

export interface MarkFields {
  readonly name: string;
  readonly oid: string;
  readonly server: string;
  readonly used: string;
}

export const markText = (fields: MarkFields): string =>
  `ultimate:test-template:${JSON.stringify(fields)}`;
