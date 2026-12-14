<script setup lang="ts">
import type { OnboardingView } from "shared/desktopOnboarding";
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";

// The end of a set-up, and the account's other workspaces with no folder here
// yet, each of which starts the same set-up again.
const props = defineProps<{ view: OnboardingView }>();

const api = useTreehouseApi();
const desktopFolders = useDesktopFolders();
const accountWorkspaces = ref<WorkspaceInfo[]>([]);
const alsoSync = computed(() =>
  accountWorkspaces.value.filter(
    (w) => w.id !== props.view.workspaceId && !desktopFolders.folderFor(w.id),
  ),
);
onMounted(async () => {
  await desktopFolders.refresh();
  try {
    accountWorkspaces.value = (await api.listWorkspaces()).workspaces;
  } catch {
    // Optional extra: the set-up that just finished is what matters.
  }
});

// The workspace's own name, from the list when it is there: Re-authenticate
// starts from the folder and has only the folder's name to publish.
const workspaceName = computed(
  () =>
    accountWorkspaces.value.find((w) => w.id === props.view.workspaceId)?.name ??
    props.view.workspaceName ??
    "",
);

const syncingNext = ref("");
/** Set the next workspace up: the same flow, from its workspace step on. */
function syncNext(workspaceId: string) {
  syncingNext.value = workspaceId;
  usePlatform().startFolderSetup?.(workspaceId);
}
</script>

<template>
  <div class="flex-1 overflow-auto">
    <div class="mx-auto w-full max-w-xl px-6 py-12 sm:py-20">
      <WorkspaceGrowing
        :workspace-id="view.workspaceId ?? ''"
        :workspace-name="workspaceName"
        :folder-name="view.folderName"
        :others="desktopFolders.available.value ? alsoSync : []"
        :syncing="syncingNext"
        @sync="syncNext"
      />
    </div>
  </div>
</template>