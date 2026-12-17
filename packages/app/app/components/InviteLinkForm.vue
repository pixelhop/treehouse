<script setup lang="ts">
// Creates an invite link to the CURRENT workspace (the one the switcher has
// open), with the role the joiner gets. Shared by the dashboard's invite card
// and the Members panel, so both offer the same link with the same rules.
//
// `variant` only changes how the create action looks: a text link on the
// dashboard card, where every card ends in one, and a real button in the
// Members panel, where it is the main thing to do.
const props = withDefaults(defineProps<{ variant?: "link" | "button" }>(), { variant: "link" });

const api = useTreehouseApi();
const ws = useWorkspaceData();

const inviteUrl = ref("");
const inviteExpiry = ref("");
const creating = ref(false);
const role = ref<"member" | "viewer">("member");
const error = ref("");
// A plan refusal is kept as the ERROR OBJECT, not flattened to a string.
// "Couldn't create an invite link" was the whole message a Seedling user got for
// hitting the one-member limit — the single highest-intent upgrade moment in the
// product, rendered as an unexplained failure with nowhere to go.
const planError = ref<unknown>(null);

// Creating an invite for a different workspace must not leave the previous
// workspace's link on screen looking like it belongs to this one.
watch(
  () => ws.workspaceId.value,
  () => {
    inviteUrl.value = "";
    error.value = "";
    planError.value = null;
  },
);

const asButton = computed(() => props.variant === "button");
const layoutClass = computed(() =>
  asButton.value ? "flex flex-wrap items-center justify-between gap-2.5" : "space-y-2.5",
);
const createClass = computed(() =>
  asButton.value
    ? "rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg transition hover:bg-accent/90 disabled:opacity-50"
    : "block text-sm font-medium text-accent transition hover:opacity-80 disabled:opacity-60",
);
const createLabel = computed(() => {
  if (creating.value) return "Creating…";
  return asButton.value ? "Create invite link" : "Create invite link →";
});

const httpStatus = (e: unknown) =>
  (e as { statusCode?: number; status?: number })?.statusCode ?? (e as { status?: number })?.status;

async function createInvite() {
  error.value = "";
  planError.value = null;
  creating.value = true;
  try {
    // Fall back to the server's idea of "your workspace" if the switcher hasn't
    // resolved one yet (e.g. the list is still loading).
    const workspaceId = ws.workspaceId.value ?? (await api.getWorkspace()).id;
    const res = await api.createInvite(workspaceId, { expiresInDays: 7, role: role.value });
    inviteUrl.value = res.url;
    inviteExpiry.value = new Date(res.expiresAt).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
    });
  } catch (e) {
    // 402 means "your plan doesn't include this", which is an offer rather than
    // a failure. Anything else really is a failure and reads as one.
    if (httpStatus(e) === 402) planError.value = e;
    else error.value = "Couldn't create an invite link.";
  } finally {
    creating.value = false;
  }
}
</script>

<template>
  <InviteLinkResult
    v-if="inviteUrl"
    :url="inviteUrl"
    :expiry="inviteExpiry"
    @another="createInvite"
  />
  <div v-else>
    <div :class="layoutClass">
      <label class="flex items-center gap-2 text-[13px] text-fg-muted">
        They can
        <select
          v-model="role"
          class="rounded border border-border bg-surface px-1.5 py-1 text-xs text-fg outline-none"
        >
          <option value="member">edit files</option>
          <option value="viewer">view and comment only</option>
        </select>
      </label>
      <button type="button" :disabled="creating" :class="createClass" @click="createInvite">
        {{ createLabel }}
      </button>
    </div>
    <p v-if="error" class="mt-2 text-sm text-danger">{{ error }}</p>
    <!-- Wanting a teammate is the moment someone outgrows the free tier.
         It has to read as an offer with a way through, not a red error. -->
    <PlanLimitNotice
      v-if="planError"
      class="mt-3"
      :error="planError"
      :workspace-id="ws.workspaceId.value ?? undefined"
      :can-manage-billing="ws.usage.value?.billing.canManageBilling ?? true"
    />
  </div>
</template>