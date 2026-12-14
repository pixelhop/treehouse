<script setup lang="ts">
import mascotFilesUrl from "design/assets/raster/mascot-files.webp";
import type { OnboardingView } from "shared/desktopOnboarding";

// What the window shows while the native folder picker is open. The picker is a
// sheet on this window, so the question on screen names the workspace the
// folder is for. Shown only: the answer goes to the main process through the
// picker, never through this page.
const props = defineProps<{ view: OnboardingView }>();

const title = computed(() =>
  props.view.workspaceName
    ? `Where should ${props.view.workspaceName} live?`
    : "Where should it live?",
);
const suggestion = computed(() => props.view.folderSuggestion);
</script>

<template>
  <div class="flex-1 overflow-auto">
    <OnboardingStep eyebrow="Step two" :title="title" :illustration="mascotFilesUrl">
      <template #body>
        <template v-if="suggestion?.reclaim">
          Your earlier
          <span class="font-mono text-[14px] text-fg">{{ suggestion.folderName }}</span> folder is
          still on this Mac, so Treehouse will pick up where it left off — nothing is uploaded
          twice.
        </template>
        <template v-else-if="suggestion">
          Choose a folder in the window that just opened. Treehouse suggests a new one called
          <span class="font-mono text-[14px] text-fg">{{ suggestion.folderName }}</span> in your
          Treehouse folder.
        </template>
        <template v-else>Choose a folder in the window that just opened.</template>
      </template>
      <p class="max-w-md text-sm text-fg-subtle">
        Cancel if you'd rather not sync it now — the workspace stays usable here, and you can
        connect a folder any time.
      </p>
    </OnboardingStep>
  </div>
</template>