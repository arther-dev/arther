import type { GenerationRunWithSections } from '@arther/db';
import type { GenerationRunStatus, GenerationSectionStatus } from '@arther/types';

/**
 * G2.8 — the lean, serializable projection of a generation run + its sections
 * that the status surface renders. Shared by the page's initial render and the
 * polling server action (a pure module — `actions.ts` is 'use server' and can
 * only export async functions).
 */
export interface RunStatusView {
  status: GenerationRunStatus;
  error: string | null;
  documentId: string | null;
  sections: { id: string; name: string; status: GenerationSectionStatus; error: string | null }[];
}

export function toRunStatusView(runData: GenerationRunWithSections): RunStatusView {
  return {
    status: runData.run.status,
    error: runData.run.error ?? null,
    documentId: runData.run.document_id ?? null,
    sections: runData.sections.map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      error: s.error ?? null,
    })),
  };
}
