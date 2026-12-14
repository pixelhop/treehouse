/**
 * `navigator.userAgentData`, typed once.
 *
 * Chromium-only and still not in lib.dom, so every reader was writing its own
 * inline `navigator as Navigator & { userAgentData?: … }` cast — three in one file,
 * each declaring a different subset of the shape. That is how the casts drift out
 * of step with each other and with reality. One place to correct if the API
 * changes, or to delete once the DOM types catch up.
 */
export interface UserAgentData {
  platform?: string;
  mobile?: boolean;
  getHighEntropyValues?: (hints: string[]) => Promise<{
    architecture?: string;
    bitness?: string;
  }>;
}

/** Returns undefined outside Chromium (and during SSR, where there is no navigator). */
export function userAgentData(): UserAgentData | undefined {
  if (typeof navigator === "undefined") return undefined;
  return (navigator as Navigator & { userAgentData?: UserAgentData }).userAgentData;
}