<script setup lang="ts">
// The desktop app's own sign-up page, reached from its sign-in page.
//
// A new account that is signed in straight away goes to the workspace in this
// app. The web app's plan step is a web page, and buying a plan happens in the
// browser anyway, so the sign-up stays in the app. When the deployment asks for
// a confirmed email, the link opens in a browser and confirms the address there;
// the person then signs in here.
import { signInDestination, verificationLanding } from "~/utils/signIn";

definePageMeta({ layout: false });

const route = useRoute();
const webAppOrigin = useWebApp().publicOrigin();
const destination = computed(() => signInDestination(route.query.redirect));
const signInLink = computed(() => ({
  path: "/sign-in",
  query: route.query.redirect ? { redirect: destination.value } : {},
}));

// The link confirms the address in the browser and continues to the web app's
// plan step there, as a sign-up on the web does.
const signUp = useEmailSignUp(() => verificationLanding(webAppOrigin, "/plans"));
const { awaitingEmail, email } = signUp;

function onSignedIn() {
  return navigateTo(destination.value, { replace: true });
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
      Confirmed it in your browser?
      <NuxtLink :to="signInLink" class="font-semibold text-accent no-underline hover:underline">
        Sign in
      </NuxtLink>
    </template>
  </AuthCanopy>

  <AuthCanopy v-else title="Make yourself at home" subtitle="Create your Treehouse account.">
    <SignUpForm :sign-up="signUp" @signed-in="onSignedIn" />

    <template #footer>
      Already have an account?
      <NuxtLink :to="signInLink" class="font-semibold text-accent no-underline hover:underline">
        Sign in
      </NuxtLink>
    </template>
  </AuthCanopy>
</template>