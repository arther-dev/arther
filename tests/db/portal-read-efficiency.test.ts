import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthUser, uniqueSlug, userClient } from './helpers';

/**
 * 0037 probes — the portal read-efficiency RPCs. `portal_latest_snapshots`
 * returns exactly one row per (document, variant) publication line — the latest
 * non-archived snapshot, pre-joined to slugs/names — instead of the full
 * ever-growing publication history. `magic_link_access_counts` aggregates the
 * append-only access log to one row per link. Access-tier filtering stays in TS
 * by design, so `access_config` is returned raw.
 */

let admin: Sql;
let editor: Sql;
let editorId: string;
let ws: string;
let productId: string;
let documentId: string;
let rev1: string;
let rev2: string;

const tree = [{ type: 'paragraph', content: { alignment: 'left', nodes: [] } }];

beforeAll(async () => {
  admin = adminClient();
  const run = crypto.randomUUID().slice(0, 8);
  editorId = await createAuthUser(admin, `plsnap-editor-${run}@example.com`);
  editor = await userClient(editorId);

  ws = (await editor`select public.create_workspace('Latest Co', ${uniqueSlug('plsnap')}) as id`)[0]!
    .id as string;
  productId = (
    await editor`
      insert into public.products (workspace_id, name, created_by)
      values (${ws}, 'Sensor S1', ${editorId}) returning id
    `
  )[0]!.id as string;
  const docTypeId = (
    await editor`select id from public.document_types where workspace_id is null limit 1`
  )[0]!.id as string;
  documentId = (
    await editor`
      insert into public.documents (workspace_id, product_id, document_type_id, title, slug, owner_id, created_by)
      values (${ws}, ${productId}, ${docTypeId}, 'Sensor Datasheet', 'sensor', ${editorId}, ${editorId})
      returning id
    `
  )[0]!.id as string;

  // Two published revisions → two snapshots on the base line (1.0 then 2.0).
  rev1 = (
    await editor`
      insert into public.document_revisions (workspace_id, document_id, revision_number, state, created_by)
      values (${ws}, ${documentId}, 1, 'approved', ${editorId}) returning id
    `
  )[0]!.id as string;
  await admin`select public.publish_document(${rev1}, ${editorId}, ${admin.json(tree)}, '{}'::jsonb, 'one')`;
  rev2 = (
    await editor`
      insert into public.document_revisions (workspace_id, document_id, revision_number, state, created_by)
      values (${ws}, ${documentId}, 2, 'approved', ${editorId}) returning id
    `
  )[0]!.id as string;
  await admin`select public.publish_document(${rev2}, ${editorId}, ${admin.json(tree)}, '{}'::jsonb, 'two')`;
});

afterAll(async () => {
  await editor?.end();
  await admin?.end();
});

describe('portal_latest_snapshots (0037)', () => {
  it('returns one row per publication line — the latest version', async () => {
    const rows = await admin`select * from public.portal_latest_snapshots(${ws})`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.document_id).toBe(documentId);
    expect(rows[0]!.version).toBe('2.0');
    expect(rows[0]!.variant_id).toBeNull();
    expect(rows[0]!.document_slug).toBe('sensor');
    expect(rows[0]!.product_name).toBe('Sensor S1');
    expect(rows[0]!.workspace_slug).toBeTruthy();
  });

  it('skips archived snapshots (falls back to the previous live version)', async () => {
    await admin`
      update public.published_snapshots set archived_at = now(), archived_by = ${editorId}
      where document_id = ${documentId} and version = '2.0'
    `;
    const rows = await admin`select version from public.portal_latest_snapshots(${ws})`;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.version).toBe('1.0');
  });

  it('workspace-scoped by argument; portal-wide when null', async () => {
    const other = await admin`select version from public.portal_latest_snapshots(${crypto.randomUUID()})`;
    expect(other).toHaveLength(0);
    const all = await admin`select document_id from public.portal_latest_snapshots(null)`;
    expect(all.some((r) => r.document_id === documentId)).toBe(true);
  });
});

describe('magic_link_access_counts (0037)', () => {
  it('aggregates the append-only log to one row per link', async () => {
    const linkId = (
      await editor`
        insert into public.magic_links (workspace_id, document_id, email, type, token_hash, expires_at, created_by)
        values (${ws}, ${documentId}, 'reader@example.com', 'open', ${uniqueSlug('hash')}, now() + interval '7 days', ${editorId})
        returning id
      `
    )[0]!.id as string;
    await admin`
      insert into public.magic_link_access_logs (workspace_id, document_id, magic_link_id)
      values (${ws}, ${documentId}, ${linkId}),
             (${ws}, ${documentId}, ${linkId})
    `;
    const counts = await editor`select * from public.magic_link_access_counts(${documentId})`;
    expect(counts).toHaveLength(1);
    expect(counts[0]!.magic_link_id).toBe(linkId);
    expect(Number(counts[0]!.access_count)).toBe(2);
  });
});
