-- 0033 — component-scoped domain ownership (the missing G6.3 ladder step).
--
-- The phase-2 task doc's G6.3 fallback is four steps: per-product override ▸
-- component default ▸ workspace category map ▸ document owner (workspace admin
-- as the final backstop). 0006 shipped `domain_ownership_config` with only the
-- product and workspace-default arms; this adds the component arm: a config
-- row may scope to the component that OWNS the changed field
-- (`spec_fields.component_id`), sitting between the product override and the
-- workspace default. Scopes stay mutually exclusive — a row is a workspace
-- default (both null), a product override, or a component default, never two
-- at once — and singular per scope, mirroring the 0006 partial-unique indexes.

alter table public.domain_ownership_config
  add column component_id uuid references public.components(id) on delete cascade;

-- At most one scope per row: product override OR component default (neither = workspace default).
alter table public.domain_ownership_config
  add constraint doc_single_scope check (product_id is null or component_id is null);

-- One owner per (category, component) at component scope, mirroring doc_product_idx.
create unique index doc_component_idx
  on public.domain_ownership_config (workspace_id, field_category, component_id)
  where (component_id is not null);

-- The 0006 workspace-default arm keyed on `product_id is null` alone, so a
-- component row (product null, component set) would collide with the true
-- default. Recreate it over "no scope at all".
drop index public.doc_default_idx;
create unique index doc_default_idx
  on public.domain_ownership_config (workspace_id, field_category)
  where (product_id is null and component_id is null);
