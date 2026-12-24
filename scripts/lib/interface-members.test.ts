import { describe, expect, test } from 'bun:test';
import { declaredInterface, interfaceMembers } from './interface-members';

const files: Readonly<Record<string, string>> = {
  'packages/a/src/table.ts': `
import type { Reads as ReadBuilder } from './reads';
import { type Locks } from './deep/locks';
export interface Tables { readonly notThis: string }
/** interface Table { fake(): void } */
export interface Table<Row, C extends Map<string, () => void> = Map<string, () => void>>
  extends ReadBuilder<Row, Keys<C>>, Locks<Row>, Disposable {
  // removed(): void;
  readonly name: string;
  update(id: string, patch: { readonly inner: string; deep: { deeper(): void } }): Promise<Row>;
  transition<K extends keyof Row>(column: K): void;
  disconnect?(reason: string): void;
}`,
  'packages/a/src/reads.ts': `export interface Reads<Row> { where(filter: Row): Reads<Row>; one(): Promise<Row | null>; }`,
  'packages/a/src/deep/locks.ts': `export interface Locks<Row> { lock(): void; }`,
};
const read = async (file: string): Promise<string | undefined> => files[file];

describe('unit · the members of an interface', () => {
  test('its own and its parents`, across files and renamed imports, and nothing nested', async () => {
    const { members, unresolved } = await interfaceMembers(
      read,
      'packages/a/src/table.ts',
      'Table',
    );
    expect([...members].sort()).toEqual([
      'disconnect',
      'lock',
      'name',
      'one',
      'transition',
      'update',
      'where',
    ]);
    expect(unresolved).toEqual([]);
  });

  test('a parent it cannot follow is named, never silently left out', async () => {
    const lone = async (file: string) =>
      file === 'a.ts'
        ? "import type { Far } from '@x/far';\ninterface A extends Far { b(): void }"
        : undefined;
    const { members, unresolved } = await interfaceMembers(lone, 'a.ts', 'A');
    expect([...members]).toEqual(['b']);
    expect(unresolved).toEqual(['a.ts#Far']);
    expect((await interfaceMembers(lone, 'gone.ts', 'A')).unresolved).toEqual(['gone.ts#A']);
  });

  test('an accessor is a member, and one called `get` still is', () => {
    const source = 'interface A { get size(): number; set size(to: number); get(key: string): B }';
    expect(declaredInterface(source, 'A')?.own).toEqual(['size', 'size', 'get']);
  });

  test('an import inside a string is text: the parent is read from the real one', async () => {
    const sources: Readonly<Record<string, string>> = {
      'a.ts': `const EMITTED = \`
import type { Far } from './fake';
\`;
import type { Far } from './far';
interface A extends Far { b(): void }`,
      'fake.ts': 'interface Far { wrong(): void }',
      'far.ts': 'interface Far { right(): void }',
    };
    const { members } = await interfaceMembers(async (file) => sources[file], 'a.ts', 'A');
    expect([...members].sort()).toEqual(['b', 'right']);
  });

  test('two interfaces that extend each other end', async () => {
    const loop = async () =>
      'interface A extends B { a(): void }\ninterface B extends A { b(): void }';
    expect([...(await interfaceMembers(loop, 'a.ts', 'A')).members].sort()).toEqual(['a', 'b']);
  });

  test.each(['interface A', 'interface A<', 'interface A {', 'interface A { b(): { c', ''])(
    'an unterminated %j is not declared, and the read ends',
    (source) => {
      expect(declaredInterface(source, 'A')).toBeUndefined();
    },
  );
});
