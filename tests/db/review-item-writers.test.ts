import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthUser, expectDenied, uniqueSlug, userClient } from './helpers';

/**
 * G6.4 probes — the two remaining review-item write surfaces the propagation
 * engine (service role) fans out to. The writer's branching (component-owned
 * gate, table-column diff, addition-only no-op) is unit-tested in
 * `@arther/types`/`@arther/db`; these prove the SQL invariants it leans on:
 *   • a `scalar_override_review_items` row routes to the override's setter with
 *     an `override_review` dashboard card; the writer's (product, field,
 *     status='pending') dedupe query sees exactly one open item, so a second
 *     change is absorbed rather than double-carded;
 *   • `chart_configuration_flags` rows are per (block, missing column); the
 *     writer's unresolved-flag query stops a duplicate while open and allows a
 *     re-flag after the chart is reconfigured (resolved_at set);
 *   • members read both; strangers see neither; the status check constraint
 *     rejects out-of-vocabulary resolutions.
 */

let admin: Sql;
let owner: Sql;
let member: Sql;
let stranger: Sql;
let ownerId: string;
let memberId: string;
let strangerId: string;
let ws: string;
let productId: string;
let componentId: string;
let edgeId: string;
let scalarFieldId: string;
let tableFieldId: string;
let documentId: string;
let revisionId: string;
let chartBlockId: string;
let diffId: string;

beforeAll(async () => {
  admin = adminClient();
  const run = crypto.randomUUID().slice(0, 8);
  ownerId = await createAuthUser(admin, `riw-owner-${run}@example.com`);
  memberId = await createAuthUser(admin, `riw-member-${run}@example.com`);
  strangerId = await createAuthUser(admin, `riw-stranger-${run}@example.com`);
  owner = await userClient(ownerId);
  member = await userClient(memberId);
  stranger = await userClient(strangerId);

  ws = (await owner`select public.create_workspace('Writers', ${uniqueSlug('riw')}) as id`)[0]!
    .id as string;
  await owner`
    insert into public.workspace_members (workspace_id, user_id, role, invited_by)
    values (${ws}, ${memberId}, 'member', ${ownerId})
  `;
  await stranger`select public.create_workspace('Elsewhere', ${uniqueSlug('riwx')})`;

  productId = (
    await owner`insert into public.products (workspace_id, name, created_by)
      values (${ws}, 'Servo A', ${ownerId}) returning id`
  )[0]!.id as string;
  componentId = (
    await owner`insert into public.components (workspace_id, name, created_by)
      values (${ws}, 'Motor Controller', ${ownerId}) returning id`
  )[0]!.id as string;
  edgeId = (
    await owner`insert into public.product_components (workspace_id, product_id, component_id, created_by)
      values (${ws}, ${productId}, ${componentId}, ${ownerId}) returning id`
  )[0]!.id as string;

  // A component-owned scalar field with a product-level override (the G6.4
  // ScalarOverrideReview trigger shape), set by the member.
  scalarFieldId = (
    await owner`insert into public.spec_fields (workspace_id, component_id, name, type, category, created_by)
      values (${ws}, ${componentId}, 'Rated voltage', 'scalar', 'Electrical', ${ownerId}) returning id`
  )[0]!.id as string;
  await owner`select public.update_spec_field_value(${scalarFieldId}, ${owner.json({ value: 36, unit_id: null })}, 'v1')`;
  await member`insert into public.product_component_overrides
      (workspace_id, product_component_id, field_id, value, set_by)
    values (${ws}, ${edgeId}, ${scalarFieldId}, ${member.json({ value: 24, unit_id: null })}, ${memberId})`;

  // A table field + a chart block bound to it (the ChartConfigurationFlag shape).
  tableFieldId = (
    await owner`insert into public.spec_fields (workspace_id, product_id, name, type, category, created_by)
      values (${ws}, ${productId}, 'Derating', 'table', 'Performance', ${ownerId}) returning id`
  )[0]!.id as string;

  const documentTypeId = (
    await owner`select id from public.document_types where workspace_id is null limit 1`
  )[0]!.id as string;
  documentId = (
    await owner`insert into public.documents
        (workspace_id, product_id, document_type_id, title, slug, owner_id, created_by)
      values (${ws}, ${productId}, ${documentTypeId}, 'Datasheet', 'ds-riw', ${ownerId}, ${ownerId})
      returning id`
  )[0]!.id as string;
  revisionId = (
    await owner`insert into public.document_revisions
        (workspace_id, document_id, revision_number, state, created_by)
      values (${ws}, ${documentId}, 1, 'draft', ${ownerId}) returning id`
  )[0]!.id as string;
  await owner`update public.documents set current_revision_id = ${revisionId} where id = ${documentId}`;
  const chart = {
    type: 'chart',
    table_field_id: tableFieldId,
    product_id: productId,
    chart_type: 'line',
    show_legend: true,
    show_grid: true,
  };
  chartBlockId = (
    await owner`insert into public.blocks
        (workspace_id, document_id, revision_id, type, display_order, source, content, created_by)
      values (${ws}, ${documentId}, ${revisionId}, 'chart', 0, 'spec', ${owner.json(chart)}, ${ownerId})
      returning id`
  )[0]!.id as string;

  // The change record review items link to (written by the engine, service role).
  diffId = (
    await admin`insert into public.field_change_diffs
        (workspace_id, field_id, field_name, component_id, component_name, old_display_value, new_display_value, changed_by)
      values (${ws}, ${scalarFieldId}, 'Rated voltage', ${componentId}, 'Motor Controller', '36', '48', ${ownerId})
      returning id`
  )[0]!.id as string;
});

afterAll(async () => {
  await owner?.end();
  await member?.end();
  await stranger?.end();
  await admin?.end();
});

describe('scalar override review items (G6.4)', () => {
  it('the writer creates one item routed to the override setter + one dashboard card', async () => {
    // The writer's shape: item linked to the diff, assigned to set_by.
    const item = (
      await admin`insert into public.scalar_override_review_items
          (workspace_id, product_id, component_id, field_id, field_name, override_value, field_change_diff_id, assigned_to)
        values (${ws}, ${productId}, ${componentId}, ${scalarFieldId}, 'Rated voltage',
                ${admin.json({ value: 24, unit_id: null })}, ${diffId}, ${memberId})
        returning id`
    )[0]!.id as string;
    await admin`insert into public.dashboard_action_items
        (workspace_id, type, assigned_to, reference_id, title, context)
      values (${ws}, 'override_review', ${memberId}, ${item}, 'Override on Rated voltage may be stale', '36 → 48')`;

    // The assignee sees both under RLS.
    const items = await member`select assigned_to, status from public.scalar_override_review_items
      where field_id = ${scalarFieldId}`;
    expect(items).toHaveLength(1);
    expect(items[0]!.assigned_to).toBe(memberId);
    expect(items[0]!.status).toBe('pending');
    const cards = await member`select type from public.dashboard_action_items
      where reference_id = ${item} and assigned_to = ${memberId}`;
    expect(cards).toHaveLength(1);
    expect(cards[0]!.type).toBe('override_review');
  });

  it("the writer's dedupe query finds the pending item, so a second change adds none", async () => {
    // Exactly the SELECT the engine runs before inserting.
    const pending = await admin`select product_id, field_id from public.scalar_override_review_items
      where workspace_id = ${ws} and field_id in (${scalarFieldId}) and status = 'pending'`;
    expect(pending).toHaveLength(1);
    expect(pending[0]!.product_id).toBe(productId);
    // Still exactly one open item for the (product, field) pair afterwards.
    const all = await admin`select count(*)::int as n from public.scalar_override_review_items
      where product_id = ${productId} and field_id = ${scalarFieldId} and status = 'pending'`;
    expect(all[0]!.n).toBe(1);
  });

  it('resolution vocabulary is enforced (§4.5: confirmed / updated / removed)', async () => {
    await expectDenied(
      () => admin`update public.scalar_override_review_items
        set status = 'dismissed' where field_id = ${scalarFieldId}`,
    );
    await admin`update public.scalar_override_review_items
      set status = 'confirmed', resolved_at = now(), resolved_by = ${memberId}
      where field_id = ${scalarFieldId}`;
    const after = await member`select status from public.scalar_override_review_items
      where field_id = ${scalarFieldId}`;
    expect(after[0]!.status).toBe('confirmed');
  });

  it('a stranger sees no override review items', async () => {
    expect(
      await stranger`select 1 from public.scalar_override_review_items where field_id = ${scalarFieldId}`,
    ).toHaveLength(0);
  });
});

describe('chart configuration flags (G6.4)', () => {
  it('a removed table column flags the chart block, readable by members', async () => {
    await admin`insert into public.chart_configuration_flags
        (workspace_id, block_id, document_id, field_id, missing_column_id)
      values (${ws}, ${chartBlockId}, ${documentId}, ${tableFieldId}, 'col-temp')`;
    const flags = await member`select missing_column_id, resolved_at from public.chart_configuration_flags
      where document_id = ${documentId}`;
    expect(flags).toHaveLength(1);
    expect(flags[0]!.missing_column_id).toBe('col-temp');
    expect(flags[0]!.resolved_at).toBeNull();
  });

  it("the writer's unresolved-flag query blocks a duplicate while open, allows one after resolution", async () => {
    // Open flag present → the engine skips the (block, column) pair.
    const open = await admin`select block_id, missing_column_id from public.chart_configuration_flags
      where document_id = ${documentId} and field_id = ${tableFieldId} and resolved_at is null`;
    expect(open).toHaveLength(1);

    // The chart is reconfigured (flag resolves) → a later removal may re-flag.
    await admin`update public.chart_configuration_flags set resolved_at = now()
      where document_id = ${documentId}`;
    const reopened = await admin`select 1 from public.chart_configuration_flags
      where document_id = ${documentId} and field_id = ${tableFieldId} and resolved_at is null`;
    expect(reopened).toHaveLength(0);
    await admin`insert into public.chart_configuration_flags
        (workspace_id, block_id, document_id, field_id, missing_column_id)
      values (${ws}, ${chartBlockId}, ${documentId}, ${tableFieldId}, 'col-temp')`;
    const after = await admin`select count(*)::int as n from public.chart_configuration_flags
      where document_id = ${documentId}`;
    expect(after[0]!.n).toBe(2);
  });

  it('a stranger sees no flags', async () => {
    expect(
      await stranger`select 1 from public.chart_configuration_flags where document_id = ${documentId}`,
    ).toHaveLength(0);
  });
});
