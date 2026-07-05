import Link from 'next/link';
import { roleAllows } from '@arther/authz';
import {
  getActiveWorkspace,
  listCategories,
  listComponents,
  listDomainOwnership,
  listMembers,
  listProducts,
} from '@arther/db';
import { AppShell, EmptyState } from '@arther/ui';
import { getSupabaseServer } from '../../../../lib/supabase/server';
import { CATEGORIES } from '../../specs/shared';
import { DefaultOwnershipTable, ScopedOwners } from './OwnershipForms';

/**
 * G6.3 — Settings → Domain ownership (spec §3.4): the workspace-level matrix
 * mapping spec field categories to the engineers who review them, plus
 * per-product overrides that take precedence. This is what makes automated
 * review routing possible; with nothing configured, review items fall back to
 * the document owner, then the workspace admin. Owner/admin only (canDo
 * 'workspace.manage' + 0006 `doc_write` RLS defence-in-depth).
 */
export default async function DomainOwnershipPage() {
  const supabase = await getSupabaseServer();
  if (!supabase) {
    return (
      <AppShell>
        <EmptyState
          title="Domain ownership"
          description="Assign the reviewers each spec category routes to here once the environment is provisioned."
        />
      </AppShell>
    );
  }

  const workspace = await getActiveWorkspace(supabase);
  if (!workspace) {
    return (
      <AppShell>
        <EmptyState
          title="Create your workspace first"
          description="Domain ownership lives inside a workspace — set yours up and come back."
          primaryAction={
            <Link className="ui-btn ui-btn--primary" href="/welcome">
              Create workspace
            </Link>
          }
        />
      </AppShell>
    );
  }

  if (!roleAllows(workspace.role, 'workspace.manage')) {
    return (
      <AppShell>
        <EmptyState
          title="Domain ownership"
          description="Only workspace owners and admins can manage domain ownership."
        />
      </AppShell>
    );
  }

  const [entries, members, products, components, workspaceCategories] = await Promise.all([
    listDomainOwnership(supabase, workspace.id),
    listMembers(supabase, workspace.id),
    listProducts(supabase, workspace.id),
    listComponents(supabase, workspace.id),
    listCategories(supabase, workspace.id),
  ]);
  // F5.1 — the workspace's spec_categories rows are the base matrix (custom
  // categories included); the seed constant is only the empty-list fallback.
  // Categories configured on fields/entries but off the list stay editable.
  const base =
    workspaceCategories.length > 0 ? workspaceCategories.map((c) => c.name) : CATEGORIES;
  const categories = [
    ...base,
    ...[...new Set(entries.map((e) => e.fieldCategory))].filter((c) => !base.includes(c)),
  ];
  const memberOptions = members.map((m) => ({ userId: m.user_id, label: m.name ?? m.email }));

  return (
    <AppShell>
      <div className="specs-content">
        <p className="specs-grid__meta">
          <Link href="/settings">← Settings</Link>
        </p>
        <h1 className="specs-title">Domain ownership</h1>
        <p className="specs-grid__meta">
          When a spec change flags document prose for review, the review item routes to the
          category&apos;s owner: product-specific owner first, then the changed field&apos;s
          component default, then the workspace default here, then the document owner, then a
          workspace admin. Leaving everything unassigned is fine — reviews go to the document
          owner.
        </p>

        <section className="specs-section">
          <h2 className="specs-section__title">Workspace defaults</h2>
          <DefaultOwnershipTable
            categories={categories}
            members={memberOptions}
            entries={entries}
            productCount={products.length}
          />
        </section>

        <section className="specs-section">
          <h2 className="specs-section__title">Product-specific owners</h2>
          <p className="specs-grid__meta">
            A product-specific owner takes precedence over everything else for that category.
            Clearing one reverts the product to the next ladder step.
          </p>
          <ScopedOwners
            scope="product"
            categories={categories}
            members={memberOptions}
            options={products.map((p) => ({ id: p.id, name: p.name }))}
            entries={entries}
          />
        </section>

        <section className="specs-section">
          <h2 className="specs-section__title">Component defaults</h2>
          <p className="specs-grid__meta">
            When the changed field belongs to a shared component, its component default outranks
            the workspace default — the engineer who owns the component reviews its fields
            wherever they surface (0033 ladder step).
          </p>
          <ScopedOwners
            scope="component"
            categories={categories}
            members={memberOptions}
            options={components.map((c) => ({ id: c.id, name: c.name }))}
            entries={entries}
          />
        </section>
      </div>
    </AppShell>
  );
}
