import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthUser, expectDenied, uniqueSlug, userClient } from './helpers';

/**
 * F5.1 spec-registry probes — the 0003 `spec_categories` + `units` tables and
 * the RLS the create surfaces rely on: reads are member-wide, but BOTH write
 * policies (`categories_write`, `units_write`) are owner/admin only — a
 * Settings surface, NOT editor content. That boundary is what forces the app
 * to gate category/unit creation behind canDo 'workspace.manage'. Plus the
 * unique (workspace_id, name) rule, the built-in seed, custom units surfacing
 * alongside global built-ins, and cross-tenant isolation.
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

beforeAll(async () => {
  admin = adminClient();
  const run = crypto.randomUUID().slice(0, 8);
  ownerId = await createAuthUser(admin, `reg-owner-${run}@example.com`);
  adminMemberId = await createAuthUser(admin, `reg-admin-${run}@example.com`);
  memberId = await createAuthUser(admin, `reg-member-${run}@example.com`);
  viewerId = await createAuthUser(admin, `reg-viewer-${run}@example.com`);
  strangerId = await createAuthUser(admin, `reg-stranger-${run}@example.com`);
  owner = await userClient(ownerId);
  adminMember = await userClient(adminMemberId);
  member = await userClient(memberId);
  viewer = await userClient(viewerId);
  stranger = await userClient(strangerId);

  ws = (
    await owner`select public.create_workspace('Registryspace', ${uniqueSlug('reg')}) as id`
  )[0]!.id as string;
  await owner`
    insert into public.workspace_members (workspace_id, user_id, role, invited_by)
    values
      (${ws}, ${adminMemberId}, 'admin', ${ownerId}),
      (${ws}, ${memberId}, 'member', ${ownerId}),
      (${ws}, ${viewerId}, 'viewer', ${ownerId})
  `;
  // The stranger lives in a different tenant — the isolation probe.
  await stranger`select public.create_workspace('Elsewhere', ${uniqueSlug('else')})`;
});

afterAll(async () => {
  await Promise.all([
    admin.end(),
    owner.end(),
    adminMember.end(),
    member.end(),
    viewer.end(),
    stranger.end(),
  ]);
});

describe('spec categories RLS (0003)', () => {
  it('create_workspace seeded the seven built-in categories', async () => {
    const rows = await member`
      select name from public.spec_categories where workspace_id = ${ws} and built_in
      order by display_order
    `;
    expect(rows.map((r) => r.name)).toEqual([
      'Electrical',
      'Mechanical',
      'Performance',
      'Thermal',
      'Environmental',
      'Compliance',
      'General',
    ]);
  });

  it('an admin can add a custom category and every member can read it', async () => {
    const id = (
      await adminMember`
        insert into public.spec_categories (workspace_id, name, display_order, created_by)
        values (${ws}, 'Acoustics', 8, ${adminMemberId}) returning id
      `
    )[0]!.id as string;

    for (const client of [owner, adminMember, member, viewer]) {
      const rows = await client`select id from public.spec_categories where id = ${id}`;
      expect(rows.length).toBe(1);
    }
  });

  it('enforces unique (workspace_id, name)', async () => {
    const message = await expectDenied(
      () =>
        owner`insert into public.spec_categories (workspace_id, name) values (${ws}, 'Acoustics')`,
    );
    expect(message).toMatch(/duplicate key|unique/i);
  });

  it('an editor (member) cannot add a category — the write policy is owner/admin', async () => {
    const message = await expectDenied(
      () =>
        member`insert into public.spec_categories (workspace_id, name) values (${ws}, 'Sneaky')`,
    );
    expect(message).toMatch(/row-level security|denied|policy/i);
  });

  it('a viewer cannot add a category', async () => {
    await expectDenied(
      () =>
        viewer`insert into public.spec_categories (workspace_id, name) values (${ws}, 'Nope')`,
    );
  });

  it('a stranger in another tenant can neither read nor write the workspace categories', async () => {
    const rows = await stranger`select id from public.spec_categories where workspace_id = ${ws}`;
    expect(rows.length).toBe(0);
    await expectDenied(
      () =>
        stranger`insert into public.spec_categories (workspace_id, name) values (${ws}, 'Intruder')`,
    );
  });
});

describe('custom units RLS (0003)', () => {
  it('an admin can add a workspace unit; it reads alongside the global built-ins', async () => {
    const id = (
      await adminMember`
        insert into public.units (workspace_id, name, symbol, dimension, si_factor, custom, created_by)
        values (${ws}, 'Foot-pound', 'ft·lb', 'torque', 1.3558, true, ${adminMemberId})
        returning id
      `
    )[0]!.id as string;

    // The listUnits shape: global built-ins OR the workspace's rows.
    const combined = await member`
      select id, symbol, workspace_id from public.units
      where workspace_id is null or workspace_id = ${ws}
    `;
    expect(combined.some((r) => r.id === id)).toBe(true);
    // Built-ins are still there next to it (seeded torque unit, for one).
    expect(combined.some((r) => r.symbol === 'N·m' && r.workspace_id === null)).toBe(true);

    for (const client of [owner, member, viewer]) {
      const rows = await client`select id from public.units where id = ${id}`;
      expect(rows.length).toBe(1);
    }
  });

  it('an editor (member) cannot add a unit — the write policy is owner/admin', async () => {
    const message = await expectDenied(
      () =>
        member`
          insert into public.units (workspace_id, name, symbol, dimension, si_factor, custom)
          values (${ws}, 'Sneaky unit', 'sk', 'dimensionless', 1, true)
        `,
    );
    expect(message).toMatch(/row-level security|denied|policy/i);
  });

  it('a viewer cannot add a unit', async () => {
    await expectDenied(
      () =>
        viewer`
          insert into public.units (workspace_id, name, symbol, dimension, si_factor, custom)
          values (${ws}, 'Nope unit', 'np', 'dimensionless', 1, true)
        `,
    );
  });

  it('nobody can write a GLOBAL unit row (workspace_id null is owner-context only)', async () => {
    await expectDenied(
      () =>
        owner`
          insert into public.units (workspace_id, name, symbol, dimension, si_factor, custom)
          values (null, 'Fake global', 'fg', 'dimensionless', 1, false)
        `,
    );
  });

  it("a stranger cannot see or write another workspace's custom units", async () => {
    const rows = await stranger`select id from public.units where workspace_id = ${ws}`;
    expect(rows.length).toBe(0);
    await expectDenied(
      () =>
        stranger`
          insert into public.units (workspace_id, name, symbol, dimension, si_factor, custom)
          values (${ws}, 'Intruder unit', 'iu', 'dimensionless', 1, true)
        `,
    );
  });
});
