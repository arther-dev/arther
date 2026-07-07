import { cookies } from 'next/headers';
import { BlockRenderer } from '@arther/block-renderer';
import { getGatedPortalDocument } from '@arther/db';
import { PORTAL_ACCESS_COOKIE, verifyPortalSession } from '@arther/config/magic-link';
import type { DocumentId } from '@arther/types';
import { PortalMessage } from '../../../components/PortalMessage';
import { getPortalDb } from '../../../lib/portal-db';
import { isUuid } from '@arther/types';

/**
 * C7.2 — the gated document view. Reads the HMAC session cookie minted by
 * `/api/access`; only with a valid session for this document is the frozen
 * snapshot served (via the gated service-role read, which the public portal
 * queries deliberately exclude). Reads cookies, so it is always dynamic — gated
 * pages are never CDN-cached (unlike the public C6.5 routes). The token is never
 * here; it was exchanged for the session at `/api/access`.
 */
export const dynamic = 'force-dynamic';

// C9.3 — gated, per-visitor content: never index it.
export const metadata = { robots: { index: false, follow: false } };


export default async function GatedAccessPage({
  searchParams,
}: {
  params: Promise<{ workspace: string }>;
  searchParams: Promise<{ d?: string; denied?: string }>;
}) {
  const { d = '', denied } = await searchParams;
  const secret = process.env.PORTAL_SESSION_SECRET;

  if (!isUuid(d)) {
    return <PortalMessage title="Access required" body="This link is invalid or incomplete." />;
  }

  const cookieStore = await cookies();
  const session = secret
    ? verifyPortalSession(cookieStore.get(PORTAL_ACCESS_COOKIE)?.value, secret)
    : null;

  if (!session || session.d !== d) {
    const body =
      denied === 'invalid'
        ? 'This access link is invalid, expired, or has been revoked. Ask the owner for a new link.'
        : denied === 'throttled'
          ? 'Too many attempts — wait a minute and open your access link again.'
          : denied === 'disabled'
            ? 'Gated access isn’t available on this portal yet.'
            : 'Open your access link to view this document. Sessions last 24 hours.';
    return <PortalMessage title="Access required" body={body} />;
  }

  const db = getPortalDb();
  const doc = db ? await getGatedPortalDocument(db, d as DocumentId) : null;
  if (!doc) {
    return <PortalMessage title="Not found" body="This document isn’t published, or the link is wrong." />;
  }

  return (
    <main id="main-content" tabIndex={-1} className="portal-shell">
      <header className="portal-header">
        <p className="portal-header__eyebrow">{doc.productName}</p>
        <h1 className="portal-title">{doc.title}</h1>
        <p className="portal-meta">Version {doc.version} · Private document</p>
      </header>
      <article className="br-document">
        {doc.blockTree.length > 0 ? (
          <BlockRenderer blocks={doc.blockTree} resolved={doc.resolutionManifest} />
        ) : (
          <p className="portal-empty">This document has no content.</p>
        )}
      </article>
    </main>
  );
}
