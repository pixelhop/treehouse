<script setup lang="ts">
// Asking for a password-reset email from the desktop app. The link in it opens
// in a browser and the new password is set on the web app's reset page; the
// person then signs in here with it.
import { passwordResetPage } from "~/utils/signIn";

// The onboarding layout's bare frame: this app has no marketing layout, and the
// workspace layout would show a workspace to someone who is signed out.
definePageMeta({ layout: "onboarding" });

const resetPage = passwordResetPage(useWebApp().publicOrigin());
const sent = ref(false);
</script>

<template>
  <div class="flex-1 overflow-auto px-6 py-12 sm:py-20">
    <section class="mx-auto max-w-md space-y-6">
      <div>
        <h2 class="font-display text-2xl font-semibold text-fg">Forgot password</h2>
        <p class="mt-1 text-sm text-fg-muted">
          Enter your email and we'll send you a link to reset your password. Choose a new one in
          your browser, then sign in here.
        </p>
      </div>

      <ForgotPasswordForm v-model:sent="sent" :redirect-to="resetPage" />

      <p v-if="!sent" class="text-sm text-fg-muted">
        Remembered it?
        <NuxtLink to="/sign-in" class="text-accent hover:underline">Sign in</NuxtLink>
      </p>
    </section>
  </div>
</template>