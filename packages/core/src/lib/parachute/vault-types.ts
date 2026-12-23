/**
 * Parachute 0.9 compatibility: tags vs types.
 *
 * Parachute 0.9 (schema 34) splits the old tag space in two. A name that carries
 * fields, parents or relationships is a TYPE and lives at `/api/types`; `/api/tags`
 * lists plain tags only (a description, no fields). On such a vault:
 *   - `GET /api/tags?include_schema=true` no longer returns any field schema,
 *   - `PUT /api/tags/<name>` with `fields` / `parent_names` answers 422
 *     `use_types_endpoint`, and so does any PUT to a name that is a type.
 * `PUT /api/types/<name>` takes the same body as the old tag PUT (fields merge unless
 * `replace_fields`, a plain tag given fields becomes a type, parents become types).
 *
 * Vault 0.7.x has no `/api/types` at all: it answers 404. That is the one capability
 * check every Prism caller shares: GET `<api>/types` → a JSON array means "types",
 * 404 means "tags only, exactly as before". The answer is cached per vault API base
 * for a few minutes, so a vault upgraded under a running Prism is picked up.
 *
 * Environment-neutral (server, scripts and browser): the caller passes its own fetch.
 */

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** How long a probe answer is kept. Short enough that an upgrade is noticed. */
export const VAULT_TYPES_TTL_MS = 5 * 60_000;

const probes = new Map<string, { expires: number; value: Promise<boolean> }>();

const keyOf = (apiBase: string) => apiBase.replace(/\/+$/, "");

/**
 * Does the vault at `apiBase` (`<root>/vault/<name>/api`) have the 0.9 type API?
 * true: `GET /types` answered 200 with a JSON array. false: it answered 404 (vault
 * 0.7.x). Any other answer, or a network error, is false for THIS call only and is
 * not remembered: the caller's own request then fails or succeeds as it did before.
 */
export function vaultHasTypes(apiBase: string, fetchFn: FetchLike, headers?: Record<string, string>): Promise<boolean> {
  const key = keyOf(apiBase);
  const hit = probes.get(key);
  if (hit && hit.expires > Date.now()) return hit.value;
  let remember = false;
  const value = (async () => {
    try {
      const resp = await fetchFn(`${key}/types`, { headers });
      if (resp.status === 404) {
        await resp.body?.cancel().catch(() => {});
        remember = true;
        return false;
      }
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => {});
        return false;
      }
      const body = (await resp.json().catch(() => null)) as unknown;
      remember = Array.isArray(body);
      return remember;
    } catch {
      return false;
    }
  })();
  probes.set(key, { expires: Date.now() + VAULT_TYPES_TTL_MS, value });
  void value.then(() => {
    if (!remember && probes.get(key)?.value === value) probes.delete(key);
  });
  return value;
}

/** Forget a cached probe (one vault, or all). Tests, and a caller that saw `use_types_endpoint`. */
export function forgetVaultTypes(apiBase?: string): void {
  if (apiBase === undefined) probes.clear();
  else probes.delete(keyOf(apiBase));
}

/** The path (under `<api>`) a tag's schema is written to: `/types/<name>` on 0.9, `/tags/<name>` before. */
export function schemaPath(hasTypes: boolean, tag: string): string {
  return `/${hasTypes ? "types" : "tags"}/${encodeURIComponent(tag)}`;
}

/** True when a vault error body says "use /api/types" (a 0.9 vault refusing a tag write). */
export function isUseTypesEndpoint(body: unknown): boolean {
  if (typeof body === "string") {
    try {
      return isUseTypesEndpoint(JSON.parse(body));
    } catch {
      return false;
    }
  }
  return !!body && typeof body === "object" && (body as { error_type?: unknown }).error_type === "use_types_endpoint";
}

type Named = { name?: string; tag?: string };
const nameOf = (r: Named) => r.name ?? r.tag ?? "";

/**
 * One list from `/tags` rows and `/types` rows. On 0.9 a name is either a plain tag
 * or a type, never both; should both answer for a name, the type row (which carries
 * the fields) wins and keeps the tag row's position. Types not in `/tags` follow, in
 * their own order. With no type rows (0.7.x) the tag rows come back unchanged.
 */
export function mergeTagRows<T extends Named>(tags: readonly T[], types: readonly T[]): T[] {
  if (!types.length) return [...tags];
  const typeByName = new Map<string, T>();
  for (const t of types) if (nameOf(t)) typeByName.set(nameOf(t), t);
  const out: T[] = [];
  const seen = new Set<string>();
  for (const t of tags) {
    const n = nameOf(t);
    if (seen.has(n)) continue;
    seen.add(n);
    out.push(typeByName.get(n) ?? t);
  }
  for (const [n, t] of typeByName) if (!seen.has(n)) out.push(t);
  return out;
}
