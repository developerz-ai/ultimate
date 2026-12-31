// The interfaces an app only ever CONSUMES — the framework builds every value of the type, and the
// app's extension seam is another, implementable one — so a REQUIRED member added breaks no code
// (`public-api-compat-rules.ts`' `members`). A row is a reviewed claim with its why; a member
// removed, retyped or made required is still a break on a listed interface.

/** `<specifier>#<name>` → why no app implements it, and what it implements instead. */
export const CONSUMED_ONLY: Readonly<Record<string, string>> = Object.freeze({
  '@ultimat3/jobs#StepRunner':
    "why: every StepRunner is stepRunner()'s (steps.ts), built by executeJob for the attempt it runs; no option anywhere takes one, and what a job body is handed is its `step`, a type of its own",
  '@ultimat3/testing#LiveIslandPage':
    "why: every LiveIslandPage is liveIslandPage()'s (live-island-page.ts), and nothing takes one: a test holds the page it got and hands on its WebSocket",
  '@ultimat3/entity#Table':
    "why: every Table is entity's tableFor over a Repo (query.ts), reached as database()'s or db's handle; an app's store implements the Repo port (defineDriver), whose new members stay optional (repo.ts), never Table",
  '@ultimat3/db#PostgresClient':
    "why: every PostgresClient is postgresClient()'s (client.ts), and no app, the dummy apps and @ultimat3/testing included, builds one — they hold the one postgresClient() returns; what an app may implement is the narrower port it extends (DbClient, ReservableClient, ListeningClient, CopyInClient), never the pool's own handle",
  '@ultimat3/entity#ReadAggregates':
    "why: the aggregates of every chain tableFor builds (read-aggregates.ts), as Table's; an app's store implements the Repo port, whose aggregateBy is optional",
});

export const isConsumedOnly = (specifier: string, name: string): boolean =>
  Object.hasOwn(CONSUMED_ONLY, `${specifier}#${name}`);
