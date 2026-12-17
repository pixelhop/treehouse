<script setup lang="ts">
import mascotFilesUrl from "design/assets/raster/mascot-files.webp";
import type { OnboardingView } from "shared/desktopOnboarding";
import { workingTitle } from "~/utils/setupScreen";

// Between the steps that need the person: checking the server, minting the key,
// starting the sync. When something goes wrong the main process says so in a
// native dialog, which offers Retry; this screen only says that a decision is
// waiting there, never what went wrong.
const props = defineProps<{ view: OnboardingView }>();

const title = computed(() => workingTitle(props.view));
</script>

<template>
  <div class="flex-1 overflow-auto">
    <OnboardingStep :title="title" :illustration="mascotFilesUrl">
      <template #body>
        <template v-if="view.problem">
          Something stopped setup from finishing. Choose what to do in the message Treehouse is
          showing.
        </template>
        <template v-else-if="view.folderName">
          Getting <span class="font-mono text-[14px] text-fg">{{ view.folderName }}</span> ready to
          sync.
        </template>
        <template v-else>Getting things ready.</template>
      </template>
      <svg
        v-if="!view.problem"
        class="h-6 w-6 animate-spin text-accent"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
        aria-hidden="true"
      >
        <path d="M21 12a9 9 0 1 1-6.2-8.6" stroke-linecap="round" />
      </svg>
    </OnboardingStep>
  </div>
</template>