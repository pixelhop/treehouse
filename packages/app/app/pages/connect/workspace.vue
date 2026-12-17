<script setup lang="ts">
import mascotOrganiseUrl from "design/assets/raster/mascot-organize.webp";
import { isAppMode, type LinkedWorkspace, parseLinkedFromHash, sentinelUrl } from "~/utils/connect";

// The desktop app's workspace step, rendered as a web page inside the shell's
// authed window. Picking or creating a workspace hands the id back to the shell by
// navigating to the sentinel path — see ~/utils/connect for why that has to be a
// full document navigation rather than a router push.
//
// Outside the shell this page has nothing useful to do: choosing a workspace here
// only matters because a folder gets created for it on the machine the shell is
// running on. So a plain browser gets a signpost instead of a picker.
definePageMeta({ middleware: "auth", layout: "onboarding" });

const route = useRoute();

const appMode = isAppMode(route.query);

// Workspaces that already have a folder on this Mac. The shell puts them in the
// URL fragment; a browser visit simply has none.
const linked = ref<LinkedWorkspace[]>([]);
onMounted(() => {
  linked.value = parseLinkedFromHash(window.location.hash);
});
const folderFor = (id: string) => linked.value.find((l) => l.workspaceId === id)?.folderName;

/** Hand the chosen workspace back to the shell. Accepted at once: the page leaves. */
function handOff(workspaceId: string): Promise<null> {
  // Full navigation, NOT navigateTo: Electron's will-navigate doesn't fire for
  // client-side history changes, and the shell is listening on it.
  window.location.assign(sentinelUrl(window.location.origin, workspaceId));
  return Promise.resolve(null);
}
</script>

<template>
  <div class="flex-1 overflow-auto">
    <!-- Outside the desktop app this step is meaningless — it exists to tell the
         shell which workspace to make a folder for. -->
    <OnboardingStep
      v-if="!appMode"
      title="Open this in the Treehouse app"
      :illustration="mascotOrganiseUrl"
    >
      <template #body>
        This step sets up a folder on your computer, so it happens in the desktop app rather than
        the browser.
      </template>
      <NuxtLink
        to="/connect"
        class="inline-block rounded-full bg-accent px-7 py-3 text-sm font-semibold text-accent-fg no-underline transition hover:bg-accent/90"
      >
        Get the app
      </NuxtLink>
    </OnboardingStep>

    <WorkspacePicker v-else :choose="handOff" :folder-for="folderFor" />
  </div>
</template>