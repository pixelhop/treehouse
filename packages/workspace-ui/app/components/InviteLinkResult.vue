<script setup lang="ts">
// A freshly created invite link: copy it, see when it expires, or make another.
const props = defineProps<{ url: string; expiry: string }>();
defineEmits<{ another: [] }>();

const copied = ref(false);

async function copy() {
  try {
    await navigator.clipboard.writeText(props.url);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1600);
  } catch {
    // clipboard blocked — the user can select the text manually
  }
}
</script>

<template>
  <div class="space-y-2">
    <div
      class="flex items-center gap-2 rounded-xl border border-border bg-surface-2 px-3 py-2.5 text-sm"
    >
      <code class="min-w-0 flex-1 truncate font-mono text-[13px] text-fg">{{ url }}</code>
      <button
        type="button"
        class="shrink-0 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-xs font-medium transition hover:bg-app"
        :class="copied ? 'text-success' : 'text-fg-muted hover:text-fg'"
        @click="copy"
      >
        {{ copied ? "Copied" : "Copy" }}
      </button>
    </div>
    <p class="text-[13px] text-fg-subtle">
      Expires {{ expiry }}. Anyone with the link can join until then.
    </p>
    <button
      type="button"
      class="text-sm font-medium text-accent transition hover:opacity-80"
      @click="$emit('another')"
    >
      Create another →
    </button>
  </div>
</template>