<script setup lang="ts">
// The email-and-password sign-in form, shared by the web app's sign-in page and
// the desktop app's. The page around it decides everything that differs: the
// title, the links under it, and where a successful sign-in goes.
//
// It never navigates. It emits `signed-in`, and the page decides what follows,
// because the answer differs: the web page goes to `redirect`, mid-OAuth it
// stays put while the auth client follows the API to the consent page, and the
// desktop app goes to a page of its own. Nor does it pass a `callbackURL` to the
// sign-in call: better-auth answers a sign-in that carries one with a redirect,
// which the desktop app's API forwarder refuses.
const props = defineProps<{
  /**
   * Where the link in a fresh verification email lands once it has confirmed
   * the address. It is opened in a browser, so it is always an address on the
   * web app, which the API also checks against its trusted origins.
   */
  verificationCallbackUrl: string;
}>();
const emit = defineEmits<{ "signed-in": [] }>();

const authClient = useAuthClient();

const email = ref("");
const password = ref("");
const loading = ref(false);
const errorMessage = ref("");
// The account exists and the password was right, but the email address has not
// been confirmed yet. A fresh link has just been sent.
const unverified = ref(false);

// Only reachable with the right password, so this tells nobody anything they
// didn't know. The link lands where this sign-in was going.
async function askForFreshLink() {
  await authClient.sendVerificationEmail({
    email: email.value,
    callbackURL: props.verificationCallbackUrl,
  });
  unverified.value = true;
}

async function onSignInError(error: { code?: string; message?: string }) {
  if (error.code === "EMAIL_NOT_VERIFIED") return askForFreshLink();
  errorMessage.value = error.message ?? "Unable to sign in.";
}

async function signInEmail() {
  loading.value = true;
  errorMessage.value = "";
  unverified.value = false;
  const { error } = await authClient.signIn.email({
    email: email.value,
    password: password.value,
  });
  if (error) await onSignInError(error);
  loading.value = false;
  if (!error) emit("signed-in");
}
</script>

<template>
  <form class="space-y-3.5 short:space-y-2.5" @submit.prevent="signInEmail">
    <input
      v-model="email"
      type="email"
      required
      autocomplete="email"
      placeholder="you@company.com"
      aria-label="Email"
      class="w-full rounded-xl border border-border bg-surface px-4 py-3 text-[15px] text-fg outline-none transition placeholder:text-fg-subtle focus:border-accent focus:ring-4 focus:ring-accent/12"
    />
    <input
      v-model="password"
      type="password"
      required
      autocomplete="current-password"
      placeholder="Password"
      aria-label="Password"
      class="w-full rounded-xl border border-border bg-surface px-4 py-3 text-[15px] text-fg outline-none transition placeholder:text-fg-subtle focus:border-accent focus:ring-4 focus:ring-accent/12"
    />

    <p v-if="unverified" class="text-[14px] text-fg">
      Confirm your email first. We've sent a new link to
      <span class="font-medium">{{ email }}</span
      >.
    </p>
    <p v-if="errorMessage" class="text-[14px] text-danger">{{ errorMessage }}</p>

    <button
      type="submit"
      :disabled="loading"
      class="w-full rounded-full bg-accent px-4 py-3.5 text-[15px] font-semibold text-accent-fg shadow-[0_1px_2px_rgba(35,95,68,0.4),0_10px_24px_-8px_rgba(35,95,68,0.55)] transition hover:bg-[#235F44] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
    >
      {{ loading ? "Climbing in…" : "Climb in" }}
    </button>
  </form>
</template>