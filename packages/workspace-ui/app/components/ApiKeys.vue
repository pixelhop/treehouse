<script setup lang="ts">
import IconBack from "~icons/solar/alt-arrow-left-linear";
import IconClose from "~icons/solar/close-linear";
import { collectFolderPaths } from "#workspace-ui/utils/treehouse";
import { FOCUSABLE_SELECTOR } from "#workspace-ui/utils/focusTrap";
import { describeKeyReach } from "#workspace-ui/utils/keyReach";
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";
import type { ApiKeyInfo } from "#workspace-ui/composables/useTreehouseApi";
import { ACTIVE_WS_KEY } from "#workspace-ui/utils/workspaceState";

const api = useTreehouseApi();
const qc = useQueryClient();
// The address agents and the CLI are told to use: the server's real one, which
// in the desktop app's bundled UI is not the address this page calls.
const apiUrl = useWebApp().serverAddress;
const mcpUrl = `${apiUrl}/api/mcp`;
// Agents connect over OAuth: no key in the command, the agent opens a browser
// for the user to sign in and name the connection.
const oauthSnippet = `claude mcp add --transport http treehouse ${mcpUrl}`;

const name = ref("");
const actorType = ref<"agent" | "human">("agent");
const activeWorkspaceId = useState<string | null>(ACTIVE_WS_KEY, () => null);
const keyAccess = ref<"write" | "read">("write");
// Keys here have always reached every workspace, so that stays the default.
const keyReach = ref<string | null>(null);
const errorMsg = ref<string | null>(null);

// The panel works in place: your keys, then "New key" swaps in the form, and
// creating swaps in the one-time reveal. No dialog stacked on a dialog.
type View = "list" | "create" | "created";
const view = ref<View>("list");
const titles: Record<View, string> = {
  list: "Agents & API keys",
  create: "New API key",
  created: "Your key is ready",
};

// The plaintext key and what it was made to do, shown exactly once after creation.
const justCreated = ref<{
  key: string;
  name: string;
  actorType: "agent" | "human";
  access: "write" | "read";
  reach: string | null;
} | null>(null);

const keysQuery = useQuery({
  queryKey: ["keys"],
  queryFn: () => api.listKeys().then((r) => r.keys),
});
// User-scoped keys reach every workspace the user is a member of.
const keys = computed(() => keysQuery.data.value ?? []);
const loading = computed(() => keysQuery.isPending.value);
const error = computed(
  () => errorMsg.value ?? (keysQuery.error.value as Error | null)?.message ?? null,
);

// What the picker says must be what gets minted: anything but "All your
// workspaces" locks the key to the workspace that's open.
function reachOf(reach: string | null) {
  if (reach === null) return {};
  const workspaceId = activeWorkspaceId.value ?? undefined;
  return reach ? { workspaceId, folder: reach } : { workspaceId };
}

const createMutation = useMutation({
  // The scope is passed in, not read back after: the form stays editable while
  // the request runs, and the reveal must show what was actually minted.
  mutationFn: (scope: { access: "write" | "read"; reach: string | null }) =>
    api.createKey(name.value.trim() || "treehouse-key", actorType.value, {
      access: scope.access,
      ...reachOf(scope.reach),
    }),
  onSuccess: (created, scope) => {
    justCreated.value = {
      key: created.key,
      name: created.name,
      actorType: created.actorType === "human" ? "human" : "agent",
      access: scope.access,
      reach: scope.reach,
    };
    revealCopied.value = false;
    view.value = "created";
    name.value = "";
    keyAccess.value = "write";
    keyReach.value = null;
    void qc.invalidateQueries({ queryKey: ["keys"] });
  },
  onError: (e) => {
    errorMsg.value = (e as Error).message;
  },
});
const creating = computed(() => createMutation.isPending.value);
function create() {
  errorMsg.value = null;
  createMutation.mutate({ access: keyAccess.value, reach: keyReach.value });
}
function startCreate() {
  errorMsg.value = null;
  view.value = "create";
}

// Leaving the reveal loses the key for good. Leaving without copying anything
// is far more likely a slip than a choice, so ask once.
const revealCopied = ref(false);
function mayLeave() {
  // Mid-create, leaving would mint a key whose secret is never shown.
  if (creating.value) return false;
  return (
    view.value !== "created" ||
    revealCopied.value ||
    confirm("Close without copying the key? You won't be able to see it again.")
  );
}
const emit = defineEmits<{ undo: []; close: [] }>();
function close() {
  if (mayLeave()) emit("close");
}
function backToList() {
  if (!mayLeave()) return;
  justCreated.value = null;
  errorMsg.value = null;
  view.value = "list";
}

// Each view swap replaces what had focus; put it on the first thing to do there
// (the name field, the Copy button), or back on "New key".
const body = ref<HTMLElement | null>(null);
const newKeyButton = ref<HTMLButtonElement | null>(null);
watch(view, async (v) => {
  await nextTick();
  if (v === "list") newKeyButton.value?.focus();
  else body.value?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();
});

// "Undo changes…" opens the undo dialog for this key in the workspace that's
// open. Keys scoped to another workspace have nothing here to undo.
const restoreTo = useRestoreTo();
const ws = useWorkspaceData();
const viewOnly = ws.viewOnly;
const workspaceFolders = computed(() => collectFolderPaths(ws.tree.value).sort());
// A read-only key has changed nothing, so there's nothing of its to undo.
const keyCouldWrite = (k: ApiKeyInfo) => k.metadata?.scope?.access !== "read";
const keyReachesHere = (k: ApiKeyInfo) =>
  !k.metadata?.workspaceId || k.metadata.workspaceId === activeWorkspaceId.value;
function canUndo(k: ApiKeyInfo) {
  return !viewOnly.value && keyCouldWrite(k) && keyReachesHere(k);
}
function undo(k: ApiKeyInfo) {
  emit("undo");
  restoreTo.openUndo(k.id, k.name ?? "this key", new Date(Date.now() - 60 * 60_000));
}

const revokeMutation = useMutation({
  mutationFn: (id: string) => api.revokeKey(id),
  onSuccess: () => qc.invalidateQueries({ queryKey: ["keys"] }),
  onError: (e) => {
    errorMsg.value = (e as Error).message;
  },
});
function revoke(id: string) {
  if (!confirm("Revoke this key? Any Claude Code or CLI session using it will stop working."))
    return;
  errorMsg.value = null;
  revokeMutation.mutate(id);
}

const workspaceNames = computed(() => new Map(ws.workspaces.value.map((w) => [w.id, w.name])));
const reachLabel = (k: ApiKeyInfo) =>
  describeKeyReach(k.metadata, workspaceNames.value, activeWorkspaceId.value);

// The CLI syncs one workspace; the setup command names the one that's open.
const openWorkspace = computed(() => {
  const w = ws.workspaces.value.find((x) => x.id === activeWorkspaceId.value) ?? ws.workspace.value;
  return w ? { id: w.id, name: w.name } : null;
});
</script>

<template>
  <ModalSurface
    :label="titles[view]"
    placement="wide-sheet"
    panel-class="rounded-t-xl sm:mt-[10dvh] sm:rounded-xl"
    @close="close"
  >
    <header
      class="sticky top-0 z-10 flex items-center gap-1 border-b border-border bg-surface py-2.5 pr-2.5 pl-5"
      :class="{ 'pl-2.5': view === 'create' }"
    >
      <button
        v-if="view === 'create'"
        type="button"
        class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-muted transition hover:bg-surface-2 hover:text-fg"
        aria-label="Back to API keys"
        @click="backToList"
      >
        <IconBack class="h-4 w-4" aria-hidden="true" />
      </button>
      <h2 class="min-w-0 flex-1 truncate text-base font-semibold text-fg">{{ titles[view] }}</h2>
      <button
        type="button"
        class="grid h-8 w-8 shrink-0 place-items-center rounded-md text-fg-muted transition hover:bg-surface-2 hover:text-fg"
        aria-label="Close"
        @click="close"
      >
        <IconClose class="h-4 w-4" aria-hidden="true" />
      </button>
    </header>

    <div ref="body" class="px-5 pt-5 pb-6">
      <!-- Your agents and keys -->
      <template v-if="view === 'list'">
        <section aria-labelledby="keys-agents-heading">
          <h3 id="keys-agents-heading" class="text-sm font-semibold text-fg">Agents</h3>
          <p class="mt-1 text-sm text-fg-muted">
            Add Treehouse to Claude Code with this command. Your browser opens so you can sign in
            and name the connection, so there's no key to copy.
          </p>
          <CodeBlock class="mt-3" :code="oauthSnippet" label="Terminal" />
          <p class="mt-2 text-xs text-fg-muted">
            Other agents: add
            <code class="font-mono break-all text-fg">{{ mcpUrl }}</code>
            as a remote (HTTP) MCP server.
          </p>
          <McpConnections />
        </section>

        <section aria-labelledby="keys-keys-heading" class="mt-7 border-t border-border pt-6">
          <div class="flex items-start justify-between gap-4">
            <div>
              <h3 id="keys-keys-heading" class="text-sm font-semibold text-fg">API keys</h3>
              <p class="mt-1 text-sm text-fg-muted">
                For the sync CLI, and agents that can't sign in through a browser.
              </p>
            </div>
            <button
              ref="newKeyButton"
              type="button"
              class="shrink-0 rounded-md border border-border px-3 py-1.5 text-sm font-medium text-fg transition hover:bg-surface-2"
              @click="startCreate"
            >
              New key
            </button>
          </div>

          <div
            v-if="error"
            class="mt-3 rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger"
          >
            {{ error }}
          </div>
          <p v-if="loading" class="mt-3 text-sm text-fg-subtle">Loading keys…</p>
          <ul v-else-if="keys.length" class="mt-2 divide-y divide-border">
            <ApiKeyRow
              v-for="k in keys"
              :key="k.id"
              :api-key="k"
              :can-undo="canUndo(k)"
              :reach="reachLabel(k)"
              @undo="undo(k)"
              @revoke="revoke(k.id)"
            />
          </ul>
          <p v-else class="mt-3 text-sm text-fg-subtle">No keys yet.</p>
        </section>
      </template>

      <!-- A new key: what to call it, who it acts as, what it may do -->
      <NewKeyForm
        v-else-if="view === 'create'"
        v-model:name="name"
        v-model:actor-type="actorType"
        v-model:access="keyAccess"
        v-model:reach="keyReach"
        :folders="workspaceFolders"
        :creating="creating"
        :error="error"
        @submit="create"
        @cancel="backToList"
      />

      <!-- The one time the key is shown -->
      <NewKeyReveal
        v-else-if="justCreated"
        v-model:copied="revealCopied"
        :api-key="justCreated.key"
        :name="justCreated.name"
        :actor-type="justCreated.actorType"
        :access="justCreated.access"
        :reach="justCreated.reach"
        :workspace="openWorkspace"
        :api-url="apiUrl"
        @done="backToList"
      />
    </div>
  </ModalSurface>
</template>