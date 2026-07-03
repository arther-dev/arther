import type { BlockContent } from './block-content';
import type { BlockType } from './document-types';
import { blockPlainText } from './generation-assembly';
import { attributeSections } from './propagation';
import type { QualityConstraint, QualityConstraintScope } from './quality-standard';

/**
 * G0.5/G2.2 — Quality Standards, applied. Two pure consumers of the stored
 * `QualityConstraint` model (quality-standard.ts):
 *
 *  - **Injection** (`mergeQualityConstraints` + `formatQualityNotes`): turn the
 *    Document Type's standard plus its sections' `quality_overrides` (0004) into
 *    the `qualityNotes` lines `buildSectionPrompt` renders as editorial
 *    constraints. The merged list is document-stable — every section's overrides
 *    ride in it, labeled — so the system prompt stays byte-identical across a
 *    run's sections and prompt caching (G8.5) keeps engaging.
 *  - **Advisory evaluation** (`evaluateQualityStandards`): structural/readability
 *    checks over a committed block tree at review time. ADVISORY ONLY — findings
 *    inform reviewers and never block approval (generator spec §4.4).
 *
 * A constraint's `rule` is free text; the machine-checkable subset is the
 * `key: value` grammar the model documents ('max_words: 150'). Recognized keys:
 *
 *  - `max_words` / `min_words` (integer) — word budget for the scoped unit:
 *    per section for global/section scope (the spec's "section length limits"),
 *    per block for block_type scope.
 *  - `max_blocks` (integer) — block count per section (global/section scope).
 *  - `require_block_type` (a block type) — the document (global) or the target
 *    section must contain at least one such block.
 *  - `forbid_block_type` (a block type) — no such block in the document (global)
 *    or the target section.
 *
 * Anything else (e.g. 'require_conditions_column: true', voice/mood rules) is
 * injected into the prompt verbatim but skipped by the evaluator — it checks
 * only what it can check honestly. Precedence: a section-scoped constraint
 * shadows a global constraint with the same rule key for that section, and a
 * section's `quality_overrides` replace the standard's section-scoped
 * constraints with the same target + rule key.
 */

export interface ParsedQualityRule {
  key: string;
  value: string;
}

/** Split a `key: value` rule; null when the rule doesn't follow the grammar. */
export function parseQualityRule(rule: string): ParsedQualityRule | null {
  const at = rule.indexOf(':');
  if (at <= 0) return null;
  const key = rule.slice(0, at).trim().toLowerCase();
  const value = rule.slice(at + 1).trim();
  if (!key || !value) return null;
  return { key, value };
}

export interface SectionQualityOverrides {
  sectionName: string;
  constraints: QualityConstraint[];
}

const ruleKey = (c: QualityConstraint) => parseQualityRule(c.rule)?.key ?? c.rule.trim().toLowerCase();
const sameName = (a: string | undefined, b: string) =>
  (a ?? '').trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Merge a standard's constraints with per-section `quality_overrides` (0004)
 * into one flat, document-stable list. Each override is pinned to its section
 * (scope 'section', target = the section's name — that is what a section-level
 * override means, whatever scope the stored row carries) and REPLACES a standard
 * constraint that is section-scoped to the same section with the same rule key.
 * Global constraints stay listed; the per-section shadowing is applied at
 * evaluation (and expressed to the model by the section label on the line).
 */
export function mergeQualityConstraints(
  standard: ReadonlyArray<QualityConstraint>,
  overrides: ReadonlyArray<SectionQualityOverrides>,
): QualityConstraint[] {
  const pinned: QualityConstraint[] = overrides.flatMap((o) =>
    o.constraints.map((c) => ({
      scope: 'section' as const,
      target: o.sectionName,
      rule: c.rule,
      ...(c.description !== undefined ? { description: c.description } : {}),
    })),
  );
  const overridden = new Set(pinned.map((c) => `${c.target?.trim().toLowerCase()}|${ruleKey(c)}`));
  const kept = standard.filter(
    (c) =>
      c.scope !== 'section' ||
      !overridden.has(`${c.target?.trim().toLowerCase()}|${ruleKey(c)}`),
  );
  return [...kept, ...pinned];
}

/** One prompt line per constraint (buildSectionPrompt adds the list dash). */
export function formatQualityNotes(constraints: ReadonlyArray<QualityConstraint>): string[] {
  return constraints.map((c) => {
    const label =
      c.scope === 'global'
        ? 'All sections'
        : c.scope === 'section'
          ? `Section “${c.target ?? '?'}”`
          : `${c.target ?? '?'} blocks`;
    return `${label}: ${c.rule}${c.description ? ` — ${c.description}` : ''}`;
  });
}

// --- Advisory evaluation (review surface) -------------------------------------

export interface QualityBlock {
  id: string;
  type: BlockType;
  content: BlockContent;
  /** `blocks.text_content` when the caller has it; falls back to blockPlainText. */
  textContent?: string | null;
}

export interface QualityFinding {
  scope: QualityConstraintScope;
  target?: string;
  rule: string;
  /** The section the finding is attributed to, when sectional. */
  sectionName?: string;
  message: string;
  /** The offending blocks (empty for a missing-required finding). */
  blockIds: string[];
}

const countWords = (text: string) => text.split(/\s+/).filter(Boolean).length;

const blockWords = (b: QualityBlock) =>
  countWords(b.textContent ?? blockPlainText(b.content));

interface Applicable {
  constraint: QualityConstraint;
  parsed: ParsedQualityRule;
}

function intValue(p: ParsedQualityRule): number | null {
  const n = Number.parseInt(p.value, 10);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/** Evaluate one sectional constraint against one section's blocks. */
function evaluateSectional(
  { constraint, parsed }: Applicable,
  sectionName: string,
  blocks: QualityBlock[],
): QualityFinding | null {
  const prose = blocks.filter((b) => b.type !== 'section_header');
  const base = { scope: constraint.scope, rule: constraint.rule, sectionName } as const;
  const target = constraint.target !== undefined ? { target: constraint.target } : {};
  switch (parsed.key) {
    case 'max_words': {
      const limit = intValue(parsed);
      if (limit === null) return null;
      const words = prose.reduce((sum, b) => sum + blockWords(b), 0);
      if (words <= limit) return null;
      return {
        ...base,
        ...target,
        message: `Section “${sectionName}” runs ${words} words — over the ${limit}-word limit.`,
        blockIds: prose.map((b) => b.id),
      };
    }
    case 'min_words': {
      const floor = intValue(parsed);
      if (floor === null) return null;
      const words = prose.reduce((sum, b) => sum + blockWords(b), 0);
      if (words >= floor) return null;
      return {
        ...base,
        ...target,
        message: `Section “${sectionName}” has ${words} words — under the ${floor}-word minimum.`,
        blockIds: prose.map((b) => b.id),
      };
    }
    case 'max_blocks': {
      const limit = intValue(parsed);
      if (limit === null) return null;
      if (prose.length <= limit) return null;
      return {
        ...base,
        ...target,
        message: `Section “${sectionName}” has ${prose.length} blocks — over the limit of ${limit}.`,
        blockIds: prose.map((b) => b.id),
      };
    }
    case 'require_block_type': {
      if (constraint.scope !== 'section') return null; // global handled document-wide
      if (blocks.some((b) => b.type === parsed.value)) return null;
      return {
        ...base,
        ...target,
        message: `Section “${sectionName}” is missing a required ${parsed.value} block.`,
        blockIds: [],
      };
    }
    case 'forbid_block_type': {
      if (constraint.scope !== 'section') return null; // global handled document-wide
      const offending = blocks.filter((b) => b.type === parsed.value);
      if (offending.length === 0) return null;
      return {
        ...base,
        ...target,
        message: `Section “${sectionName}” contains ${offending.length} ${parsed.value} block${offending.length === 1 ? '' : 's'} the standard forbids.`,
        blockIds: offending.map((b) => b.id),
      };
    }
    default:
      return null; // free-text rule — injected into the prompt, not machine-checked
  }
}

/**
 * Evaluate the machine-checkable constraints against a block tree. Sections are
 * attributed by the shared `attributeSections` (nearest preceding
 * section_header). Pure and advisory — the caller renders findings, nothing
 * blocks on them.
 */
export function evaluateQualityStandards(
  blocks: ReadonlyArray<QualityBlock>,
  constraints: ReadonlyArray<QualityConstraint>,
): QualityFinding[] {
  const applicable: Applicable[] = [];
  for (const constraint of constraints) {
    const parsed = parseQualityRule(constraint.rule);
    if (parsed) applicable.push({ constraint, parsed });
  }
  if (applicable.length === 0 || blocks.length === 0) return [];

  const sectionByBlock = attributeSections(blocks.map((b) => ({ id: b.id, content: b.content })));
  const sections = new Map<string, QualityBlock[]>();
  for (const block of blocks) {
    const name = sectionByBlock.get(block.id) ?? 'Document';
    const list = sections.get(name) ?? [];
    list.push(block);
    sections.set(name, list);
  }

  const findings: QualityFinding[] = [];
  const globals = applicable.filter((a) => a.constraint.scope === 'global');
  const sectionScoped = applicable.filter((a) => a.constraint.scope === 'section');
  const byBlockType = applicable.filter((a) => a.constraint.scope === 'block_type');

  // Sectional rules, with per-section precedence: a section-scoped constraint
  // shadows a global one with the same rule key for its section.
  for (const [sectionName, sectionBlocks] of sections) {
    const own = sectionScoped.filter((a) => sameName(a.constraint.target, sectionName));
    const shadowed = new Set(own.map((a) => a.parsed.key));
    for (const a of [...own, ...globals.filter((g) => !shadowed.has(g.parsed.key))]) {
      const finding = evaluateSectional(a, sectionName, sectionBlocks);
      if (finding) findings.push(finding);
    }
  }

  // Document-wide require/forbid (global scope).
  for (const { constraint, parsed } of globals) {
    if (parsed.key === 'require_block_type' && !blocks.some((b) => b.type === parsed.value)) {
      findings.push({
        scope: 'global',
        rule: constraint.rule,
        message: `The document is missing a required ${parsed.value} block.`,
        blockIds: [],
      });
    }
    if (parsed.key === 'forbid_block_type') {
      const offending = blocks.filter((b) => b.type === parsed.value);
      if (offending.length > 0) {
        findings.push({
          scope: 'global',
          rule: constraint.rule,
          message: `The document contains ${offending.length} ${parsed.value} block${offending.length === 1 ? '' : 's'} the standard forbids.`,
          blockIds: offending.map((b) => b.id),
        });
      }
    }
  }

  // Per-block word budgets (block_type scope).
  for (const { constraint, parsed } of byBlockType) {
    if (parsed.key !== 'max_words' && parsed.key !== 'min_words') continue;
    const bound = intValue(parsed);
    if (bound === null || !constraint.target) continue;
    for (const block of blocks) {
      if (block.type !== constraint.target) continue;
      const words = blockWords(block);
      const over = parsed.key === 'max_words' && words > bound;
      const under = parsed.key === 'min_words' && words < bound;
      if (!over && !under) continue;
      findings.push({
        scope: 'block_type',
        target: constraint.target,
        rule: constraint.rule,
        sectionName: sectionByBlock.get(block.id) ?? 'Document',
        message: over
          ? `A ${block.type} block runs ${words} words — over the ${bound}-word limit for ${constraint.target} blocks.`
          : `A ${block.type} block has ${words} words — under the ${bound}-word minimum for ${constraint.target} blocks.`,
        blockIds: [block.id],
      });
    }
  }

  return findings;
}
