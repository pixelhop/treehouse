<script setup lang="ts">
import { useMutation, useQuery, useQueryClient } from "@tanstack/vue-query";

// Agents connected over OAuth: each is one app's sign-in, named by the user on
// the consent screen. Renaming changes the label on its future changes;
// disconnecting stops it on its next request.
const api = useTreehouseApi();
const qc = useQueryClient();
const errorMsg = ref<string | null>(null);

const query = useQuery({
  queryKey: ["mcp-connections"],
  queryFn: () => api.listConnections().then((r) => r.connections),
});
const connections = computed(() => query.data.value ?? []);

const editingId = ref<string | null>(null);
const draft = ref("");
function startRename(id: string, current: string) {
  editingId.value = id;
  draft.value = current;
}

const renameMutation = useMutation({
  mutationFn: ({ id, name }: { id: string; name: string }) => api.renameConnection(id, name),
  onSuccess: () => {
    editingId.value = null;
    void qc.invalidateQueries({ queryKey: ["mcp-connections"] });
  },
  onError: (e) => {
    errorMsg.value = (e as Error).message;
  },
});
function saveRename(id: string) {
  errorMsg.value = null;
  renameMutation.mutate({ id, name: draft.value.trim() });
}

const disconnectMutation = useMutation({
  mutationFn: (id: string) => api.disconnectConnection(id),
  onSuccess: () => qc.invalidateQueries({ queryKey: ["mcp-connections"] }),
  onError: (e) => {
    errorMsg.value = (e as Error).message;
  },
});
function disconnect(id: string, name: string) {
  if (!confirm(`Disconnect ${name}? It stops working straight away and has to sign in again.`))
    return;
  errorMsg.value = null;
  disconnectMutation.mutate(id);
}

const dateFmt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
</script>

<template>
  <!-- Nothing until something's connected: the command above is the empty state. -->
  <div v-if="connections.length || errorMsg" class="mt-4">
    <p class="text-xs font-medium text-fg-muted">Connected</p>
    <div
      v-if="errorMsg"
      class="mt-2 rounded-md border border-danger/30 bg-danger/10 p-3 text-sm text-danger"
    >
      {{ errorMsg }}
    </div>
    <ul class="divide-y divide-border">
      <li
        v-for="c in connections"
        :key="c.id"
        class="flex flex-wrap items-start gap-x-3 gap-y-1 py-3 sm:items-center"
      >
        <span class="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-agent sm:mt-0" aria-hidden="true" />
        <form
          v-if="editingId === c.id"
          class="flex min-w-0 flex-1 items-center gap-1"
          @submit.prevent="saveRename(c.id)"
        >
          <input
            v-model="draft"
            maxlength="80"
            aria-label="Connection name"
            class="min-w-0 flex-1 rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg outline-none focus:border-accent"
          />
          <button
            type="submit"
            class="rounded-md px-2 py-1 text-xs font-medium text-accent transition hover:bg-surface-2"
          >
            Save
          </button>
          <button
            type="button"
            class="rounded-md px-2 py-1 text-xs text-fg-muted transition hover:bg-surface-2 hover:text-fg"
            @click="editingId = null"
          >
            Cancel
          </button>
        </form>
        <template v-else>
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium text-fg">{{ c.name }}</p>
            <p class="truncate text-xs text-fg-muted">
              <template v-if="c.clientName && c.clientName !== c.name"
                >{{ c.clientName }} · </template
              >Connected {{ dateFmt.format(new Date(c.connectedAt)) }}
            </p>
          </div>
          <div class="flex w-full shrink-0 items-center gap-0.5 pl-3 sm:w-auto sm:pl-0">
            <button
              type="button"
              class="rounded-md px-2 py-1 text-xs text-fg-muted transition hover:bg-surface-2 hover:text-fg"
              @click="startRename(c.id, c.name)"
            >
              Rename
            </button>
            <button
              type="button"
              class="rounded-md px-2 py-1 text-xs text-fg-muted transition hover:bg-danger/10 hover:text-danger"
              @click="disconnect(c.id, c.name)"
            >
              Disconnect
            </button>
          </div>
        </template>
      </li>
    </ul>
  </div>
</template>