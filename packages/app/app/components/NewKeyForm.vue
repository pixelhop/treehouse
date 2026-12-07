<script setup lang="ts">
// The form behind "New key": a name, who the key acts as, and what it may do.
// The panel owns creating it; this only gathers the answers.
defineProps<{
  folders: string[];
  creating: boolean;
  error: string | null;
}>();
const name = defineModel<string>("name", { required: true });
const actorType = defineModel<"agent" | "human">("actorType", { required: true });
const access = defineModel<"write" | "read">("access", { required: true });
/** A folder, "" for the open workspace, or null for every workspace. */
const reach = defineModel<string | null>("reach", { required: true });
const emit = defineEmits<{ submit: []; cancel: [] }>();

// "One folder" chosen, no folder picked: hold the button rather than mint a
// whole-workspace key.
const reachIncomplete = ref(false);

const actorOptions = [
  { value: "agent" as const, label: "Agent" },
  { value: "human" as const, label: "Human" },
];
const actorHint = computed(() =>
  actorType.value === "agent"
    ? "Its changes are marked as an agent's in the activity feed."
    : "For the sync CLI and your own scripts. Its changes are marked as yours.",
);
</script>

<template>
  <form class="space-y-5 text-sm" @submit.prevent="emit('submit')">
    <label class="block">
      <span class="mb-1.5 block font-medium text-fg">Name</span>
      <input
        v-model="name"
        placeholder="claude-code, build-server, my-laptop"
        class="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-fg outline-none placeholder:text-fg-subtle focus:border-accent"
      />
      <span class="mt-1.5 block text-xs text-fg-muted">
        The activity feed shows it next to everything the key does.
      </span>
    </label>
    <div>
      <span class="mb-1.5 block font-medium text-fg">Used by</span>
      <SegmentedControl v-model="actorType" :options="actorOptions" label="Used by" class="w-fit" />
      <p class="mt-2 text-xs text-fg-muted">
        {{ actorHint }}
      </p>
    </div>
    <KeyScopeFields
      v-model:access="access"
      v-model:folder="reach"
      v-model:incomplete="reachIncomplete"
      :folders="folders"
      all-workspaces
    />
    <div
      v-if="error"
      class="rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger"
    >
      {{ error }}
    </div>
    <div class="flex justify-end gap-2 border-t border-border pt-5">
      <button
        type="button"
        class="rounded-md px-4 py-2 text-sm font-medium text-fg-muted transition hover:bg-surface-2 hover:text-fg"
        @click="emit('cancel')"
      >
        Cancel
      </button>
      <button
        type="submit"
        :disabled="creating || reachIncomplete"
        class="rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-fg transition hover:bg-accent/90 disabled:opacity-50"
      >
        {{ creating ? "Creating…" : "Create key" }}
      </button>
    </div>
  </form>
</template>