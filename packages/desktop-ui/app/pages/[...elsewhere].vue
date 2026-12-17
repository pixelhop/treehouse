<script setup lang="ts">
// Never renders. Any route this app does not have is a web app page (`/connect`,
// `/link`, `/plans`, an invite, a share), so it is opened there, in the same
// window, path and query intact. The layer links to those pages through
// useWebApp, which goes to the web app directly; this catches anything that
// reaches the router anyway, rather than showing a 404 for a page that exists.
//
// `webAppPage` marks this route as a stand-in rather than a page: useWebApp
// treats a path that only this route matches as one on the web app.
definePageMeta({
  webAppPage: true,
  middleware: (to) => {
    const origin = usePlatform().webAppOrigin;
    if (!origin) return;
    return navigateTo(`${origin}${to.fullPath}`, { external: true, replace: true });
  },
});
</script>

<template>
  <div />
</template>