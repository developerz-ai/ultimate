// Whose moment it is — which test file, and which of its tests — so a thing a test makes can later
// be told from one an earlier test left behind. Written by the two hooks that know
// (`file-boundary.ts`, `test-scope.ts`), read by anything that keeps process-wide state. No import.

export interface TestOwner {
  /** 0 before any test file loaded: a preload's, which every file inherits by design. */
  readonly file: number;
  /** The span of the test it was made in; `undefined` outside any (module scope, `beforeAll`). */
  readonly span: number | undefined;
}

let file = 0;
let span = 0;
let running = 0;

export const enterTestFile = (): void => {
  file += 1;
  running = 0;
  span += 1;
};

export const enterTest = (): void => {
  running += 1;
};

/** Tests running at once share one span: which of them made a thing cannot be known. */
export const leaveTest = (): void => {
  running = Math.max(0, running - 1);
  if (running === 0) span += 1;
};

export const currentOwner = (): TestOwner => ({ file, span: running > 0 ? span : undefined });

/** Who left what `owner` made, or `undefined` when it is still its maker's to use. */
export function leftBy(owner: TestOwner | undefined): 'test' | 'test file' | undefined {
  if (owner === undefined || owner.file === 0) return undefined;
  if (owner.file !== file) return 'test file';
  return owner.span !== undefined && owner.span !== span ? 'test' : undefined;
}
