import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Compose the macOS app icon from the brand illustration in assets/logo.png. The
// app ships it in two formats, because macOS 26 changed what an icon is:
//
//   build/icon.icns   For macOS 15 and earlier, and the dmg's volume icon. Laid
//                     out on Apple's older icon grid: a 1024 canvas with an 824
//                     rounded-rect tile inset 100px on every side, artwork
//                     centred inside it.
//   build/Assets.car  For macOS 26 and later. macOS 26 draws the tile itself and
//                     treats an .icns as a legacy icon: it shrinks it and puts it
//                     on a grey tile of its own. Only an icon compiled from an
//                     Icon Composer document escapes that, so this is one: the
//                     same gradient as the fill, the same artwork as its layer.
//
// This is a DEV-TIME script, not part of the packaging pipeline: the .icns needs
// ImageMagick (`brew install imagemagick`) and macOS `iconutil`, the catalog needs
// Xcode 26 or later (`actool`), and the release runner is not set up for either.
// Both outputs are COMMITTED, so CI just consumes them — run this only when the
// artwork or layout changes.
//
// Swapping in new artwork is one command: replace assets/logo.png (a square-ish
// transparent PNG, ~1200px, already trimmed of its margins) and re-run.
// `node scripts/make-icon.mjs catalog` rebuilds only build/Assets.car, which needs
// no ImageMagick.

const dir = fileURLToPath(new URL("..", import.meta.url));

/** Icon grid (Apple's macOS template): canvas, tile, and corner radius. */
export const GRID = { canvas: 1024, tile: 824, radius: 185, art: 700 };

/** Vertical background gradient — sky above, warm ground-light below. Chosen to
 * sit behind the green canopy without competing with it. */
const GRADIENT_STOPS = ["#8ecae6", "#fdf3dc"];
const GRADIENT = GRADIENT_STOPS.join("-");

/** The name the compiled icon goes by. Info.plist's CFBundleIconName
 * (electron-builder.yml `mac.extendInfo`) must say the same. */
export const CATALOG_ICON_NAME = "Icon";

/** How large the artwork is drawn on macOS 26's 1024-point canvas, as a share of
 * the illustration's own pixel size. There is no inset tile to fit inside here —
 * macOS draws the tile at the full canvas — so the artwork is larger than in the
 * .icns. Judged by eye against the system's own icons in the Dock. */
const CATALOG_ART_SCALE = 0.7;

// The `.icns` sizes macOS expects. Each entry is (points, scale): Finder, the
// Dock, and Get Info each pick a different one, and a missing size is silently
// substituted with a blurry resample of another.
const ICONSET = [
  [16, 1],
  [16, 2],
  [32, 1],
  [32, 2],
  [128, 1],
  [128, 2],
  [256, 1],
  [256, 2],
  [512, 1],
  [512, 2],
];

const magick = (args) => execFileSync("magick", args, { stdio: "inherit" });

/** `#8ecae6` → the `srgb:r,g,b,a` form an Icon Composer document uses. */
function iconColor(hex) {
  const channel = (i) => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(5);
  return `srgb:${channel(1)},${channel(3)},${channel(5)},1.00000`;
}

/**
 * The Icon Composer document (`icon.json`) the macOS 26 icon is compiled from.
 * `glass: false` and no translucency keep the illustration as painted: the
 * system's glass treatment suits flat glyphs, and on a detailed painting it reads
 * as a smear. macOS still derives its dark, clear and tinted styles from this.
 */
function iconDocument() {
  return {
    fill: { "linear-gradient": GRADIENT_STOPS.map(iconColor) },
    groups: [
      {
        layers: [
          {
            glass: false,
            "image-name": "treehouse.png",
            name: "treehouse",
            position: { scale: CATALOG_ART_SCALE, "translation-in-points": [0, 0] },
          },
        ],
        shadow: { kind: "neutral", opacity: 0.5 },
        translucency: { enabled: false, value: 0.5 },
      },
    ],
    "supported-platforms": { squares: ["macOS"] },
  };
}

/** Compile build/Assets.car: assemble the Icon Composer document in a temp
 * directory and hand it to `actool`. */
function makeCatalog() {
  const tmp = mkdtempSync(join(tmpdir(), "th-icon-"));
  try {
    const document = join(tmp, `${CATALOG_ICON_NAME}.icon`);
    const out = join(tmp, "out");
    mkdirSync(join(document, "Assets"), { recursive: true });
    mkdirSync(out);
    copyFileSync(join(dir, "assets", "logo.png"), join(document, "Assets", "treehouse.png"));
    writeFileSync(join(document, "icon.json"), `${JSON.stringify(iconDocument(), null, 2)}\n`);
    // actool older than Xcode 26 does not know the document type and fails here.
    execFileSync(
      "xcrun",
      [
        "actool",
        document,
        "--compile",
        out,
        "--app-icon",
        CATALOG_ICON_NAME,
        "--include-all-app-icons",
        "--output-partial-info-plist",
        join(out, "partial.plist"),
        "--enable-on-demand-resources",
        "NO",
        "--development-region",
        "en",
        "--target-device",
        "mac",
        "--minimum-deployment-target",
        "26.0",
        "--platform",
        "macosx",
        "--warnings",
        "--notices",
        "--output-format",
        "human-readable-text",
      ],
      { stdio: "inherit" },
    );
    copyFileSync(join(out, "Assets.car"), join(dir, "build", "Assets.car"));
    console.log("wrote build/Assets.car");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Compose build/icon.png (the 1024 master) and pack build/icon.icns from it. */
function makeIcns() {
  const tmp = mkdtempSync(join(tmpdir(), "th-icon-"));
  const { canvas, tile, radius, art } = GRID;
  try {
    const mask = join(tmp, "mask.png");
    const bg = join(tmp, "bg.png");
    const fitted = join(tmp, "art.png");
    const master = join(dir, "build", "icon.png");

    // A rounded-rect alpha mask, then the gradient clipped to it.
    magick([
      "-size",
      `${tile}x${tile}`,
      "xc:none",
      "-draw",
      `roundrectangle 0,0,${tile - 1},${tile - 1},${radius},${radius}`,
      "-alpha",
      "extract",
      mask,
    ]);
    magick(["-size", `${tile}x${tile}`, `gradient:${GRADIENT}`, bg]);
    magick([bg, mask, "-alpha", "off", "-compose", "CopyOpacity", "-composite", bg]);

    // Artwork centred on the tile, nudged down slightly: the illustration is
    // top-heavy (canopy) and sits optically high when placed on true centre.
    magick([join(dir, "assets", "logo.png"), "-resize", `${art}x${art}`, fitted]);
    magick([bg, fitted, "-gravity", "center", "-geometry", "+0+20", "-composite", bg]);

    // Inset the tile into the full canvas — the transparent margin is what gives
    // macOS room for the Dock's drop shadow.
    magick([
      "-size",
      `${canvas}x${canvas}`,
      "xc:none",
      bg,
      "-gravity",
      "center",
      "-composite",
      master,
    ]);

    // Build the .iconset and let iconutil pack it.
    const iconset = join(tmp, "icon.iconset");
    execFileSync("mkdir", ["-p", iconset]);
    for (const [pt, scale] of ICONSET) {
      const px = pt * scale;
      const name = scale === 1 ? `icon_${pt}x${pt}.png` : `icon_${pt}x${pt}@2x.png`;
      magick([master, "-resize", `${px}x${px}`, join(iconset, name)]);
    }
    execFileSync("iconutil", ["-c", "icns", iconset, "-o", join(dir, "build", "icon.icns")], {
      stdio: "inherit",
    });
    console.log("wrote build/icon.icns + build/icon.png");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// Compare PATHS, not a hand-built URL. `import.meta.url` is percent-encoded, so a
// checkout containing a space (or any character a file URL escapes) makes the
// string comparison fail and the script silently do nothing when run directly.
if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv[2] !== "catalog") makeIcns();
  makeCatalog();
}