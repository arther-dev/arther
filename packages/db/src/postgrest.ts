/**
 * PostgREST types a `!inner`/to-one embed as `T | T[]` (and nullable for a
 * left join), so every module reading embeds needs the same unwrap. One
 * implementation here — the nullable-in/nullable-out shape — instead of a
 * private copy per module with drifting null semantics; call sites that
 * require non-null make the assumption visible with `?? …` or a check.
 */
export function embedOne<T>(v: T | T[] | null | undefined): T | null {
  if (v == null) return null;
  return Array.isArray(v) ? (v[0] ?? null) : v;
}
