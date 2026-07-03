import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Sql } from 'postgres';
import { adminClient, createAuthIdentity, createAuthUser } from './helpers';

/**
 * Migration 0035 probes — the Phase-1 audit's F2 DB gaps.
 *
 * F2.2: a provider sign-in (auth.identities INSERT, mimicking GoTrue) must
 * link a public.auth_providers row to the same public.users row — the table
 * was previously a dead end with no writer.
 *
 * F2 mirror drift: auth.users email/full_name changes must re-mirror to
 * public.users (handle_new_user is INSERT-only), without clobbering a name
 * the user customised app-side.
 */

let admin: Sql;

beforeAll(() => {
  admin = adminClient();
});

afterAll(async () => {
  await admin?.end();
});

function email(prefix: string): string {
  return `${prefix}-${crypto.randomUUID().slice(0, 8)}@example.com`;
}

describe('identity providers (0035): auth.identities -> auth_providers', () => {
  it('signup with the email provider creates a linked auth_providers row', async () => {
    const uid = await createAuthUser(admin, email('ip-email'));
    // GoTrue's email provider writes provider_id = the auth.users id.
    await createAuthIdentity(admin, uid, 'email', uid);

    const rows = await admin`
      select provider, provider_user_id from public.auth_providers where user_id = ${uid}
    `;
    expect(rows).toEqual([{ provider: 'email', provider_user_id: uid }]);
  });

  it('Google sign-in links an auth_providers row to the same users row (F2.2 acceptance)', async () => {
    const uid = await createAuthUser(admin, email('ip-google'));
    const sub = `google-sub-${crypto.randomUUID().slice(0, 8)}`;
    await createAuthIdentity(admin, uid, 'google', sub);

    const rows = await admin`
      select ap.provider, ap.provider_user_id
      from public.auth_providers ap
      join public.users u on u.id = ap.user_id
      where u.id = ${uid}
    `;
    expect(rows).toEqual([{ provider: 'google', provider_user_id: sub }]);
  });

  it('a second linked provider adds a second row for the same user', async () => {
    const uid = await createAuthUser(admin, email('ip-multi'));
    await createAuthIdentity(admin, uid, 'email', uid);
    await createAuthIdentity(admin, uid, 'google', `google-sub-${crypto.randomUUID().slice(0, 8)}`);

    const rows = await admin`
      select provider from public.auth_providers where user_id = ${uid} order by provider
    `;
    expect(rows.map((r) => r.provider)).toEqual(['email', 'google']);
  });

  it('defensively recreates the public.users mirror if it is missing (race guard)', async () => {
    const addr = email('ip-race');
    const uid = await createAuthUser(admin, addr);
    // Simulate the mirror row being absent when the identity write lands.
    await admin`delete from public.users where id = ${uid}`;

    await createAuthIdentity(admin, uid, 'google', `google-sub-${crypto.randomUUID().slice(0, 8)}`);

    const users = await admin`select email from public.users where id = ${uid}`;
    expect(users).toHaveLength(1);
    expect(users[0]!.email).toBe(addr);
    const providers = await admin`
      select provider from public.auth_providers where user_id = ${uid}
    `;
    expect(providers.map((r) => r.provider)).toEqual(['google']);
  });
});

describe('profile re-mirror (0035): auth.users UPDATE -> public.users', () => {
  it('re-mirrors an auth.users email change to public.users', async () => {
    const uid = await createAuthUser(admin, email('ip-remail'));
    const next = email('ip-remail-next');
    await admin`update auth.users set email = ${next} where id = ${uid}`;

    const rows = await admin`select email from public.users where id = ${uid}`;
    expect(rows[0]!.email).toBe(next);
  });

  it('re-mirrors a full_name change to public.users.name', async () => {
    const uid = await createAuthUser(admin, email('ip-rename'));
    // Inline jsonb literal: a JS-string parameter round-trips through
    // postgres.js as a double-encoded jsonb string, which would hide full_name.
    await admin`
      update auth.users
         set raw_user_meta_data = '{"full_name": "New Name"}'::jsonb
       where id = ${uid}
    `;

    const rows = await admin`select name from public.users where id = ${uid}`;
    expect(rows[0]!.name).toBe('New Name');
  });

  it('an email change does not clobber a name the user customised app-side', async () => {
    const uid = await createAuthUser(admin, email('ip-custom'));
    await admin`update public.users set name = 'Custom App Name' where id = ${uid}`;
    await admin`update auth.users set email = ${email('ip-custom-next')} where id = ${uid}`;

    const rows = await admin`select name from public.users where id = ${uid}`;
    expect(rows[0]!.name).toBe('Custom App Name');
  });
});
