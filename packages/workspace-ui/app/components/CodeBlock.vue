<script setup lang="ts">
import IconCheck from "~icons/solar/check-read-linear";
import IconCopy from "~icons/solar/copy-linear";

// A command or snippet to paste somewhere else, with its own Copy button.
//
// Charcoal with cream text and a labelled header strip, per the code block in
// /design.md. Long lines wrap rather than scroll: a command cut off at the
// panel's edge (the API key's setup commands were) can't be checked by eye.
const props = defineProps<{
  code: string;
  /** Header label: what this is, or where it runs ("Terminal", ".mcp.json"). */
  label: string;
}>();
const emit = defineEmits<{ copied: [] }>();

const { copied, failed, copy } = useCopy();
async function onCopy() {
  if (await copy(props.code)) emit("copied");
}
// Another snippet in the same block (a tab switched): "Copied" was about the old one.
watch(
  () => props.code,
  () => {
    copied.value = false;
    failed.value = false;
  },
);
</script>

<template>
  <div class="overflow-hidden rounded-lg bg-[#2B2F33]">
    <div
      class="flex items-center justify-between gap-2 border-b border-white/10 py-1.5 pr-1.5 pl-4 has-[[data-tabs]]:pl-1.5"
    >
      <!-- What's here, or a way to switch it (the new-key reveal puts its tabs here). -->
      <slot name="header">
        <span class="text-xs font-medium tracking-[0.14em] text-[#F7F4EC]/60 uppercase">{{
          label
        }}</span>
      </slot>
      <button
        type="button"
        class="inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-[#F7F4EC]/80 transition outline-none hover:bg-white/10 hover:text-[#F7F4EC] focus-visible:ring-2 focus-visible:ring-[#F7F4EC]/50"
        :aria-label="`Copy ${label}`"
        @click="onCopy"
      >
        <component :is="copied ? IconCheck : IconCopy" class="h-3.5 w-3.5" aria-hidden="true" />
        {{ copied ? "Copied" : "Copy" }}
      </button>
    </div>
    <pre
      class="px-4 py-3.5 font-mono text-[13px] leading-relaxed break-all whitespace-pre-wrap text-[#F7F4EC]/85"
      >{{ code }}</pre>
    <p v-if="failed" class="border-t border-white/10 px-4 py-2 text-xs text-warning">
      Couldn't reach the clipboard. Select the text above and copy it by hand.
    </p>
  </div>
</template>