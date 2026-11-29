// One assertion for "this finding links its own code's docs page": `errorDocsUrl` takes a code, and
// a finding read through `?.` may have none — which is a failed test, never a URL built from ''.

import { expect } from 'bun:test';
import { errorDocsUrl } from '@ultimat3/core';

/** A finding (or an explained code) whose `docs` must be the page for its own `code`. */
export interface DocsLinked {
  readonly code?: string | undefined;
  readonly docs?: string | undefined;
}

export function expectDocsLink(finding: DocsLinked | undefined): void {
  if (finding?.code === undefined) {
    expect.unreachable('a finding with a code to link');
    return;
  }
  expect(finding.docs).toBe(errorDocsUrl(finding.code));
}
