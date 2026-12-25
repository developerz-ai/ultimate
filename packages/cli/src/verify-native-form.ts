// The `manifest` step's native-form rider: a `<form method="post">` on a page, or in a component a
// page draws, that posts to an action answering no browser — it declares no `native`, and its handler
// reaches no `setRedirect()` (`verify-native-form-redirect.ts`) — leaves a reader with scripting off
// staring at JSON. The form's target is read by `native-form-scan.ts`.
//
// On `main` it is a WARNING naming `X_NATIVE_FORM_UNANSWERED` (a red gate on an existing app is
// X_BREAKING_ON_MAIN); the refusal lands on `next`.

// why: Bun exposes no path-join primitive; Bun.file takes one already joined.
import { join } from 'node:path';
import type { AnyAction } from '@ultimat3/action';
import { answersNatively, listActions } from '@ultimat3/action';
import { loadApp } from './app-load';
import type { AppLoader } from './app-permissions';
import type { PostForm } from './native-form-scan';
import { pathMatches, postForms } from './native-form-scan';
import type { Finding } from './output';
import { redirectReader } from './verify-native-form-redirect';

/** The load, plus the modules it imported: where the action a form posts to is declared. */
type FormAppLoader = (
  root: string,
) => Promise<Awaited<ReturnType<AppLoader>> & { readonly files?: readonly string[] }>;

/** Every component of an app: a form a page draws is as often in its `ui/` or the shared frame. */
const FORM_GLOB = 'apps/*/{app,site,shared}/**/*.tsx';
/** Not markup a reader without scripts submits: a test, an island (its own handler), a dependency. */
const NOT_A_FORM = /\.(?:test|island)\.tsx$|(?:^|\/)node_modules\//;

/** The registered action a form posts to, if any — by name, or by the route path it answers. */
function actionFor(form: PostForm, actions: readonly AnyAction[]): AnyAction | undefined {
  if (form.target.kind === 'name') {
    const { value } = form.target;
    return actions.find((one) => one.name === value);
  }
  const { value } = form.target;
  return actions.find((one) => pathMatches(one.describe().path, value));
}

/** An unanswered form: the action it posts to, and where. */
interface UnansweredForm {
  readonly action: string;
  readonly file: string;
  readonly line: number;
}

export function nativeFormFinding(action: string, file: string, line: number): Finding {
  return {
    code: 'X_NATIVE_FORM_UNANSWERED',
    cause: `${file}:${line} posts a <form method="post"> to action "${action}", which declares no native answer and reaches no setRedirect() — a browser submitting it lands on JSON`,
    fix: `native: { success: (output) => '/where-it-lands' }   # in action "${action}"'s declaration, then x verify --only manifest`,
    at: file,
  };
}

/**
 * Whether an action's handler answers with `setRedirect()`, asked once per action. The module that
 * exports it is found by identity among the ones the load imported (Bun's cache answers each again);
 * an action none of them exports has no declaration to read, and answers nothing.
 */
function redirectsIn(
  root: string,
  files: readonly string[],
): (action: AnyAction) => Promise<boolean> {
  const reaches = redirectReader();
  const answers = new Map<AnyAction, Promise<boolean>>();
  const judge = async (action: AnyAction): Promise<boolean> => {
    for (const file of files) {
      const path = join(root, file);
      const module = (await import(path)) as Readonly<Record<string, unknown>>;
      const name = Object.keys(module).find((key) => module[key] === action);
      if (name !== undefined) return reaches(path, name);
    }
    return false;
  };
  return (action) => {
    const answer = answers.get(action) ?? judge(action);
    answers.set(action, answer);
    return answer;
  };
}

/** Every unanswered form, after the app loaded — a short registry is the load's finding. */
async function unansweredForms(
  root: string,
  load: FormAppLoader,
  actions: () => readonly AnyAction[],
): Promise<readonly UnansweredForm[]> {
  const app = await load(root);
  if (app.findings.length > 0) return [];
  const registered = actions();
  const redirects = redirectsIn(root, app.files ?? []);
  const files: string[] = [];
  for await (const found of new Bun.Glob(FORM_GLOB).scan({ cwd: root })) {
    const file = found.replaceAll('\\', '/');
    if (!NOT_A_FORM.test(file)) files.push(file);
  }
  const unanswered: UnansweredForm[] = [];
  for (const file of files.sort()) {
    const source = await Bun.file(join(root, file)).text();
    for (const form of postForms(source)) {
      const target = actionFor(form, registered);
      if (target === undefined || answersNatively(target)) continue;
      if (!(await redirects(target))) {
        unanswered.push({ action: target.name, file, line: form.line });
      }
    }
  }
  return unanswered;
}

/** The findings the refusal on `next` will report — the same facts the warnings print. */
export async function nativeFormFindings(
  root: string,
  load: FormAppLoader = loadApp,
  actions: () => readonly AnyAction[] = listActions,
): Promise<readonly Finding[]> {
  return (await unansweredForms(root, load, actions)).map((form) =>
    nativeFormFinding(form.action, form.file, form.line),
  );
}

/**
 * What the `manifest` step carries on `main`: one line per unanswered form — the code, the cause
 * (which opens with `file:line`) and the fix — advice in `StepOutcome.warnings`, never a failed step.
 */
export async function nativeFormWarnings(
  root: string,
  load: FormAppLoader = loadApp,
  actions: () => readonly AnyAction[] = listActions,
): Promise<readonly string[]> {
  return (await unansweredForms(root, load, actions)).map((form) => {
    const finding = nativeFormFinding(form.action, form.file, form.line);
    return `${finding.code} ${finding.cause} — fix: ${finding.fix}`;
  });
}
