<script setup lang="ts">
import IconInvite from "~icons/solar/users-group-rounded-linear";

// The dashboard's "Invite someone" card. Viewers can't invite, so the dashboard
// doesn't show it to them. The Members panel offers the same link.
const ws = useWorkspaceData();

// The invite is for ONE workspace — the one the switcher currently has open —
// so the card names it rather than talking vaguely about "your team".
const currentWorkspaceName = computed(() => ws.workspace.value?.name ?? "");
</script>

<template>
  <div class="rounded-2xl border border-border bg-surface p-5">
    <span
      class="grid h-9 w-9 place-items-center rounded-lg bg-accent/10 text-accent"
      aria-hidden="true"
    >
      <IconInvite class="h-4 w-4" />
    </span>
    <h3 class="mt-3.5 text-[15px] font-semibold text-fg">
      Invite someone
      <span v-if="currentWorkspaceName" class="font-normal text-fg-muted"
        >to {{ currentWorkspaceName }}</span
      >
    </h3>
    <p class="mt-1.5 text-sm leading-relaxed text-fg-muted">
      Anyone who opens your link and signs in becomes a member of this workspace. Your other
      workspaces stay private.
    </p>
    <!-- On a paid plan an invite costs money. Saying so here, next to the
         button, beats letting them find out on the next invoice. -->
    <SeatCostNote class="mt-1.5 leading-relaxed" :billing="ws.usage.value?.billing" />

    <InviteLinkForm class="mt-3" />
  </div>
</template>