<script setup lang="ts">
// The Members panel's way to add people: adding someone belongs next to the
// list of who's already in. Viewers can't invite, so they aren't offered it.
const ws = useWorkspaceData();
</script>

<template>
  <div v-if="!ws.viewOnly.value" class="rounded-lg border border-border bg-surface-2/60 p-3.5">
    <p class="mb-2.5 text-sm font-medium text-fg">Invite people</p>
    <InviteLinkForm variant="button" />
  </div>
</template>