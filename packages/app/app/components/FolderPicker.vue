<script setup lang="ts">
import IconChevron from "~icons/solar/alt-arrow-right-linear";
import IconFolder from "~icons/solar/folder-linear";
import IconSearch from "~icons/solar/magnifer-linear";

// Choose one folder out of a whole workspace.
//
// This used to be a native <select> of every folder at every depth. In a real
// workspace that is hundreds of rows (backup folders, skill folders, dated
// snapshots), and the platform menu filled the screen. Here you see one level
// at a time and step into folders, or type to search every path at once.
const props = defineProps<{ folders: string[] }>();
/** The chosen folder, or "" for none yet. */
const selected = defineModel<string>({ required: true });

const SEARCH_LIMIT = 50;

const parentOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i === -1 ? "" : path.slice(0, i);
};
const nameOf = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const hidden = (path: string) => nameOf(path).startsWith(".");
// Hidden folders (.claude, .agents) are often exactly what an agent's key is for,
// so they stay, but after the ordinary ones.
const byName = (a: string, b: string) =>
  Number(hidden(a)) - Number(hidden(b)) || nameOf(a).localeCompare(nameOf(b));

// Each folder's subfolders. Ancestors are filled in, so a list that only names
// deep paths still browses from the top.
const childrenOf = computed(() => {
  const map = new Map<string, string[]>();
  const add = (path: string) => {
    const parent = parentOf(path);
    const siblings = map.get(parent) ?? [];
    if (siblings.includes(path)) return;
    siblings.push(path);
    map.set(parent, siblings);
    if (parent) add(parent);
  };
  for (const f of props.folders) if (f) add(f);
  for (const list of map.values()) list.sort(byName);
  return map;
});

// The folder being browsed. Opens where the current choice lives.
const at = ref(parentOf(selected.value));
const query = ref("");
// A different workspace's folders: don't leave the view inside one that's gone.
watch(childrenOf, (map) => {
  if (at.value && !map.get(parentOf(at.value))?.includes(at.value)) at.value = "";
});

// "Workspace", then each folder down to where you are; the last is current.
const crumbs = computed(() => {
  const parts = at.value ? at.value.split("/") : [];
  const trail = [{ name: "Workspace", path: "" }].concat(
    parts.map((name, i) => ({ name, path: parts.slice(0, i + 1).join("/") })),
  );
  return trail.map((c, i) => ({ ...c, current: i === trail.length - 1 }));
});

const results = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return childrenOf.value.get(at.value) ?? [];
  // Name matches first (the folder you're thinking of), then anything whose
  // path matches (everything inside it).
  const rank = (p: string) => {
    const n = nameOf(p).toLowerCase();
    return n.startsWith(q) ? 0 : n.includes(q) ? 1 : 2;
  };
  return props.folders
    .filter((p) => p.toLowerCase().includes(q))
    .sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b));
});
const searching = computed(() => !!query.value.trim());
// Browsing shows every sibling (the list scrolls); only search is capped.
const shown = computed(() =>
  searching.value ? results.value.slice(0, SEARCH_LIMIT) : results.value,
);
const rows = computed(() =>
  shown.value.map((path) => ({
    path,
    name: nameOf(path),
    // Search results come from anywhere, so say where.
    where: searching.value ? parentOf(path) : "",
    picked: path === selected.value,
    rowClass:
      path === selected.value
        ? "bg-accent/10 font-medium ring-1 ring-accent/40"
        : "hover:bg-surface-2",
    iconClass: path === selected.value ? "text-accent" : "text-fg-subtle",
    canOpen: childrenOf.value.has(path),
  })),
);
const emptyMessage = computed(() => {
  if (searching.value) return "No folder matches that.";
  return at.value ? "No folders inside this one." : "This workspace has no folders yet.";
});
const overflow = computed(() =>
  results.value.length > shown.value.length
    ? `Showing ${shown.value.length} of ${results.value.length}. Keep typing to narrow it down.`
    : "",
);

function open(path: string) {
  at.value = path;
  query.value = "";
}
function pick(path: string) {
  selected.value = path;
  // From search, land beside it so the choice is seen in place.
  if (searching.value) open(parentOf(path));
}
// Enter picks the best match. Inside a form it would otherwise submit it.
function pickFirst() {
  const first = shown.value[0];
  if (first) pick(first);
}
</script>

<template>
  <div class="overflow-hidden rounded-md border border-border bg-surface">
    <label
      class="flex items-center gap-2 border-b border-border px-3 focus-within:ring-2 focus-within:ring-accent/40 focus-within:ring-inset"
    >
      <IconSearch class="h-4 w-4 shrink-0 text-fg-subtle" aria-hidden="true" />
      <input
        v-model="query"
        type="text"
        autocomplete="off"
        placeholder="Search folders"
        aria-label="Search folders"
        class="w-full bg-transparent py-2 text-sm text-fg outline-none placeholder:text-fg-subtle"
        @keydown.enter.prevent="pickFirst"
      />
    </label>

    <!-- ph-mask: folder names are user-authored. -->
    <nav
      v-if="!searching"
      aria-label="Folder path"
      class="ph-mask flex flex-wrap items-center gap-x-1 border-b border-border px-3 py-1.5 text-xs text-fg-muted"
    >
      <template v-for="c in crumbs" :key="c.path">
        <span v-if="c.path" aria-hidden="true" class="text-fg-subtle">/</span>
        <button
          type="button"
          class="rounded px-1 py-0.5 transition hover:bg-surface-2 hover:text-fg"
          :class="{ 'font-medium text-fg': c.current }"
          @click="open(c.path)"
        >
          {{ c.name }}
        </button>
      </template>
    </nav>

    <ul class="ph-mask max-h-56 overflow-auto p-1" aria-label="Folders">
      <li v-for="r in rows" :key="r.path" class="flex items-center">
        <button
          type="button"
          :aria-pressed="r.picked"
          class="flex min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm text-fg transition"
          :class="r.rowClass"
          @click="pick(r.path)"
        >
          <IconFolder class="h-4 w-4 shrink-0" :class="r.iconClass" aria-hidden="true" />
          <span class="truncate">{{ r.name }}</span>
          <span v-if="r.where" class="min-w-0 truncate text-xs font-normal text-fg-subtle"
            >in {{ r.where }}</span
          >
        </button>
        <button
          v-if="r.canOpen"
          type="button"
          class="ml-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-subtle transition hover:bg-surface-2 hover:text-fg"
          :aria-label="`Open ${r.name}`"
          :title="`Open ${r.name}`"
          @click="open(r.path)"
        >
          <IconChevron class="h-4 w-4" aria-hidden="true" />
        </button>
      </li>
    </ul>

    <p v-if="!rows.length" class="px-3 pb-3 text-sm text-fg-subtle">{{ emptyMessage }}</p>
    <p v-else-if="overflow" class="px-3 pb-2 text-xs text-fg-subtle">{{ overflow }}</p>
  </div>
</template>