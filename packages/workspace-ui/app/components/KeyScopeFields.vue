<script setup lang="ts">
// What a key may do: read-only, and/or limited to one folder. Shared by key
// creation and the device approval screen, so the two offer the same thing and
// describe it the same way.
const access = defineModel<"write" | "read">("access", { required: true });
/** A folder, "" for the whole workspace, or null for every workspace (see `allWorkspaces`). */
const folder = defineModel<string | null>("folder", { required: true });
/**
 * True while "One folder" is chosen but no folder is picked yet. The key would
 * otherwise be minted for the whole workspace while the form says one folder,
 * so callers hold their submit button until it's false.
 */
const incomplete = defineModel<boolean>("incomplete", { default: false });
const props = defineProps<{
  folders: string[];
  /** Also offer a key that isn't tied to one workspace. */
  allWorkspaces?: boolean;
}>();

type Reach = "all" | "workspace" | "folder";
const reachOf = (f: string | null): Reach => (f === null ? "all" : f ? "folder" : "workspace");

// Held separately from `folder`: choosing "One folder" comes before choosing
// which one, and "" can't say both "whole workspace" and "not picked yet".
const reach = ref<Reach>(reachOf(folder.value));
// Callers reset the folder (after creating a key, or on another workspace). A
// pending "One folder" with nothing picked survives a reset to "", since the
// question it's asking is still open.
watch(folder, (f) => {
  if (!(reach.value === "folder" && f === "")) reach.value = reachOf(f);
});
watch(
  [reach, folder],
  ([r, f]) => {
    incomplete.value = r === "folder" && !f;
  },
  { immediate: true },
);

const accessOptions = [
  { value: "write" as const, label: "Read and write" },
  { value: "read" as const, label: "Read only" },
];

const reachOptions = computed(() => [
  ...(props.allWorkspaces ? [{ value: "all" as const, label: "All workspaces" }] : []),
  {
    value: "workspace" as const,
    label: props.allWorkspaces ? "This workspace" : "The whole workspace",
  },
  { value: "folder" as const, label: "One folder" },
]);

// Whatever the reach, a key never gets more than its owner has.
const reachHint = computed(() =>
  reach.value === "all"
    ? "Works in every workspace you belong to, never with more access than you have."
    : "Only works in the workspace that's open, never with more access than you have.",
);

function setReach(r: Reach) {
  reach.value = r;
  if (r === "all") folder.value = null;
  else if (r === "workspace" || folder.value === null) folder.value = "";
}

// The folder picker works in "" for "nothing picked"; `folder` only holds a
// path while "One folder" is chosen.
const picked = computed({
  get: () => folder.value ?? "",
  set: (f: string) => {
    folder.value = f;
  },
});
</script>

<template>
  <div class="space-y-5 text-sm">
    <div>
      <span class="mb-1.5 block font-medium text-fg">Access</span>
      <SegmentedControl
        v-model="access"
        :options="accessOptions"
        label="Access"
        class="w-fit max-w-full flex-wrap"
      />
    </div>
    <div>
      <span class="mb-1.5 block font-medium text-fg">Reach</span>
      <SegmentedControl
        :model-value="reach"
        :options="reachOptions"
        label="Reach"
        class="w-fit max-w-full flex-wrap"
        @update:model-value="setReach"
      />
      <FolderPicker v-if="reach === 'folder'" v-model="picked" :folders="folders" class="mt-2" />
      <p v-if="reach === 'folder'" class="mt-2 text-xs text-fg-muted">
        <template v-if="folder">
          <!-- ph-mask: user-authored folder path. -->
          Only <span class="ph-mask font-mono text-fg">{{ folder }}</span> and what's inside it.
        </template>
        <template v-else>Choose the folder this key can reach.</template>
      </p>
      <p v-else class="mt-2 text-xs text-fg-muted">{{ reachHint }}</p>
    </div>
  </div>
</template>