<script setup lang="ts">
import type { ApiKeyInfo } from "#workspace-ui/composables/useTreehouseApi";
import { actorLabel } from "#workspace-ui/utils/keyReach";

// One key in the API keys list: who it acts as (the actor dot, as in the change
// feed), its name and the start of the key, then what it may do and reach.
const props = defineProps<{
  apiKey: ApiKeyInfo;
  canUndo: boolean;
  /** Where it reaches, already worded: "All your workspaces", a workspace, a folder. */
  reach: string;
}>();
const emit = defineEmits<{ undo: []; revoke: [] }>();

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const actor = computed(() => props.apiKey.metadata?.actorType);
// Read and write is the norm; only a limit is worth a word.
const readOnly = computed(() => props.apiKey.metadata?.scope?.access === "read");
const details = computed(() =>
  [
    actorLabel(actor.value),
    readOnly.value && "Read only",
    props.reach,
    `Created ${dateFmt.format(new Date(props.apiKey.createdAt))}`,
  ]
    .filter(Boolean)
    .join(" · "),
);
const dotClass = computed(() =>
  actor.value === "agent" ? "bg-agent" : actor.value === "human" ? "bg-human" : "bg-border",
);
</script>

<template>
  <!-- On a phone the actions drop under the details rather than squeezing them. -->
  <li class="flex flex-wrap items-start gap-x-3 gap-y-1 py-3 sm:items-center">
    <span
      class="mt-1.5 h-2 w-2 shrink-0 rounded-full sm:mt-0"
      :class="dotClass"
      aria-hidden="true"
    />
    <div class="min-w-0 flex-1">
      <p class="flex min-w-0 items-baseline gap-2">
        <span class="truncate text-sm font-medium text-fg">{{ apiKey.name ?? "Unnamed key" }}</span>
        <span v-if="apiKey.start" class="shrink-0 font-mono text-xs text-fg-subtle"
          >{{ apiKey.start }}…</span
        >
      </p>
      <!-- ph-mask: the reach can be a user-authored folder path. -->
      <p class="ph-mask text-xs text-fg-muted [overflow-wrap:anywhere]">{{ details }}</p>
    </div>
    <div class="flex w-full shrink-0 items-center gap-0.5 pl-3 sm:w-auto sm:pl-0">
      <button
        v-if="canUndo"
        type="button"
        class="rounded-md px-2 py-1 text-xs text-fg-muted transition hover:bg-surface-2 hover:text-fg"
        @click="emit('undo')"
      >
        Undo changes…
      </button>
      <button
        type="button"
        class="rounded-md px-2 py-1 text-xs text-fg-muted transition hover:bg-danger/10 hover:text-danger"
        @click="emit('revoke')"
      >
        Revoke
      </button>
    </div>
  </li>
</template>