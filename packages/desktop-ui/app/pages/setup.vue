<script setup lang="ts">
import { leavesSetup, setupScreen } from "~/utils/setupScreen";

// The set-up screen: setting the app up, and every later "sync a folder". The
// main process runs the flow and publishes which step it is on; this page shows
// that step and nothing else. It never moves the flow on by itself: signing in
// is noticed by main, and the two answers it gives (which workspace, and "go
// ahead") are requests main checks before it acts on them.
//
// Never inside the workspace chrome: the workspace being set up is not synced
// yet, and the sidebar would offer a way out mid-flow. Sign-in has the canopy as
// its frame, like the sign-in page; the other steps have the onboarding layout's
// bare frame.
definePageMeta({ layout: false });

const { bridge, view, loaded } = useOnboarding();

// With no flow to show, there is nothing to set up here: an older shell, a page
// opened by hand, or a flow that ended without finishing. The workspace is where
// to go then.
watch(
  [loaded, view],
  ([isLoaded, v]) => {
    if (leavesSetup(isLoaded, bridge !== null, v)) void navigateTo("/workspace", { replace: true });
  },
  { immediate: true },
);

const screen = computed(() => setupScreen(view.value));
</script>

<template>
  <SetupSignIn v-if="screen === 'signin'" />
  <NuxtLayout v-else-if="screen && view" name="onboarding">
    <SetupWorkspace
      v-if="screen === 'workspace' && bridge"
      :bridge="bridge"
      :problem="view.problem"
    />
    <SetupFolder v-else-if="screen === 'folder'" :view="view" />
    <SetupConfirm v-else-if="screen === 'confirm' && bridge" :view="view" :bridge="bridge" />
    <SetupDone v-else-if="screen === 'done'" :view="view" />
    <SetupWorking v-else :view="view" />
  </NuxtLayout>
</template>