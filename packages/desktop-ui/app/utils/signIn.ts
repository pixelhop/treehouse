// Where the desktop app's own sign-in and sign-up pages send people, and the
// web app addresses they hand to email links.
//
// Relative imports only: plain unit tests load this file.
import { inAppPath } from "workspace-ui/app/utils/serverReach";

/** Where signing in lands when nothing (usable) asked for somewhere else. */
export const AFTER_SIGN_IN = "/workspace";

/**
 * The `redirect` a sign-in page was given, when it is a path in this app, else
 * the workspace. Anything else could take a window that holds the signed-in
 * session to another origin (`inAppPath`).
 */
export function signInDestination(redirect: unknown): string {
  return inAppPath(redirect, AFTER_SIGN_IN);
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