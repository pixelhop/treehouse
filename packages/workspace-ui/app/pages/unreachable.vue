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
// when the browser reports it is back online, when the window regains focus,
// and quietly every so often: a server that comes back while the connection
// never dropped fires neither event, and the screen promises to carry on.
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

/** How often the screen asks by itself. */
const ASK_EVERY_MS = 10_000;
/** How long one question may take. Without a limit, one that never gets an
 * answer would be the last: the others wait for it. */
const ANSWER_WITHIN_MS = 15_000;

/** The screen is gone; a late answer must not navigate again. */
let left = false;
/** The question under way. Everything that asks shares it, so the answer is
 * acted on once. */
let asking: Promise<boolean> | null = null;

/** Ask for the session, and carry on when the server answered. Whether it did. */
function ask(): Promise<boolean> {
  asking ??= carryOnIfAnswered().finally(() => {
    asking = null;
  });
  return asking;
}

async function carryOnIfAnswered(): Promise<boolean> {
  const answer = await askSession(() => authClient.getSession(), ANSWER_WITHIN_MS);
  if (answer === "unreachable") return false;
  if (!left) await carryOn(answer);
  return true;
}

/** Asked for by the person, or by an event that says the server may be back.
 * The timer asks without this, or the button would keep flickering. */
async function tryAgain() {
  if (checking.value) return;
  checking.value = true;
  try {
    if (!(await ask())) stillUnreachable.value = true;
  } finally {
    checking.value = false;
  }
}

/** The server answered: on to where the person was going, or to sign-in. */
async function carryOn(answer: "signed-in" | "signed-out") {
  if (answer === "signed-out") {
    await webApp.goToPage("/sign-in", { redirect: destination.value }, { replace: true });
    return;
  }
  // The session store every `useSession()` reads failed its own first
  // load while the server was away, and nothing else asks it again: without
  // this the workspace comes back with no name in the account menu.
  await authClient.$store.atoms.session?.get().refetch();
  if (!left) await navigateTo(destination.value, { replace: true });
}

const onBack = () => void tryAgain();
let timer: ReturnType<typeof setInterval> | undefined;
onMounted(() => {
  window.addEventListener("online", onBack);
  window.addEventListener("focus", onBack);
  timer = setInterval(() => void ask(), ASK_EVERY_MS);
});
onBeforeUnmount(() => {
  left = true;
  window.removeEventListener("online", onBack);
  window.removeEventListener("focus", onBack);
  clearInterval(timer);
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