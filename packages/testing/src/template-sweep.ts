// `@ultimat3/testing/template-sweep`: what `x clean` drops from a test Postgres (#1886). Its own
// entry point, so the command loads the sweep and not the test harness behind the barrel.

export type { TemplateSweep, TemplateSweepOptions } from './template-db-sweep';
export { dropTestTemplates } from './template-db-sweep';
