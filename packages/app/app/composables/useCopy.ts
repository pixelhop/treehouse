// Copy text and say so for a moment: "Copy" turns into "Copied", then back.
//
// The clipboard can refuse (an insecure context, a denied permission). `failed`
// says so rather than leaving a button that looks like it worked; callers show
// the text where it can be selected by hand.
export function useCopy(resetMs = 1600) {
  const copied = ref(false);
  const failed = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;

  async function copy(text: string): Promise<boolean> {
    copied.value = false;
    failed.value = false;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      failed.value = true;
      return false;
    }
    copied.value = true;
    clearTimeout(timer);
    timer = setTimeout(() => {
      copied.value = false;
    }, resetMs);
    return true;
  }

  onBeforeUnmount(() => clearTimeout(timer));
  return { copied, failed, copy };
}