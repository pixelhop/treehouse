<script setup lang="ts">
// What sign-up shows once the account exists but its email address still has
// to be confirmed: send the link again, or go back and use another address.
// Shared by the web app's sign-up page and the desktop app's; the page frames it
// and adds the link to sign in.
import type { EmailSignUp } from "#workspace-ui/composables/useEmailSignUp";

const props = defineProps<{ signUp: EmailSignUp }>();
const { errorMessage, resent, resend, startOver } = props.signUp;
</script>

<template>
  <p class="text-center text-[15px] text-fg">
    Click it to confirm your address and finish setting up your treehouse.
  </p>

  <p v-if="errorMessage" class="mt-4 text-center text-[14px] text-danger">{{ errorMessage }}</p>

  <div class="mt-6 flex flex-col items-center gap-3 text-[14px]">
    <button
      type="button"
      class="font-semibold text-accent hover:underline"
      :disabled="resent"
      @click="resend"
    >
      {{ resent ? "Sent. Check your inbox." : "Send it again" }}
    </button>
    <button type="button" class="font-medium text-fg-muted hover:text-fg" @click="startOver">
      Use a different email
    </button>
  </div>
</template>