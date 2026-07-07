/**
 * V.9 / C9.3 — the portal URL scheme, shared by the portal app (canonicals,
 * sitemap, page links) and the main app (the "View on portal" links). One
 * definition so a change to the scheme (e.g. product slugs, the `/var` segment)
 * can never silently break one side.
 */

/** Strip trailing slashes from a configured portal origin so paths join cleanly. */
export function normalizePortalBaseUrl(raw: string): string {
  return raw.replace(/\/+$/, '');
}

/**
 * The canonical (relative) path for a document's base publication. Variants
 * hang off this path under `/var/{variantSlug}` so each is a real, shareable,
 * indexable URL (the spec rejects a `?variant=` query for exactly this reason).
 */
export function portalDocumentPath(
  workspaceSlug: string,
  productId: string,
  documentSlug: string,
): string {
  return `/${workspaceSlug}/${productId}/${documentSlug}`;
}

/** The canonical (relative) path for one variant of a document. */
export function portalVariantPath(
  workspaceSlug: string,
  productId: string,
  documentSlug: string,
  variantSlug: string,
): string {
  return `${portalDocumentPath(workspaceSlug, productId, documentSlug)}/var/${variantSlug}`;
}
