// Icons for places that render hundreds of them at once, such as the file tree.
//
// A compiled icon component carries its paths as static markup, and Vue 3.5
// mounts static markup by parsing it through innerHTML once per instance. One
// parse is nothing; a folder of a thousand files is a thousand of them, and
// that parsing was most of the cost of opening one. spriteIcon() draws the
// icon once into a hidden <symbol> and has each instance point at it with
// <use>: two elements per icon and nothing to parse.
import { type Component, type FunctionalComponent, h, render } from "vue";

const SVG_NS = "http://www.w3.org/2000/svg";
let sprite: SVGSVGElement | null = null;
let nextId = 0;
// Random per page load: a fixed id could be taken by user content first (a
// Markdown heading keeps its id), and <use> would then point at that instead.
const ID_PREFIX = `th-icon-${Math.random().toString(36).slice(2, 10)}-`;

function spriteSheet(): SVGSVGElement {
  if (sprite?.isConnected) return sprite;
  sprite = document.createElementNS(SVG_NS, "svg");
  sprite.setAttribute("aria-hidden", "true");
  sprite.style.cssText = "position:absolute;width:0;height:0;overflow:hidden";
  // First in the body, so a symbol wins any id lookup it shares with content.
  document.body.prepend(sprite);
  return sprite;
}

/** Move a rendered icon's paths into a new sprite symbol; return its root attributes. */
function addSymbol(
  icon: Component,
  id: string,
): { symbol: SVGSymbolElement; attrs: Record<string, string> } {
  const host = document.createElement("div");
  render(h(icon), host);
  const svg = host.firstElementChild as SVGSVGElement;
  const symbol = document.createElementNS(SVG_NS, "symbol");
  symbol.id = id;
  const attrs: Record<string, string> = {};
  for (const { name, value } of Array.from(svg.attributes)) attrs[name] = value;
  if (attrs.viewBox) symbol.setAttribute("viewBox", attrs.viewBox);
  symbol.append(...Array.from(svg.childNodes));
  spriteSheet().appendChild(symbol);
  render(null, host);
  return { symbol, attrs };
}

/** `icon`, drawn from a shared sprite instead of its own copy of the markup. */
export function spriteIcon(icon: Component): FunctionalComponent {
  const id = `${ID_PREFIX}${nextId++}`;
  let added: ReturnType<typeof addSymbol> | null = null;
  const SpriteIcon: FunctionalComponent = (_props, { attrs }) => {
    if (!added?.symbol.isConnected) added = addSymbol(icon, id);
    return h("svg", { ...added.attrs, ...attrs }, [h("use", { href: `#${id}` })]);
  };
  // Pass every attribute through (a tooltip `title` included), not only the
  // class and listeners a functional component inherits by default.
  SpriteIcon.inheritAttrs = false;
  return SpriteIcon;
}