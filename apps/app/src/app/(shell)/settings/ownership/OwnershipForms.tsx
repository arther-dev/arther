'use client';

import { useActionState } from 'react';
import {
  clearDomainOwnerAction,
  setDomainOwnerAction,
  type OwnershipFormState,
} from './actions';

/**
 * G6.3 — the domain-ownership matrix forms (spec §3.4 "Workspace Settings →
 * Domain Ownership"): one owner picker per category at workspace-default scope,
 * plus optional per-product override rows that take precedence over the
 * default. Plain form posts to the admin-gated server actions; errors render
 * inline per row.
 */

export interface MemberOption {
  userId: string;
  label: string;
}

export interface ScopeOption {
  id: string;
  name: string;
}

export interface OwnershipEntry {
  fieldCategory: string;
  productId: string | null;
  /** Component-default scope (0033). null = not component-scoped. */
  componentId: string | null;
  ownerUserId: string;
}

const EMPTY: OwnershipFormState = {};

function OwnerSelect({
  members,
  defaultValue,
  id,
}: {
  members: MemberOption[];
  defaultValue?: string;
  id: string;
}) {
  return (
    <select
      id={id}
      name="owner"
      className="ui-field__input"
      defaultValue={defaultValue ?? ''}
      aria-label="Owner"
    >
      <option value="" disabled>
        Pick an owner…
      </option>
      {members.map((m) => (
        <option key={m.userId} value={m.userId}>
          {m.label}
        </option>
      ))}
    </select>
  );
}

/** One category row of the workspace-default matrix: picker + Save / Clear. */
function DefaultOwnerRow({
  category,
  current,
  members,
  overrideCount,
  productCount,
}: {
  category: string;
  current: string | null;
  members: MemberOption[];
  overrideCount: number;
  productCount: number;
}) {
  const [setState, setAction, setPending] = useActionState(setDomainOwnerAction, EMPTY);
  const [clearState, clearAction, clearPending] = useActionState(clearDomainOwnerAction, EMPTY);
  const error = setState.error ?? clearState.error;

  return (
    <tr>
      <th scope="row">{category}</th>
      <td>
        <form action={setAction} className="specs-form--row">
          <input type="hidden" name="category" value={category} />
          <OwnerSelect id={`own-${category}`} members={members} defaultValue={current ?? ''} />
          <button type="submit" className="ui-btn ui-btn--secondary ui-btn--sm" disabled={setPending}>
            Save
          </button>
        </form>
        {error ? (
          <p className="ui-field__error" role="status">
            {error}
          </p>
        ) : null}
      </td>
      <td>
        {current ? (
          <form action={clearAction}>
            <input type="hidden" name="category" value={category} />
            <button type="submit" className="ui-btn ui-btn--ghost ui-btn--sm" disabled={clearPending}>
              Clear
            </button>
          </form>
        ) : (
          <span className="specs-grid__meta">unassigned</span>
        )}
      </td>
      <td className="specs-grid__meta">
        {overrideCount} of {productCount}
      </td>
    </tr>
  );
}

export function DefaultOwnershipTable({
  categories,
  members,
  entries,
  productCount,
}: {
  categories: string[];
  members: MemberOption[];
  entries: OwnershipEntry[];
  productCount: number;
}) {
  const defaults = new Map(
    entries
      .filter((e) => e.productId === null && e.componentId === null)
      .map((e) => [e.fieldCategory, e.ownerUserId]),
  );
  const overrideCounts = new Map<string, number>();
  for (const e of entries) {
    if (e.productId !== null) {
      overrideCounts.set(e.fieldCategory, (overrideCounts.get(e.fieldCategory) ?? 0) + 1);
    }
  }
  return (
    <table className="specs-grid">
      <thead>
        <tr>
          <th scope="col">Category</th>
          <th scope="col">Default owner</th>
          <th scope="col" aria-label="Clear" />
          <th scope="col">Products with overrides</th>
        </tr>
      </thead>
      <tbody>
        {categories.map((category) => (
          <DefaultOwnerRow
            key={category}
            category={category}
            current={defaults.get(category) ?? null}
            members={members}
            overrideCount={overrideCounts.get(category) ?? 0}
            productCount={productCount}
          />
        ))}
      </tbody>
    </table>
  );
}

/**
 * A scoped-owner list + add form, shared by the product-override and
 * component-default sections (spec §3.4 + the 0033 ladder step) — the two
 * differ only in which entity scopes the row and the form field it posts.
 */
export function ScopedOwners({
  scope,
  categories,
  members,
  options,
  entries,
}: {
  scope: 'product' | 'component';
  categories: string[];
  members: MemberOption[];
  options: ScopeOption[];
  entries: OwnershipEntry[];
}) {
  const [addState, addAction, addPending] = useActionState(setDomainOwnerAction, EMPTY);
  const [clearState, clearAction, clearPending] = useActionState(clearDomainOwnerAction, EMPTY);
  const scopeId = (e: OwnershipEntry) => (scope === 'product' ? e.productId : e.componentId);
  const scoped = entries.filter((e) => scopeId(e) !== null);
  const optionName = new Map(options.map((o) => [o.id, o.name]));
  const memberLabel = new Map(members.map((m) => [m.userId, m.label]));
  const noun = scope === 'product' ? 'Product' : 'Component';

  return (
    <>
      {scoped.length > 0 ? (
        <ul className="specs-form" aria-label={`${noun}-specific owners`}>
          {scoped.map((o) => (
            <li key={`${o.fieldCategory}:${scopeId(o)}`} className="specs-release">
              <span>{optionName.get(scopeId(o)!) ?? noun}</span>
              <span className="specs-release__tag">{o.fieldCategory}</span>
              <span className="specs-grid__meta">
                {memberLabel.get(o.ownerUserId) ?? 'Unknown member'}
              </span>
              <form action={clearAction}>
                <input type="hidden" name="category" value={o.fieldCategory} />
                <input type="hidden" name={scope} value={scopeId(o)!} />
                <button
                  type="submit"
                  className="ui-btn ui-btn--ghost ui-btn--sm"
                  disabled={clearPending}
                >
                  Clear
                </button>
              </form>
            </li>
          ))}
        </ul>
      ) : (
        <p className="specs-grid__meta">
          {scope === 'product'
            ? 'No product-specific owners — every product uses the fallback ladder.'
            : 'No component defaults — component-owned fields use the workspace defaults above.'}
        </p>
      )}
      {clearState.error ? (
        <p className="ui-field__error" role="status">
          {clearState.error}
        </p>
      ) : null}

      {options.length > 0 ? (
        <form action={addAction} className="specs-form--row">
          <select name={scope} className="ui-field__input" defaultValue="" aria-label={noun}>
            <option value="" disabled>
              {noun}…
            </option>
            {options.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
          <select name="category" className="ui-field__input" defaultValue="" aria-label="Category">
            <option value="" disabled>
              Category…
            </option>
            {categories.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
          <OwnerSelect id={`own-add-${scope}`} members={members} />
          <button type="submit" className="ui-btn ui-btn--primary ui-btn--sm" disabled={addPending}>
            Set owner
          </button>
        </form>
      ) : (
        <p className="specs-grid__meta">Create a {scope} to add {scope}-specific owners.</p>
      )}
      {addState.error ? (
        <p className="ui-field__error" role="status">
          {addState.error}
        </p>
      ) : null}
    </>
  );
}
