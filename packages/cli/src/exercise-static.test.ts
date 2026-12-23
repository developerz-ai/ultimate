// The static half of the tenant proof: an entity with no tenant whose references reach one that
// has a tenant, and no `shared` reason, is `X_ENTITY_TENANT_UNDECLARED`. Built from real `entity()`
// declarations so the walk reads the description `describeEntities()` actually hands it.

import { afterAll, describe, expect, test } from 'bun:test';
import { type AnyColumn, clearRegistry, entity, text, uuid } from '@ultimat3/entity';
import { entityTenantFindings, viewTenantWarnings } from './exercise-static';

afterAll(() => clearRegistry());

const orgs = entity('xs_orgs', { columns: { id: uuid().primaryKey(), name: text({ max: 80 }) } });
// The spec's probe: tenant-columned parent, child keyed to it with no tenant column.
const docs = entity('xs_docs', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid()
      .tenant()
      .references(() => orgs.id),
    title: text({ max: 80 }),
  },
});
const attachments = entity('xs_attachments', {
  columns: {
    id: uuid().primaryKey(),
    docId: uuid().references(() => docs.id),
    url: text({ max: 200 }),
  },
});
const thumbs = entity('xs_thumbs', {
  columns: { id: uuid().primaryKey(), attachmentId: uuid().references(() => attachments.id) },
});
const scopedNotes = entity('xs_scoped_notes', {
  columns: {
    id: uuid().primaryKey(),
    orgId: uuid().tenant(),
    docId: uuid().references(() => docs.id),
  },
});
const sharedLinks = entity('xs_shared_links', {
  shared: 'a public share link: readable by anyone holding it, by design',
  columns: { id: uuid().primaryKey(), docId: uuid().references(() => docs.id) },
});
const linkClicks = entity('xs_link_clicks', {
  columns: { id: uuid().primaryKey(), linkId: uuid().references(() => sharedLinks.id) },
});
const unrelated = entity('xs_unrelated', {
  columns: { id: uuid().primaryKey(), orgRef: uuid().references(() => orgs.id) },
});

const codesAt = (entities: readonly { $describe(): ReturnType<typeof docs.$describe> }[]) =>
  entityTenantFindings(entities.map((e) => e.$describe())).map((f) => [f.code, f.at]);

describe('unit · entityTenantFindings', () => {
  test('a child keyed to a tenant-columned parent, with no tenant, is a finding', () => {
    const [finding] = entityTenantFindings([docs.$describe(), attachments.$describe()]);
    expect(finding?.code).toBe('X_ENTITY_TENANT_UNDECLARED');
    expect(finding?.at).toBe('xs_attachments');
    expect(finding?.cause).toContain('xs_attachments -> xs_docs');
    // Both moves, runnable: the column then the migration, or the reason.
    expect(finding?.fix).toContain('orgId: uuid().tenant()');
    expect(finding?.fix).toContain("x db gen 'xs_attachments tenant'");
    expect(finding?.fix).toContain("shared: '<why it belongs to no tenant>'");
  });

  test('a grandchild reaching the tenant through an untenanted child is caught too', () => {
    expect(codesAt([docs, attachments, thumbs])).toEqual([
      ['X_ENTITY_TENANT_UNDECLARED', 'xs_attachments'],
      ['X_ENTITY_TENANT_UNDECLARED', 'xs_thumbs'],
    ]);
    const thumb = entityTenantFindings([docs, attachments, thumbs].map((e) => e.$describe()))[1];
    expect(thumb?.cause).toContain('xs_thumbs -> xs_attachments -> xs_docs');
  });

  test('a shared reason clears the entity', () => {
    expect(codesAt([docs, sharedLinks])).toEqual([]);
  });

  test('the walk stops at a shared entity: what hangs off a global row is not reached', () => {
    expect(codesAt([docs, sharedLinks, linkClicks])).toEqual([]);
  });

  test('a tenant-columned child is clean', () => {
    expect(codesAt([docs, scopedNotes])).toEqual([]);
  });

  test('a key to the tenant root itself reaches no tenant-columned entity', () => {
    // `orgs` carries no tenant column: it IS the tenant. A row keyed only to it reads nothing scoped.
    expect(codesAt([orgs, unrelated])).toEqual([]);
  });

  // What a probe found (sweep 1): `probe_invites.ownerOrg -> orgs.id` and no tenant column, while
  // `seedGraph` seeds it per tenant. A table a tenant column points at IS the tenant: a row keyed
  // to it belongs to that tenant, so the walk ends there, found.
  test('a key to the tenant root, once a tenant column names that root, is a finding', () => {
    expect(codesAt([orgs, docs, unrelated])).toEqual([
      ['X_ENTITY_TENANT_UNDECLARED', 'xs_unrelated'],
    ]);
    const [finding] = entityTenantFindings([orgs, docs, unrelated].map((e) => e.$describe()));
    expect(finding?.cause).toContain('references xs_unrelated -> xs_orgs, the tenant root');
    // The root itself is the tenant, never a finding of its own.
    expect(codesAt([orgs, docs])).toEqual([]);
  });

  test('a reference cycle terminates, and a tenant beyond it is still found', () => {
    const loopA = entity('xs_loop_a', {
      columns: {
        id: uuid().primaryKey(),
        bId: uuid()
          .nullable()
          .references((): AnyColumn => loopB.id),
      },
    });
    const loopB = entity('xs_loop_b', {
      columns: {
        id: uuid().primaryKey(),
        aId: uuid()
          .nullable()
          .references((): AnyColumn => loopA.id),
        docId: uuid()
          .nullable()
          .references(() => docs.id),
      },
    });
    expect(codesAt([loopA, loopB])).toEqual([]);
    expect(codesAt([docs, loopA, loopB])).toEqual([
      ['X_ENTITY_TENANT_UNDECLARED', 'xs_loop_a'],
      ['X_ENTITY_TENANT_UNDECLARED', 'xs_loop_b'],
    ]);
  });
});

// A view declares no foreign key, so the walk above never reached one: `select id, org_id as
// organisation from docs` was read for every tenant with nothing said (sweep 1223, D6).
describe('unit · viewTenantWarnings', () => {
  const view = (name: string, sql: string, options: { shared?: string; org?: boolean } = {}) =>
    entity(name, {
      view: { sql },
      ...(options.shared === undefined ? {} : { shared: options.shared }),
      columns: {
        id: uuid().primaryKey(),
        ...(options.org === true ? { orgId: uuid().tenant() } : { organisation: uuid() }),
      },
    });
  const warned = (entities: readonly { $describe(): ReturnType<typeof docs.$describe> }[]) =>
    viewTenantWarnings(entities.map((e) => e.$describe()));

  test('a view that renames the tenant column is named, with the table it reads and the fix', () => {
    const renamed = view('xs_v_renamed', 'select id, org_id as organisation from xs_docs');
    const [warning, ...rest] = warned([orgs, docs, renamed]);
    expect(rest).toEqual([]);
    expect(warning).toStartWith('X_ENTITY_TENANT_UNDECLARED view xs_v_renamed ');
    expect(warning).toContain('xs_v_renamed -> xs_docs');
    expect(warning).toContain("orgId: uuid().tenant()   # in entity('xs_v_renamed'");
    expect(warning).toContain("shared: '<why");
    // A warning in 33.x, never a finding: an app's green gate stays green (wiki/Stability.md).
    expect(codesAt([orgs, docs, renamed])).toEqual([]);
  });

  test('a join, a quoted schema-qualified name, a CTE and a view over a view are all read', () => {
    const joined = view(
      'xs_v_join',
      'select o.id from xs_orgs o left join "public"."xs_docs" d on true',
    );
    const cte = view('xs_v_cte', 'with recent as (select * from xs_docs) select id from recent');
    const nested = view('xs_v_nested', 'select id from xs_v_cte');
    expect(warned([orgs, docs, joined, cte, nested]).map((line) => line.split(' ')[2])).toEqual([
      'xs_v_cte',
      'xs_v_join',
      'xs_v_nested',
    ]);
  });

  test('a view over an untenanted child reaches the tenant through that child', () => {
    const urls = view('xs_v_urls', 'select id from xs_attachments');
    expect(warned([docs, attachments, urls])[0]).toContain(
      'xs_v_urls -> xs_attachments -> xs_docs',
    );
  });

  test('a view with the tenant column, a reason, or no tenant table says nothing', () => {
    const scoped = view('xs_v_scoped', 'select id, org_id from xs_docs', { org: true });
    const reasoned = view('xs_v_shared', 'select id from xs_docs', { shared: 'platform totals' });
    const loose = view('xs_v_loose', 'select id from xs_shared_links');
    expect(warned([orgs, docs, sharedLinks, scoped, reasoned, loose])).toEqual([]);
  });

  test('a view whose own column references the tenant table stays the finding it was', () => {
    const keyed = entity('xs_v_keyed', {
      view: { sql: 'select id, id as doc_id from xs_docs', materialized: true },
      columns: { id: uuid().primaryKey(), docId: uuid().references(() => docs.id) },
    });
    expect(codesAt([docs, keyed])).toEqual([['X_ENTITY_TENANT_UNDECLARED', 'xs_v_keyed']]);
    expect(warned([docs, keyed])).toEqual([]);
  });

  test('a table is never warned about here: its foreign key is the finding', () => {
    expect(warned([docs, attachments])).toEqual([]);
  });
});
