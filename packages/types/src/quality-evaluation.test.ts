import { describe, expect, it } from 'vitest';
import type { BlockContent } from './block-content';
import {
  evaluateQualityStandards,
  formatQualityNotes,
  mergeQualityConstraints,
  parseQualityRule,
  type QualityBlock,
} from './quality-evaluation';
import type { QualityConstraint } from './quality-standard';

const words = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

const paragraph = (text: string): BlockContent => ({
  type: 'paragraph',
  content: { alignment: 'left', nodes: [{ type: 'text', text, marks: [] }] },
});
const header = (title: string): BlockContent => ({ type: 'section_header', title });

let nextId = 0;
const block = (content: BlockContent, type = content.type): QualityBlock => ({
  id: `b${nextId++}`,
  type: type as QualityBlock['type'],
  content,
});

/** Two sections: Overview (10 words) and Specs (30 words + a callout). */
const tree = (): QualityBlock[] => [
  block(header('Overview')),
  block(paragraph(words(10))),
  block(header('Specs')),
  block(paragraph(words(30))),
  block({ type: 'callout', variant: 'important', title: 'Note', content: { alignment: 'left', nodes: [{ type: 'text', text: words(20), marks: [] }] } }),
];

const c = (partial: Partial<QualityConstraint> & { rule: string }): QualityConstraint => ({
  scope: 'global',
  ...partial,
});

describe('parseQualityRule', () => {
  it('splits key: value and normalizes the key', () => {
    expect(parseQualityRule(' Max_Words : 150 ')).toEqual({ key: 'max_words', value: '150' });
  });
  it('returns null for free-text rules', () => {
    expect(parseQualityRule('no marketing superlatives')).toBeNull();
    expect(parseQualityRule(': 150')).toBeNull();
  });
});

describe('mergeQualityConstraints', () => {
  it('pins overrides to their section and replaces same-key section constraints', () => {
    const merged = mergeQualityConstraints(
      [
        c({ rule: 'max_words: 150' }),
        c({ scope: 'section', target: 'Overview', rule: 'max_words: 100' }),
        c({ scope: 'section', target: 'Overview', rule: 'require_block_type: callout' }),
      ],
      [{ sectionName: 'Overview', constraints: [c({ rule: 'max_words: 200' })] }],
    );
    // The standard's Overview max_words is replaced; the global + the other
    // Overview constraint survive; the override is section-pinned.
    expect(merged).toHaveLength(3);
    expect(merged.filter((x) => x.rule === 'max_words: 100')).toHaveLength(0);
    expect(merged.at(-1)).toMatchObject({ scope: 'section', target: 'Overview', rule: 'max_words: 200' });
  });
});

describe('formatQualityNotes', () => {
  it('labels scope and appends the description', () => {
    expect(
      formatQualityNotes([
        c({ rule: 'max_words: 150', description: 'keep sections tight' }),
        c({ scope: 'section', target: 'Specs', rule: 'require_block_type: spec_table' }),
        c({ scope: 'block_type', target: 'callout', rule: 'max_words: 40' }),
      ]),
    ).toEqual([
      'All sections: max_words: 150 — keep sections tight',
      'Section “Specs”: require_block_type: spec_table',
      'callout blocks: max_words: 40',
    ]);
  });
});

describe('evaluateQualityStandards', () => {
  it('flags sections over a global max_words, with block references', () => {
    const blocks = tree();
    const findings = evaluateQualityStandards(blocks, [c({ rule: 'max_words: 25' })]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ sectionName: 'Specs', scope: 'global' });
    // Prose blocks of the Specs section (header excluded).
    expect(findings[0]!.blockIds).toHaveLength(2);
  });

  it('lets a section-scoped constraint shadow the global one for its section', () => {
    const findings = evaluateQualityStandards(tree(), [
      c({ rule: 'max_words: 25' }),
      c({ scope: 'section', target: 'Specs', rule: 'max_words: 100' }),
    ]);
    expect(findings).toHaveLength(0);
  });

  it('checks min_words and max_blocks per section', () => {
    const findings = evaluateQualityStandards(tree(), [
      c({ scope: 'section', target: 'Overview', rule: 'min_words: 20' }),
      c({ scope: 'section', target: 'Specs', rule: 'max_blocks: 1' }),
    ]);
    expect(findings.map((f) => f.rule).sort()).toEqual(['max_blocks: 1', 'min_words: 20']);
  });

  it('handles require/forbid block types at section and document scope', () => {
    const findings = evaluateQualityStandards(tree(), [
      c({ scope: 'section', target: 'Overview', rule: 'require_block_type: callout' }),
      c({ rule: 'require_block_type: spec_table' }),
      c({ rule: 'forbid_block_type: callout' }),
    ]);
    expect(findings.map((f) => f.message)).toEqual([
      'Section “Overview” is missing a required callout block.',
      'The document is missing a required spec_table block.',
      'The document contains 1 callout block the standard forbids.',
    ]);
    expect(findings[2]!.blockIds).toHaveLength(1);
  });

  it('applies block_type word budgets per block', () => {
    const findings = evaluateQualityStandards(tree(), [
      c({ scope: 'block_type', target: 'callout', rule: 'max_words: 10' }),
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ scope: 'block_type', sectionName: 'Specs' });
  });

  it('skips free-text and malformed rules instead of guessing', () => {
    expect(
      evaluateQualityStandards(tree(), [
        c({ rule: 'no marketing superlatives' }),
        c({ rule: 'max_words: soon' }),
        c({ rule: 'require_conditions_column: true' }),
      ]),
    ).toEqual([]);
  });
});
