import {
  formatFieldValue,
  generatedSectionSchema,
  resolveGeneratedSection,
  type BlockType,
  type FieldResolver,
  type FieldType,
  type FieldValue,
  type GeneratedSection,
  type GenerationCommitBlock,
  type ResolvedField,
} from '@arther/types';
import type { AiGateway } from './index';

/**
 * G2.2 — the generation call shapes (the gateway's own note: "Phase 2 generation
 * adds its call shapes here, not a second client"). Per section: build the
 * prompt, force the model to return a `GeneratedSection` through the one tool,
 * then resolve its `field_id`-only tokens against the live spec graph
 * (`resolveGeneratedSection`, G2.5). A section whose tokens don't all resolve is
 * a zero-hallucination failure — it produces no blocks and is reported, so the
 * run is `partial` and the section can be retried (G2.6).
 *
 * Everything is injected (the gateway, the resolver, per-section hooks), so the
 * orchestrator is exhaustively unit-testable without a real model or DB. The app
 * supplies the real gateway + a resolver built from current field versions, and
 * hooks that persist `generation_run_sections` status (G1.4); after this returns
 * it commits the accumulated blocks via `commitGeneration` (0018).
 */

export interface ResolverEntry {
  fieldId: string;
  fieldVersionId: string;
  displayValue: string;
  unitId: string | null;
  productId: string;
  componentId: string | null;
}

/** Map field ids to their resolved current version — the `FieldResolver` the assembler calls. */
export function buildFieldResolver(entries: ReadonlyArray<ResolverEntry>): FieldResolver {
  const byId = new Map<string, ResolvedField>(
    entries.map((e) => [
      e.fieldId,
      {
        fieldVersionId: e.fieldVersionId,
        displayValue: e.displayValue,
        unitId: e.unitId,
        productId: e.productId,
        componentId: e.componentId,
      },
    ]),
  );
  return (fieldId) => byId.get(fieldId) ?? null;
}

export interface PromptField {
  fieldId: string;
  name: string;
  category: string;
  /** Current value, formatted, or '—' if empty. */
  value: string;
  /** 'product' or the owning component's name. */
  owner: string;
}

// --- Generation-context mapping ------------------------------------------------

/**
 * One spec field as `loadGenerationFields` (`@arther/db`) loads it — declared
 * structurally here so the gateway stays independent of the db package (its
 * `GenerationFieldRow` is assignable to this).
 */
export interface GenerationContextField {
  id: string;
  name: string;
  category: string;
  type: FieldType;
  value: FieldValue | null;
  unit_id: string | null;
  current_version_id: string | null;
  owner: 'product' | 'component';
  component_id: string | null;
  component_name: string | null;
}

/** Unit id → symbol lookup for display formatting. */
export function unitSymbolMap(
  units: ReadonlyArray<{ id: string; symbol: string }>,
): Map<string, string> {
  return new Map(units.map((u) => [u.id, u.symbol]));
}

export interface GenerationContextMapping {
  /** Only fields with a current version (a real value) are citable. */
  resolverEntries: ResolverEntry[];
  /** Every field, formatted for the prompt; callers filter per section. */
  promptFields: PromptField[];
  /** Field id → current version id — re-anchors the spec refs a result emits. */
  versionByField: Map<string, string>;
}

/**
 * Map the generation field rows + unit symbols to the shapes the generator
 * consumes: resolver entries (citable fields only), prompt field lines, and the
 * field → current-version map. The one implementation of the display and owner
 * conventions (`formatFieldValue` with the field's unit symbol; 'product' vs.
 * the owning component's name) shared by document runs and block regeneration.
 */
export function mapGenerationContext(
  fields: ReadonlyArray<GenerationContextField>,
  unitSymbol: ReadonlyMap<string, string>,
  productId: string,
): GenerationContextMapping {
  const display = (f: GenerationContextField) =>
    formatFieldValue(f.type, f.value, f.unit_id ? unitSymbol.get(f.unit_id) : undefined);

  const resolverEntries: ResolverEntry[] = fields
    .filter((f) => f.current_version_id !== null)
    .map((f) => ({
      fieldId: f.id,
      fieldVersionId: f.current_version_id as string,
      displayValue: display(f),
      unitId: f.unit_id,
      productId,
      componentId: f.component_id,
    }));

  const promptFields: PromptField[] = fields.map((f) => ({
    fieldId: f.id,
    name: f.name,
    category: f.category,
    value: display(f),
    owner: f.owner === 'component' ? (f.component_name ?? 'component') : 'product',
  }));

  return {
    resolverEntries,
    promptFields,
    versionByField: new Map(resolverEntries.map((e) => [e.fieldId, e.fieldVersionId])),
  };
}

export interface SectionPromptInput {
  documentTypeName: string;
  productName: string;
  sectionName: string;
  fields: PromptField[];
  briefFragments: { key: string; content: string }[];
  brandVoice?: string[];
  toneNotes?: string | null;
  qualityNotes?: string[];
  /**
   * G7.1 — when set, the prompt targets a single existing block for
   * regeneration instead of authoring a whole section: rewrite just this block
   * against the current spec values, returning one block of the same type.
   */
  focus?: { blockType: BlockType; currentText: string };
}

/**
 * Build the system + user prompt for one section (the slot-filler injection, §5.1).
 * Everything document-stable — the rules, document-type context, brief material
 * (product + component briefs, G2.2), brand voice, and editorial constraints
 * (the Quality Standard's notes, G0.5) — lives in the SYSTEM prompt, so a
 * multi-section run's sections share a byte-identical prefix large enough for
 * prompt caching to engage (G8.5). Only the section-specific content (the section
 * name, its mapped fields, a regen focus) rides in the user message.
 */
export function buildSectionPrompt(input: SectionPromptInput): { system: string; user: string } {
  const briefLines = input.briefFragments.length
    ? input.briefFragments.map((b) => `### ${b.key}\n${b.content}`).join('\n\n')
    : '(no brief fragments)';

  const system = [
    "You are Arther's documentation generator. You write ONE section of a technical document and return only structured blocks through the record_result tool.",
    'Rules:',
    "- Ground every specification value in the provided spec fields. To state a value, emit an inline spec_token referencing the field's id — never write the number, unit, or value as plain text.",
    "- If a value isn't in the provided fields, do not state it. Never invent or estimate values.",
    '- Use the brief material (the product brief and any component briefs, labeled by component) for narrative and context, not for specification values.',
    "- When a block's narrative is drawn from a brief fragment, set that block's source to 'brief' and its brief_key to the fragment's heading (the ### headings in the brief material).",
    '- Match the brand voice; keep prose clear and technical.',
    // Section-specific content lives in the user message (below), so this whole
    // system prompt stays byte-stable across a run's sections — that is what
    // prompt caching keys on.
    input.focus
      ? `- Rewrite ONLY the single ${input.focus.blockType} block described below so its prose reflects the current spec values; return exactly one ${input.focus.blockType} block, nothing else.`
      : '- Author blocks only for the section named in the request.',
    '',
    `Document type: ${input.documentTypeName}`,
    `Product: ${input.productName}`,
    '',
    'Brief material (product brief first; component fragments labeled by component):',
    briefLines,
    '',
    `Brand voice: ${input.brandVoice?.length ? input.brandVoice.join(', ') : '—'}`,
    ...(input.toneNotes ? [`Tone: ${input.toneNotes}`] : []),
    '',
    'Editorial constraints:',
    input.qualityNotes?.length ? input.qualityNotes.map((q) => `- ${q}`).join('\n') : '(none)',
  ].join('\n');

  const fieldLines = input.fields.length
    ? input.fields.map((f) => `- [${f.fieldId}] ${f.owner} · ${f.name} (${f.category}): ${f.value}`).join('\n')
    : '(no spec fields mapped to this section)';

  const user = [
    `Section: ${input.sectionName}`,
    '',
    'Available spec fields (cite by id with a spec_token):',
    fieldLines,
    ...(input.focus
      ? [
          '',
          `Block to rewrite (a ${input.focus.blockType}) — current text:`,
          input.focus.currentText.trim() || '(empty)',
        ]
      : []),
  ].join('\n');

  return { system, user };
}

export interface SectionPlan {
  /** generation_run_sections.id */
  sectionId: string;
  name: string;
  prompt: { system: string; user: string };
  /** G2.7 — required brief fragment keys this section needs but the brief leaves
   *  empty; each becomes a placeholder block (can't publish) instead of fabricated
   *  prose. The app resolves them to placeholder_brief_references after commit. */
  missingBriefKeys?: string[];
}

export interface SectionOutcome {
  sectionId: string;
  status: 'succeeded' | 'failed';
  blocks: GenerationCommitBlock[];
  unresolvedFieldIds: string[];
  error?: string;
}

/** Generate one section: structured call → resolve → zero-hallucination gate.
 *  `cacheSystem` marks the (stable) document context — rules, brief, brand voice —
 *  as a cacheable prefix (G8.5); set by multi-section document runs, left off for
 *  a one-off block regeneration. */
export async function generateSection(
  gateway: Pick<AiGateway, 'structured'>,
  plan: SectionPlan,
  resolve: FieldResolver,
  cacheSystem = false,
): Promise<SectionOutcome> {
  let section: GeneratedSection;
  try {
    section = await gateway.structured({
      schema: generatedSectionSchema,
      system: plan.prompt.system,
      user: plan.prompt.user,
      cacheSystem,
    });
  } catch (err) {
    return {
      sectionId: plan.sectionId,
      status: 'failed',
      blocks: [],
      unresolvedFieldIds: [],
      error: err instanceof Error ? err.message : 'generation failed',
    };
  }

  const { blocks, unresolvedFieldIds } = resolveGeneratedSection(section, resolve);
  if (unresolvedFieldIds.length > 0) {
    return {
      sectionId: plan.sectionId,
      status: 'failed',
      blocks: [],
      unresolvedFieldIds,
      error: `references unresolved fields: ${unresolvedFieldIds.join(', ')}`,
    };
  }
  return { sectionId: plan.sectionId, status: 'succeeded', blocks, unresolvedFieldIds: [] };
}

/** The structural section-header block a generated (or retried) section opens with. */
export function sectionHeaderBlock(name: string): GenerationCommitBlock {
  return {
    type: 'section_header',
    source: 'structural',
    content: { type: 'section_header', title: name },
    textContent: name,
  };
}

/**
 * G2.7 — a placeholder block standing in for a required-but-empty brief fragment.
 * A visible callout (never a fabricated value, invariant 6); marked source
 * `placeholder` so it can't be published, and tagged with the fragment key so the
 * app writes a placeholder_brief_reference (the G7.2 fill-offer reads it).
 */
export function placeholderBlock(briefKey: string): GenerationCommitBlock {
  const text = `This section needs the “${briefKey}” brief fragment — write it to generate this content.`;
  return {
    type: 'callout',
    source: 'placeholder',
    placeholderBriefKey: briefKey,
    content: {
      type: 'callout',
      variant: 'important',
      title: 'Brief fragment needed',
      content: { alignment: 'left', nodes: [{ type: 'text', text, marks: [] }] },
    },
    textContent: text,
  };
}

export interface GenerateDocumentDeps {
  gateway: Pick<AiGateway, 'structured'>;
  resolve: FieldResolver;
  sections: SectionPlan[];
  onSectionStart?: (sectionId: string) => Promise<void> | void;
  onSectionDone?: (outcome: SectionOutcome) => Promise<void> | void;
}

export interface GeneratedDocument {
  blocks: GenerationCommitBlock[];
  outcomes: SectionOutcome[];
  status: 'succeeded' | 'partial' | 'failed';
}

/**
 * Run every section in order, prepending a section header to each that
 * succeeds, and report the run status. `partial` = some sections succeeded;
 * `failed` = none did. The caller persists per-section status via the hooks and
 * commits `blocks` when at least one section succeeded.
 */
export async function generateDocument(deps: GenerateDocumentDeps): Promise<GeneratedDocument> {
  const blocks: GenerationCommitBlock[] = [];
  const outcomes: SectionOutcome[] = [];
  for (const plan of deps.sections) {
    await deps.onSectionStart?.(plan.sectionId);
    // Cache the stable rules prefix across the run's sections (G8.5).
    const outcome = await generateSection(deps.gateway, plan, deps.resolve, true);
    const placeholders = (plan.missingBriefKeys ?? []).map(placeholderBlock); // G2.7
    // A section contributes a header when it produced prose OR has placeholders.
    if (outcome.status === 'succeeded' || placeholders.length > 0) {
      blocks.push(sectionHeaderBlock(plan.name));
      if (outcome.status === 'succeeded') blocks.push(...outcome.blocks);
      blocks.push(...placeholders);
    }
    outcomes.push(outcome);
    await deps.onSectionDone?.(outcome);
  }
  const succeeded = outcomes.filter((o) => o.status === 'succeeded').length;
  const status = succeeded === outcomes.length ? 'succeeded' : succeeded === 0 ? 'failed' : 'partial';
  return { blocks, outcomes, status };
}

export interface BlockRegenPlan {
  /** The target block's type — the model must return one block of this type. */
  blockType: BlockType;
  prompt: { system: string; user: string };
}

export interface BlockRegenOutcome {
  status: 'succeeded' | 'failed';
  /** The replacement block, grounded and ready to write, when `succeeded`. */
  block?: GenerationCommitBlock;
  unresolvedFieldIds: string[];
  error?: string;
}

/**
 * G7.1 — regenerate a single block against the current spec graph, reusing the
 * one section contract (the model returns a `GeneratedSection`; we resolve its
 * tokens through the same zero-hallucination gate as `generateSection`, then take
 * the block of the target type). The caller replaces the existing block's content
 * + spec references with the result. Injected gateway/resolver → unit-testable
 * without a real model.
 */
export async function regenerateBlock(
  gateway: Pick<AiGateway, 'structured'>,
  plan: BlockRegenPlan,
  resolve: FieldResolver,
): Promise<BlockRegenOutcome> {
  const outcome = await generateSection(
    gateway,
    { sectionId: 'regen', name: plan.blockType, prompt: plan.prompt },
    resolve,
  );
  if (outcome.status === 'failed') {
    return {
      status: 'failed',
      unresolvedFieldIds: outcome.unresolvedFieldIds,
      error: outcome.error,
    };
  }
  // Prefer a block of the same type; fall back to the first block the model emitted.
  const block = outcome.blocks.find((b) => b.type === plan.blockType) ?? outcome.blocks[0];
  if (!block) {
    return { status: 'failed', unresolvedFieldIds: [], error: 'the model returned no block' };
  }
  return { status: 'succeeded', block, unresolvedFieldIds: [] };
}
