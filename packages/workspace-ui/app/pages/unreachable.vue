<script setup lang="ts">
import mascotFilesUrl from "design/assets/raster/mascot-files.webp";
import { askSession, unreachableDestination } from "#workspace-ui/utils/serverReach";

// Shown instead of sign-in when the server could not be asked whether anyone
// is signed in (middleware/auth.ts). Sending a signed-in person to sign in for
// that left them on a sign-in page they did not need once the server was back.
//
// "Try again" asks for the session again. Signed in: on to where the person
// was going (`to`, a path in this app). Signed out: to sign-in, carrying that
// destination. Still no answer: the screen stays and says so. It also asks
// when the browser reports it is back online and when the window regains focus.
//
// A page of the layer, because both apps need it, in the chromeless
// `onboarding` frame both use for a page with no workspace around it, like the
// desktop app's update notice: the workspace chrome would make the very
// requests that are failing.
definePageMeta({ layout: false });

const route = useRoute();
const authClient = useAuthClient();
const webApp = useWebApp();

const destination = computed(() => unreachableDestination(route.query.to));

function hostOf(address: string): string {
  try {
    return new URL(address).host || address;
  } catch {
    return address;
  }
}
const host = hostOf(webApp.serverAddress);

const checking = ref(false);
const stillUnreachable = ref(false);

async function tryAgain() {
  if (checking.value) return;
  checking.value = true;
  try {
    const answer = await askSession(() => authClient.getSession());
    if (answer === "signed-in") {
      // The session store every `useSession()` reads failed its own first
      // load while the server was away, and nothing else asks it again: without
      // this the workspace comes back with no name in the account menu.
      await authClient.$store.atoms.session?.get().refetch();
      await navigateTo(destination.value, { replace: true });
    } else if (answer === "signed-out") {
      await webApp.goToPage("/sign-in", { redirect: destination.value }, { replace: true });
    } else {
      stillUnreachable.value = true;
    }
  } finally {
    checking.value = false;
  }
}

const onBack = () => void tryAgain();
onMounted(() => {
  window.addEventListener("online", onBack);
  window.addEventListener("focus", onBack);
});
onBeforeUnmount(() => {
  window.removeEventListener("online", onBack);
  window.removeEventListener("focus", onBack);
});
</script>

<template>
  <NuxtLayout name="onboarding">
    <div class="flex-1 overflow-auto">
      <OnboardingStep title="Can’t reach Treehouse" :illustration="mascotFilesUrl">
        <template #body>
          <p>The server at {{ host }} isn’t answering.</p>
          <p class="mt-2">
            Check your internet connection. Once the server answers, you’ll carry on where you were.
          </p>
          <p v-if="stillUnreachable && !checking" class="mt-2 text-fg" role="status">
            Still no answer. Try again in a moment.
          </p>
        </template>
        <button
          type="button"
          class="inline-flex items-center justify-center gap-2 rounded-xl bg-accent px-5 py-3 text-sm font-semibold text-accent-fg transition hover:bg-accent/90 disabled:cursor-not-allowed disabled:opacity-50"
          :disabled="checking"
          @click="tryAgain"
        >
          {{ checking ? "Checking…" : "Try again" }}
        </button>
      </OnboardingStep>
    </div>
  </NuxtLayout>
</template>