// The contract between the desktop app's main process and the UI it bundles
// (packages/desktop-ui). One build of that UI has to work against whichever
// server the app is pointed at, so main writes these values into each page as
// it serves it (`injectRendererConfig` in packages/desktop/src/bundle-files.ts)
// and the UI reads them at start-up (packages/desktop-ui/app/platform/config.ts).

/** The id of the JSON data block the configuration is written into. */
export const RENDERER_CONFIG_ID = "treehouse-desktop-config";

export interface RendererConfig {
  /** The web app's public origin, e.g. https://app.trytree.house: for links
   * people share, and for the pages the bundle does not have (sign-in,
   * `/connect`, invites). */
  webOrigin: string;
  /** The API's real address, e.g. https://api.trytree.house, shown wherever the
   * UI tells a person or an agent where the server is (MCP URL, CLI set-up).
   * Never the forwarding address. */
  serverUrl: string;
}