'use client';

import { useActionState, useState } from 'react';
import { fieldTypeSchema } from '@arther/types';
import { Button, TextField } from '@arther/ui';
import { createFieldAction, type SpecsFormState } from './actions';

/** Sentinel for the "+ New category…" option — matched in createFieldAction. */
const NEW_CATEGORY = '__new__';

export function AddFieldForm({
  ownerKind,
  ownerId,
  categories,
}: {
  ownerKind: 'product' | 'component';
  ownerId: string;
  /** The workspace's `spec_categories` names (listCategories) — not the seed constant. */
  categories: string[];
}) {
  const [state, action, pending] = useActionState<SpecsFormState, FormData>(createFieldAction, {});
  const [type, setType] = useState('scalar');
  const [category, setCategory] = useState(categories[0] ?? NEW_CATEGORY);
  const needsOptions = type === 'enum' || type === 'multi_enum';
  return (
    <form action={action} className="specs-form specs-form--row" noValidate>
      <input type="hidden" name="ownerKind" value={ownerKind} />
      <input type="hidden" name="ownerId" value={ownerId} />
      <TextField
        id={`field-name-${ownerId}`}
        name="name"
        label="Field name"
        placeholder="Rated voltage"
      />
      <div className="ui-field">
        <label className="ui-field__label" htmlFor={`field-type-${ownerId}`}>
          Type
        </label>
        <select
          id={`field-type-${ownerId}`}
          name="type"
          className="ui-field__input"
          value={type}
          onChange={(e) => setType(e.target.value)}
        >
          {fieldTypeSchema.options.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
      </div>
      {needsOptions ? (
        <TextField
          id={`field-options-${ownerId}`}
          name="options"
          label="Options"
          placeholder="IP65, IP67, IP68"
          hint="Comma-separated; shared across all products using this field."
        />
      ) : null}
      <div className="ui-field">
        <label className="ui-field__label" htmlFor={`field-category-${ownerId}`}>
          Category
        </label>
        <select
          id={`field-category-${ownerId}`}
          name="category"
          className="ui-field__input"
          value={category}
          onChange={(e) => setCategory(e.target.value)}
        >
          {categories.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
          <option value={NEW_CATEGORY}>+ New category…</option>
        </select>
      </div>
      {category === NEW_CATEGORY ? (
        <TextField
          id={`field-new-category-${ownerId}`}
          name="newCategory"
          label="New category"
          placeholder="Acoustics"
          hint="Added to the workspace list — owners/admins only."
        />
      ) : null}
      <Button type="submit" size="sm" disabled={pending} data-arther-spotlight="add-field">
        {pending ? 'Adding…' : 'Add field'}
      </Button>
      {state.error ? <p className="ui-field__error">{state.error}</p> : null}
    </form>
  );
}
