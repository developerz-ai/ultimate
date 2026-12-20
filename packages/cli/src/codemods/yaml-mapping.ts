// The one YAML read the config codemods share (values.yaml, the dev compose file): the document as
// a top-level mapping, or `undefined` when it is not one. Each caller words its own skip.

import { isJsonObject } from '@ultimat3/core';
import { YAML } from 'bun';

export const yamlMapping = (source: string): Readonly<Record<string, unknown>> | undefined => {
  try {
    const document: unknown = YAML.parse(source);
    return isJsonObject(document) ? document : undefined;
  } catch {
    // Not YAML its reader (Helm, Compose) can read either: reported by the caller, never rewritten.
    return undefined;
  }
};
