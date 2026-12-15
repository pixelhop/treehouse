// Whether this app and the server it is connected to work together (shared/
// compat.ts has the rule, utils/compat.ts the decisions).
//
// The question goes to `/api/health` on this page's own origin, so the main
// process forwards it to whichever server the app is connected to, like every
// other API call. `verdict` is null until the server has answered, and a
// request that fails leaves it as it was. Once the server has answered, this
// app load does not ask again by itself. Until then each navigation asks,
// one question at a time: an app opened with no connection must still find out
// when the server comes back.
import type { CompatVerdict } from "shared/compat";
import {
  askServerCompat,
  compatRedirect,
  FIRST_ANSWER_WAIT_MS,
  type RouteFacts,
  verdictAfter,
} from "~/utils/compat";

const verdict = ref<CompatVerdict | null>(null);
/** The question now out, so that only one is at a time. */
let asking: Promise<CompatVerdict | null> | null = null;
let askedBefore = false;
/**
 * The route a navigation still in flight is heading to, or null when none is.
 * A late answer can land while a navigation is waiting on another middleware,
 * and the router's current route is then still the page being left: sending
 * the window from there would drop where the person was going. It is cleared
 * when that navigation ends, whichever way: one the person called off (an
 * editor's "discard changes?" answered no) must not be where they are sent.
 */
let heading: RouteFacts | null = null;
let watchingNavigations = false;

/**
 * Forget where a navigation was heading once it has ended. Compared as the
 * same route object, which the router hands to the middleware and to its end
 * hooks alike: by path, an older navigation ending would also clear a newer one
 * still in flight to the same place.
 */
function forgetHeading(ended: RouteFacts) {
  if (heading === ended) heading = null;
}

/** Whether a question is answered, or given up on, within a time. */
function answeredWithin(answer: Promise<unknown>, ms: number): Promise<boolean> {
  const late = new Promise<false>((done) => setTimeout(() => done(false), ms));
  return Promise.race([answer.then(() => true), late]);
}

export function useServerCompat() {
  const apiBase = useRuntimeConfig().public.apiUrl as string;
  const router = useRouter();
  if (!watchingNavigations) {
    watchingNavigations = true;
    // `afterEach` runs for a navigation that finished and for one that was
    // called off or replaced; `onError` for one a guard threw in.
    router.afterEach((to) => forgetHeading(to));
    router.onError((_error, to) => forgetHeading(to));
  }

  function ask(): Promise<CompatVerdict | null> {
    asking ??= askServerCompat(fetch, apiBase)
      .then((answer) => (verdict.value = verdictAfter(verdict.value, answer)))
      .finally(() => (asking = null));
    return asking;
  }

  /** Send the window where a verdict says it belongs, from wherever it is or
   * is heading. */
  function follow(answer: CompatVerdict | null) {
    const target = compatRedirect(answer, heading ?? router.currentRoute.value);
    if (target) void router.replace(target);
  }

  /**
   * Ask on a navigation's behalf. The first question of an app load is waited
   * on for at most FIRST_ANSWER_WAIT_MS; no later one holds a navigation up. An
   * answer that comes after the navigation has gone on moves the window then.
   */
  async function askOnTheWay() {
    const answer = ask();
    const wait = askedBefore ? 0 : FIRST_ANSWER_WAIT_MS;
    askedBefore = true;
    if (!(await answeredWithin(answer, wait))) void answer.then(follow);
  }

  /**
   * For the route middleware, with the route being navigated to. While the
   * server has not answered, a navigation asks it, unless a question is already
   * out.
   */
  async function beforeRoute(to: RouteFacts): Promise<CompatVerdict | null> {
    heading = to;
    if (verdict.value === null && !asking) await askOnTheWay();
    return verdict.value;
  }

  /** "Try again" on the notice: ask once more and go where the answer says. */
  async function askAgain() {
    follow(await ask());
  }

  return { verdict: readonly(verdict), beforeRoute, askAgain };
}