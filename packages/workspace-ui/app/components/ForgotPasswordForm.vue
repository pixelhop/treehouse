<script setup lang="ts">
// Asking for a password-reset email, shared by the web app's forgot-password page
// and the desktop app's. The page frames it and says what `sent` changes around
// it; the reset itself happens on the web app, from the link in the email.
const props = defineProps<{
  /**
   * The page the link in the email ends on, which reads `?token=`. Always the
   * web app's reset page: the link opens in a browser, and the API only accepts
   * its trusted origins.
   */
  redirectTo: string;
}>();
/** Whether the request went through, so the page can hide what only the form needs. */
const sent = defineModel<boolean>("sent", { default: false });

const authClient = useAuthClient();

const email = ref("");
const loading = ref(false);
const errorMessage = ref("");

async function requestReset() {
  loading.value = true;
  errorMessage.value = "";
  // redirectTo is where better-auth sends the user after it validates the token
  // in the email link.
  const { error } = await authClient.requestPasswordReset({
    email: email.value,
    redirectTo: props.redirectTo,
  });
  loading.value = false;
  if (error) {
    errorMessage.value = error.message ?? "Unable to send reset email.";
    return;
  }
  // The API responds the same way whether or not the email exists, so we always
  // show the neutral confirmation (no account enumeration).
  sent.value = true;
}
</script>

<template>
  <div v-if="sent" class="space-y-3 rounded-xl border border-border bg-surface p-6 shadow-sm">
    <p class="text-sm text-fg">
      If an account exists for <span class="font-medium">{{ email }}</span
      >, a password reset link is on its way. Check your inbox.
    </p>
    <!-- The way back to signing in. A page links to its sign-in page; a screen
         that shows this form in place (the desktop app's set-up) puts its own
         control here, so the way back does not leave that screen. -->
    <slot name="back">
      <NuxtLink to="/sign-in" class="inline-block text-sm text-accent hover:underline">
        Back to sign in
      </NuxtLink>
    </slot>
  </div>

  <form
    v-else
    class="space-y-4 rounded-xl border border-border bg-surface p-6 shadow-sm"
    @submit.prevent="requestReset"
  >
    <label class="block space-y-1">
      <span class="text-sm text-fg">Email</span>
      <input
        v-model="email"
        type="email"
        required
        autocomplete="email"
        class="w-full rounded-md border border-border bg-surface px-3 py-2 text-sm text-fg outline-none focus:border-accent"
      />
    </label>

    <p v-if="errorMessage" class="text-sm text-danger">{{ errorMessage }}</p>

    <button
      type="submit"
      :disabled="loading"
      class="w-full rounded-md bg-accent px-4 py-2 text-sm font-medium text-accent-fg transition hover:bg-accent/90 disabled:opacity-60"
    >
      {{ loading ? "Sending…" : "Send reset link" }}
    </button>
  </form>
</template>