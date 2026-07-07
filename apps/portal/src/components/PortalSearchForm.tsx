/** The shared portal search form (workspace home + search page). */
export function PortalSearchForm({
  workspaceSlug,
  defaultValue,
}: {
  workspaceSlug: string;
  defaultValue?: string;
}) {
  return (
    <form className="portal-search" action={`/${workspaceSlug}/search`} method="get">
      <input
        className="portal-search__input"
        type="search"
        name="q"
        defaultValue={defaultValue}
        placeholder="Search published documentation"
        aria-label="Search published documentation"
      />
      <button className="portal-search__button" type="submit">
        Search
      </button>
    </form>
  );
}
