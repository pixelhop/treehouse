<script setup lang="ts">
// Never renders: the window opens the last workspace, which /workspace resolves
// (and which sends a signed-out person to sign in).
definePageMeta({ middleware: () => navigateTo("/workspace", { replace: true }) });
</script>

<template>
  <div />
</template>