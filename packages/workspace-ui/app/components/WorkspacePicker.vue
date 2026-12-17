<script setup lang="ts">
import mascotOrganiseUrl from "design/assets/raster/mascot-organize.webp";
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";

// The desktop app's "which workspace comes home?" step: the account's
// workspaces, the ones already synced on this computer marked and not
// choosable, and a way to make a new one. What choosing does is the caller's.
const props = defineProps<{
  /**
   * Use a workspace. Resolves to null once it is accepted (the row keeps
   * saying "Opening…" until the step goes), or to what to tell the person.
   */
  choose: (workspaceId: string) => Promise<string | null>;
  /** The folder a workspace already syncs to on this computer, if any. */
  folderFor: (workspaceId: string) => string | undefined;
  /** Hold every control still, as while a native dialog is up. */
  disabled?: boolean;
}>();

const api = useTreehouseApi();

const workspaces = ref<WorkspaceInfo[]>([]);
const loading = ref(true);
const error = ref("");
const choosing = ref("");
const showCreate = ref(false);

onMounted(async () => {
  try {
    const res = await api.listWorkspaces();
    workspaces.value = res.workspaces;
    // Nothing to choose between: go straight to naming one.
    if (res.workspaces.length === 0) showCreate.value = true;
  } catch {
    error.value = "We couldn't load your workspaces.";
  } finally {
    loading.value = false;
  }
});

/** Use a workspace, or say why not. True when it was accepted. */
async function choose(workspaceId: string): Promise<boolean> {
  if (choosing.value) return false;
  choosing.value = workspaceId;
  error.value = "";
  const refusal = await props.choose(workspaceId).catch(() => "We couldn't use that workspace.");
  if (refusal === null) return true;
  error.value = refusal;
  choosing.value = "";
  return false;
}

/** A workspace was just made: it joins the list and is used at once. Asked
 * again for one that was not accepted the first time, it is not listed twice. */
function created(ws: WorkspaceInfo): Promise<boolean> {
  if (!workspaces.value.some((w) => w.id === ws.id)) workspaces.value = [...workspaces.value, ws];
  return choose(ws.id);
}
</script>

<template>
  <OnboardingStep
    eyebrow="Step one"
    :title="showCreate ? 'Name your workspace' : 'Which workspace comes home?'"
    :illustration="mascotOrganiseUrl"
  >
    <template #body>
      {{
        showCreate
          ? "You'll pick where it lives on this Mac next."
          : "Its files will live in a folder on this Mac — yours and your agents', kept in step."
      }}
    </template>

    <!-- loading -->
    <div v-if="loading" class="max-w-md space-y-2.5">
      <div v-for="i in 2" :key="i" class="h-[68px] animate-pulse rounded-2xl bg-surface-2" />
    </div>

    <WorkspaceNameForm
      v-else-if="showCreate"
      :create="created"
      :can-go-back="workspaces.length > 0"
      :disabled="disabled"
      :error="error"
      @back="showCreate = false"
    />

    <!-- choose -->
    <div v-else class="max-w-md space-y-2.5">
      <WorkspaceChoiceRow
        v-for="w in workspaces"
        :key="w.id"
        :workspace="w"
        :folder-name="folderFor(w.id)"
        :opening="choosing === w.id"
        :held="!!choosing || disabled === true"
        @choose="choose(w.id)"
      />

      <p v-if="error" class="pt-2 text-sm text-danger">{{ error }}</p>

      <button
        type="button"
        class="pt-3 text-sm font-medium text-accent transition hover:opacity-80"
        @click="showCreate = true"
      >
        + New workspace
      </button>
    </div>
  </OnboardingStep>
</template>