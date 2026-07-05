import js from '@eslint/js';
import tseslint from 'typescript-eslint';

/**
 * F1.6 — service-role discipline, lint half (pairs with the runtime half in
 * packages/db/src/guard.ts `scopedServiceQuery`).
 *
 * The invariant: service-role clients bypass RLS, so service-role query
 * building lives only behind `scopedServiceQuery()` inside @arther/db (and
 * the trusted job/server entry points that construct the client and hand it
 * straight to @arther/db functions). App code never grows a new ad-hoc
 * service-role data path.
 *
 * Every file that may import `createServiceClient` is listed EXPLICITLY —
 * adding a new consumer is a reviewed decision, not a drive-by import.
 * `*` stands in for the `[id]` dynamic route segment (square brackets are a
 * minimatch character class, so the literal path can't be globbed).
 */
const SERVICE_CLIENT_IMPORT_ALLOWLIST = [
  // Owns the factory, scopedServiceQuery, and every service-role query builder.
  'packages/db/**',
  // Durable tasks on Trigger.dev compute (ADR-006) — trusted server paths.
  'packages/jobs/**',
  // Portal's constrained service-role reader (anon has no RLS policies).
  'apps/portal/src/lib/portal-db.ts',
  // Cron entry point — constructs the client, hands it to @arther/db.
  'apps/app/src/app/api/cron/review-reminders/route.ts',
  // Server actions that construct the client for @arther/db calls.
  'apps/app/src/app/(shell)/specs/actions.ts',
  'apps/app/src/app/(shell)/specs/import/actions.ts',
  'apps/app/src/app/(shell)/specs/generate/actions.ts',
  'apps/app/src/app/(shell)/snippets/_lib/source-edit-reaction.ts',
  'apps/app/src/app/(shell)/documents/*/lifecycle-actions.ts',
  'apps/app/src/app/(shell)/documents/*/approval-actions.ts',
  'apps/app/src/app/(shell)/documents/*/comment-actions.ts',
  'apps/app/src/app/(shell)/documents/*/edit/actions.ts',
  'apps/app/src/app/(shell)/documents/*/embeds/actions.ts',
];

// F8.5 least-privilege responses: never `.select('*')` — every query names
// the columns it needs so responses can't widen into raw rows. Kept as a
// shared constant because later config objects that touch
// no-restricted-syntax REPLACE the whole array (per-rule last-wins), so each
// must re-include this selector.
const NO_SELECT_STAR = {
  selector: "CallExpression[callee.property.name='select'][arguments.0.value='*']",
  message: "Select explicit columns, never .select('*') — least-privilege responses (F8.5).",
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/dist/**',
      '**/coverage/**',
      'Design/**',
      'Development/**',
      'Features/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
      'no-restricted-syntax': ['error', NO_SELECT_STAR],
    },
  },
  {
    // F1.6 (a) — `createServiceClient` is import-restricted everywhere except
    // the explicit allowlist above. This is the enforceable half of "a
    // service-role query without workspace_id fails lint": you cannot build a
    // service-role query without first importing the factory, and the files
    // that may import it are exactly the ones that route queries through
    // @arther/db's scopedServiceQuery-wrapped functions (runtime half:
    // packages/db/src/guard.ts).
    ignores: SERVICE_CLIENT_IMPORT_ALLOWLIST,
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@arther/db',
              importNames: ['createServiceClient'],
              message:
                'Service-role queries bypass RLS and must stay behind scopedServiceQuery ' +
                '(F1.6). Call an @arther/db function from an allowlisted entry point instead ' +
                'of importing createServiceClient here; to add a legitimate consumer, extend ' +
                'SERVICE_CLIENT_IMPORT_ALLOWLIST in eslint.config.mjs with a comment.',
            },
          ],
        },
      ],
    },
  },
  {
    // F1.6 (b) — inside app code, the service client is a handle you pass to
    // @arther/db, never a query builder: no `service.from()/.rpc()/.storage`
    // and no chaining off `createServiceClient()` directly. `service` is the
    // repo-wide binding name for createServiceClient() results, so the
    // selector is precise in apps/** today (verified: zero other `service.*`
    // receivers). Honest limitation: this is a naming-convention check — a
    // service client bound to another name escapes it, and inside packages/db
    // no selector can distinguish the generic `client` parameter (user OR
    // service) without type information, so there the guard is (a) plus
    // scopedServiceQuery at runtime, not syntax.
    files: ['apps/**/*.{ts,tsx}'],
    ignores: [
      // Grandfathered: the only two pre-existing direct reads in app code
      // (workspace-scoped by document/user ids); migrate to @arther/db
      // helpers when next touched, then delete these entries.
      'apps/app/src/app/(shell)/snippets/_lib/source-edit-reaction.ts',
      'apps/app/src/app/(shell)/documents/*/embeds/actions.ts',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        NO_SELECT_STAR,
        {
          selector:
            "CallExpression[callee.object.name='service'][callee.property.name=/^(from|rpc|schema)$/]",
          message:
            'Do not build queries on the service client in app code — pass it to an ' +
            '@arther/db function so the query runs behind scopedServiceQuery (F1.6).',
        },
        {
          selector: "MemberExpression[object.name='service'][property.name='storage']",
          message:
            'Do not touch service-role storage from app code — wrap it in @arther/db (F1.6).',
        },
        {
          selector: "MemberExpression[object.callee.name='createServiceClient']",
          message:
            'Do not chain off createServiceClient() — pass the client to an @arther/db ' +
            'function so the query runs behind scopedServiceQuery (F1.6).',
        },
      ],
    },
  },
);
