'use client';

import { useState, type ReactNode } from 'react';
import Link from 'next/link';
import {
  CALLOUT_VARIANTS,
  CHART_TYPES,
  IMAGE_WIDTHS,
  SPEC_TABLE_UNIT_PREFERENCES,
  TEXT_ALIGNMENTS,
  type BlockContent,
} from '@arther/types';

/**
 * G4.2 — the inspector's per-type property editors: a block's structural
 * attributes (the rich-text *content* is edited in the canvas via TipTap, G4.3).
 * Each change produces a new `BlockContent` and commits it through the same
 * editor-gated save path (re-validated by `blockContentSchema`).
 *
 * Covers every type with editable structure: the prose family, the leaf
 * data/media types (spec_table column config, chart config, toc, code,
 * image/video/gif/hotspot), the containers (accordion panels / wizard steps —
 * add, remove, reorder, rename, plus their plain paragraph children) and the
 * safety trio (one shared editor). `snippet` is informative only — a live embed
 * is managed through its own library/override flow, not edited here. The
 * field/source pickers (spec_table rows, chart table field) are follow-up slices.
 *
 * Mounted with a `key` of the block id, so local text state resets on selection.
 */

// Narrowed content shapes for the container editors.
type AccordionContent = Extract<BlockContent, { type: 'accordion' }>;
type AccordionSection = AccordionContent['sections'][number];
type StepWizardContent = Extract<BlockContent, { type: 'step_wizard' }>;
type WizardStep = StepWizardContent['steps'][number];
type SafetyContent = Extract<BlockContent, { type: 'warning' | 'caution' | 'note' }>;
/** What an accordion section / wizard step may hold (a superset of SafetyChild). */
type ContainerChild = AccordionSection['children'][number];

export function BlockProperties({
  content,
  onCommit,
  documentId,
  blockId,
}: {
  content: BlockContent;
  onCommit: (next: BlockContent) => void;
  /** For links out of the inspector (snippet embed controls); optional. */
  documentId?: string;
  blockId?: string;
}) {
  switch (content.type) {
    case 'section_header':
      return <TextProp label="Title" value={content.title} onCommit={(v) => onCommit({ ...content, title: v })} />;

    case 'heading':
      return (
        <SelectProp
          label="Level"
          value={String(content.level)}
          options={[
            ['2', 'Heading 2'],
            ['3', 'Heading 3'],
          ]}
          onChange={(v) => onCommit({ ...content, level: Number(v) === 3 ? 3 : 2 })}
        />
      );

    case 'callout':
      return (
        <>
          <SelectProp
            label="Style"
            value={content.variant}
            options={CALLOUT_VARIANTS.map((v) => [v, v] as [string, string])}
            onChange={(v) => onCommit({ ...content, variant: v as (typeof CALLOUT_VARIANTS)[number] })}
          />
          <TextProp
            label="Title"
            value={content.title ?? ''}
            onCommit={(v) => onCommit({ ...content, title: v || undefined })}
          />
        </>
      );

    case 'paragraph':
      return (
        <SelectProp
          label="Alignment"
          value={content.content.alignment}
          options={TEXT_ALIGNMENTS.map((a) => [a, a] as [string, string])}
          onChange={(v) =>
            onCommit({ ...content, content: { ...content.content, alignment: v as (typeof TEXT_ALIGNMENTS)[number] } })
          }
        />
      );

    case 'toc':
      return (
        <>
          <TextProp
            label="Title"
            value={content.title ?? ''}
            onCommit={(v) => onCommit({ ...content, title: v || undefined })}
          />
          <SelectProp
            label="Depth"
            value={String(content.depth)}
            options={[
              ['1', 'Section headers'],
              ['2', '+ H2 headings'],
              ['3', '+ H3 headings'],
            ]}
            onChange={(v) => onCommit({ ...content, depth: (Number(v) || 1) as 1 | 2 | 3 })}
          />
        </>
      );

    case 'code_block':
      return (
        <>
          <TextProp
            label="Language"
            value={content.language ?? ''}
            onCommit={(v) => onCommit({ ...content, language: v || undefined })}
          />
          <TextProp
            label="Caption"
            value={content.caption ?? ''}
            onCommit={(v) => onCommit({ ...content, caption: v || undefined })}
          />
          <TextAreaProp label="Code" value={content.content} onCommit={(v) => onCommit({ ...content, content: v })} />
        </>
      );

    case 'image':
      return (
        <>
          <TextProp label="Image URL" value={content.url} onCommit={(v) => onCommit({ ...content, url: v })} />
          <TextProp label="Alt text" value={content.alt_text} onCommit={(v) => onCommit({ ...content, alt_text: v })} />
          <SelectProp
            label="Width"
            value={content.width}
            options={IMAGE_WIDTHS.map((w) => [w, w] as [string, string])}
            onChange={(v) => onCommit({ ...content, width: v as (typeof IMAGE_WIDTHS)[number] })}
          />
        </>
      );

    case 'video':
      return (
        <>
          <TextProp label="Video URL" value={content.url} onCommit={(v) => onCommit({ ...content, url: v })} />
          <TextProp
            label="Thumbnail URL"
            value={content.thumbnail_url ?? ''}
            onCommit={(v) => onCommit({ ...content, thumbnail_url: v || undefined })}
          />
          <BoolProp label="Autoplay" value={content.autoplay} onChange={(v) => onCommit({ ...content, autoplay: v })} />
        </>
      );

    case 'gif':
      return (
        <>
          <TextProp label="GIF URL" value={content.url} onCommit={(v) => onCommit({ ...content, url: v })} />
          <TextProp label="Alt text" value={content.alt_text} onCommit={(v) => onCommit({ ...content, alt_text: v })} />
        </>
      );

    case 'hotspot_image':
      return (
        <>
          <TextProp label="Image URL" value={content.url} onCommit={(v) => onCommit({ ...content, url: v })} />
          <TextProp label="Alt text" value={content.alt_text} onCommit={(v) => onCommit({ ...content, alt_text: v })} />
          <p className="specs-grid__meta">{content.pins.length} pin{content.pins.length === 1 ? '' : 's'}.</p>
        </>
      );

    case 'spec_table': {
      const cfg = content.column_config;
      const setCfg = (patch: Partial<typeof cfg>) =>
        onCommit({ ...content, column_config: { ...cfg, ...patch } });
      return (
        <>
          <TextProp
            label="Title"
            value={content.title ?? ''}
            onCommit={(v) => onCommit({ ...content, title: v || undefined })}
          />
          <BoolProp label="Show min" value={cfg.show_min} onChange={(v) => setCfg({ show_min: v })} />
          <BoolProp label="Show typical" value={cfg.show_typical} onChange={(v) => setCfg({ show_typical: v })} />
          <BoolProp label="Show max" value={cfg.show_max} onChange={(v) => setCfg({ show_max: v })} />
          <BoolProp label="Show conditions" value={cfg.show_conditions} onChange={(v) => setCfg({ show_conditions: v })} />
          <BoolProp label="Show source" value={cfg.show_source} onChange={(v) => setCfg({ show_source: v })} />
          <SelectProp
            label="Units"
            value={cfg.unit_preference}
            options={SPEC_TABLE_UNIT_PREFERENCES.map((u) => [u, u] as [string, string])}
            onChange={(v) => setCfg({ unit_preference: v as (typeof SPEC_TABLE_UNIT_PREFERENCES)[number] })}
          />
          <NumberProp
            label="Decimal places"
            value={cfg.decimal_places ?? null}
            onCommit={(v) => setCfg({ decimal_places: v ?? undefined })}
          />
        </>
      );
    }

    case 'chart':
      return (
        <>
          <TextProp
            label="Title"
            value={content.title ?? ''}
            onCommit={(v) => onCommit({ ...content, title: v || undefined })}
          />
          <SelectProp
            label="Type"
            value={content.chart_type}
            options={CHART_TYPES.map((t) => [t, t] as [string, string])}
            onChange={(v) => onCommit({ ...content, chart_type: v as (typeof CHART_TYPES)[number] })}
          />
          <TextProp
            label="X-axis label"
            value={content.x_axis_label ?? ''}
            onCommit={(v) => onCommit({ ...content, x_axis_label: v || undefined })}
          />
          <TextProp
            label="Y-axis label"
            value={content.y_axis_label ?? ''}
            onCommit={(v) => onCommit({ ...content, y_axis_label: v || undefined })}
          />
          <BoolProp label="Legend" value={content.show_legend} onChange={(v) => onCommit({ ...content, show_legend: v })} />
          <BoolProp label="Grid" value={content.show_grid} onChange={(v) => onCommit({ ...content, show_grid: v })} />
        </>
      );

    case 'warning':
    case 'caution':
    case 'note':
      return <SafetyProps content={content} onCommit={onCommit} />;

    case 'accordion':
      return <AccordionProps content={content} onCommit={onCommit} />;

    case 'step_wizard':
      return <StepWizardProps content={content} onCommit={onCommit} />;

    case 'snippet':
      return (
        <div className="specs-form">
          <p className="specs-grid__meta">
            Live embed of “{content.snippet_name}” — its content follows the library snippet and
            isn’t edited here. Edit the source in the library, or override it for this document.
          </p>
          <Link className="specs-value-button" href={`/snippets/${content.snippet_id}`}>
            Open the snippet in the library
          </Link>
          {documentId && blockId ? (
            <Link className="specs-value-button" href={`/documents/${documentId}/embeds/${blockId}`}>
              Override for this document
            </Link>
          ) : null}
        </div>
      );

    case 'divider':
      return <p className="specs-grid__meta">A divider has no properties.</p>;
    case 'page_break':
      return <p className="specs-grid__meta">A page break has no properties.</p>;

    default:
      // Exhaustive: every block type has a case above (content is `never` here).
      return <p className="specs-grid__meta">No editable properties for this block.</p>;
  }
}

// --- Container editors (G4.2) --------------------------------------------------

/** One shared editor for the safety trio (warning/caution/note differ only in `type`). */
function SafetyProps({
  content,
  onCommit,
}: {
  content: SafetyContent;
  onCommit: (next: BlockContent) => void;
}) {
  return (
    <>
      <TextProp
        label="Title"
        value={content.title ?? ''}
        onCommit={(v) => onCommit({ ...content, title: v || undefined })}
      />
      <ChildrenEditor
        childrenBlocks={content.children}
        // ChildrenEditor only edits/adds paragraphs and removes items, so a
        // SafetyChild[] stays a SafetyChild[] — the cast narrows it back.
        onChange={(next) => onCommit({ ...content, children: next as SafetyContent['children'] })}
      />
    </>
  );
}

/** Accordion panels: add / remove / reorder / rename + their paragraph children. */
function AccordionProps({
  content,
  onCommit,
}: {
  content: AccordionContent;
  onCommit: (next: BlockContent) => void;
}) {
  const commit = (sections: AccordionSection[]) =>
    onCommit({ ...content, sections: sections.map((s, i) => ({ ...s, display_order: i })) });
  return (
    <PanelList
      noun="panel"
      items={content.sections}
      onChange={commit}
      makeItem={(i) => ({
        id: crypto.randomUUID(),
        title: `Panel ${i + 1}`,
        display_order: i,
        default_open: false,
        children: [],
      })}
      renderExtra={(section, i, items) => (
        <BoolProp
          label="Open by default"
          value={section.default_open}
          onChange={(v) => commit(items.map((s, idx) => (idx === i ? { ...s, default_open: v } : s)))}
        />
      )}
    />
  );
}

/** Wizard steps: add / remove / reorder / rename + their paragraph children. */
function StepWizardProps({
  content,
  onCommit,
}: {
  content: StepWizardContent;
  onCommit: (next: BlockContent) => void;
}) {
  const commit = (steps: WizardStep[]) =>
    onCommit({ ...content, steps: steps.map((s, i) => ({ ...s, display_order: i })) });
  return (
    <PanelList
      noun="step"
      items={content.steps}
      onChange={commit}
      makeItem={(i) => ({ id: crypto.randomUUID(), title: `Step ${i + 1}`, display_order: i, children: [] })}
    />
  );
}

/** The shared panel/step list: rename, move up/down, remove, add, edit children. */
function PanelList<T extends { id: string; title: string; children: ContainerChild[] }>({
  noun,
  items,
  onChange,
  makeItem,
  renderExtra,
}: {
  noun: string;
  items: T[];
  onChange: (next: T[]) => void;
  makeItem: (index: number) => T;
  renderExtra?: (item: T, index: number, items: T[]) => ReactNode;
}) {
  const move = (i: number, dir: -1 | 1) => {
    const j = i + dir;
    if (j < 0 || j >= items.length) return;
    const next = [...items];
    [next[i], next[j]] = [next[j]!, next[i]!];
    onChange(next);
  };
  return (
    <div className="specs-form">
      {items.map((item, i) => (
        <div key={item.id} className="specs-release" style={{ display: 'block', marginBottom: 6 }}>
          <div className="specs-form--row" style={{ gap: 4 }}>
            <span className="specs-release__tag">
              {noun} {i + 1}
            </span>
            <span style={{ flex: 1 }} />
            <button
              type="button"
              className="specs-value-button"
              aria-label={`Move ${noun} up`}
              disabled={i === 0}
              onClick={() => move(i, -1)}
            >
              ↑
            </button>
            <button
              type="button"
              className="specs-value-button"
              aria-label={`Move ${noun} down`}
              disabled={i === items.length - 1}
              onClick={() => move(i, 1)}
            >
              ↓
            </button>
            <button
              type="button"
              className="specs-value-button"
              aria-label={`Remove ${noun}`}
              onClick={() => onChange(items.filter((_, idx) => idx !== i))}
            >
              Remove
            </button>
          </div>
          <TextProp
            key={`${item.id}:title`}
            label="Title"
            value={item.title}
            onCommit={(v) => onChange(items.map((s, idx) => (idx === i ? { ...s, title: v } : s)))}
          />
          {renderExtra?.(item, i, items)}
          <ChildrenEditor
            childrenBlocks={item.children}
            onChange={(children) =>
              onChange(items.map((s, idx) => (idx === i ? { ...s, children } : s)))
            }
          />
        </div>
      ))}
      <button
        type="button"
        className="specs-value-button"
        onClick={() => onChange([...items, makeItem(items.length)])}
      >
        + Add {noun}
      </button>
    </div>
  );
}

/**
 * A container's children, lean: plain-text paragraph children edit as text (a
 * commit rewrites the paragraph as one unmarked text node); anything richer
 * (marks, spec tokens, links, headings, images, nested safety/data blocks) is
 * listed read-only so the inspector never silently drops formatting or tokens.
 */
function ChildrenEditor({
  childrenBlocks,
  onChange,
}: {
  childrenBlocks: ContainerChild[];
  onChange: (next: ContainerChild[]) => void;
}) {
  const removeAt = (i: number) => onChange(childrenBlocks.filter((_, idx) => idx !== i));
  return (
    <div className="specs-form">
      {childrenBlocks.map((child, i) => {
        const editable =
          child.type === 'paragraph' && child.content.nodes.every((n) => n.type === 'text');
        return (
          <div key={i} className="specs-form--row" style={{ gap: 4, alignItems: 'flex-start' }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              {editable ? (
                <TextAreaProp
                  key={`${i}:${childrenBlocks.length}`}
                  label={`Paragraph ${i + 1}`}
                  rows={3}
                  value={child.content.nodes.map((n) => (n.type === 'text' ? n.text : '')).join('')}
                  onCommit={(v) =>
                    onChange(
                      childrenBlocks.map((c, idx) =>
                        idx === i && c.type === 'paragraph'
                          ? {
                              ...c,
                              content: {
                                alignment: c.content.alignment,
                                nodes: v === '' ? [] : [{ type: 'text', text: v, marks: [] }],
                              },
                            }
                          : c,
                      ),
                    )
                  }
                />
              ) : (
                <p className="specs-grid__meta">
                  {child.type} content — not editable in the inspector.
                </p>
              )}
            </div>
            <button
              type="button"
              className="specs-value-button"
              aria-label={`Remove child ${i + 1}`}
              onClick={() => removeAt(i)}
            >
              Remove
            </button>
          </div>
        );
      })}
      <button
        type="button"
        className="specs-value-button"
        onClick={() =>
          onChange([...childrenBlocks, { type: 'paragraph', content: { alignment: 'left', nodes: [] } }])
        }
      >
        + Add paragraph
      </button>
    </div>
  );
}

/** Text property — commits on blur (per-keystroke save is debounced into G5). */
function TextProp({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <label className="specs-form">
      {label}
      <input
        className="ui-field__input"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== value) onCommit(draft);
        }}
      />
    </label>
  );
}

/** Multiline text — commits on blur. */
function TextAreaProp({
  label,
  value,
  onCommit,
  rows = 6,
}: {
  label: string;
  value: string;
  onCommit: (v: string) => void;
  rows?: number;
}) {
  const [draft, setDraft] = useState(value);
  return (
    <label className="specs-form">
      {label}
      <textarea
        className="specs-textarea"
        rows={rows}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          if (draft !== value) onCommit(draft);
        }}
      />
    </label>
  );
}

/** Optional integer — empty clears it. Commits on blur. */
function NumberProp({
  label,
  value,
  onCommit,
}: {
  label: string;
  value: number | null;
  onCommit: (v: number | null) => void;
}) {
  const [draft, setDraft] = useState(value === null ? '' : String(value));
  return (
    <label className="specs-form">
      {label}
      <input
        className="ui-field__input"
        type="number"
        min={0}
        step={1}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => {
          const next = draft.trim() === '' ? null : Math.max(0, Math.trunc(Number(draft)));
          if ((next ?? null) !== (value ?? null) && (next === null || Number.isFinite(next))) onCommit(next);
        }}
      />
    </label>
  );
}

function BoolProp({ label, value, onChange }: { label: string; value: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="specs-form--row" style={{ gap: 6 }}>
      <input type="checkbox" checked={value} onChange={(e) => onChange(e.target.checked)} />
      {label}
    </label>
  );
}

function SelectProp({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: [string, string][];
  onChange: (v: string) => void;
}) {
  return (
    <label className="specs-form">
      {label}
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map(([val, lbl]) => (
          <option key={val} value={val}>
            {lbl}
          </option>
        ))}
      </select>
    </label>
  );
}
