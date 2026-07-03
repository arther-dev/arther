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

export interface ProductOption {
  id: string;
  name: string;
}

export interface OwnershipEntry {
  fieldCategory: string;
  productId: string | null;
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
    entries.filter((e) => e.productId === null).map((e) => [e.fieldCategory, e.ownerUserId]),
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

/** The per-product override list + the add-override form (spec §3.4). */
export function ProductOverrides({
  categories,
  members,
  products,
  entries,
}: {
  categories: string[];
  members: MemberOption[];
  products: ProductOption[];
  entries: OwnershipEntry[];
}) {
  const [addState, addAction, addPending] = useActionState(setDomainOwnerAction, EMPTY);
  const [clearState, clearAction, clearPending] = useActionState(clearDomainOwnerAction, EMPTY);
  const overrides = entries.filter((e) => e.productId !== null);
  const productName = new Map(products.map((p) => [p.id, p.name]));
  const memberLabel = new Map(members.map((m) => [m.userId, m.label]));

  return (
    <>
      {overrides.length > 0 ? (
        <ul className="specs-form" aria-label="Product-specific owners">
          {overrides.map((o) => (
            <li key={`${o.fieldCategory}:${o.productId}`} className="specs-release">
              <span>{productName.get(o.productId!) ?? 'Product'}</span>
              <span className="specs-release__tag">{o.fieldCategory}</span>
              <span className="specs-grid__meta">
                {memberLabel.get(o.ownerUserId) ?? 'Unknown member'}
              </span>
              <form action={clearAction}>
                <input type="hidden" name="category" value={o.fieldCategory} />
                <input type="hidden" name="product" value={o.productId!} />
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
          No product-specific owners — every product uses the workspace defaults above.
        </p>
      )}
      {clearState.error ? (
        <p className="ui-field__error" role="status">
          {clearState.error}
        </p>
      ) : null}

      {products.length > 0 ? (
        <form action={addAction} className="specs-form--row">
          <select name="product" className="ui-field__input" defaultValue="" aria-label="Product">
            <option value="" disabled>
              Product…
            </option>
            {products.map((p) => (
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
          <OwnerSelect id="own-add-override" members={members} />
          <button type="submit" className="ui-btn ui-btn--primary ui-btn--sm" disabled={addPending}>
            Set owner
          </button>
        </form>
      ) : (
        <p className="specs-grid__meta">Create a product to add product-specific owners.</p>
      )}
      {addState.error ? (
        <p className="ui-field__error" role="status">
          {addState.error}
        </p>
      ) : null}
    </>
  );
}
