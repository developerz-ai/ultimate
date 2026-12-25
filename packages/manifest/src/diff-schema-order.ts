// Whether the variants of an untagged union may stand in any order: only where no value fits two of
// them, or both hand it on as it came, told by their kinds alone. The rest is not judged.
//
// The parser takes the FIRST that fits and drops what that one does not declare (`@ultimat3/schema`'s
// `unionSchema`); the text of a URL or a form goes to the first that can turn it into its own kind
// (`coerceNode`). Which one that is, is not worked out: a rule that tried was wrong six times.

import { type Arm, kindOf, paired } from './diff-schema-arms';
import { INSTANT, isInstant, schemaOf, takesAnything, valuesOf } from './diff-schema-read';
import type { SchemaDirection } from './diff-schema-walk';

/** What a variant reads: one kind of value, `any`, or nothing certain. */
export const readAs = (arm: Arm): string | undefined =>
  takesAnything(arm) ? 'any' : isInstant(arm) ? INSTANT : kindOf(arm);

export function orderFree(direction: SchemaDirection, arms: readonly Arm[]): boolean {
  const objects = arms.filter((arm) => readAs(arm) === 'object');
  const tagged = paired(objects, objects) !== undefined;
  return arms.every((arm, at) =>
    arms.slice(at + 1).every((next) => {
      const both = readAs(arm) === 'object' && readAs(next) === 'object';
      return both ? tagged || askApart(direction, arm, next) : kindsApart(direction, arm, next);
    }),
  );
}

/**
 * Two objects by what each asks for: no document lets a value through that is both. For a sender
 * alone: a handler may answer the members of both, and then the first of the two is what is read.
 */
const askApart = (direction: SchemaDirection, arm: Arm, next: Arm): boolean =>
  direction !== 'output' && asksFor(arm, next) && asksFor(next, arm);

/** Whether `arm` requires a member that `other` has no place for. */
function asksFor(arm: Arm, other: Arm): boolean {
  const { required } = arm;
  const members = schemaOf(other['properties']);
  return (
    other['additionalProperties'] === false &&
    Array.isArray(required) &&
    required.some((name) => typeof name === 'string' && !Object.hasOwn(members, name))
  );
}

function kindsApart(direction: SchemaDirection, arm: Arm, next: Arm): boolean {
  const kinds = [readAs(arm), readAs(next)];
  const among = (...some: readonly string[]): boolean =>
    kinds.every((kind) => kind !== undefined && some.includes(kind));
  if (kinds.includes(undefined)) return false;
  // No text is a null or an object, and nothing but a list is a list to a JSON reader.
  if (kinds.includes('null')) return true;
  // Handed on as it came, by either of them.
  if (among('any', 'string') || among('integer') || among('boolean')) return true;
  if (kinds.includes('any')) return direction !== 'input' && among('any', 'integer', 'boolean');
  if (kinds.includes('object')) return true;
  // One text of a URL is a list of one, whatever the list is of.
  if (kinds.includes('array')) return direction !== 'input' && !among('array');
  if (kinds.includes('string')) {
    const [words, kind] =
      kinds[0] === 'string' ? [valuesOf(arm), kinds[1]] : [valuesOf(next), kinds[0]];
    if (kind !== INSTANT && direction !== 'input') return true;
    return words !== undefined && !words.some((word) => readable(word, kind));
  }
  // `t.date` takes an epoch number too, whatever its document says.
  if (among(INSTANT, 'integer')) return kinds[0] === kinds[1];
  return direction !== 'input' || kinds.includes(INSTANT);
}

const YES_NO: ReadonlySet<string> = new Set([
  '1',
  'true',
  'yes',
  'on',
  '0',
  'false',
  'no',
  'off',
  '',
]);

/** Whether a listed word could be read as a value of `kind`. */
function readable(word: unknown, kind: string | undefined): boolean {
  const text = String(word).trim().toLowerCase();
  if (kind === 'boolean') return YES_NO.has(text);
  if (kind === INSTANT) return /^\d{4}-/.test(text);
  return text !== '' && Number.isFinite(Number(text));
}
