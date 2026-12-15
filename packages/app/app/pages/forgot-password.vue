<script setup lang="ts">
// The reset link lands on this app's /reset-password page, which reads `?token=`.
const resetPage = `${window.location.origin}/reset-password`;
const sent = ref(false);
</script>

<template>
  <section class="mx-auto max-w-md space-y-6">
    <div>
      <h2 class="font-display text-2xl font-semibold text-fg">Forgot password</h2>
      <p class="mt-1 text-sm text-fg-muted">
        Enter your email and we'll send you a link to reset your password.
      </p>
    </div>

    <ForgotPasswordForm v-model:sent="sent" :redirect-to="resetPage" />

    <p v-if="!sent" class="text-sm text-fg-muted">
      Remembered it?
      <NuxtLink to="/sign-in" class="text-accent hover:underline">Sign in</NuxtLink>
    </p>
  </section>
</template>