<script setup lang="ts">
import IconCheck from "~icons/solar/check-read-linear";
import IconCopy from "~icons/solar/copy-linear";
import IconWarning from "~icons/solar/danger-triangle-linear";
import { actorLabel, newKeyReach } from "#workspace-ui/utils/keyReach";

// A key, just created: the only time its secret is shown.
//
// Two things to take away, in order: the key itself, then a ready-to-paste way
// to use it. The commands are filled in with everything already known (the
// server, the workspace) so nothing has to be edited before it runs.
const props = defineProps<{
  apiKey: string;
  name: string;
  actorType: "agent" | "human";
  access: "write" | "read";
  /** A folder, "" for one workspace, or null for every workspace. */
  reach: string | null;
  /** The workspace the CLI should sync: the key's own, or the one that's open. */
  workspace: { id: string; name: string } | null;
  apiUrl: string;
}>();
/** Whether the key, or a command holding it, has been copied anywhere yet. */
const copied = defineModel<boolean>("copied", { default: false });
const emit = defineEmits<{ done: [] }>();

const mcpUrl = computed(() => `${props.apiUrl}/api/mcp`);

type Use = "claude" | "mcp" | "cli";
const uses: { value: Use; label: string }[] = [
  { value: "claude", label: "Claude Code" },
  { value: "mcp", label: "Other agents" },
  { value: "cli", label: "Sync CLI" },
];
// Open on what the key was made for.
const use = ref<Use>(props.actorType === "human" ? "cli" : "claude");

const snippets = computed(() => {
  const key = props.apiKey;
  const ws = props.workspace;
  const wsLine = ws
    ? // One line, whatever the name holds: a newline would end the comment.
      `export TREEHOUSE_WORKSPACE_ID="${ws.id}"  # ${ws.name.replace(/\s+/g, " ")}`
    : `export TREEHOUSE_WORKSPACE_ID="<workspace-id>"  # the workspace to sync into`;
  return {
    claude: {
      label: "Terminal",
      code: `claude mcp add --transport http treehouse ${mcpUrl.value} \\\n  --header "x-api-key: ${key}"`,
      hint: "Run this in a terminal from your project. Add --scope user to have it in every project.",
    },
    mcp: {
      label: "MCP config",
      code: JSON.stringify(
        {
          mcpServers: {
            treehouse: { type: "http", url: mcpUrl.value, headers: { "x-api-key": key } },
          },
        },
        null,
        2,
      ),
      hint: "Add this to the agent's MCP config: an HTTP server, with the key in the x-api-key header.",
    },
    cli: {
      label: "Terminal",
      code: `export TREEHOUSE_API_BASE="${props.apiUrl}"\n${wsLine}\nexport TREEHOUSE_API_KEY="${key}"\ntreehouse sync ./my-folder --watch`,
      hint: "Swap ./my-folder for the folder you want kept in step.",
    },
  }[use.value];
});

const summary = computed(() => [
  actorLabel(props.actorType),
  props.access === "read" ? "Read only" : "Read and write",
  newKeyReach(props.reach),
]);

const keyCopy = useCopy();
async function copyKey() {
  if (await keyCopy.copy(props.apiKey)) copied.value = true;
}
</script>

<template>
  <div class="space-y-6">
    <div>
      <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-fg-muted">
        <span
          class="h-2 w-2 shrink-0 rounded-full"
          :class="actorType === 'agent' ? 'bg-agent' : 'bg-human'"
          aria-hidden="true"
        />
        <!-- ph-mask: user-authored key name and folder. -->
        <span class="ph-mask font-medium text-fg">{{ name }}</span>
        <template v-for="(part, i) in summary" :key="i">
          <span aria-hidden="true" class="text-fg-subtle">·</span>
          <span class="ph-mask">{{ part }}</span>
        </template>
      </p>

      <div
        class="ph-no-capture mt-3 flex items-center gap-2 rounded-md border border-border bg-surface-2 py-1.5 pr-1.5 pl-3.5"
      >
        <code
          class="min-w-0 flex-1 py-1 font-mono text-[13px] leading-relaxed break-all text-fg select-all"
          >{{ apiKey }}</code
        >
        <button
          type="button"
          class="inline-flex shrink-0 items-center gap-1.5 self-start rounded-md bg-accent px-3 py-1.5 text-sm font-medium text-accent-fg transition outline-none hover:bg-accent/90 focus-visible:ring-2 focus-visible:ring-accent/40 focus-visible:ring-offset-2 focus-visible:ring-offset-surface"
          @click="copyKey"
        >
          <component
            :is="keyCopy.copied.value ? IconCheck : IconCopy"
            class="h-4 w-4"
            aria-hidden="true"
          />
          {{ keyCopy.copied.value ? "Copied" : "Copy" }}
        </button>
      </div>
      <p v-if="keyCopy.failed.value" class="mt-2 text-xs text-danger">
        Couldn't reach the clipboard. Select the key and copy it by hand.
      </p>
      <p v-else class="mt-2 flex items-start gap-1.5 text-xs text-fg-muted">
        <IconWarning class="mt-px h-3.5 w-3.5 shrink-0 text-warning" aria-hidden="true" />
        This is the only time the full key is shown. Copy it now and keep it somewhere safe, like a
        password manager.
      </p>
    </div>

    <div>
      <h3 class="mb-2 text-sm font-medium text-fg">Set it up</h3>
      <!-- ph-no-capture: the key and every snippet holding it stay out of session replay. -->
      <CodeBlock
        class="ph-no-capture"
        :code="snippets.code"
        :label="snippets.label"
        @copied="copied = true"
      >
        <template #header>
          <div data-tabs role="group" aria-label="Set it up in" class="flex min-w-0 gap-0.5">
            <button
              v-for="u in uses"
              :key="u.value"
              type="button"
              :aria-pressed="u.value === use"
              class="rounded-md px-2.5 py-1 text-xs font-medium whitespace-nowrap transition outline-none focus-visible:ring-2 focus-visible:ring-[#F7F4EC]/50"
              :class="
                u.value === use
                  ? 'bg-white/10 text-[#F7F4EC]'
                  : 'text-[#F7F4EC]/55 hover:text-[#F7F4EC]/85'
              "
              @click="use = u.value"
            >
              {{ u.label }}
            </button>
          </div>
        </template>
      </CodeBlock>
      <p class="mt-2 text-xs text-fg-muted">{{ snippets.hint }}</p>
    </div>

    <div class="flex justify-end">
      <button
        type="button"
        class="rounded-md border border-border px-4 py-2 text-sm font-medium text-fg transition hover:bg-surface-2"
        @click="emit('done')"
      >
        Done
      </button>
    </div>
  </div>
</template>