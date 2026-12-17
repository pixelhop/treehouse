// What the surface this page runs on can do.
//
// This UI is shown in a browser, in the desktop shell's window as part of the
// web app, and as the desktop app's own bundled UI, and a few things genuinely
// differ between them. Shared UI asks the platform what it can do here and never
// which surface it is on, so a new surface is a new implementation of this
// interface rather than another round of checks scattered through pages and
// components. The app extending this layer implements it and provides it (see
// composables/usePlatform.ts); the web app's two implementations are in
// packages/app/app/platform/, the desktop app's in packages/desktop-ui/app/platform/.

export interface DesktopFolder {
  workspaceId: string;
  /** Display name only. The shell never sends a path. */
  folderName: string;
  paused: boolean;
}

/**
 * Local folder sync, as the surface offers it.
 *
 * Read and request, never perform: `listFolders` reads state the surface owns,
 * and the actions ASK it to do something. The shell performs every mutation
 * behind a native dialog, so a caller cannot move or disconnect a folder by
 * calling these. Each action resolves once the surface has finished, which
 * includes the user answering that dialog, and can complete having done nothing
 * (the user cancelled).
 */
export interface LocalFolderSync {
  listFolders(): Promise<DesktopFolder[]>;
  connectFolder(workspaceId: string): Promise<void>;
  changeFolder(workspaceId: string): Promise<void>;
  revealFolder(workspaceId: string): Promise<void>;
}

/**
 * The page's own half of signing out: the two things only the page's auth
 * client can do. The surface decides which it needs.
 */
export interface SignOutSession {
  /** End the session at the server, through the page's auth client. */
  end(): Promise<void>;
  /** Ask the server for the session again, so the page's own idea of who is
   * signed in matches a session the surface ended without it. */
  reload(): Promise<void>;
}

export interface Platform {
  /**
   * Folders on this computer that sync with a workspace.
   *
   * Browser: null, there are none. Shell: its preload bridge, or null when the
   * shell exposed none to this page.
   */
  readonly localFolders: LocalFolderSync | null;

  /**
   * Hand a workspace to the surface's own folder set-up flow, which asks where
   * the folder should live and links it. The page stays where it is while the
   * surface takes over.
   *
   * Browser: null, nothing is listening. The desktop app's bundled UI: the
   * bridge's `connectFolder`, after which the app shows its set-up screen. The
   * web app's pages in an older desktop app: a full document navigation to the
   * sentinel URL that app watches for (packages/app/app/utils/connect.ts).
   */
  readonly startFolderSetup: ((workspaceId: string) => void) | null;

  /**
   * Sign the person out. Every sign-out control calls this, then forgets open
   * tabs and goes to sign-in.
   *
   * Browser: `session.end()`. The bundled desktop UI, and the web app's pages in
   * a desktop app whose bridge has `signOut` (bridge version 3): the bridge's
   * `signOut`, which does what the menu bar's "Sign Out" does (asking the
   * person first, in a dialog of its own, when a web page asked). The app pauses
   * the folders it set up and revokes their keys while the session can still
   * authenticate the revocations, ends the session at the server, clears the
   * window's cookies and storage, says in a dialog if a key could not be
   * revoked, and redraws the menu bar. Then `session.reload()`, so the page
   * stops holding the user the app signed out. In an older desktop app, or on a
   * page given no bridge: `session.end()`, as in a browser.
   *
   * Resolves whether the person is now signed out. False only in the desktop
   * app, when the person declined or it could not finish (it says so in a
   * dialog): the person is still signed in, so the caller leaves the page as it
   * is.
   */
  signOut(session: SignOutSession): Promise<boolean>;

  /**
   * Whether a page should offer to install the desktop app.
   *
   * Browser: true. Shell: false, the user is already inside it.
   */
  readonly offersDesktopApp: boolean;

  /**
   * Whether a file can be opened in a separate browser tab.
   *
   * Browser: true. Shell: false. It denies new windows and hands their URLs to
   * the system browser, so the "tab" would open outside the app.
   */
  readonly opensBrowserTabs: boolean;

  /**
   * The modifier-click that opens a row in a new in-app tab, as a menu hint.
   *
   * Browser: "⌘/Ctrl-click", the platform is unknown. Shell: "⌘-click", it
   * only runs on a Mac.
   */
  readonly newTabClickLabel: string;

  /**
   * Whether the page receives the familiar tab keys: ⌘T, ⌘⇧[ / ⌘⇧], Ctrl-Tab
   * and ⌘1–9 (see `tabCommand` in utils/tabs.ts).
   *
   * Browser: false, it keeps them for its own tabs and never lets a page have
   * them. Shell: true.
   */
  readonly receivesAppTabKeys: boolean;

  /**
   * Whether a device code that reaches /link in app mode was generated by this
   * surface itself, in its own window, so there is no terminal and no second
   * device to compare it against.
   *
   * Browser: false. The code came from somewhere else, and comparing it is the
   * point of the check. Shell: true. This decides whether the code check can be
   * skipped, so it comes from the surface's own detection and never from the
   * URL: anyone can put ?app=1 on a link.
   */
  readonly generatesOwnDeviceCodes: boolean;

  /**
   * Whether this page may register the PWA service worker.
   *
   * Browser: true. Shell: false. Electron has its own update story, and a
   * service worker would add a second, cached one: the first launch after a
   * deploy would show the previous build.
   */
  readonly usesServiceWorker: boolean;

  /**
   * Send the user to a billing page outside the app: Stripe Checkout or the
   * billing portal.
   *
   * Returns how it left: `"redirected"` means this document is on its way out
   * and the caller must not navigate again (a client-side route change would
   * cancel the redirect), `"external"` means the page stayed put and the caller
   * still owns where the user is standing.
   *
   * Browser: redirects this document. Shell: opens the system browser.
   */
  openBillingUrl(url: string): "redirected" | "external";

  /**
   * The web app's public origin, when this page is not served from it.
   *
   * Two things follow from it (see composables/useWebApp.ts). Links a person
   * copies or shares (copy link, share URLs, set-up prompts) must use the
   * address everyone else can open. And the pages this layer does not have
   * (sign-in, `/connect`, `/link`, `/plans`, invites) are on the web app, so
   * leaving for one is a full navigation there rather than a route change.
   *
   * Browser: null, this page IS the web app, so its own origin and router
   * answer both. Shell: null, it loads the web app. Bundled desktop UI: the web
   * app origin of the server it is pointed at.
   */
  readonly webAppOrigin: string | null;

  /**
   * The API's real address, when it differs from the `apiUrl` this page calls.
   * Shown wherever the UI tells a person or an agent where the server is (the
   * MCP URL, CLI set-up), so it must be an address they can reach.
   *
   * Browser and shell: null, they call the API at its real address. Bundled
   * desktop UI: the server's address, because its own `apiUrl` is an internal
   * forwarding address only the app itself can use.
   */
  readonly serverAddress: string | null;
}