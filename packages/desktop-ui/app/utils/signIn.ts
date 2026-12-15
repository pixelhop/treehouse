// Where the desktop app's own sign-in and sign-up pages send people, and the
// web app addresses they hand to email links.
//
// Relative imports only: plain unit tests load this file.

/** Where signing in lands when nothing (usable) asked for somewhere else. */
export const AFTER_SIGN_IN = "/workspace";

/**
 * The `redirect` a sign-in page was given, when it is a path in this app, else
 * the workspace.
 *
 * `redirect` arrives in the URL, so anything can be put there. Only a path on
 * this origin is followed: an absolute URL or a protocol-relative `//host` (or
 * `/\host`, which a browser reads the same way) would take a window that holds
 * the signed-in session somewhere else.
 */
export function signInDestination(redirect: unknown): string {
  if (typeof redirect !== "string" || !redirect.startsWith("/")) return AFTER_SIGN_IN;
  if (redirect.startsWith("//") || redirect.startsWith("/\\")) return AFTER_SIGN_IN;
  // Resolve it against a stand-in origin and keep it only if it stays there,
  // which also refuses control characters a browser strips before resolving.
  const base = "https://bundle.invalid";
  let url: URL;
  try {
    url = new URL(redirect, base);
  } catch {
    return AFTER_SIGN_IN;
  }
  if (url.origin !== base) return AFTER_SIGN_IN;
  // Resolving can itself produce a `//host` path: `/x/..//evil.example` becomes
  // `//evil.example`. The check above ran on what was typed, so it runs again on
  // what came out.
  if (url.pathname.startsWith("//")) return AFTER_SIGN_IN;
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * Where the link in a verification email lands once it has confirmed the
 * address. The email is opened in a browser, never in this app, so it is the web
 * app's page, which the API also checks against its trusted origins.
 */
export function verificationLanding(webAppOrigin: string, next: string): string {
  return `${webAppOrigin}/email-verified?next=${encodeURIComponent(next)}`;
}

/** The web app's page that a password-reset link ends on. */
export function passwordResetPage(webAppOrigin: string): string {
  return `${webAppOrigin}/reset-password`;
}