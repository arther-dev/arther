import Link from 'next/link';
import { roleAllows } from '@arther/authz';
import { getActiveWorkspace, listCategories, listCustomUnits, listUnits } from '@arther/db';
import { AppShell, EmptyState } from '@arther/ui';
import { getSupabaseServer } from '../../../../lib/supabase/server';
import { AddCategoryForm, AddUnitForm } from './SpecRegistryForms';

/**
 * F5.1 Settings → Spec registry: the workspace's field categories
 * (`spec_categories`, seeded by 0003 + admin additions) and custom units
 * (§3.6 unit registry — global built-ins plus workspace-scoped rows).
 * Owner/admin only: canDo 'workspace.manage' here, and the 0003 write RLS
 * (`categories_write`, `units_write`) enforces the same boundary at the row.
 * Categories can also be created in-place from the add-field forms (admins);
 * this page is the registry's home: list + add.
 */
export default async function SpecRegistryPage() {
  const supabase = await getSupabaseServer();
  if (!supabase) {
    return (
      <AppShell>
        <EmptyState
          title="Spec registry"
          description="Manage field categories and custom units here once the environment is provisioned."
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
          description="The spec registry lives inside a workspace — set yours up and come back."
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
          title="Spec registry"
          description="Only workspace owners and admins can manage categories and custom units."
        />
      </AppShell>
    );
  }

  const [categories, customUnits, allUnits] = await Promise.all([
    listCategories(supabase, workspace.id),
    listCustomUnits(supabase, workspace.id),
    listUnits(supabase, workspace.id),
  ]);
  const dimensions = [...new Set(allUnits.map((u) => u.dimension))].sort();

  return (
    <AppShell>
      <div className="specs-content">
        <p className="specs-grid__meta">
          <Link href="/settings">← Settings</Link>
        </p>
        <h1 className="specs-title">Spec registry</h1>
        <p className="specs-grid__meta">
          The vocabulary spec fields are built from: the workspace&apos;s field categories and any
          custom units alongside the built-in unit registry. Custom entries appear in every field
          form, import review, and ownership matrix automatically.
        </p>

        <section className="specs-section">
          <h2 className="specs-section__title">Field categories</h2>
          {categories.length === 0 ? (
            <p className="specs-grid__meta">No categories yet — add the first one below.</p>
          ) : (
            <ul className="specs-form" aria-label="Field categories">
              {categories.map((c) => (
                <li key={c.id} className="specs-release">
                  {c.name}
                  {c.built_in ? (
                    <span className="specs-release__tag">built-in</span>
                  ) : (
                    <span className="specs-release__tag">custom</span>
                  )}
                </li>
              ))}
            </ul>
          )}
          <AddCategoryForm />
        </section>

        <section className="specs-section">
          <h2 className="specs-section__title">Custom units</h2>
          <p className="specs-grid__meta">
            The built-in registry (volts, newton metres, …) is global and always available; add a
            workspace unit when your specs need one it doesn&apos;t cover.
          </p>
          {customUnits.length === 0 ? (
            <p className="specs-grid__meta">No custom units yet.</p>
          ) : (
            <table className="specs-grid">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Symbol</th>
                  <th scope="col">Dimension</th>
                  <th scope="col">SI factor</th>
                </tr>
              </thead>
              <tbody>
                {customUnits.map((u) => (
                  <tr key={u.id}>
                    <td>{u.name}</td>
                    <td>{u.symbol}</td>
                    <td className="specs-grid__meta">{u.dimension}</td>
                    <td className="specs-grid__meta">{u.si_factor}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <AddUnitForm dimensions={dimensions} />
        </section>
      </div>
    </AppShell>
  );
}
