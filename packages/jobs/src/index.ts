/**
 * @arther/jobs — Trigger.dev durable tasks (ADR-006). Task IMPLEMENTATIONS live
 * in `./src/tasks` and run on Trigger.dev's compute; this barrel exposes only the
 * pure helpers and the task TYPES (payload/result), so apps import types + trigger
 * tasks by id (`tasks.trigger('generate-variants', payload)`) without pulling task
 * runtime — or the Trigger.dev SDK — into their bundle (IMPLEMENTATION_PLAN.md §7.7).
 *
 * Tasks: generate-variants (V.5), generate-document (G1.2), propagate-spec-change
 * (G1.2/G6.2), purge-deleted-workspaces (F8.7 daily cron).
 * Pending: dispatch-notifications, publish-pdf.
 *
 * The shared single-document generation runner (used by generate-document AND
 * the app's inline keyless fallback) is the `@arther/jobs/generation-runner`
 * subpath — kept out of this barrel so importing task types never drags the
 * runner (or @arther/ai-gateway) along.
 */
export {
  variantPromptFields,
  variantResolverEntries,
  type UnitSymbol,
} from './variant-generation';
export type { GenerateVariantsPayload, GenerateVariantsResult } from './tasks/generate-variants';
export type { GenerateDocumentPayload, GenerateDocumentResult } from './tasks/generate-document';
export type {
  PropagateSpecChangePayload,
  PropagateSpecChangeResult,
} from './tasks/propagate-spec-change';
