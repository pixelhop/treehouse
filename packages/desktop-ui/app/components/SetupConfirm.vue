<script setup lang="ts">
import type { OnboardingBridge, OnboardingView } from "shared/desktopOnboarding";
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";
import { ancestorFolders } from "#workspace-ui/utils/treehouse";

// "Ready to sync": the go-ahead for this workspace, into this folder, with any
// limits on what the device may do. Going ahead asks the main process to mint the
// folder's key. The limits are a request: main takes only their shape, and the
// server decides whether they make sense for this workspace.
const props = defineProps<{ view: OnboardingView; bridge: OnboardingBridge }>();

const api = useTreehouseApi();

// For the workspace's icon, and its name when the flow has only the folder's
// (Re-authenticate starts from the folder). The view's name shows until the
// lookup answers, so a failed lookup costs only the icon.
const workspace = ref<WorkspaceInfo | null>(null);
onMounted(async () => {
  if (!props.view.workspaceId) return;
  try {
    workspace.value = await api.getWorkspaceById(props.view.workspaceId);
  } catch {
    // The name alone still says what is being confirmed.
  }
});
const workspaceName = computed(() => workspace.value?.name ?? props.view.workspaceName ?? "");

// What this device may do. Off to one side of the main choice: most people are
// connecting their own computer and want everything. The folders are fetched
// only for someone who opens it.
const keyAccess = ref<"write" | "read">("write");
const keyFolder = ref("");
const limitsOpen = ref(false);
// "One folder" chosen with none picked. Holds the button even with the limits
// collapsed: they still apply then.
const limitsIncomplete = ref(false);
const limitFolders = ref<string[]>([]);
const limitsSet = computed(() => keyAccess.value === "read" || !!keyFolder.value);
watch(limitsOpen, (open) => {
  if (open) void loadLimitFolders();
});
async function loadLimitFolders() {
  const id = props.view.workspaceId;
  if (!id || limitFolders.value.length) return;
  try {
    const { entries } = await api.list(id);
    limitFolders.value = [...new Set(entries.flatMap((e) => ancestorFolders(e.path)))].sort();
  } catch {
    // The folder choice stays empty; read-only is still on offer.
  }
}

const submitting = ref(false);
const error = ref("");
const blocked = computed(() => submitting.value || limitsIncomplete.value || props.view.problem);

async function connect() {
  if (blocked.value) return;
  submitting.value = true;
  error.value = "";
  try {
    const result = await props.bridge.confirmSync({
      access: keyAccess.value,
      folder: keyFolder.value,
    });
    // Accepted: the flow moves on and this screen goes.
    if (result.ok) return;
    error.value = "Those limits can't be used. Choose them again.";
  } catch {
    error.value = "That didn't work. Try again.";
  }
  submitting.value = false;
}
</script>

<template>
  <div class="flex-1 overflow-auto">
    <div class="mx-auto w-full max-w-xl px-6 py-12 sm:py-20">
      <h1 class="font-display text-2xl font-semibold tracking-tight text-fg sm:text-3xl">
        Ready to sync
      </h1>
      <p class="mt-2 text-[15px] text-fg-muted">
        One last check before Treehouse starts keeping these in step.
      </p>

      <div class="mt-8 rounded-xl border border-border bg-surface-2 px-5 py-4 text-[15px]">
        <div class="flex items-center gap-3">
          <WorkspaceIcon
            v-if="workspace"
            :icon="workspace.icon"
            :color="workspace.color"
            :workspace-id="workspace.id"
            size="lg"
          />
          <span class="font-medium text-fg">{{ workspaceName }}</span>
        </div>
        <div v-if="view.folderName" class="mt-3 flex items-baseline gap-2 text-fg-muted">
          <span class="text-fg-subtle">syncs into</span>
          <span class="font-mono text-[13px] text-fg">{{ view.folderName }}</span>
        </div>
      </div>

      <details class="mt-4" @toggle="limitsOpen = ($event.target as HTMLDetailsElement).open">
        <summary class="cursor-pointer text-sm text-fg-muted">
          Limit what this device can do
          <span v-if="limitsSet" class="text-fg-subtle">(limits set)</span>
        </summary>
        <KeyScopeFields
          v-model:access="keyAccess"
          v-model:folder="keyFolder"
          v-model:incomplete="limitsIncomplete"
          class="mt-3"
          :folders="limitFolders"
        />
      </details>

      <p v-if="error" class="mt-4 text-sm text-danger">{{ error }}</p>

      <button
        type="button"
        :disabled="blocked"
        class="mt-7 flex w-full items-center justify-center gap-2 rounded-xl bg-accent px-4 py-3 text-sm font-semibold text-accent-fg transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
        @click="connect"
      >
        <svg
          v-if="submitting"
          class="h-4 w-4 animate-spin"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2.5"
        >
          <path d="M21 12a9 9 0 1 1-6.2-8.6" stroke-linecap="round" />
        </svg>
        <span>{{
          submitting ? "Connecting…" : workspaceName ? `Connect to ${workspaceName}` : "Connect"
        }}</span>
      </button>
    </div>
  </div>
</template>