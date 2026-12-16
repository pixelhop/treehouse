import { describe, expect, it } from "vite-plus/test";
import { DEFAULT_APP_ORIGIN, pickAppOrigin, recordedServer } from "../src/origins";

// When the web app can't be asked for its API address, the window opens on the
// one a connected folder recorded, so the bundled UI can say the server can't
// be reached. The address must come from a folder of THAT web app, and still
// meet the descriptor's rules.

const APP = "https://app.example.com";

describe("recordedServer", () => {
  it("uses the API address recorded by a folder connected through that web app", () => {
    const folders = [
      { appOrigin: "https://other.example.com", apiBase: "https://api.other.example.com" },
      { appOrigin: APP, apiBase: "https://api.example.com/" },
    ];
    expect(recordedServer(APP, folders)).toEqual({ app: APP, api: "https://api.example.com" });
  });

  it("matches the web app by origin, not by spelling", () => {
    const folders = [{ appOrigin: "https://APP.example.com/", apiBase: "https://api.example.com" }];
    expect(recordedServer(APP, folders)?.api).toBe("https://api.example.com");
  });

  it("knows nothing when no folder of that web app records an address", () => {
    expect(recordedServer(APP, [])).toBeNull();
    expect(recordedServer(APP, [{ appOrigin: APP }])).toBeNull();
    // A legacy or CLI folder doesn't say which web app it came through.
    expect(recordedServer(APP, [{ apiBase: "https://api.example.com" }])).toBeNull();
    expect(
      recordedServer(APP, [
        { appOrigin: "https://other.example.com", apiBase: "https://api.example.com" },
      ]),
    ).toBeNull();
  });

  it("holds a recorded address to the descriptor's rules", () => {
    const plain = [{ appOrigin: APP, apiBase: "http://api.example.com" }];
    expect(recordedServer(APP, plain)).toBeNull();
    expect(recordedServer(APP, [{ appOrigin: APP, apiBase: "not a url" }])).toBeNull();
    const local = "http://127.0.0.1:3100";
    const dev = [{ appOrigin: local, apiBase: "http://127.0.0.1:3110" }];
    expect(recordedServer(local, dev)).toBeNull();
    expect(recordedServer(local, dev, { allowInsecure: true })?.api).toBe("http://127.0.0.1:3110");
  });
});
describe("pickAppOrigin", () => {
  const trusted = ["https://self.example.com", APP];

  it("takes a link's own origin only when this Mac trusts it", () => {
    expect(pickAppOrigin(APP, trusted)).toBe(APP);
    expect(pickAppOrigin(DEFAULT_APP_ORIGIN, [])).toBe(DEFAULT_APP_ORIGIN);
    expect(pickAppOrigin("https://evil.example.com", trusted)).toBe("https://self.example.com");
  });

  it("falls back to the first trusted origin, then the default", () => {
    expect(pickAppOrigin(undefined, trusted)).toBe("https://self.example.com");
    expect(pickAppOrigin(undefined, [])).toBe(DEFAULT_APP_ORIGIN);
  });
});