<script setup lang="ts">
const route = useRoute();
const {
  public: { apiUrl },
} = useRuntimeConfig();

// Mid-OAuth (an agent connecting), the API answers sign-up with the consent
// page and the auth client follows it — so skip the plan step. See oauthFlow.ts.
const oauthFlow = computed(() => isOAuthFlow(route.query));

// Chromeless for the same reason as sign-in — see the note there.
definePageMeta({ layout: false });

// Where the link in the verification email goes: the plan step, or mid-OAuth
// the authorization itself, so the link carries on to the consent page.
const verifiedURL = computed(() =>
  verificationCallbackURL(route.query, apiUrl, window.location.origin, "/plans"),
);

const signUp = useEmailSignUp(() => verifiedURL.value);
const { awaitingEmail, email } = signUp;

// Straight to the plan step, not the dashboard. The minute after signing up is
// the one moment someone is actively deciding what this is worth to them, and
// it used to pass in silence. `/plans` sends itself on to the dashboard when
// the deployment has nothing to sell.
function onSignedIn() {
  if (!oauthFlow.value) return navigateTo("/plans");
}
</script>

<template>
  <AuthCanopy
    v-if="awaitingEmail"
    title="Check your email"
    :subtitle="`We've sent a link to ${email}.`"
  >
    <SignUpCheckEmail :sign-up="signUp" />

    <template #footer>
      Confirmed it somewhere else?
      <NuxtLink
        :to="{ path: '/sign-in', query: oauthFlowQuery(route.query) }"
        class="font-semibold text-accent no-underline hover:underline"
      >
        Sign in
      </NuxtLink>
    </template>
  </AuthCanopy>

  <AuthCanopy v-else title="Make yourself at home" subtitle="Create your Treehouse account.">
    <SignUpForm :sign-up="signUp" @signed-in="onSignedIn" />

    <template #footer>
      Already have an account?
      <NuxtLink
        :to="{ path: '/sign-in', query: oauthFlowQuery(route.query) }"
        class="font-semibold text-accent no-underline hover:underline"
      >
        Sign in
      </NuxtLink>
    </template>
  </AuthCanopy>
</template>