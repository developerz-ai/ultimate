// The native download's one refusal, `X_ACTION_DOWNLOAD_INVALID`: `native.download(output)`
// answered a file the framework will not send — a defect of the app, so a 500, never a 4xx a form
// shows.

import './error-titles-server';
import { UltimateError } from '@ultimat3/core/page';

const FIX =
  "download: (output) => undefined   // lands on success(output); or return { filename, type: 'text/plain', body } with type in NATIVE_DOWNLOAD_TYPES and body a string of at most NATIVE_DOWNLOAD_MAX_BYTES UTF-8 bytes";

export class ActionDownloadInvalidError extends UltimateError {
  constructor(action: string, reason: string) {
    super({
      code: 'X_ACTION_DOWNLOAD_INVALID',
      cause: `action "${action}" declares native.download, which ${reason}`,
      fix: FIX,
      meta: { action },
    });
  }
}
