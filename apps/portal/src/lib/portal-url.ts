import { normalizePortalBaseUrl, portalDocumentPath, portalVariantPath } from '@arther/types';

/**
 * C9.3 — the portal's own absolute origin, for canonical URLs, the sitemap, and
 * robots. `PORTAL_BASE_URL` is the deployed origin (e.g. https://portal.arther.io);
 * the local dev default keeps these routes valid without configuration. The path
 * scheme itself lives in `@arther/types` (shared with the app's portal links).
 */
export function portalBaseUrl(): string {
  return normalizePortalBaseUrl(process.env.PORTAL_BASE_URL ?? 'http://localhost:3001');
}

export function documentPath(
  workspaceSlug: string,
  productId: string,
  documentSlug: string,
): string {
  return portalDocumentPath(workspaceSlug, productId, documentSlug);
}

export function variantPath(
  workspaceSlug: string,
  productId: string,
  documentSlug: string,
  variantSlug: string,
): string {
  return portalVariantPath(workspaceSlug, productId, documentSlug, variantSlug);
}
