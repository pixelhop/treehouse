<script setup lang="ts">
// The desktop app's own sign-in page, for someone already past setting the app
// up: a session that ended, signing out from the sidebar, switching account.
// Setting the app up signs in on the set-up screen (`/setup`), which the main
// process shows itself.
//
// The window holds the session, so `redirect` is only followed to a path in
// this app (`signInDestination`). Email links open in a browser, so the
// verification link lands on the web app.
import { signInDestination, verificationLanding } from "~/utils/signIn";

// Chromeless, like the web app's sign-in: the canopy is the whole frame.
definePageMeta({ layout: false });

const route = useRoute();
// The web app, where email links open.
const webAppOrigin = useWebApp().publicOrigin();

const destination = computed(() => signInDestination(route.query.redirect));
const freshLinkCallback = computed(() => verificationLanding(webAppOrigin, destination.value));

function onSignedIn() {
  return navigateTo(destination.value, { replace: true });
}
</script>

<template>
  <AuthCanopy title="Welcome home" subtitle="Sign in to Treehouse.">
    <SignInForm :verification-callback-url="freshLinkCallback" @signed-in="onSignedIn" />

    <p class="mt-4 text-center">
      <NuxtLink
        to="/forgot-password"
        class="text-[13px] font-medium text-fg-muted no-underline hover:text-fg"
      >
        Forgot your password?
      </NuxtLink>
    </p>

    <template #footer>
      No account yet?
      <NuxtLink
        :to="{ path: '/sign-up', query: route.query.redirect ? { redirect: destination } : {} }"
        class="font-semibold text-accent no-underline hover:underline"
      >
        Plant one
      </NuxtLink>
    </template>
  </AuthCanopy>
</template>