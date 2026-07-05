import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthUser, uniqueSlug, userClient } from './helpers';

/**
 * F5 acceptance probe — a shared component across two products (audit gap #9):
 * attaching one component to product A and product B shares ONE spec_fields
 * row per field with ONE append-only version chain. Editing the field once is
 * what both products' spec views resolve (the `listFieldsForComponents`-shape
 * join below), and a second attach never clones fields or versions.
 */

let admin: Sql;
let editor: Sql;
let editorId: string;
let ws: string;
let productAId: string;
let productBId: string;
let componentId: string;
let fieldId: string;

const V = (n: number) => ({ value: n, unit_id: null });

/** The `listFieldsForComponents` resolution, walked from the product side. */
const fieldsThroughEdges = (sql: Sql) => sql`
  select pc.product_id, sf.id as field_id, sf.current_version_id
  from public.product_components pc
  join public.spec_fields sf
    on sf.component_id = pc.component_id and sf.archived_at is null
  where pc.product_id in (${productAId}, ${productBId})
  order by pc.product_id
`;

beforeAll(async () => {
  admin = adminClient();
  const run = crypto.randomUUID().slice(0, 8);
  editorId = await createAuthUser(admin, `shared-editor-${run}@example.com`);
  editor = await userClient(editorId);

  ws = (
    await editor`select public.create_workspace('Sharedspace', ${uniqueSlug('shared')}) as id`
  )[0]!.id as string;

  productAId = (
    await editor`
      insert into public.products (workspace_id, name, created_by)
      values (${ws}, 'Gateway G1', ${editorId}) returning id
    `
  )[0]!.id as string;
  productBId = (
    await editor`
      insert into public.products (workspace_id, name, created_by)
      values (${ws}, 'Gateway G2', ${editorId}) returning id
    `
  )[0]!.id as string;
  componentId = (
    await editor`
      insert into public.components (workspace_id, name, type, created_by)
      values (${ws}, 'Motor Controller', 'module', ${editorId}) returning id
    `
  )[0]!.id as string;

  // Field + first value BEFORE any attach — the field belongs to the
  // component, not to an edge.
  fieldId = (
    await editor`
      insert into public.spec_fields (workspace_id, component_id, name, type, category, created_by)
      values (${ws}, ${componentId}, 'Rated voltage', 'scalar', 'Electrical', ${editorId})
      returning id
    `
  )[0]!.id as string;
  await editor`select public.update_spec_field_value(${fieldId}, ${editor.json(V(36))}, 'initial')`;

  await editor`
    insert into public.product_components (workspace_id, product_id, component_id, quantity, created_by)
    values (${ws}, ${productAId}, ${componentId}, 1, ${editorId})
  `;
});

afterAll(async () => {
  await editor?.end();
  await admin?.end();
});

describe('shared component across two products', () => {
  it('attaching to a second product clones neither fields nor versions', async () => {
    const fieldsBefore = await editor`
      select id, current_version_id from public.spec_fields
      where component_id = ${componentId} order by id
    `;
    expect(fieldsBefore).toHaveLength(1);

    await editor`
      insert into public.product_components (workspace_id, product_id, component_id, quantity, created_by)
      values (${ws}, ${productBId}, ${componentId}, 2, ${editorId})
    `;

    const fieldsAfter = await editor`
      select id, current_version_id from public.spec_fields
      where component_id = ${componentId} order by id
    `;
    expect([...fieldsAfter]).toEqual([...fieldsBefore]);

    const versions = await editor`
      select 1 from public.field_versions where field_id = ${fieldId}
    `;
    expect(versions).toHaveLength(1);
  });

  it('both products resolve the SAME field row and version through the edge join', async () => {
    const rows = await fieldsThroughEdges(editor);
    expect(rows.map((r) => r.product_id as string).sort()).toEqual(
      [productAId, productBId].sort(),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]!.field_id).toBe(fieldId);
    expect(rows[1]!.field_id).toBe(fieldId);
    expect(rows[0]!.current_version_id).toBe(rows[1]!.current_version_id);
  });

  it('one edit appends ONE version to a single chain and both products see it', async () => {
    const newVersionId = (
      await editor`
        select public.update_spec_field_value(${fieldId}, ${editor.json(V(48))}, 'uprated') as id
      `
    )[0]!.id as string;

    // One chain for the field — one edit, one new version. If the attach had
    // cloned per-product state this would be 2 chains / 4 rows.
    const versions = await editor`
      select id from public.field_versions where field_id = ${fieldId} order by changed_at
    `;
    expect(versions).toHaveLength(2);
    expect(versions[1]!.id).toBe(newVersionId);

    // Both product edges now resolve to the same advanced version — the edit
    // is visible to product A's and product B's spec view identically.
    const rows = await fieldsThroughEdges(editor);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row.field_id).toBe(fieldId);
      expect(row.current_version_id).toBe(newVersionId);
    }

    // And still exactly one spec_fields row for the component.
    const fields = await editor`
      select 1 from public.spec_fields where component_id = ${componentId}
    `;
    expect(fields).toHaveLength(1);
  });
});
