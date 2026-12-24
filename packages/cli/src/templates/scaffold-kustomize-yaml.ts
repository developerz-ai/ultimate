// Kubernetes YAML every reader agrees on. `Bun.YAML.stringify` quotes for YAML 1.2, and kustomize,
// helm and kubectl read 1.1, where a plain `2026-12-23`, `1_000` or `no` is no string: a dated
// image tag came back as a timestamp in every label. A string stays plain only when neither can
// retype it; anything else is double-quoted, whose escapes (JSON's own) both versions read alike.

import type { JsonValue } from '../output';

/** Letter-led words, paths and image references: nothing either version reads as another type. */
const PLAIN = /^[A-Za-z/][\w/.@-]*(?::[\w/.@-]+)*$/;
/** The letter-led exceptions: 1.1's booleans and null. */
const RETYPED = /^(?:y|n|yes|no|on|off|true|false|null)$/i;
/** What JSON leaves literal and a YAML reader refuses, or folds as a line break. */
const UNPRINTABLE = /[\u007f-\u009f\u2028\u2029\ufeff\ufffe\uffff]/g;

/** One string, as a key or a value: plain when it is safe plain, else double-quoted. */
export const yamlString = (text: string): string =>
  PLAIN.test(text) && !RETYPED.test(text)
    ? text
    : JSON.stringify(text).replace(
        UNPRINTABLE,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
      );

/** Block text for `value`; every line after the first starts with `pad`. */
function block(value: JsonValue, pad: string): string {
  if (typeof value === 'string') return yamlString(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  const inner = `${pad}  `;
  if (Array.isArray(value)) {
    if (value.length === 0) return '[]';
    return value.map((item: JsonValue) => `- ${block(item, inner)}`).join(`\n${pad}`);
  }
  const entries = Object.entries(value);
  if (entries.length === 0) return '{}';
  return entries
    .map(([key, item]) => {
      const nested = typeof item === 'object' && item !== null && Object.keys(item).length > 0;
      return `${yamlString(key)}:${nested ? `\n${inner}` : ' '}${block(item, inner)}`;
    })
    .join(`\n${pad}`);
}

/** One document, newline-terminated, two-space indented. */
export const kubernetesYaml = (value: JsonValue): string => `${block(value, '')}\n`;
