'use client';

import { useActionState } from 'react';
import { Button, TextField } from '@arther/ui';
import {
  createCategoryAction,
  createUnitAction,
  type SpecRegistryFormState,
} from './actions';

export function AddCategoryForm() {
  const [state, action, pending] = useActionState<SpecRegistryFormState, FormData>(
    createCategoryAction,
    {},
  );
  return (
    <form action={action} className="specs-form specs-form--row" noValidate>
      <TextField id="registry-category-name" name="name" label="Category name" placeholder="Acoustics" />
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? 'Adding…' : 'Add category'}
      </Button>
      {state.error ? <p className="ui-field__error">{state.error}</p> : null}
      {state.done ? <span className="specs-grid__meta">Added.</span> : null}
    </form>
  );
}

export function AddUnitForm({ dimensions }: { dimensions: string[] }) {
  const [state, action, pending] = useActionState<SpecRegistryFormState, FormData>(
    createUnitAction,
    {},
  );
  return (
    <form action={action} className="specs-form specs-form--row" noValidate>
      <TextField id="registry-unit-name" name="name" label="Unit name" placeholder="Foot-pound" />
      <TextField id="registry-unit-symbol" name="symbol" label="Symbol" placeholder="ft·lb" />
      <div className="ui-field">
        <label className="ui-field__label" htmlFor="registry-unit-dimension">
          Dimension
        </label>
        {/* Datalist: pick an existing registry dimension (keeps conversion
            grouping intact) or type a new one for a new physical quantity. */}
        <input
          id="registry-unit-dimension"
          name="dimension"
          className="ui-field__input"
          list="registry-dimensions"
          placeholder="torque"
        />
        <datalist id="registry-dimensions">
          {dimensions.map((d) => (
            <option key={d} value={d} />
          ))}
        </datalist>
      </div>
      <TextField
        id="registry-unit-si-factor"
        name="siFactor"
        label="Factor to SI base"
        placeholder="1.3558"
        hint="Multiplier converting a value in this unit to the dimension's SI base unit."
      />
      <Button type="submit" size="sm" disabled={pending}>
        {pending ? 'Adding…' : 'Add unit'}
      </Button>
      {state.error ? <p className="ui-field__error">{state.error}</p> : null}
      {state.done ? <span className="specs-grid__meta">Added.</span> : null}
    </form>
  );
}
