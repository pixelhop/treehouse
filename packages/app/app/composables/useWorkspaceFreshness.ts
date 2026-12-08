// Keeps the workspace's big, shared reads fresh by watching the change feed,
// instead of refetching them whenever something mounts or the window regains
// focus.
//
// The file listing is the whole workspace in one response (megabytes, and over
// a second of server time, for a workspace of ten thousand files). Revalidating
// it on every mount meant every file opened refetched it; revalidating on focus
// meant every alt-tab did. Neither said anything the change feed doesn't: a file
// written, moved or deleted by anyone, an agent or the CLI included, appears
// there as an event. So these reads are held fresh for a while
// (`WORKSPACE_LIST_STALE_MS`) and refetched the moment the feed shows a change
// to a file. The activity feed already polls every 15 s, and refetches on focus,
// so this adds no requests of its own.
//
// Comment events are skipped: a comment changes no file.
//
// Called once, from the signed-in layout, so there is one watcher however many
// components read the listing.
import { useQueryClient } from "@tanstack/vue-query";
import { isCommentOp } from "shared";
import { ACTIVE_WS_KEY } from "~/utils/workspaceState";

/**
 * How long the listing and the recent-changes window are trusted without a feed
 * event to say otherwise. A backstop for changes that leave no event (an icon or
 * a custom order set by someone else), and what lets a cache restored from
 * IndexedDB after a long absence refetch on load.
 */
export const WORKSPACE_LIST_STALE_MS = 5 * 60 * 1000;

export function useWorkspaceFreshness() {
  const qc = useQueryClient();
  const activeId = useState<string | null>(ACTIVE_WS_KEY, () => null);
  const workspaceId = computed(() => activeId.value ?? undefined);
  const feed = useActivityFeed(workspaceId);

  // The newest seq seen per workspace, so a switch back to one compares against
  // its own history rather than another workspace's sequence numbers.
  const lastSeen = new Map<string, number>();

  watch(
    [workspaceId, feed.head],
    ([id, head]) => {
      if (!id || !head) return;
      const prev = lastSeen.get(id);
      lastSeen.set(id, Math.max(prev ?? 0, head));
      // First sighting this session: nothing to compare against. The listing's
      // own staleTime decides whether what's cached is recent enough.
      if (prev === undefined || head <= prev) return;
      const fileChanged = feed.events.value.some((e) => e.seq > prev && !isCommentOp(e.op));
      if (!fileChanged) return;
      void qc.invalidateQueries({ queryKey: ["entries", id] });
      void qc.invalidateQueries({ queryKey: ["changes", id] });
    },
    { immediate: true },
  );
}