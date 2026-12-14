<script setup lang="ts">
const route = useRoute();
const {
  public: { apiUrl },
} = useRuntimeConfig();

// Chromeless. The `default` layout puts "Sign in / Sign up" nav in the corner of
// the sign-in page, which is a link to where you already are; the canopy is the
// whole frame here. No theme watch either — a signed-out visitor has no active
// workspace, so the `:root` brand palette is the only correct answer.
definePageMeta({ layout: false });

// Signing back in lands in the workspace you last had open, matching what
// opening the app does. /workspace falls back to the dashboard for accounts
// that don't have a workspace yet.
const redirectTo = computed(() => (route.query.redirect as string) || "/workspace");

// Mid-OAuth (an agent connecting), the API answers sign-in with the consent
// page and the auth client follows it — so don't also navigate. See oauthFlow.ts.
const oauthFlow = computed(() => isOAuthFlow(route.query));

// A fresh verification link lands where this sign-in was going.
const freshLinkCallback = computed(() =>
  verificationCallbackURL(route.query, apiUrl, window.location.origin, redirectTo.value),
);

async function onSignedIn() {
  if (!oauthFlow.value) await navigateTo(redirectTo.value);
}
</script>

<template>
  <AuthCanopy
    title="Welcome home"
    :subtitle="oauthFlow ? 'Sign in to connect your agent to Treehouse.' : 'Sign in to Treehouse.'"
  >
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
        :to="{ path: '/sign-up', query: oauthFlowQuery(route.query) }"
        class="font-semibold text-accent no-underline hover:underline"
      >
        Plant one
      </NuxtLink>
    </template>
  </AuthCanopy>
</template>