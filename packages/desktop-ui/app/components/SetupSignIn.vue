<script setup lang="ts">
// The set-up flow's sign-in, with sign-up and forgot-password beside it. The
// same forms as the app's own sign-in pages, kept on the set-up screen rather
// than navigating to them, so the flow's screen never goes away under it.
//
// Signing in moves nothing on from here: the session cookie it sets is noticed
// by the main process, which asks the server who is signed in and then moves the
// flow to its next step. Email links open in a browser and land on the web app.
import { passwordResetPage, verificationLanding } from "~/utils/signIn";

type Mode = "sign-in" | "sign-up" | "forgot";
const mode = ref<Mode>("sign-in");
// Signed in, and waiting for the flow to notice.
const signedIn = ref(false);

const webAppOrigin = useWebApp().publicOrigin();
const freshLinkCallback = verificationLanding(webAppOrigin, "/workspace");
const resetPage = passwordResetPage(webAppOrigin);
// The link confirms the address in the browser and continues to the web app's
// plan step there, as a sign-up on the web does. The person then signs in here.
const signUp = useEmailSignUp(() => verificationLanding(webAppOrigin, "/plans"));
const { awaitingEmail, email } = signUp;
const resetSent = ref(false);

function show(next: Mode) {
  resetSent.value = false;
  if (next !== "sign-up") awaitingEmail.value = false;
  mode.value = next;
}
</script>

<template>
  <AuthCanopy v-if="signedIn" title="Welcome home" subtitle="Signed in. Setting things up…">
    <div class="flex justify-center py-4" aria-hidden="true">
      <svg
        class="h-6 w-6 animate-spin text-accent"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="2.5"
      >
        <path d="M21 12a9 9 0 1 1-6.2-8.6" stroke-linecap="round" />
      </svg>
    </div>
  </AuthCanopy>

  <AuthCanopy v-else-if="mode === 'sign-in'" title="Welcome home" subtitle="Sign in to Treehouse.">
    <SignInForm :verification-callback-url="freshLinkCallback" @signed-in="signedIn = true" />

    <p class="mt-4 text-center">
      <button
        type="button"
        class="text-[13px] font-medium text-fg-muted hover:text-fg"
        @click="show('forgot')"
      >
        Forgot your password?
      </button>
    </p>

    <template #footer>
      No account yet?
      <button
        type="button"
        class="font-semibold text-accent hover:underline"
        @click="show('sign-up')"
      >
        Plant one
      </button>
    </template>
  </AuthCanopy>

  <AuthCanopy
    v-else-if="mode === 'sign-up' && awaitingEmail"
    title="Check your email"
    :subtitle="`We've sent a link to ${email}.`"
  >
    <SignUpCheckEmail :sign-up="signUp" />

    <template #footer>
      Confirmed it in your browser?
      <button
        type="button"
        class="font-semibold text-accent hover:underline"
        @click="show('sign-in')"
      >
        Sign in
      </button>
    </template>
  </AuthCanopy>

  <AuthCanopy
    v-else-if="mode === 'sign-up'"
    title="Make yourself at home"
    subtitle="Create your Treehouse account."
  >
    <SignUpForm :sign-up="signUp" @signed-in="signedIn = true" />

    <template #footer>
      Already have an account?
      <button
        type="button"
        class="font-semibold text-accent hover:underline"
        @click="show('sign-in')"
      >
        Sign in
      </button>
    </template>
  </AuthCanopy>

  <AuthCanopy
    v-else
    title="Forgot password"
    subtitle="We'll email you a link. Choose a new password in your browser, then sign in here."
  >
    <ForgotPasswordForm v-model:sent="resetSent" :redirect-to="resetPage">
      <!-- The form's own link goes to the sign-in page, which would leave set-up. -->
      <template #back>
        <button
          type="button"
          class="inline-block text-sm text-accent hover:underline"
          @click="show('sign-in')"
        >
          Back to sign in
        </button>
      </template>
    </ForgotPasswordForm>

    <template #footer>
      Remembered it?
      <button
        type="button"
        class="font-semibold text-accent hover:underline"
        @click="show('sign-in')"
      >
        Sign in
      </button>
    </template>
  </AuthCanopy>
</template>