-- 0031 — index for per-document brief-reference reads.
--
-- `listStaleBriefReferencesForDocument` filters block_brief_references by
-- document_id on every document open (the G7.4 staleness banner), and the
-- sibling reference tables all carry a document_id index (bsr_document_idx,
-- blocks_document_idx, snippet_embeds_document_idx) — 0005 only gave this
-- table (brief_id, fragment_key). This closes the one gap.

create index if not exists bbr_document_idx on public.block_brief_references (document_id);
