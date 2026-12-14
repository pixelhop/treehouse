// Whether this app and the server it is connected to work together, asked once
// per app load (shared/compat.ts has the rule, utils/compat.ts the decisions).
//
// The question goes to `/api/health` on this page's own origin, so the main
// process forwards it to whichever server the app is connected to, like every
// other API call. `verdict` is null until the server has answered, and a
// request that fails leaves it as it was.
import type { CompatVerdict } from "shared/compat";
import {
  askServerCompat,
  compatRedirect,
  FIRST_ANSWER_WAIT_MS,
  type RouteFacts,
  verdictAfter,
} from "~/utils/compat";

const verdict = ref<CompatVerdict | null>(null);
let firstAnswer: Promise<CompatVerdict | null> | null = null;
/**
 * The route the latest navigation was heading to, finished or not. A late
 * answer can land while a navigation is still waiting on another middleware,
 * and the router's current route is then still the page being left: sending
 * the window from there would drop where the person was going.
 */
let heading: RouteFacts | null = null;

export function useServerCompat() {
  const apiBase = useRuntimeConfig().public.apiUrl as string;
  const router = useRouter();

  function ask(): Promise<CompatVerdict | null> {
    return askServerCompat(fetch, apiBase).then(
      (answer) => (verdict.value = verdictAfter(verdict.value, answer)),
    );
  }

  /** Send the window where a verdict says it belongs, from wherever it is or
   * is heading. */
  function follow(answer: CompatVerdict | null) {
    const target = compatRedirect(answer, heading ?? router.currentRoute.value);
    if (target) void router.replace(target);
  }

  /**
   * For the route middleware, with the route being navigated to. The first call
   * of an app load asks the server and waits for the answer for at most
   * FIRST_ANSWER_WAIT_MS. If the answer comes later, it moves the window then.
   * Every later call returns at once.
   */
  async function beforeRoute(to: RouteFacts): Promise<CompatVerdict | null> {
    heading = to;
    if (!firstAnswer) {
      firstAnswer = ask();
      const wait = new Promise<false>((done) =>
        setTimeout(() => done(false), FIRST_ANSWER_WAIT_MS),
      );
      const answered = await Promise.race([firstAnswer.then(() => true), wait]);
      if (!answered) void firstAnswer.then(follow);
    }
    return verdict.value;
  }

  /** "Try again" on the notice: ask once more and go where the answer says. */
  async function askAgain() {
    follow(await ask());
  }

  return { verdict: readonly(verdict), beforeRoute, askAgain };
}