import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthUser, expectDenied, uniqueSlug, userClient } from './helpers';

/**
 * G6.3 probes — `domain_ownership_config`: the matrix the four-step owner
 * fallback reads (spec §3.4). The resolution *logic* is unit-tested in
 * `@arther/types`; this proves the schema invariants the resolver leans on:
 *   • singular owner per category at workspace-default scope, per
 *     (category, product) at product scope, and per (category, component) at
 *     component scope (the 0006 + 0033 partial-unique indexes);
 *   • a product override, a component default (0033), and a workspace default
 *     may coexist for the same category (distinct scopes) — but a single row
 *     can never carry both scopes (`doc_single_scope`);
 *   • it is a Settings surface — owner/admin write, members read, strangers
 *     see nothing (0006 `doc_read` / `doc_write`).
 */

let admin: Sql;
let owner: Sql;
let adminMember: Sql;
let member: Sql;
let viewer: Sql;
let stranger: Sql;
let ownerId: string;
let adminMemberId: string;
let memberId: string;
let viewerId: string;
let strangerId: string;
let ws: string;
let productId: string;
let componentId: string;

beforeAll(async () => {
  admin = adminClient();
  const run = crypto.randomUUID().slice(0, 8);
  ownerId = await createAuthUser(admin, `do-owner-${run}@example.com`);
  adminMemberId = await createAuthUser(admin, `do-admin-${run}@example.com`);
  memberId = await createAuthUser(admin, `do-member-${run}@example.com`);
  viewerId = await createAuthUser(admin, `do-viewer-${run}@example.com`);
  strangerId = await createAuthUser(admin, `do-stranger-${run}@example.com`);
  owner = await userClient(ownerId);
  adminMember = await userClient(adminMemberId);
  member = await userClient(memberId);
  viewer = await userClient(viewerId);
  stranger = await userClient(strangerId);

  ws = (await owner`select public.create_workspace('Ownership', ${uniqueSlug('do')}) as id`)[0]!
    .id as string;
  await owner`
    insert into public.workspace_members (workspace_id, user_id, role, invited_by)
    values
      (${ws}, ${adminMemberId}, 'admin', ${ownerId}),
      (${ws}, ${memberId}, 'member', ${ownerId}),
      (${ws}, ${viewerId}, 'viewer', ${ownerId})
  `;
  await stranger`select public.create_workspace('Elsewhere', ${uniqueSlug('dox')})`;

  productId = (
    await owner`
      insert into public.products (workspace_id, name, created_by)
      values (${ws}, 'Inverter X', ${ownerId}) returning id
    `
  )[0]!.id as string;
  componentId = (
    await owner`
      insert into public.components (workspace_id, name, created_by)
      values (${ws}, 'Stator', ${ownerId}) returning id
    `
  )[0]!.id as string;
});

afterAll(async () => {
  await owner?.end();
  await adminMember?.end();
  await member?.end();
  await viewer?.end();
  await stranger?.end();
  await admin?.end();
});

describe('domain_ownership_config (G6.3)', () => {
  it('an admin/owner sets a workspace-default owner for a category', async () => {
    const rows = await owner`
      insert into public.domain_ownership_config
        (workspace_id, field_category, product_id, owner_user_id, set_by)
      values (${ws}, 'Electrical', null, ${memberId}, ${ownerId})
      returning id, product_id
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.product_id).toBeNull();
  });

  it('a product-specific override coexists with the workspace default (distinct scopes)', async () => {
    const rows = await owner`
      insert into public.domain_ownership_config
        (workspace_id, field_category, product_id, owner_user_id, set_by)
      values (${ws}, 'Electrical', ${productId}, ${ownerId}, ${ownerId})
      returning id, product_id
    `;
    expect(rows[0]!.product_id).toBe(productId);
    // Both scopes for 'Electrical' now exist side by side.
    const both = await owner`
      select product_id from public.domain_ownership_config
      where workspace_id = ${ws} and field_category = 'Electrical'
    `;
    expect(both).toHaveLength(2);
  });

  it('a second workspace-default owner for the same category is rejected (singular)', async () => {
    await expectDenied(
      () => owner`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, owner_user_id, set_by)
        values (${ws}, 'Electrical', null, ${ownerId}, ${ownerId})
      `,
    );
  });

  it('a second override for the same (category, product) is rejected (singular)', async () => {
    await expectDenied(
      () => owner`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, owner_user_id, set_by)
        values (${ws}, 'Electrical', ${productId}, ${memberId}, ${ownerId})
      `,
    );
  });

  it('a component default coexists with the other scopes for the same category (0033)', async () => {
    const rows = await owner`
      insert into public.domain_ownership_config
        (workspace_id, field_category, component_id, owner_user_id, set_by)
      values (${ws}, 'Electrical', ${componentId}, ${memberId}, ${ownerId})
      returning id, product_id, component_id
    `;
    expect(rows[0]!.product_id).toBeNull();
    expect(rows[0]!.component_id).toBe(componentId);
    const all = await owner`
      select product_id, component_id from public.domain_ownership_config
      where workspace_id = ${ws} and field_category = 'Electrical'
    `;
    expect(all).toHaveLength(3); // default + product override + component default
  });

  it('a second default for the same (category, component) is rejected (singular)', async () => {
    await expectDenied(
      () => owner`
        insert into public.domain_ownership_config
          (workspace_id, field_category, component_id, owner_user_id, set_by)
        values (${ws}, 'Electrical', ${componentId}, ${ownerId}, ${ownerId})
      `,
    );
  });

  it('a row can never carry both scopes at once (doc_single_scope)', async () => {
    await expectDenied(
      () => owner`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, component_id, owner_user_id, set_by)
        values (${ws}, 'Mechanical', ${productId}, ${componentId}, ${ownerId}, ${ownerId})
      `,
    );
  });

  it('a plain member reads the matrix but cannot write it (Settings is admin-gated)', async () => {
    const seen = await member`
      select field_category from public.domain_ownership_config where workspace_id = ${ws}
    `;
    expect(seen.length).toBeGreaterThanOrEqual(2);
    await expectDenied(
      () => member`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, owner_user_id, set_by)
        values (${ws}, 'Mechanical', null, ${memberId}, ${memberId})
      `,
    );
  });

  it('an admin-role member replaces an owner via the update arm of the upsert', async () => {
    // The @arther/db setDomainOwner upsert: the partial-unique index forbids a
    // second default row, so "replace" is an UPDATE of the matching scope row.
    // Post-0033 the workspace default is "no scope at all" — `product_id is
    // null` alone would also match the component default seeded above.
    await adminMember`
      update public.domain_ownership_config
      set owner_user_id = ${adminMemberId}, set_by = ${adminMemberId}, set_at = now()
      where workspace_id = ${ws} and field_category = 'Electrical'
        and product_id is null and component_id is null
    `;
    const rows = await member`
      select owner_user_id from public.domain_ownership_config
      where workspace_id = ${ws} and field_category = 'Electrical'
        and product_id is null and component_id is null
    `;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.owner_user_id).toBe(adminMemberId);
    // And an admin can insert a fresh scope (the insert arm).
    await adminMember`
      insert into public.domain_ownership_config
        (workspace_id, field_category, product_id, owner_user_id, set_by)
      values (${ws}, 'Thermal', null, ${memberId}, ${adminMemberId})
    `;
    await adminMember`
      delete from public.domain_ownership_config
      where workspace_id = ${ws} and field_category = 'Thermal' and product_id is null
    `;
  });

  it('a viewer reads the matrix but cannot write it', async () => {
    const seen = await viewer`
      select field_category from public.domain_ownership_config where workspace_id = ${ws}
    `;
    expect(seen.length).toBeGreaterThanOrEqual(2);
    await expectDenied(
      () => viewer`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, owner_user_id, set_by)
        values (${ws}, 'Compliance', null, ${viewerId}, ${viewerId})
      `,
    );
  });

  it('a stranger sees nothing and cannot write', async () => {
    const seen = await stranger`
      select 1 from public.domain_ownership_config where workspace_id = ${ws}
    `;
    expect(seen).toHaveLength(0);
    await expectDenied(
      () => stranger`
        insert into public.domain_ownership_config
          (workspace_id, field_category, product_id, owner_user_id, set_by)
        values (${ws}, 'Compliance', null, ${strangerId}, ${strangerId})
      `,
    );
  });
});
