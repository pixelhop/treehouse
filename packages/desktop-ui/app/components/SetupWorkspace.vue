<script setup lang="ts">
import type { ChooseWorkspaceRefusal, OnboardingBridge } from "shared/desktopOnboarding";

// Which workspace to sync. The list and the create call go to the server through
// the app's forwarder, as everywhere else in the app; the choice goes to the main
// process, which checks it (shape, not already synced here, and a
// membership-checked lookup) before the flow moves on. A refused choice leaves
// this screen up with the reason.
const props = defineProps<{
  bridge: OnboardingBridge;
  /** A native dialog is showing a problem. */
  problem: boolean;
}>();

const desktopFolders = useDesktopFolders();
onMounted(() => desktopFolders.refresh());

const REFUSALS: Record<ChooseWorkspaceRefusal, string> = {
  "not-awaiting": "",
  invalid: "That isn't a workspace Treehouse can sync.",
  "already-linked": "That workspace already syncs to a folder on this Mac.",
  "no-access": "This account doesn't have access to that workspace.",
};

async function choose(workspaceId: string): Promise<string | null> {
  const result = await props.bridge.chooseWorkspace(workspaceId);
  return result.ok ? null : REFUSALS[result.reason];
}
const folderFor = (workspaceId: string) => desktopFolders.folderFor(workspaceId)?.folderName;
</script>

<template>
  <div class="flex-1 overflow-auto">
    <WorkspacePicker :choose="choose" :folder-for="folderFor" :disabled="problem" />
  </div>
</template>