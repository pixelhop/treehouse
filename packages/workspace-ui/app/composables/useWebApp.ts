// Where the web app is, for the two things this layer needs it for: addresses a
// person copies or shares, and the pages this layer does not have.
//
// In a browser (and in the desktop shell, which loads the web app) this page IS
// the web app: its own origin is the public address and its own router reaches
// sign-in, `/connect`, `/link`, `/plans` and invites. The desktop app's bundled
// UI is served from a private origin and has only some of those pages (sign-in,
// sign-up, forgot-password), so its platform names the web app's origin
// (`Platform.webAppOrigin`) and these helpers send links and navigations for the
// rest there instead.
//
// Which pages an app has is its router's answer, not a list kept here: a path is
// elsewhere when the platform names a web origin and the router resolves the
// path to nothing but a catch-all marked `webAppPage` (the bundled UI's
// `[...elsewhere]` page). Adding a page to the bundled UI is then all it takes to
// stop leaving for the web app's copy.

/** A page outside this layer, as a path plus optional query. */
type PageQuery = Record<string, string>;

function withQuery(path: string, query?: PageQuery): string {
  if (!query || Object.keys(query).length === 0) return path;
  return `${path}?${new URLSearchParams(query).toString()}`;
}

export function useWebApp() {
  const platform = usePlatform();
  const router = useRouter();
  const {
    public: { apiUrl },
  } = useRuntimeConfig();
  const elsewhere = platform.webAppOrigin;

  /** Whether `path` is a page on the web app rather than one of this app's own. */
  function isExternalPage(path: string): boolean {
    return isWebAppPage(elsewhere, elsewhere ? router.resolve(path).matched : []);
  }

  /** The origin for links a person copies or shares. */
  function publicOrigin(): string {
    return elsewhere ?? window.location.origin;
  }

  /**
   * Where a page this layer does not own lives. A route of this app (a path), or
   * an absolute URL on the web app, which `NuxtLink` and `navigateTo` treat as
   * external because it carries a scheme.
   */
  function pageHref(path: string, query?: PageQuery): string {
    const route = withQuery(path, query);
    return isExternalPage(path) ? `${elsewhere}${route}` : route;
  }

  /**
   * Go to a page this layer does not own. Safe to call outside a Nuxt context
   * (after an `await`, in a promise callback): it uses the router captured when
   * the composable was called, or a full document navigation.
   */
  function goToPage(path: string, query?: PageQuery, opts: { replace?: boolean } = {}) {
    if (isExternalPage(path)) {
      const url = pageHref(path, query);
      if (opts.replace) window.location.replace(url);
      else window.location.assign(url);
      return Promise.resolve();
    }
    const route = { path, query };
    return opts.replace ? router.replace(route) : router.push(route);
  }

  return {
    publicOrigin,
    pageHref,
    goToPage,
    /** Whether `pageHref(path)` leaves this app, for `navigateTo(…, { external })`. */
    isExternalPage,
    /** The API address to show a person or an agent (MCP URL, CLI set-up). */
    serverAddress: platform.serverAddress ?? (apiUrl as string),
  };
}