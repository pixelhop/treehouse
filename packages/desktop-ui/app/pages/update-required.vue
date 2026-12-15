<script setup lang="ts">
import mascotFilesUrl from "design/assets/raster/mascot-files.webp";
import { compatNotice } from "~/utils/compat";

// Says which of the two to update when this app and its server do not work
// together: the app (the person can update it from the menu bar) or the server
// (whoever runs it has to). Every route comes here while that is so
// (middleware/compat.global.ts), and "Try again" asks the server again and
// leaves once nothing needs updating.
//
// Chromeless, like set-up: the workspace chrome would make the very requests
// that are out of step.
definePageMeta({ layout: false });

const { verdict, askAgain } = useServerCompat();
const serverAddress = useWebApp().serverAddress;
const notice = computed(() => compatNotice(verdict.value, serverAddress));

const checking = ref(false);
async function tryAgain() {
  checking.value = true;
  try {
    await askAgain();
  } finally {
    checking.value = false;
  }
}
</script>

<template>
  <NuxtLayout v-if="notice" name="onboarding">
    <div class="flex-1 overflow-auto">
      <OnboardingStep :title="notice.title" :illustration="mascotFilesUrl">
        <template #body>
          <p v-for="line in notice.body" :key="line" class="mt-2 first:mt-0">{{ line }}</p>
        </template>
        <button
          type="button"
          class="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-semibold text-accent-fg transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="checking"
          @click="tryAgain"
        >
          {{ checking ? "Checking…" : "Try again" }}
        </button>
      </OnboardingStep>
    </div>
  </NuxtLayout>
</template>