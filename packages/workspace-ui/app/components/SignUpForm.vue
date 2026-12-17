<script setup lang="ts">
// The sign-up form, shared by the web app's sign-up page and the desktop app's.
// The page holds the state (`useEmailSignUp`) and hands it in, so the form keeps
// what was typed when the page swaps to "check your email" and back.
//
// It never navigates. It emits `signed-in` when the new account is signed in
// straight away, and the page decides where that goes.
import type { EmailSignUp } from "#workspace-ui/composables/useEmailSignUp";

const props = defineProps<{ signUp: EmailSignUp }>();
const emit = defineEmits<{ "signed-in": [] }>();

// Top-level refs, so the template unwraps them and `v-model` writes the shared
// state rather than a prop.
const { name, email, password, heardChoice, heardOther, marketingOptIn, loading, errorMessage } =
  props.signUp;

async function submit() {
  if (await props.signUp.submit()) emit("signed-in");
}
</script>

<template>
  <form class="space-y-3.5 short:space-y-2.5" @submit.prevent="submit">
    <input
      v-model="name"
      type="text"
      required
      autocomplete="name"
      placeholder="Your name"
      aria-label="Name"
      class="w-full rounded-xl border border-border bg-surface px-4 py-3 text-[15px] text-fg outline-none transition placeholder:text-fg-subtle focus:border-accent focus:ring-4 focus:ring-accent/12"
    />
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
      minlength="8"
      autocomplete="new-password"
      placeholder="Password (8+ characters)"
      aria-label="Password"
      class="w-full rounded-xl border border-border bg-surface px-4 py-3 text-[15px] text-fg outline-none transition placeholder:text-fg-subtle focus:border-accent focus:ring-4 focus:ring-accent/12"
    />
    <HeardAboutField v-model:choice="heardChoice" v-model:other="heardOther" />
    <label
      class="flex cursor-pointer items-start gap-3 px-1 pt-1 text-left text-[14px] text-fg-muted"
    >
      <input
        v-model="marketingOptIn"
        type="checkbox"
        class="mt-0.5 h-4 w-4 shrink-0 cursor-pointer rounded border-border accent-accent"
      />
      <span>Send me occasional product news and tips. You can unsubscribe at any time.</span>
    </label>

    <p v-if="errorMessage" class="text-[14px] text-danger">{{ errorMessage }}</p>

    <button
      type="submit"
      :disabled="loading"
      class="w-full rounded-full bg-accent px-4 py-3.5 text-[15px] font-semibold text-accent-fg shadow-[0_1px_2px_rgba(35,95,68,0.4),0_10px_24px_-8px_rgba(35,95,68,0.55)] transition hover:bg-[#235F44] active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-60"
    >
      {{ loading ? "Planting…" : "Plant your treehouse" }}
    </button>
  </form>
</template>