import { describe, expect, it, vi } from 'vitest';
import type { GeneratedSection } from '@arther/types';
import type { AiGateway } from './index';
import {
  buildFieldResolver,
  buildSectionPrompt,
  generateDocument,
  generateSection,
  mapGenerationContext,
  regenerateBlock,
  unitSymbolMap,
  type GenerationContextField,
  type SectionPlan,
} from './generation';

const resolve = buildFieldResolver([
  { fieldId: 'F1', fieldVersionId: 'V1', displayValue: '36 V', unitId: 'U1', productId: 'P1', componentId: 'C1' },
]);

const plan = (sectionId: string): SectionPlan => ({
  sectionId,
  name: 'Electrical',
  prompt: { system: 'sys', user: 'usr' },
});

/** A gateway whose one `structured` call returns a canned section (or throws). */
const mockGateway = (impl: () => Promise<GeneratedSection>): Pick<AiGateway, 'structured'> =>
  ({ structured: impl as never }) as Pick<AiGateway, 'structured'>;

const sectionWith = (fieldId: string): GeneratedSection => ({
  section_name: 'Electrical',
  blocks: [
    {
      block_type: 'paragraph',
      source: 'spec',
      block: {
        type: 'paragraph',
        content: {
          alignment: 'left',
          nodes: [
            { type: 'text', text: 'Rated at ', marks: [] },
            { type: 'spec_token', field_id: fieldId, product_id: 'P1', component_id: 'C1' },
          ],
        },
      },
    },
  ],
});

describe('buildFieldResolver', () => {
  it('resolves known fields and returns null for unknown', () => {
    expect(resolve('F1')).toMatchObject({ fieldVersionId: 'V1', displayValue: '36 V' });
    expect(resolve('F404')).toBeNull();
  });
});

describe('buildSectionPrompt', () => {
  it('lists citable fields by id and forbids inventing values', () => {
    const { system, user } = buildSectionPrompt({
      documentTypeName: 'Datasheet',
      productName: 'Servo S2',
      sectionName: 'Electrical',
      fields: [{ fieldId: 'F1', name: 'Rated voltage', category: 'Electrical', value: '36 V', owner: 'product' }],
      briefFragments: [{ key: 'overview', content: 'A precision servo.' }],
      brandVoice: ['confident', 'precise'],
      toneNotes: null,
      qualityNotes: ['Keep sections under 200 words'],
    });
    expect(system).toMatch(/never write the number, unit, or value as plain text/i);
    expect(user).toContain('[F1] product · Rated voltage (Electrical): 36 V');
    // Document-stable material rides in the (cacheable) system prompt (G8.5).
    expect(system).toContain('A precision servo.');
    expect(system).toContain('confident, precise');
    expect(system).toContain('Keep sections under 200 words');
  });

  it('keeps the system prompt byte-stable across sections, with the section in the user message (G8.5)', () => {
    const base = {
      documentTypeName: 'Datasheet',
      productName: 'Servo S2',
      briefFragments: [{ key: 'overview', content: 'A precision servo.' }],
    };
    const a = buildSectionPrompt({
      ...base,
      sectionName: 'Electrical',
      fields: [{ fieldId: 'F1', name: 'Rated voltage', category: 'Electrical', value: '36 V', owner: 'product' }],
    });
    const b = buildSectionPrompt({
      ...base,
      sectionName: 'Mechanical',
      fields: [{ fieldId: 'F2', name: 'Mass', category: 'Mechanical', value: '1.2 kg', owner: 'product' }],
    });
    expect(a.system).toBe(b.system); // identical document context → a cacheable prefix
    expect(a.system).not.toContain('Electrical');
    expect(a.user).toContain('Electrical'); // section + its fields live in the user message
    expect(a.user).toContain('[F1]');
    expect(b.user).toContain('[F2]');
  });
});

describe('mapGenerationContext', () => {
  const field = (over: Partial<GenerationContextField>): GenerationContextField => ({
    id: 'F1',
    name: 'Rated voltage',
    category: 'Electrical',
    type: 'scalar',
    value: { value: 36 } as GenerationContextField['value'],
    unit_id: 'U1',
    current_version_id: 'V1',
    owner: 'product',
    component_id: null,
    component_name: null,
    ...over,
  });
  const units = unitSymbolMap([{ id: 'U1', symbol: 'V' }]);

  it('maps citable fields to resolver entries + the version map, and all fields to prompt lines', () => {
    const { resolverEntries, promptFields, versionByField } = mapGenerationContext(
      [field({}), field({ id: 'F2', name: 'Max torque', current_version_id: null, unit_id: null })],
      units,
      'P1',
    );
    // Only the field with a current version is citable.
    expect(resolverEntries).toEqual([
      { fieldId: 'F1', fieldVersionId: 'V1', displayValue: '36 V', unitId: 'U1', productId: 'P1', componentId: null },
    ]);
    expect(versionByField).toEqual(new Map([['F1', 'V1']]));
    // Every field appears in the prompt list (empty ones show as '—').
    expect(promptFields.map((f) => f.fieldId)).toEqual(['F1', 'F2']);
    expect(promptFields[0]).toMatchObject({ value: '36 V', owner: 'product' });
  });

  it("labels component-owned fields with the component's name", () => {
    const { promptFields } = mapGenerationContext(
      [
        field({ id: 'F3', owner: 'component', component_id: 'C1', component_name: 'Gearbox' }),
        field({ id: 'F4', owner: 'component', component_id: 'C2', component_name: null }),
      ],
      units,
      'P1',
    );
    expect(promptFields.map((f) => f.owner)).toEqual(['Gearbox', 'component']);
  });
});

describe('generateSection', () => {
  it('resolves a section the model returns into grounded blocks', async () => {
    const outcome = await generateSection(mockGateway(async () => sectionWith('F1')), plan('S1'), resolve);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.blocks).toHaveLength(1);
    expect(outcome.blocks[0]!.specRefs).toEqual([{ fieldId: 'F1' }]);
  });

  it('fails the section when a cited field does not resolve (zero-hallucination)', async () => {
    const outcome = await generateSection(mockGateway(async () => sectionWith('F404')), plan('S1'), resolve);
    expect(outcome.status).toBe('failed');
    expect(outcome.unresolvedFieldIds).toEqual(['F404']);
    expect(outcome.blocks).toEqual([]);
  });

  it('fails the section when the gateway throws', async () => {
    const outcome = await generateSection(
      mockGateway(async () => {
        throw new Error('model unavailable');
      }),
      plan('S1'),
      resolve,
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('model unavailable');
  });

  it('does not cache the prefix for a one-off section by default (H.6 cost guardrail)', async () => {
    let cacheSystem: boolean | undefined;
    const gateway: Pick<AiGateway, 'structured'> = {
      structured: (async (req: { cacheSystem?: boolean }) => {
        cacheSystem = req.cacheSystem;
        return sectionWith('F1');
      }) as never,
    };
    await generateSection(gateway, plan('S1'), resolve); // default cacheSystem
    expect(cacheSystem).toBe(false); // a single call can't reuse a cached prefix
  });
});

describe('generateDocument', () => {
  it('runs sections in order, prepends a header to each success, and reports partial', async () => {
    const onSectionStart = vi.fn();
    const onSectionDone = vi.fn();
    let call = 0;
    const gateway = mockGateway(async () => {
      call += 1;
      return call === 1 ? sectionWith('F1') : sectionWith('F404'); // 2nd section hallucinates
    });
    const result = await generateDocument({
      gateway,
      resolve,
      sections: [plan('S1'), plan('S2')],
      onSectionStart,
      onSectionDone,
    });
    expect(result.status).toBe('partial');
    // First section: header + its paragraph. Second produced nothing.
    expect(result.blocks.map((b) => b.type)).toEqual(['section_header', 'paragraph']);
    expect(result.outcomes.map((o) => o.status)).toEqual(['succeeded', 'failed']);
    expect(onSectionStart).toHaveBeenCalledTimes(2);
    expect(onSectionDone).toHaveBeenCalledTimes(2);
  });

  it('reports failed when no section succeeds', async () => {
    const result = await generateDocument({
      gateway: mockGateway(async () => sectionWith('F404')),
      resolve,
      sections: [plan('S1')],
    });
    expect(result.status).toBe('failed');
    expect(result.blocks).toEqual([]);
  });

  it('emits a placeholder block for a missing required brief key (G2.7)', async () => {
    const result = await generateDocument({
      gateway: mockGateway(async () => sectionWith('F1')), // section succeeds
      resolve,
      sections: [{ ...plan('S1'), missingBriefKeys: ['overview'] }],
    });
    expect(result.blocks.map((b) => b.type)).toEqual(['section_header', 'paragraph', 'callout']);
    const placeholder = result.blocks.find((b) => b.source === 'placeholder');
    expect(placeholder?.placeholderBriefKey).toBe('overview');
  });

  it('a failed section with a missing brief key still yields a header + placeholder', async () => {
    const result = await generateDocument({
      gateway: mockGateway(async () => sectionWith('F404')), // zero-hallucination fail → no prose
      resolve,
      sections: [{ ...plan('S1'), missingBriefKeys: ['overview'] }],
    });
    expect(result.blocks.map((b) => b.type)).toEqual(['section_header', 'callout']);
    expect(result.blocks.find((b) => b.source === 'placeholder')?.placeholderBriefKey).toBe('overview');
  });

  it('requests prompt caching for every section of a run (H.6 cost guardrail)', async () => {
    // Caching the byte-stable rules prefix (buildSectionPrompt) is what keeps a
    // multi-section run's token cost proportionate (architecture §13). Pair with
    // the byte-stable-prefix test above: stable prefix + cacheSystem=true = a hit.
    const cacheFlags: (boolean | undefined)[] = [];
    const gateway: Pick<AiGateway, 'structured'> = {
      structured: (async (req: { cacheSystem?: boolean }) => {
        cacheFlags.push(req.cacheSystem);
        return sectionWith('F1');
      }) as never,
    };
    await generateDocument({ gateway, resolve, sections: [plan('S1'), plan('S2'), plan('S3')] });
    expect(cacheFlags).toEqual([true, true, true]);
  });
});

describe('buildSectionPrompt — single-block focus (G7.1)', () => {
  it('targets one block and includes its current text', () => {
    const { system, user } = buildSectionPrompt({
      documentTypeName: 'Datasheet',
      productName: 'Servo S2',
      sectionName: 'Electrical',
      fields: [{ fieldId: 'F1', name: 'Rated voltage', category: 'Electrical', value: '36 V', owner: 'product' }],
      briefFragments: [],
      focus: { blockType: 'paragraph', currentText: 'The servo is rated at 36 V.' },
    });
    expect(system).toMatch(/Rewrite ONLY the single paragraph block/i);
    expect(system).not.toMatch(/Author blocks only for this section/i);
    expect(user).toContain('Block to rewrite (a paragraph) — current text:');
    expect(user).toContain('The servo is rated at 36 V.');
  });
});

describe('regenerateBlock (G7.1)', () => {
  const regenPlan = { blockType: 'paragraph' as const, prompt: { system: 'sys', user: 'usr' } };

  it('returns a grounded replacement block of the target type', async () => {
    const outcome = await regenerateBlock(mockGateway(async () => sectionWith('F1')), regenPlan, resolve);
    expect(outcome.status).toBe('succeeded');
    expect(outcome.block?.type).toBe('paragraph');
    expect(outcome.block?.specRefs).toEqual([{ fieldId: 'F1' }]);
  });

  it('fails (no block) when a cited field does not resolve (zero-hallucination)', async () => {
    const outcome = await regenerateBlock(mockGateway(async () => sectionWith('F404')), regenPlan, resolve);
    expect(outcome.status).toBe('failed');
    expect(outcome.block).toBeUndefined();
    expect(outcome.unresolvedFieldIds).toEqual(['F404']);
  });

  it('fails when the gateway throws', async () => {
    const outcome = await regenerateBlock(
      mockGateway(async () => {
        throw new Error('model unavailable');
      }),
      regenPlan,
      resolve,
    );
    expect(outcome.status).toBe('failed');
    expect(outcome.error).toContain('model unavailable');
  });
});
