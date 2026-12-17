// How the better-auth client reaches the API configured as `apiUrl`.
//
// better-auth's client only accepts an http(s) base URL: it refuses anything else
// ("URL must include 'http://' or 'https://'"), and a path-only base does not
// parse. The desktop app's bundled UI calls the API at its own custom-scheme
// origin (`treehouse-app://app`), which the main process forwards. For such a
// base the client gets a placeholder http origin and a fetch that rewrites each
// request back onto the real base. An http(s) base is used exactly as before.

/** Never resolvable (`.invalid` is reserved), so a request that escaped the
 * rewrite fails instead of reaching some real host. */
const PLACEHOLDER_BASE = "http://auth-transport.invalid";

export interface AuthTransport {
  baseURL: string;
  /** Present only when requests must be rewritten onto `apiUrl`. */
  customFetchImpl?: typeof fetch;
}

function rewrite(url: string, base: string): string {
  // With the slash, so a longer host that only starts like the placeholder isn't it.
  return url.startsWith(`${PLACEHOLDER_BASE}/`)
    ? `${base}${url.slice(PLACEHOLDER_BASE.length)}`
    : url;
}

export function authTransport(apiUrl: string, fetchImpl: typeof fetch = fetch): AuthTransport {
  if (/^https?:\/\//i.test(apiUrl)) return { baseURL: apiUrl };
  const base = apiUrl.replace(/\/+$/, "");
  const customFetchImpl: typeof fetch = (input, init) => {
    if (typeof input === "string") return fetchImpl(rewrite(input, base), init);
    if (input instanceof URL) return fetchImpl(rewrite(input.href, base), init);
    return fetchImpl(new Request(rewrite(input.url, base), input), init);
  };
  return { baseURL: PLACEHOLDER_BASE, customFetchImpl };
}