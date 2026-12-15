<script setup lang="ts">
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";

// One workspace in the desktop app's "which workspace comes home?" list. One
// already synced on this computer is shown, marked and not choosable, rather
// than hidden: a workspace vanishing from the list with no explanation is worse
// than one that says why.
const props = defineProps<{
  workspace: WorkspaceInfo;
  /** The folder it already syncs to on this computer, if any. */
  folderName?: string;
  /** This row's choice is being made. */
  opening: boolean;
  /** No row can be chosen right now. */
  held: boolean;
}>();
defineEmits<{ choose: [] }>();

const rowClass = computed(() => {
  if (props.folderName !== undefined) return "border-border bg-surface-2 opacity-70";
  if (props.opening) return "border-accent bg-accent/5 ring-1 ring-accent";
  return "border-border bg-surface hover:border-accent hover:bg-accent/5";
});
</script>

<template>
  <button
    type="button"
    :disabled="held || folderName !== undefined"
    class="flex w-full items-center gap-4 rounded-2xl border px-5 py-4 text-left transition disabled:cursor-not-allowed"
    :class="rowClass"
    @click="$emit('choose')"
  >
    <WorkspaceIcon
      :icon="workspace.icon"
      :color="workspace.color"
      :workspace-id="workspace.id"
      size="lg"
    />
    <span class="flex-1">
      <span class="block text-[15px] font-medium text-fg">{{ workspace.name }}</span>
      <span v-if="folderName !== undefined" class="block text-[13px] text-fg-subtle">
        Already growing in “{{ folderName }}”
      </span>
    </span>
    <span v-if="opening" class="text-sm text-accent">Opening…</span>
  </button>
</template>