// The names a generator offers in place of one that is taken, in order: the feature's prefix, the
// kind's suffix, then that suffix numbered.

import { kebab } from './templates/naming';

/** Kebab output, so each pastes into a shell as one argument. The caller picks the first free one. */
export const freeNames = (
  kind: string,
  name: string,
  feature: string | undefined,
): readonly string[] => {
  const suffixed = `${kebab(name)}-${kind.split(':').at(-1) ?? kind}`;
  return [
    ...(feature === undefined ? [] : [`${kebab(feature)}-${kebab(name)}`]),
    suffixed,
    ...Array.from({ length: 8 }, (_unused, index) => `${suffixed}-${index + 2}`),
  ];
};
