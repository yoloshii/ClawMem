/**
 * Endpoint URL normalization for CLAWMEM_EMBED_URL / CLAWMEM_RERANK_URL.
 *
 * ClawMem appends its own paths to these roots (`/v1/embeddings`, `/v1/rerank`).
 * Operators routinely paste the full endpoint instead (`http://localhost:11434/v1/embeddings`,
 * `https://api.jina.ai/v1`), which produced `/v1/embeddings/v1/embeddings` — every request 404'd,
 * indexing kept reporting success, and documents silently stayed unembedded. The LLM URL already
 * accepts a root, `…/v1` or a full `…/chat/completions` (`buildRemoteChatCompletionsUrl`); this
 * gives the embedding and rerank URLs the same tolerance.
 */

const ENDPOINT_SUFFIXES: Record<string, readonly string[]> = {
  CLAWMEM_EMBED_URL: ["/v1/embeddings", "/v1"],
  CLAWMEM_RERANK_URL: ["/v1/rerank", "/v1"],
};

/** Strip trailing slashes and any of `suffixes`, repeatedly, so the result is the server root. Repeatedly, because the
 * rewritten value is inherited by the ClawMem processes this one starts, and reading it again must change nothing. */
export function normalizeEndpointRoot(url: string, suffixes: readonly string[]): string {
  let u = url.trim().replace(/\/+$/, "");
  let changed = true;
  while (changed) {
    changed = false;
    for (const s of suffixes) {
      if (u.toLowerCase().endsWith(s)) {
        u = u.slice(0, -s.length).replace(/\/+$/, "");
        changed = true;
      }
    }
  }
  return u;
}

/**
 * An endpoint URL as it may be printed: without the user, password or query a gateway URL can carry. A password typed
 * without its escapes can hold `/`, `?`, `#` or `@`, so everything up to the LAST `@` goes, and a URL whose last `@` comes
 * after a `?` or `#` (a password, or an address in the query: they look the same) is not shown.
 */
export function displayEndpoint(url: string): string {
  const u = url.trim();
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(u)?.[0] ?? "";
  const rest = u.slice(scheme.length), at = rest.lastIndexOf("@"), query = rest.search(/[?#]/);
  if (at !== -1 && query !== -1 && query < at) return `${scheme}(not shown: it holds an @ after a ? or #)`;
  return scheme + rest.slice(at + 1).replace(/[?#].*$/, "");
}

/** A stored model name as it may be printed. A server that names no model has its URL recorded as the name. */
export function displayModel(name: string): string {
  if (!name.includes("://") && !name.includes("@")) return name;
  const format = / \(format [a-z0-9]+\)$/.exec(name)?.[0] ?? "";
  return displayEndpoint(name.slice(0, name.length - format.length)) + format;
}

/** Notes describing rewrites made by the last `normalizeEndpointEnv` call (surfaced by `clawmem doctor`). */
export const endpointEnvNotes: string[] = [];

/**
 * Rewrite the endpoint env vars in place to their server roots. Idempotent; returns the notes.
 * Called once at CLI start, before any module reads the variables.
 */
export function normalizeEndpointEnv(env: Record<string, string | undefined> = process.env): string[] {
  endpointEnvNotes.length = 0;
  for (const [key, suffixes] of Object.entries(ENDPOINT_SUFFIXES)) {
    const value = env[key];
    if (!value || !value.trim()) continue;
    const root = normalizeEndpointRoot(value, suffixes);
    // Only a pasted API path is cut. A URL that merely ends in a slash stays as it is: stored vectors (a server that names
    // no model) and the rerank attestation are recorded under the URL, and another spelling would orphan them.
    if (root !== value.trim().replace(/\/+$/, "")) {
      env[key] = root;
      endpointEnvNotes.push(`${key}="${displayEndpoint(value)}" was read as "${displayEndpoint(root)}" (ClawMem appends ${suffixes[0]} itself)`);
    }
  }
  return [...endpointEnvNotes];
}
