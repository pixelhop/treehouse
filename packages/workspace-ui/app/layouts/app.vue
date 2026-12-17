<script setup lang="ts">
// Signed-in app shell. The frame itself lives in AppShell (shared with the
// public share viewer); this layout supplies the workspace sidebar, the tab row
// above the page (hidden unless tabs are on and a second one is open), and theme.
//
// Apply the active workspace's effective theme (personal override → workspace
// default → light) whenever it changes.
const theme = useTheme();
watch(theme.effective, (eff) => applyTheme(eff), { immediate: true, deep: true });
// The theme belongs to the workspace, not the document. Leaving this layout for a
// page outside it (signing out to the sign-in page, a setup step) is a route
// change, not a new document, so without this the next page would wear the last
// workspace's colours.
onBeforeUnmount(() => applyTheme(null));

// The file listing and recent changes refresh from the change feed, once for
// the whole signed-in app (see the composable).
useWorkspaceFreshness();
</script>

<template>
  <AppShell>
    <template #sidebar>
      <AppSidebar />
    </template>
    <WorkspaceTabs />
    <slot />
    <RestoreToDialog />
  </AppShell>
</template>