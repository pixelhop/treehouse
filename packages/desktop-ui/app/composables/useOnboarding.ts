// The set-up flow as the main process publishes it, for the set-up screen.
//
// Main owns the flow. This page only renders the view it is sent and passes on
// the two requests the flow can be waiting for. Views arrive in order of `seq`;
// one older than what is showing (a reply to `getState` that crossed a push) is
// dropped.
import type { OnboardingBridge, OnboardingView } from "shared/desktopOnboarding";
import type { TreehouseBridge } from "~/platform/bundled";

function onboardingBridge(): OnboardingBridge | null {
  return (window as Window & { treehouse?: TreehouseBridge }).treehouse?.onboarding ?? null;
}

export function useOnboarding() {
  const bridge = onboardingBridge();
  const view = shallowRef<OnboardingView | null>(null);
  const loaded = ref(false);

  const take = (next: OnboardingView | null) => {
    if (next && (!view.value || next.seq > view.value.seq)) view.value = next;
  };

  let unsubscribe: (() => void) | null = null;
  onMounted(async () => {
    if (!bridge) {
      loaded.value = true;
      return;
    }
    unsubscribe = bridge.subscribe(take);
    try {
      take(await bridge.getState());
    } finally {
      loaded.value = true;
    }
  });
  onBeforeUnmount(() => unsubscribe?.());

  return { bridge, view, loaded };
}