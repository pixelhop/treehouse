<script setup lang="ts">
import IconLock from "~icons/solar/lock-keyhole-minimalistic-linear";
import IconSearch from "~icons/solar/magnifer-linear";
import IconCloud from "~icons/solar/cloud-cross-linear";
import type { WorkspaceLoadFailure } from "#workspace-ui/utils/apiError";

// What the workspace page shows instead of itself when the workspace can't be
// opened. It replaces a raw `[GET] "https://…": 403` banner sitting above a
// "this file isn't in this workspace" line — which blamed the file for what was
// really a membership problem, and showed the person a URL instead of a way out.
//
// Each case says what happened in the reader's terms and offers the one thing
// they can do about it: go to a workspace they do have, or try again.
const props = defineProps<{
  failure: WorkspaceLoadFailure;
  /** The workspace being opened, so a way out never leads back to it. */
  workspaceId?: string;
  /** The workspaces this person belongs to: the places they can go instead. */
  workspaces: Array<{ id: string; name: string }>;
  retrying?: boolean;
}>();
const emit = defineEmits<{ retry: [] }>();

const authClient = useAuthClient();
const session = authClient.useSession();
const tabs = useWorkspaceTabs();
const route = useRoute();

const email = computed(() => session.value.data?.user?.email ?? null);
// Somewhere they CAN go. The dashboard is the fallback for someone with no
// workspace of their own yet (an invitee whose only membership was revoked).
const elsewhere = computed(() => props.workspaces.find((w) => w.id !== props.workspaceId));

const copy = computed(() => {
  switch (props.failure) {
    case "no-access":
      return {
        icon: IconLock,
        title: "You don’t have access to this workspace",
        body: "If someone shared this link with you, ask them to invite you to the workspace.",
      };
    case "not-found":
      return {
        icon: IconSearch,
        title: "This workspace doesn’t exist",
        body: "It may have been deleted, or the link may be incomplete.",
      };
    default:
      return {
        icon: IconCloud,
        title: "Couldn’t load this workspace",
        body: "Treehouse didn’t respond. Check your connection, then try again.",
      };
  }
});

const webApp = useWebApp();

async function switchAccount() {
  await authClient.signOut();
  // Same rule as the sidebar's sign-out: open tabs can name private files.
  tabs.forget();
  // Back to this link once signed in as the right person.
  await webApp.goToPage("/sign-in", { redirect: route.fullPath });
}
</script>

<template>
  <div class="grid min-h-full place-items-center px-6 py-16">
    <div class="reveal flex w-full max-w-sm flex-col items-center text-center">
      <span class="grid h-14 w-14 place-items-center rounded-2xl bg-surface-2 text-fg-muted">
        <component :is="copy.icon" class="h-6 w-6" />
      </span>
      <h1 class="mt-6 font-display text-xl font-semibold tracking-tight text-balance text-fg">
        {{ copy.title }}
      </h1>
      <p class="mt-2 text-[15px] leading-relaxed text-pretty text-fg-muted">
        {{ copy.body }}
      </p>
      <p v-if="failure === 'no-access' && email" class="mt-3 text-sm text-fg-subtle">
        Signed in as <span class="ph-mask font-medium text-fg-muted">{{ email }}</span>
      </p>

      <div class="mt-8 flex w-full flex-col items-center gap-3">
        <button
          v-if="failure === 'unavailable'"
          type="button"
          :disabled="retrying"
          class="inline-flex h-10 items-center justify-center rounded-lg bg-accent px-5 text-sm font-medium text-accent-fg transition hover:opacity-90 disabled:opacity-60"
          @click="emit('retry')"
        >
          {{ retrying ? "Trying…" : "Try again" }}
        </button>
        <NuxtLink
          v-else
          :to="elsewhere ? `/w/${elsewhere.id}` : '/dashboard'"
          class="inline-flex h-10 max-w-full items-center justify-center rounded-lg bg-accent px-5 text-sm font-medium text-accent-fg no-underline transition hover:opacity-90"
        >
          <span class="truncate">
            {{ elsewhere ? `Open ${elsewhere.name}` : "Go to dashboard" }}
          </span>
        </NuxtLink>
        <button
          v-if="failure === 'no-access'"
          type="button"
          class="text-sm font-medium text-fg-muted transition hover:text-fg"
          @click="switchAccount"
        >
          Use a different account
        </button>
      </div>
    </div>
  </div>
</template>