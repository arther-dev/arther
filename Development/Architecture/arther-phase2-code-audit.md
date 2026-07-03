# Arther — Phase 2 (Generation & Editing) Code Audit

**Date:** 2 July 2026 · **Status:** Complete · Companions: [`arther-phase2-tasks.md`](./arther-phase2-tasks.md) · [`arther-phase1-code-audit.md`](./arther-phase1-code-audit.md)

Method: same harness as the Phase 1 audit — four quality lenses (reuse, simplification, efficiency, altitude) plus a task-by-task conformance check of every G0–G8 acceptance criterion, run as five parallel audits over the Phase-2 surfaces (`ai-gateway`, `block-renderer`, `jobs`, the Phase-2 halves of `types`/`db`, the generate/editor/dashboard/settings surfaces, migrations 0004–0006 + 0018, tests). Quality findings were dedup'd and **fixed in the accompanying PR**; conformance gaps are recorded here as follow-up work.

---

## 1. Conformance vs `arther-phase2-tasks.md`

| Epic | Status | Notes |
|---|---|---|
| G0 Generation prerequisites | **Complete** | Document Types (built-in fork via 0017, originals canonical), sections schema, approval-role config, Brand Profiles (delete-guard implemented as archive-only + FK — equivalent), Briefs graph-mirrored with a shared edit surface. **Caveat: Quality Standards are inert** — CRUD only; constraints never injected into prompts nor evaluated at review. |
| G1 AI gateway & runtime | Partial | Single gateway call site with token/cost logging ✓; Zod→tool-use single source ✓; per-section progress persisted ✓. **Gaps:** document generation and propagation run **inline in server actions**, not on Trigger.dev — `packages/jobs/src/index.ts` lists `generate-document`/`propagate-spec-change` as "Pending" (the runtime exists and runs variants + the purge cron); progress is 2s polling only (Realtime is a TODO), and non-variant runs are awaited inline so the status page usually mounts on a finished run. |
| G2 AI Document Generator | Partial | Pre-flight ✓; section-scoped injection ✓; field-id-only token contract with app-side + DB-side zero-hallucination gates ✓ (layered by design); source taxonomy ✓; atomic commit ✓; placeholders block publish ✓. **Gaps:** no section-level retry (the `attempt` column is never incremented; a partial run can only be regenerated whole; failed sections are omitted, not error blocks); quality overrides unread and `qualityNotes` never passed; **component briefs are never injected** — only the product brief loads. |
| G3 Block model | **Complete** | 20-type check constraint, containers (children persisted in content JSONB; `parent_block_id` schema-ready — equivalent), all three reference tables, archive guards extended and tested, volume-tested staleness join. |
| G4 Visual Block Editor | Partial | Three-panel shell ✓; **renderers for all 20 types** off the one shared renderer ✓; TipTap with token as true atom ✓; cross-block ops ✓; find/replace excludes tokens (content-tree rewrite — equivalent to decorations); four search scopes + FTS projection ✓. **Gaps:** property editors for **12 of 20** types (accordion, step_wizard, warning/caution/note, snippet missing); only 5 types hand-insertable; one generic preview rather than distinct Portal/PDF preview modes (PDF degradation contracts deferred to C5/C6, acknowledged in-code). |
| G5 Auto-save & connectivity | **Complete** | Debounced saves, optimistic lock, localStorage-backed ordered save queue, always-visible indicator, block-level keep-mine/use-theirs, offline-blocked structural ops. Soft gap: conflict surfacing is reactive at save time; no proactive "who's editing" banner and the other editor is never named. |
| G6 Smart Spec Tracking | Partial | Staleness join + surfaces ✓; two-speed propagation honouring invariants 4/5 ✓ (inline, see G1); batch propagation per import session ✓; pre-commit impact ✓; working-copy isolation tested ✓; coverage report ✓; variant scaffold exceeded ✓. **Gaps:** **2 of 4 review-item types are schema-only** (`scalar_override_review_items`, `chart_configuration_flags` have no writers); no accept/modify/dismiss review modal (self-declared follow-up in `ActionQueue.tsx`); `domain_ownership_config` has **no admin UI** (SQL-only) and the fallback ladder omits the doc's "component default" step (code: product ▸ workspace-category ▸ doc-owner ▸ admin). |
| G7 Regeneration & placeholders | **Complete** | Single-block regen through the same contract + gates; placeholder fill offer with waiting count; brief-edit light staleness distinct from spec urgency. Scope note: spec-change-triggered regen is human-prompted (staleness flag + button), not automatic. |
| G8 Hardening | **Complete** | Commit idempotency guard + tests; all three analytics events; RLS probe extended to the Phase-2 tables; 120-block volume test; cost guardrails as per-member rate limit (equivalent at this scale) — and prompt caching existed but was **ineffective** (see fixes below). |

**Definition-of-done check:** the core loop is real — spec in → grounded Draft out (atomic, zero-hallucination-validated) → three-panel editing with offline-safe auto-save → field changes flagging the right owner on the dashboard, published content untouched. The misses cluster in the async runtime (inline instead of durable), the back half of G6's review taxonomy, and editor breadth (property editors / insertability).

### Top gaps, ranked (follow-up work)

1. ~~**Generation + propagation are not durable jobs (G1.2/G6.2)**~~ **RESOLVED 2026-07-03** — `generate-document` and `propagate-spec-change` are Trigger.dev tasks; the shared `@arther/jobs/generation-runner` serves both the durable path and the keyless inline fallback.
2. ~~**G6.4 half-missing**~~ **RESOLVED 2026-07-03** — both writers live in the shared propagation core (override items route to the override's setter with an `override_review` dashboard card; chart flags surface on the document page per the spec's not-a-review-item rule).
3. ~~**G6.5: no accept/modify/dismiss review modal**~~ **RESOLVED 2026-07-03** — the dashboard queue opens a before/after review dialog with Accept / Modify (deep-link) / Dismiss wired to the underlying item statuses per spec §4.5/§5.4.
4. ~~**G6.3**~~ **RESOLVED 2026-07-04** — `/settings/ownership` manages all three scopes, and migration 0033 adds the component scope so the ladder is the task doc's full order: product override ▸ component default ▸ workspace default ▸ document owner (▸ admin backstop).
5. ~~**G2.6: no section-level retry**~~ **RESOLVED 2026-07-04** — `retrySectionAction` regenerates a failed section of a partial run through the shared contract, splices blocks + references into the draft, bumps `attempt` honestly on every pass, and flips the run to succeeded when the last failure clears.
6. ~~**G4.2**~~ **RESOLVED 2026-07-04** — property editors for all 20 types (read-only fallback where the inspector can't faithfully edit rich children); 18 types hand-insertable via a grouped picker (chart deferred pending a table-field picker).
7. ~~**Quality Standards inert (G0.5/G2.2)**~~ **RESOLVED 2026-07-04** — type/section constraints feed the cached prompt prefix across all three generation paths, and a pure evaluator surfaces advisory-only Quality notes on documents in review.
8. ~~**G2.2: component briefs never reach generation**~~ **RESOLVED 2026-07-04** — the runner loads attached components' briefs in parallel, labels their fragments in the prompt, and attributes brief references to the right brief row.
9. ~~**G1.4: no Realtime progress**~~ **RESOLVED 2026-07-04** — migration 0034 + an env-gated postgres_changes wake signal (data path stays the RLS-scoped server action); polling remains the fallback and relaxes to a safety net when live. (The inline-await half was already fixed by the durable-first #162.)
10. ~~**G5.1**~~ **RESOLVED 2026-07-04** — save conflicts name the other editor, and a dismissible advisory banner surfaces recent same-document edits by another member.

Also noted: the §10 session log claims G1.2/G6.4/G6.5 more completely than the code supports — this report is the corrective record.

---

## 2. Quality findings — fixed in this PR

Three findings were flagged independently by three lenses each — the strongest convergence in either phase's audit:

- **The propagation engine was forked.** `propagateFieldChange` and `propagateImportBatch` were two ~250-line near-copies of the entire G6 write path (field snapshot, unit/version reads, diff insert, per-document plan/apply/anchor-advance, review-state upsert) — the core carrier of invariants 4/5, duplicated, with drift already observable (component-name scoping, version-read shape, documents-touched counting). Now ONE shared core (`loadFieldChangeContexts` + `applyDocumentPropagation`) with the fan-out policy — per-section action item vs per-assignee digest — as the only difference. The rewrite also fixed the accidental drift (workspace-scoped component names everywhere; `.limit(2)` version reads everywhere; unit lookup by id so global built-in units resolve) and de-N+1'd the path: bulk `field_change_diffs`/review-item inserts and parallel block updates.
- **The block-insert path was written four times.** add/paste/template each repeated load-everything → insert → splice → renumber-all; the editor repeated the client-side merge three times. Now one `insertContentsAfter` server helper over a narrow `listRevisionBlockIds` (no more fetching every block's content JSONB to insert one paragraph) and one `mergeByOrder` client helper.
- **Generation-context assembly was copy-pasted** between document generation and block regeneration (with the citable-gate already drifting vs the variant task's third copy). Now shared `unitSymbolMap` + `mapGenerationContext` exports in `ai-gateway`, used by both actions.

Efficiency:

- **`reorderBlocks` was one UPDATE per block** for the whole revision — a drag in a 100-block document was ~100 sequential RLS-checked writes, and every insert/paste paid it too. Now only rows whose position changes are written, in parallel (2 writes steady-state for a one-step move).
- **Prompt caching (G8.5) now actually engages.** The `cache_control` marker sat on a ~150-token rules block — below Anthropic's 1024-token cacheable minimum — while the large document-stable content (brief fragments, brand voice, constraints) was rebuilt into every section's user message at full input price. The stable material now lives in the system prefix behind the marker; the user message carries only section-specific content.
- **Bulk delete** authorizes once and deletes with one `.in()` instead of one full-auth server action per selected block; **post-commit reference writing** builds rows and bulk-inserts instead of re-loading the whole tree and inserting one row at a time.
- **Editor memoization:** outline build, find-match scan, and stale-ref sets were recomputed on every render — including per-mousemove drag ticks. Now `useMemo`.
- **Serial awaits → `Promise.all`** on the document page (which also queried `listMembers` twice) and the editor page; **`listActionItems`** gained a limit (was unbounded); **`loadBlockRegenContext`** stops loading every block's content to find one section header.
- **Missing index:** migration **0031** adds `block_brief_references (document_id)` — the one Phase-2 read (`listStaleBriefReferencesForDocument`, on every document/editor view) whose filter column had no index while every sibling table had one.
- **The edit-actions authorize preamble** was a hand-rolled copy of `authorizeAction` that still paid the redundant `workspace_members` query on every block save — rebuilt on the shared helper (the Phase-1 audit's fix, now covering the hottest write path).

Simplification / dead code:

- `listPreflightFields` re-implemented `loadGenerationFields`' three-query graph traversal → now a pure projection over it (`GenerationFieldRow` gained `required`).
- Deleted (all grep-verified dead): `listStaleSpecReferences` + its type (a second, unmaintained staleness join), the container-rules-as-data block in `block-content.ts` (redundant re-encoding of rules the schemas already enforce), `generationToolJsonSchema()` (gateway derives its own), `ActionItemMode`/`.mode` (anticipated a modal that doesn't exist).
- `generatedBlockSchema`'s seven copy-pasted wrappers and the triplicated safety-block schemas → small factories producing byte-identical schemas (AI contract unchanged, verified by the contract test).
- `REGENERATABLE_BLOCK_TYPES` is now one shared const (server action and editor button hardcoded the policy separately); `STANDARD_BRIEF_FRAGMENT_KEYS` is derived instead of hand-duplicated; `isUuid` replaces four hand-rolled `UUID_RE` copies on Phase-2 surfaces; the run-status projection is shared instead of duplicated between page and action; the stale "(G6.2b, deferred)" docstring is fixed.

## 3. Findings noted, not fixed (and why)

- **RESOLVED 2026-07-03** (migration 0032: the RPC writes brief/placeholder references transactionally and returns ordered block ids; both callers dropped the index alignment). Original finding: **brief/placeholder references were written outside the atomic commit by array-index alignment — at two call sites.** The 0018 RPC writes spec references transactionally but silently drops `briefKey`/`placeholderBriefKey`; callers re-load the tree and zip `blocks[i] → committed[i]`. The right fix is extending the RPC to take and write them in the same transaction (or return ordered block ids) — a migration + contract change, filed as follow-up rather than patched. The `generate-variants` task already carries an "unmappable blocks" guard, i.e. the fragility is known.
- **Four divergent rich-text traversals** (`blockPlainText`, `mapBlockText`, `rewriteSpecTokens`, `blockSpecFieldIds`): accordion/wizard prose and media captions are rewritten by propagation but never reach `blocks.text_content`, so workspace search and find/replace can't see them. The deep fix is one visitor with plain-text/find-replace/rewrite as folds — a behavior-changing refactor (search coverage widens) that deserves its own PR.
- **StatusPill adoption:** three Phase-2 surfaces hand-roll `import-status--*` pills whose modifiers don't exist in CSS (so lifecycle pills render base-styled) while the DS `StatusPill` sits unused. Needs its status axis extended + a visual pass — deferred as a UI change, not a cleanup.
- **Editor canvas calls the document-scope renderer per block** (duplicate `br-block-0` DOM ids; `toc` previews empty in edit mode) — wants a per-block renderer entry point; UI refactor, deferred.
- **Serial section generation** is a deliberate trade-off (it's what makes the prompt cache hit); revisit with bounded concurrency only if wall-clock becomes a problem.
- **Test-seed boilerplate** across ~23 `tests/db` files (document fixture seeding) — same test-hygiene PR as Phase 1's finding.

---

*Phase 2 code audit v1.0 — quality fixes applied in the same PR; conformance gaps are the prioritized follow-up list.*
