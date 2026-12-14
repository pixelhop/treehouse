<script setup lang="ts">
import type { WorkspaceInfo } from "#workspace-ui/composables/useTreehouseApi";
import { httpStatus } from "#workspace-ui/utils/apiError";

// Naming a new workspace inside the desktop app's set-up. A plan refusal is
// kept whole so PlanLimitNotice can explain it, rather than flattened into
// "We couldn't create that workspace."
const props = defineProps<{
  /** Use the workspace just made. True once it was accepted. */
  create: (ws: WorkspaceInfo) => Promise<boolean>;
  /** Whether there are workspaces to go back to. */
  canGoBack: boolean;
  disabled?: boolean;
  /** Why the workspace just made could not be used, if it could not. */
  error?: string;
}>();
const emit = defineEmits<{ back: [] }>();

const api = useTreehouseApi();
const newName = ref("");
const creating = ref(false);
const createError = ref("");
const planError = ref<unknown>(null);
const canCreate = computed(() => normalizeWorkspaceName(newName.value) !== null);

async function submit() {
  const name = normalizeWorkspaceName(newName.value);
  if (!name || creating.value) return;
  creating.value = true;
  createError.value = "";
  planError.value = null;
  // Accepted: the step moves on and this form goes, still saying "Planting…".
  if (!(await createAndUse(name))) creating.value = false;
}

/**
 * The workspace this form made that was not accepted, if any. Making it and
 * using it are two steps, and the second can fail on its own (the connection
 * dropped in between). Another press then uses the one already made, instead of
 * making a second with the same name or running into the plan's workspace limit.
 */
let made: WorkspaceInfo | null = null;

/** The workspace called `name` to use: the one already made, or a new one. */
async function workspaceNamed(name: string): Promise<WorkspaceInfo> {
  if (made?.name !== name) made = await api.createWorkspace({ name });
  return made;
}

async function createAndUse(name: string): Promise<boolean> {
  try {
    return await props.create(await workspaceNamed(name));
  } catch (e) {
    if (httpStatus(e) === 402) planError.value = e;
    else createError.value = "We couldn't create that workspace.";
    return false;
  }
}

/** Back to the list of workspaces they already have. */
function back() {
  planError.value = null;
  emit("back");
}
</script>

<template>
  <div class="max-w-md">
    <!-- The headline is an <h1>, not a <label>, and a placeholder is not an
         accessible name, so the field carries its own. -->
    <input
      v-model="newName"
      aria-label="Workspace name"
      placeholder="Acme"
      autocomplete="off"
      :disabled="creating || disabled"
      class="w-full rounded-2xl border border-border bg-surface px-5 py-4 text-[15px] text-fg outline-none transition focus:border-accent focus:ring-2 focus:ring-accent/20 disabled:opacity-50"
      @keyup.enter="submit"
    />
    <p v-if="createError || error" class="mt-3 text-sm text-danger">{{ createError || error }}</p>

    <!-- The free-workspace cap, explained. No buy button: they came to set up a
         folder, and the workspace they already own is one click away. -->
    <PlanLimitNotice v-if="planError" class="mt-4 text-left" :error="planError">
      <template #action>
        <button
          type="button"
          class="rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg transition hover:bg-accent/90"
          @click="back"
        >
          Use a workspace you already have
        </button>
      </template>
    </PlanLimitNotice>

    <button
      type="button"
      :disabled="!canCreate || creating || disabled"
      class="mt-5 rounded-full bg-accent px-7 py-3 text-sm font-semibold text-accent-fg transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
      @click="submit"
    >
      {{ creating ? "Planting…" : "Plant it" }}
    </button>
    <button
      v-if="canGoBack"
      type="button"
      class="mt-4 block text-sm font-medium text-fg-muted transition hover:text-fg"
      @click="back"
    >
      ← Choose an existing one
    </button>
  </div>
</template>