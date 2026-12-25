// The name an app exports its environment declaration under, and nothing else: `x env`'s and
// `x secrets`' specs print it, and `x help` loads every spec. `app-env.ts` reads the declaration
// itself, with the storage and push packages behind it.

/**
 * The one export name the CLI looks for. `defineEnv()` returns the resolved VALUES, so the
 * declaration it validated is unreachable from its result — an app that wants `.env.example`,
 * `x env check` and the drift gate names the record it passed in:
 *
 * ```ts
 * export const envSchema = { DATABASE_URL: { type: 'url', … } } satisfies EnvSchema;
 * export const env = defineEnv(envSchema);
 * ```
 *
 * An app that exports no `envSchema` declares no environment, so there is nothing to project and
 * nothing to drift — every check here reports nothing rather than inventing a requirement.
 */
export const ENV_SCHEMA_EXPORT = 'envSchema';
