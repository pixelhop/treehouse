<script setup lang="ts">
import leafSprigUrl from "design/assets/motif/leaf-sprig.svg";
import mascotFilesUrl from "design/assets/raster/mascot-files.webp";
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";

// The end of setting a folder up in the desktop app: the celebration /design.md
// reserves for a big completion (the mascot, the workspace named, where it
// lives, a single leaf-fall drift), and the account's other workspaces with no
// folder here yet, offered while the person is still setting up rather than
// left for them to find in the menu bar.
defineProps<{
  workspaceId: string;
  workspaceName: string;
  folderName?: string | null;
  /** Workspaces to offer next; an empty list hides the offer. */
  others: readonly WorkspaceInfo[];
  /** The workspace being opened from the offer, or "" while none is. */
  syncing: string;
}>();
defineEmits<{ sync: [workspaceId: string] }>();
</script>

<template>
  <div class="relative flex flex-col items-center overflow-hidden pt-4 text-center">
    <span
      v-for="i in 6"
      :key="i"
      class="th-leaf"
      :style="`--th-i:${i}; left:${8 + i * 13}%`"
      aria-hidden="true"
    >
      <img :src="leafSprigUrl" alt="" class="h-6 w-6" />
    </span>

    <img :src="mascotFilesUrl" alt="" class="th-grow-in h-44 w-auto object-contain" />
    <h1
      class="th-rise mt-6 font-display text-[40px] leading-tight font-semibold tracking-tight text-fg"
      style="--th-delay: 120ms"
    >
      {{ workspaceName }} is growing
    </h1>
    <p
      v-if="folderName"
      class="th-rise mt-3 font-mono text-[13px] text-fg-muted"
      style="--th-delay: 200ms"
    >
      {{ folderName }}
    </p>
    <p
      class="th-rise mt-4 max-w-sm text-[15px] leading-relaxed text-fg-muted"
      style="--th-delay: 260ms"
    >
      Drop a file in and it shows up here; change it here and it lands on your computer.
    </p>
    <!-- Address the workspace just set up, not "/workspace": that resolves to
         the last-opened or first workspace, so it could land somewhere else
         entirely, and reliably did for an invited workspace never opened. -->
    <NuxtLink
      :to="workspaceId ? `/w/${workspaceId}` : '/workspace'"
      class="th-rise mt-8 rounded-full bg-accent px-7 py-3 text-sm font-semibold text-accent-fg no-underline transition hover:bg-accent/90"
      style="--th-delay: 320ms"
    >
      Open the workspace
    </NuxtLink>

    <div
      v-if="others.length"
      class="th-rise mt-12 w-full max-w-md text-left"
      style="--th-delay: 400ms"
    >
      <p class="text-sm font-medium text-fg-subtle">
        Also bring {{ others.length === 1 ? "this" : "these" }} home?
      </p>
      <div class="mt-3 space-y-2">
        <div
          v-for="w in others"
          :key="w.id"
          class="flex items-center gap-3.5 rounded-xl border border-border bg-surface px-4 py-3"
        >
          <WorkspaceIcon :icon="w.icon" :color="w.color" :workspace-id="w.id" size="md" />
          <span class="flex-1 truncate text-[15px] font-medium text-fg">{{ w.name }}</span>
          <button
            type="button"
            :disabled="!!syncing"
            class="rounded-full border border-accent px-4 py-1.5 text-sm font-medium text-accent transition hover:bg-accent/5 disabled:opacity-50"
            @click="$emit('sync', w.id)"
          >
            {{ syncing === w.id ? "Opening…" : "Sync" }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>