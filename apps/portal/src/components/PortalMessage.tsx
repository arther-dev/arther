/** The shared empty/denied/not-found shell every portal page renders. */
export function PortalMessage({ title, body }: { title: string; body: string }) {
  return (
    <main id="main-content" tabIndex={-1} className="portal-shell">
      <h1 className="portal-title">{title}</h1>
      <p className="portal-empty">{body}</p>
    </main>
  );
}
