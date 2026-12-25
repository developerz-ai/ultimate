// A day inside a translated sentence ("Joined {date}"), where `<DateTime>` cannot go: `t()` takes
// text. In UTC, said out loud: a day a page states about somebody else has no reader's zone.

import { currentLocale } from '@ultimat3/i18n';
import { dateTimeView } from '@ultimat3/ui';

export const day = (value: Date): string =>
  dateTimeView({
    value,
    locale: currentLocale(),
    timeZone: 'UTC',
    dateStyle: 'medium',
    timeStyle: 'none',
  }).text;
