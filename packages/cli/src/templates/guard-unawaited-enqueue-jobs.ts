// The half of the emitted `unawaited-enqueue` guard that knows a job from any other thing with an
// `enqueue()`: one forward pass over each file's words and brackets, then one walk from the job
// factories to every name made of them. Split from `guard-unawaited-enqueue.ts` at the file target.

import { PRIMITIVE_FACTORIES } from '@ultimat3/core';

const JOB_FACTORIES = PRIMITIVE_FACTORIES.filter((entry) => entry.kind === 'job');
/** `job` and `task`, and every factory over `job`: written INTO the rule from core's own list. */
const factoryNames = ['job', 'task', ...JOB_FACTORIES.map((entry) => entry.factory)].sort();
const factoryPackages = [...new Set(JOB_FACTORIES.map((entry) => entry.pkg.split('/')[1]))].sort();

/** The text between `blankScript` and the rule: `jobIndex(files)` and what it is made of. */
export const jobIndexSource =
  (): string => `/** What makes a job, and the packages it comes from. */
const FACTORIES: ReadonlySet<string> = new Set([
${factoryNames.map((name) => `  '${name}',`).join('\n')}
]);
const FACTORY_PACKAGE = String.raw\`from\\s*['"]@ultimat3/(?:${factoryPackages.join('|')})['"]\`;
const FACTORY_NAMES = new RegExp(
  String.raw\`\\b(import|export)\\s*\\{([^{}]*)\\}\\s*\${FACTORY_PACKAGE}\`,
  'g',
);
/** Any named import, \`import type\` too. */
const IMPORT = /\\{([^{}]*)\\}\\s*from\\b/g;
const FACTORY_SPACE = new RegExp(
  String.raw\`\\bimport\\s*\\*\\s*as\\s+([\\w$]+)\\s*\${FACTORY_PACKAGE}\`,
  'g',
);

/** The types a job's handle is written as, and the queue's own. */
const HANDLES: ReadonlySet<string> = new Set([
  'AnyJobHandle',
  'ConsumerHandle',
  'CronJob',
  'JobDriver',
  'JobHandle',
  'JobsFacade',
  'TaskHandle',
]);

/** \`{ a, b as c }\`: each name of an import clause and the one this file calls it by. */
const namesIn = (clause = ''): readonly { name: string; local: string }[] =>
  clause.split(',').flatMap((entry) => {
    const words = entry.trim().split(/\\s+/);
    const local = words.at(-1) ?? '';
    const name = words.at(-2) === 'as' ? (words.at(-3) ?? '') : local;
    return local === '' ? [] : [{ name, local }];
  });

/** A word, or a mark that says what the word is for. */
const TOKEN = /[A-Za-z_$][\\w$]*|=>|[=!<>]=+|\\?\\?=?|\\?\\.|[{}()[\\];,:=?.]/g;
/** A \`?\` that only marks a key optional: no choice is made. */
const OPTIONAL = /\\?\\s*:/y;
const VALUES: ReadonlySet<string> = new Set(['const', 'let', 'var', 'function']);
const DECLARES: ReadonlySet<string> = new Set([...VALUES, 'class', 'enum', 'interface', 'type']);
/** What stands before a \`(…) {\` that is no method. */
const CONTROL: ReadonlySet<string> = new Set(['catch', 'for', 'if', 'switch', 'while']);
/** What an object literal follows. After anything else, \`{\` opens a body. */
const BEFORE_OBJECT: ReadonlySet<string> = new Set(['=', '(', ',', ':', '[', '?', '??', 'return']);
/** What follows the \`)\` of a parameter list, or of an \`if\`: no value is made between those. */
const AFTER_PARAMETERS = /\\s*(?:=>|[{:])/y;

/** The index's own word for "a job": no name in a source file is spelled so. */
const JOB = 'a job';
/** How far a name is followed: the app's factory, that one's own, an alias, a local. */
const HOPS = 5;

/** The name a value is being made for: what it is called in this file, and in the app when seen there. */
interface Owner {
  readonly names: readonly string[];
  /** Its body \`return\`s its value: a function, or a \`const\` holding one. */
  readonly answers: boolean;
  /** A declaration that ends at its body's \`}\`, with no \`;\`. */
  readonly ends: boolean;
}

/** One open bracket, and who the words in it are read for. */
interface Frame {
  readonly open: string;
  /** What a \`,\` goes back to: a call's argument is still its declaration's. */
  readonly outer: Owner | undefined;
  readonly returns: Owner | undefined;
  /** \`const { a: b } = …\`: the key is what \`b\` is made of, not the other way round. */
  readonly pattern: boolean;
  /** A parameter list: a lone word in it is a name of this file's own. */
  readonly takes: boolean;
  readonly exported: boolean;
  owner: Owner | undefined;
  key: string | undefined;
  choices: number;
}

/** Where each bracket closes, in ONE pass: a scan per call reads an unclosed file once per call. */
function closersOf(text: string): ReadonlyMap<number, number> {
  const open: number[] = [];
  const closers = new Map<number, number>();
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === '(' || char === '[' || char === '{') open.push(index);
    else if (char === ')' || char === ']' || char === '}') {
      const from = open.pop();
      if (from !== undefined) closers.set(from, index);
    }
  }
  return closers;
}

/** Which names in the app are jobs, asked of the file a name is read in. */
export type JobIndex = (file: number, names: readonly string[]) => boolean;

/**
 * A name is a job when its own value mentions one: the call of a factory, a handle's type, another
 * job. What a value only holds — a callback's body, an option — is that key's, not the value's.
 */
function jobIndex(files: readonly SourceFile[], memo?: GuardSources['memoBlank']): JobIndex {
  /** Origin → the names made of it. A file's own name is \`<file>:<name>\`; a bare one is the app's. */
  const made = new Map<string, string[]>([[JOB, []]]);
  const declared = new Set<string>();
  files.forEach((file, at) => {
    const own = (name: string): string => \`\${at}:\${name}\`;
    const links: { readonly origin: string; readonly names: readonly string[] }[] = [];
    const link = (origin: string, names: readonly string[]): void => {
      links.push({ origin, names });
    };
    const factories = new Set<string>();
    for (const [, how, clause] of file.source.matchAll(FACTORY_NAMES)) {
      for (const { name, local } of namesIn(clause)) {
        if (!FACTORIES.has(name) && !/[jJ]obDriver$/.test(name)) continue;
        if (how === 'export') link(JOB, [local]);
        else factories.add(local);
      }
    }
    const spaces = new Set([...file.source.matchAll(FACTORY_SPACE)].map((match) => match[1]));
    const text = blankScriptCode(file.source, memo);
    const closers = closersOf(text);
    const follows = (index: number, what: RegExp): string => {
      what.lastIndex = index;
      return what.exec(text)?.[0].trimStart() ?? '';
    };

    const stack: Frame[] = [];
    let frame: Frame = {
      open: '',
      outer: undefined,
      returns: undefined,
      pattern: false,
      takes: false,
      exported: false,
      owner: undefined,
      key: undefined,
      choices: 0,
    };
    // The last word, until the mark after it says whether it is a key, a target or a mention.
    let word: { readonly name: string; readonly origin: string } | undefined;
    let declaring: string | undefined;
    let before = '';
    let base = '';
    /** What the last word was read off: \`all\` in \`all.send\`. */
    let member: string | undefined;
    let casting: string | undefined;
    const mention = (): void => {
      if (word !== undefined && frame.owner !== undefined) link(word.origin, frame.owner.names);
      word = undefined;
    };
    const ownerOf = (name: string, wide: boolean, how: Partial<Owner> = {}): Owner => ({
      names: wide ? [name, own(name)] : [own(name)],
      answers: true,
      ends: false,
      ...how,
    });
    /** \`sendReceipt.with(…)\` answers a job; \`run.id\` and \`await ship.enqueue(…)\` do not. */
    const called = (): void => {
      if (member === undefined || word === undefined || word.name === 'enqueue') return;
      if (frame.owner !== undefined) link(member, frame.owner.names);
    };
    const settle = (): void => {
      // \`{ sendReceipt: receipt } = deps\`: the lone word is a new name for the key.
      if (word !== undefined && frame.pattern && frame.key !== undefined) {
        link(frame.key, [own(word.name)]);
        declared.add(own(word.name));
      }
      // \`start(controller)\`: whatever another file calls a controller, this one is a parameter.
      const parameter = frame.takes && frame.key === undefined;
      if (word !== undefined && parameter) declared.add(own(word.name));
      frame.key = undefined;
      mention();
    };

    for (const match of text.matchAll(TOKEN)) {
      const token = match[0];
      if (/^[\\w$]/.test(token)) {
        if (declaring !== undefined && before === declaring) {
          const value = VALUES.has(declaring);
          frame.owner = ownerOf(token, stack.length === 0, {
            answers: value,
            ends: declaring === 'function' || !value,
          });
          if (value) declared.add(own(token));
          declaring = undefined;
          word = undefined;
        } else {
          if (before === 'as' && casting !== undefined && frame.owner === undefined) {
            // \`{ a as b }\`: an import's new name is this file's, an export's is the app's.
            const wide = frame.exported ? [token, own(token)] : [own(token)];
            if (frame.open === '{') link(casting, wide);
          }
          casting = token === 'as' ? word?.origin : undefined;
          mention();
          const spaced = spaces.has(base) && FACTORIES.has(token);
          const factory = before === '.' ? spaced : factories.has(token);
          if (DECLARES.has(token) && before !== '.') declaring = token;
          if (token === 'return' && before !== '.') frame.owner = frame.returns;
          else word = { name: token, origin: factory || HANDLES.has(token) ? JOB : token };
        }
        member = before === '.' || before === '?.' ? base : undefined;
        base = token;
        before = token;
        continue;
      }
      const index = match.index;
      const pattern = declaring !== undefined && VALUES.has(declaring) && token === '{';
      declaring = undefined;
      if (token === '?' && follows(index, OPTIONAL) !== '') continue;
      if (token === ':' && frame.choices > 0) {
        frame.choices -= 1;
        mention();
      } else if (token === ':' && word !== undefined) {
        // A key of an object or a type is read anywhere; a parameter only here.
        const parameter = frame.open === '(';
        if (parameter) declared.add(own(word.name));
        frame.key = word.name;
        frame.owner = ownerOf(word.name, !parameter && !frame.pattern);
        word = undefined;
      } else if (/^(?:\\?\\?)?=$/.test(token) && word !== undefined && frame.owner === undefined) {
        frame.owner = ownerOf(word.name, frame.open !== '(');
        word = undefined;
      } else if (token === '=>') {
        // The words before it were parameters; a callback's body is not the call's value.
        if (word !== undefined) declared.add(own(word.name));
        word = undefined;
        if (frame.open === '(') frame.owner = undefined;
      } else if (token === ',' || token === ';') {
        settle();
        frame.owner = token === ',' ? frame.outer : undefined;
        frame.choices = 0;
      } else if (token === '(' || token === '[' || token === '{') {
        const name = word?.name ?? '';
        if (token === '(') called();
        mention();
        const close = token === '(' ? closers.get(index) : undefined;
        const after = close === undefined ? '' : follows(close + 1, AFTER_PARAMETERS);
        const held = token === '{' || (after !== '' && !(after === ':' && frame.choices > 0));
        // A method: what its body returns is what a call of it answers.
        if (frame.open === '{' && frame.owner === undefined && token === '(' && after !== '') {
          if (name !== '' && !CONTROL.has(name)) frame.owner = ownerOf(name, true, { ends: true });
        }
        const { owner } = frame;
        const takes = token === '(' && held && !CONTROL.has(name);
        const outer = held ? undefined : owner;
        const body = token === '{' && !BEFORE_OBJECT.has(before);
        const answers = owner === undefined ? frame.returns : owner.answers ? owner : undefined;
        stack.push(frame);
        frame = {
          open: token,
          outer,
          owner: outer,
          returns: body ? answers : undefined,
          pattern: token === '{' && (pattern || (frame.open === '(' && frame.outer === undefined)),
          takes,
          exported: name === 'export',
          key: undefined,
          choices: 0,
        };
      } else if (token === ')' || token === ']' || token === '}') {
        settle();
        frame = stack.pop() ?? frame;
        if (token === '}' && frame.owner?.ends === true) frame.owner = undefined;
      } else if (token === '.' || token === '?.') {
        word = undefined;
      } else {
        mention();
        if (token === '?') frame.choices += 1;
      }
      before = token;
    }
    // Known only now: a name this file declares is made here, whatever another file calls by it —
    // unless it is imported, and a parameter somewhere in the file happens to be called the same.
    for (const [, clause] of file.source.matchAll(IMPORT)) {
      for (const { local } of namesIn(clause)) declared.delete(own(local));
    }
    for (const { origin, names } of links) {
      const mine = declared.has(own(origin)) ? [own(origin)] : [origin, own(origin)];
      for (const from of origin === JOB ? [JOB] : mine) {
        const known = made.get(from);
        if (known === undefined) made.set(from, [...names]);
        else known.push(...names);
      }
    }
  });

  const jobs = new Set<string>();
  let level: readonly string[] = [JOB];
  for (let hop = 0; hop < HOPS && level.length > 0; hop += 1) {
    const next: string[] = [];
    for (const origin of level) {
      for (const name of made.get(origin) ?? []) {
        if (jobs.has(name)) continue;
        jobs.add(name);
        next.push(name);
      }
    }
    level = next;
  }
  return (file, names) =>
    names.some((name, position) => {
      const own = \`\${file}:\${name}\`;
      // A name this file declares is its own, whatever another file calls by it.
      return jobs.has(own) || (!(position === 0 && declared.has(own)) && jobs.has(name));
    });
}
`;
