import type { SupabaseClient } from '@supabase/supabase-js';
import {
  isPublicAccess,
  searchSnippet,
  type BlockContent,
  type DocumentId,
  type ProductId,
  type SpecFieldResolution,
  type WorkspaceId,
} from '@arther/types';
import { embedOne } from './postgrest';

/**
 * C6 — the public portal data path. The portal serves anonymous visitors, so it
 * reads `published_snapshots` (which is member-RLS) through the SERVICE client
 * (BYPASSRLS) and constrains every query itself: a single workspace (resolved
 * from the host/slug), PUBLIC access only (`isPublicAccess` — gated `link`/
 * allowlist snapshots are served by the magic-link path C7, never these public
 * queries), and non-archived snapshots. It never reads drafts, the spec
 * database, or any other workspace — only frozen, public publications.
 * (Magic-link gated access + custom-domain host resolution are C6 follow-ups;
 * this path serves public docs by workspace slug.)
 */

export interface PortalWorkspace {
  id: WorkspaceId;
  name: string;
  slug: string;
}

export interface PortalDocumentListing {
  documentId: DocumentId;
  documentSlug: string;
  title: string;
  productId: ProductId;
  productName: string;
  version: string;
  publishedAt: string;
}

export interface PortalDocument {
  title: string;
  productName: string;
  version: string;
  blockTree: BlockContent[];
  resolutionManifest: SpecFieldResolution;
  /** V.9 — set when this is a per-variant page; null for the base publication. */
  variant: { id: string; name: string; slug: string } | null;
}

/** V.9 — one published variant of a document, for the portal picker/switcher. */
export interface PortalVariantListing {
  variantId: string;
  name: string;
  slug: string;
  isDefault: boolean;
}

/**
 * V.9 — the variant index for a document: whether the base publication is live
 * and which variants have a live public snapshot. Drives the portal switcher
 * (shown on the base page and every variant page) + the picker.
 */
export interface DocumentVariantIndex {
  documentId: DocumentId;
  baseAvailable: boolean;
  variants: PortalVariantListing[];
}

/** C9.6 — a public document resolved to its workspace + id, for analytics metering. */
export interface PortalDocumentRef {
  workspaceId: WorkspaceId;
  documentId: DocumentId;
  version: string;
}

/** C9.3 — one public document for the portal sitemap (latest publication per doc). */
export interface SitemapEntry {
  workspaceSlug: string;
  productId: ProductId;
  documentSlug: string;
  /** V.9 — set for a per-variant canonical URL; omitted for the base document. */
  variantSlug?: string;
  publishedAt: string;
}

export interface PortalSearchHit {
  documentId: DocumentId;
  documentSlug: string;
  title: string;
  productId: ProductId;
  productName: string;
  version: string;
  snippet: string;
}

/**
 * One row of the 0037 `portal_latest_snapshots` RPC: the latest non-archived
 * snapshot per (document, variant) line, pre-joined to the slugs/names the
 * portal URLs and listings need. Access filtering stays in TS (`isPublicAccess`)
 * so the public/gated decision has exactly one implementation.
 */
interface LatestSnapshotRow {
  id: string;
  workspace_id: string;
  workspace_slug: string;
  document_id: string;
  document_slug: string;
  document_title: string;
  product_id: string;
  product_name: string;
  variant_id: string | null;
  variant_slug: string | null;
  version: string;
  published_at: string;
  access_config: unknown;
}

/**
 * The latest non-archived snapshot per (document, variant) line — one row per
 * line instead of the full publication history (snapshots are never deleted,
 * so history grows with every publish). Workspace-scoped when `workspaceId`
 * is given; portal-wide (for sitemaps) otherwise.
 */
async function latestPublishedSnapshots(
  service: SupabaseClient,
  workspaceId?: WorkspaceId,
): Promise<LatestSnapshotRow[]> {
  const { data, error } = await service.rpc('portal_latest_snapshots', {
    p_workspace_id: workspaceId ?? null,
  });
  if (error) throw new Error(`latestPublishedSnapshots: ${error.message}`);
  return (data ?? []) as LatestSnapshotRow[];
}

/** The repeated `documents` lookup every per-document reader starts with. */
async function findPortalDocumentRow<T>(
  service: SupabaseClient,
  label: string,
  input: { workspaceId: WorkspaceId; productId: string; documentSlug: string },
  select: string,
): Promise<T | null> {
  const { data, error } = await service
    .from('documents')
    .select(select)
    .eq('workspace_id', input.workspaceId)
    .eq('product_id', input.productId)
    .eq('slug', input.documentSlug)
    .is('archived_at', null)
    .maybeSingle();
  if (error) throw new Error(`${label}.document: ${error.message}`);
  return (data as T) ?? null;
}

/**
 * The latest (or a specific-version) non-archived snapshot on one publication
 * line: base (`variantId: null`) or a single variant. Ordered desc + limit 1 —
 * the shared serve rule for every per-document reader.
 */
async function latestSnapshotRow<T>(
  service: SupabaseClient,
  label: string,
  input: {
    workspaceId?: WorkspaceId;
    documentId: string;
    variantId: string | null;
    version?: string;
  },
  select: string,
): Promise<T | null> {
  let query = service
    .from('published_snapshots')
    .select(select)
    .eq('document_id', input.documentId)
    .is('archived_at', null);
  if (input.workspaceId) query = query.eq('workspace_id', input.workspaceId);
  query = input.variantId
    ? query.eq('variant_id', input.variantId)
    : query.is('variant_id', null);
  if (input.version) query = query.eq('version', input.version);
  const { data, error } = await query.order('published_at', { ascending: false }).limit(1);
  if (error) throw new Error(`${label}.snapshot: ${error.message}`);
  return ((data ?? [])[0] as T | undefined) ?? null;
}

interface PortalDocRow {
  id: string;
  title: string;
  products: { name: string } | { name: string }[];
}

interface RenderSnapRow {
  version: string;
  block_tree: unknown;
  resolution_manifest: unknown;
  access_config?: unknown;
}

function toPortalDocument(
  doc: PortalDocRow,
  snap: RenderSnapRow,
  variant: PortalDocument['variant'],
): PortalDocument {
  return {
    title: doc.title,
    productName: embedOne(doc.products)?.name ?? '',
    version: snap.version,
    blockTree: (snap.block_tree as BlockContent[]) ?? [],
    resolutionManifest: (snap.resolution_manifest as SpecFieldResolution) ?? {},
    variant,
  };
}

/** Resolve a workspace by its (immutable) portal slug. */
export async function getPortalWorkspace(
  service: SupabaseClient,
  slug: string,
): Promise<PortalWorkspace | null> {
  const { data, error } = await service
    .from('workspaces')
    .select('id, name, slug')
    .eq('slug', slug)
    .maybeSingle();
  if (error) throw new Error(`getPortalWorkspace: ${error.message}`);
  return (data as PortalWorkspace) ?? null;
}

/** The latest non-archived public publication per document in a workspace. */
export async function listPortalPublishedDocuments(
  service: SupabaseClient,
  workspaceId: WorkspaceId,
): Promise<PortalDocumentListing[]> {
  const rows = await latestPublishedSnapshots(service, workspaceId);
  return rows
    .filter((r) => r.variant_id === null && isPublicAccess(r.access_config)) // V.9 — the library lists base publications; variants are reached via the document's switcher.
    .map((r) => ({
      documentId: r.document_id as DocumentId,
      documentSlug: r.document_slug,
      title: r.document_title,
      productId: r.product_id as ProductId,
      productName: r.product_name,
      version: r.version,
      publishedAt: r.published_at,
    }))
    .sort((a, b) => b.publishedAt.localeCompare(a.publishedAt));
}

/** A single published document — the latest non-archived public snapshot, or a
 *  specific version. Returns the frozen, self-contained render payload. */
export async function getPortalDocument(
  service: SupabaseClient,
  input: { workspaceId: WorkspaceId; productId: string; documentSlug: string; version?: string },
): Promise<PortalDocument | null> {
  const doc = await findPortalDocumentRow<PortalDocRow>(
    service,
    'getPortalDocument',
    input,
    'id, title, products!inner(name)',
  );
  if (!doc) return null;

  // V.9 — the base page serves the no-variant publication; variant pages use
  // getPortalVariantDocument.
  const snap = await latestSnapshotRow<RenderSnapRow>(
    service,
    'getPortalDocument',
    { workspaceId: input.workspaceId, documentId: doc.id, variantId: null, version: input.version },
    'version, block_tree, resolution_manifest, access_config',
  );
  if (!snap || !isPublicAccess(snap.access_config)) return null;
  return toPortalDocument(doc, snap, null);
}

/**
 * V.9 — a single published VARIANT page: the latest non-archived public snapshot
 * for `(document, variant)`, resolved from the variant slug. Mirrors
 * `getPortalDocument` but scopes to a specific `variant_id` (never the base, and
 * never a sibling variant). The returned payload is the frozen, self-contained
 * render payload (the variant's delta-resolved block tree + manifest), tagged
 * with the variant so the page header and switcher can name it.
 */
export async function getPortalVariantDocument(
  service: SupabaseClient,
  input: {
    workspaceId: WorkspaceId;
    productId: string;
    documentSlug: string;
    variantSlug: string;
    version?: string;
  },
): Promise<PortalDocument | null> {
  const doc = await findPortalDocumentRow<PortalDocRow>(
    service,
    'getPortalVariantDocument',
    input,
    'id, title, products!inner(name)',
  );
  if (!doc) return null;

  const { data: variant, error: varErr } = await service
    .from('product_variants')
    .select('id, name, slug')
    .eq('product_id', input.productId)
    .eq('slug', input.variantSlug)
    .maybeSingle();
  if (varErr) throw new Error(`getPortalVariantDocument.variant: ${varErr.message}`);
  if (!variant) return null;

  const snap = await latestSnapshotRow<RenderSnapRow>(
    service,
    'getPortalVariantDocument',
    {
      workspaceId: input.workspaceId,
      documentId: doc.id,
      variantId: variant.id as string,
      version: input.version,
    },
    'version, block_tree, resolution_manifest, access_config',
  );
  if (!snap || !isPublicAccess(snap.access_config)) return null;
  return toPortalDocument(doc, snap, {
    id: variant.id as string,
    name: variant.name as string,
    slug: variant.slug as string,
  });
}

/**
 * V.9 — the variant index for a document: whether the base publication is live
 * and which variants currently have a live PUBLIC snapshot (the latest snapshot
 * per variant decides, mirroring the serve path). Public-only, so a gated variant
 * is never advertised in the switcher. Returns null if the document doesn't
 * exist; an empty `variants` list means the document has no published variants.
 */
export async function listDocumentPublishedVariants(
  service: SupabaseClient,
  input: { workspaceId: WorkspaceId; productId: string; documentSlug: string },
): Promise<DocumentVariantIndex | null> {
  const doc = await findPortalDocumentRow<{ id: string }>(
    service,
    'listDocumentPublishedVariants',
    input,
    'id',
  );
  if (!doc) return null;
  const documentId = doc.id as DocumentId;

  const lines = (await latestPublishedSnapshots(service, input.workspaceId)).filter(
    (r) => r.document_id === documentId,
  );
  const baseAvailable = lines.some((r) => r.variant_id === null && isPublicAccess(r.access_config));
  const publicVariantIds = lines
    .filter((r) => r.variant_id !== null && isPublicAccess(r.access_config))
    .map((r) => r.variant_id as string);

  if (publicVariantIds.length === 0) {
    return { documentId, baseAvailable, variants: [] };
  }

  const { data: vrows, error: vErr } = await service
    .from('product_variants')
    .select('id, name, slug, is_default')
    .in('id', publicVariantIds);
  if (vErr) throw new Error(`listDocumentPublishedVariants.variants: ${vErr.message}`);

  const variants: PortalVariantListing[] = ((vrows ?? []) as Array<Record<string, unknown>>)
    .map((v) => ({
      variantId: v.id as string,
      name: v.name as string,
      slug: v.slug as string,
      isDefault: Boolean(v.is_default),
    }))
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));

  return { documentId, baseAvailable, variants };
}

/**
 * C7.2 — the gated read: the latest non-archived snapshot for a document by id,
 * **regardless of access tier**. Used only after a magic-link session has been
 * verified (the public queries deliberately exclude gated docs), so the access
 * decision is made by the caller, not this query.
 */
export async function getGatedPortalDocument(
  service: SupabaseClient,
  documentId: DocumentId,
): Promise<PortalDocument | null> {
  const { data: doc, error: docErr } = await service
    .from('documents')
    .select('id, title, archived_at, products!inner(name)')
    .eq('id', documentId)
    .maybeSingle();
  if (docErr) throw new Error(`getGatedPortalDocument.document: ${docErr.message}`);
  if (!doc || doc.archived_at) return null;

  // V.9 — magic links are issued per base document; the gated read serves the base line.
  const snap = await latestSnapshotRow<RenderSnapRow>(
    service,
    'getGatedPortalDocument',
    { documentId, variantId: null },
    'version, block_tree, resolution_manifest',
  );
  if (!snap) return null;
  return toPortalDocument(doc as unknown as PortalDocRow, snap, null);
}

/**
 * C9.6 — resolve a portal URL's coordinates (`/{workspaceSlug}/{productId}/
 * {documentSlug}`) to a `{ workspaceId, documentId }` ref for analytics metering.
 * Returns null unless they name a real, non-archived, **public** publication —
 * so a fabricated beacon resolves to nothing and records no event (the same
 * public filter the serve path uses, never trusting client-supplied ids).
 */
export async function resolvePortalDocumentRef(
  service: SupabaseClient,
  input: {
    workspaceSlug: string;
    productId: string;
    documentSlug: string;
    version?: string;
    /** V.9 — set for a per-variant page beacon; resolves that variant's snapshot. */
    variantSlug?: string;
  },
): Promise<PortalDocumentRef | null> {
  const workspace = await getPortalWorkspace(service, input.workspaceSlug);
  if (!workspace) return null;

  const doc = await findPortalDocumentRow<{ id: string }>(
    service,
    'resolvePortalDocumentRef',
    { workspaceId: workspace.id, productId: input.productId, documentSlug: input.documentSlug },
    'id',
  );
  if (!doc) return null;

  // Resolve the variant line: a named variant (by slug) or the base (variant_id IS NULL).
  let variantId: string | null = null;
  if (input.variantSlug) {
    const { data: variant, error: varErr } = await service
      .from('product_variants')
      .select('id')
      .eq('product_id', input.productId)
      .eq('slug', input.variantSlug)
      .maybeSingle();
    if (varErr) throw new Error(`resolvePortalDocumentRef.variant: ${varErr.message}`);
    if (!variant) return null;
    variantId = (variant as { id: string }).id;
  }

  const snap = await latestSnapshotRow<{ version: string; access_config: unknown }>(
    service,
    'resolvePortalDocumentRef',
    { workspaceId: workspace.id, documentId: doc.id, variantId, version: input.version },
    'version, access_config',
  );
  if (!snap || !isPublicAccess(snap.access_config)) return null;

  return {
    workspaceId: workspace.id,
    documentId: doc.id as DocumentId,
    version: snap.version,
  };
}

/**
 * C6.4 — full-text search across a workspace's published documentation, over the
 * `published_snapshots.search_tsv` GIN index (the plain-text projection C4.5
 * writes). Searches **only the latest non-archived public snapshot per
 * document** (a two-step: resolve the current snapshot per document via the
 * 0037 RPC, then FTS those) so superseded versions never surface.
 */
export async function searchPortalDocuments(
  service: SupabaseClient,
  workspaceId: WorkspaceId,
  query: string,
): Promise<PortalSearchHit[]> {
  const q = query.trim();
  if (q.length === 0) return [];

  // The current (latest, non-archived, public) snapshot id per document. Search
  // covers base publications (variant_id IS NULL); variant pages are reached from
  // the document's switcher, not surfaced as separate search hits (V.9).
  const ids = (await latestPublishedSnapshots(service, workspaceId))
    .filter((r) => r.variant_id === null && isPublicAccess(r.access_config))
    .map((r) => r.id);
  if (ids.length === 0) return [];

  const { data, error } = await service
    .from('published_snapshots')
    .select(
      'document_id, product_id, version, search_text, documents!inner(title, slug, archived_at), products!inner(name)',
    )
    .in('id', ids)
    .textSearch('search_tsv', q, { type: 'websearch', config: 'english' })
    .limit(50);
  if (error) throw new Error(`searchPortalDocuments.fts: ${error.message}`);

  const hits: PortalSearchHit[] = [];
  for (const row of (data ?? []) as Array<Record<string, unknown>>) {
    const doc = embedOne(row.documents as { title: string; slug: string; archived_at: string | null });
    if (!doc || doc.archived_at) continue;
    hits.push({
      documentId: row.document_id as DocumentId,
      documentSlug: doc.slug,
      title: doc.title,
      productId: row.product_id as ProductId,
      productName: embedOne(row.products as { name: string })?.name ?? '',
      version: row.version as string,
      snippet: searchSnippet((row.search_text as string | null) ?? '', q),
    });
  }
  return hits;
}

/**
 * C9.3 — every public, non-archived document across the portal (latest
 * publication per document), for `sitemap.xml`. Service-role + the same public
 * filter the serve path uses, joined to the workspace slug + document slug that
 * form the public URL `/{workspaceSlug}/{productId}/{documentSlug}`.
 */
export async function listSitemapEntries(service: SupabaseClient): Promise<SitemapEntry[]> {
  const rows = await latestPublishedSnapshots(service);
  return rows
    .filter((r) => r.variant_id === null && isPublicAccess(r.access_config))
    .map((r) => ({
      workspaceSlug: r.workspace_slug,
      productId: r.product_id as ProductId,
      documentSlug: r.document_slug,
      publishedAt: r.published_at,
    }));
}

/**
 * V.9 — every public, non-archived per-variant publication (latest per
 * (document, variant)), for the sitemap's canonical variant URLs
 * `/{workspaceSlug}/{productId}/{documentSlug}/var/{variantSlug}`. Same public
 * filter the variant serve path uses; joined to the slugs that form the URL.
 */
export async function listVariantSitemapEntries(service: SupabaseClient): Promise<SitemapEntry[]> {
  const rows = await latestPublishedSnapshots(service);
  return rows
    .filter((r) => r.variant_id !== null && isPublicAccess(r.access_config))
    .map((r) => ({
      workspaceSlug: r.workspace_slug,
      productId: r.product_id as ProductId,
      documentSlug: r.document_slug,
      variantSlug: r.variant_slug ?? undefined,
      publishedAt: r.published_at,
    }));
}
