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
import { ACTIVE_WS_KEY } from "#workspace-ui/utils/workspaceState";

/**
 * How long the listing and the recent-changes window are trusted without a feed
 * event to say otherwise. Past it, focus or a fresh mount revalidates them: the
 * backstop for changes that leave no event (an icon or a custom order set by
 * someone else), and what lets a cache restored from IndexedDB after a long
 * absence refetch on load.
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
  const startedAt = Date.now();

  // A fetch already in flight is never cancelled: restarting a multi-MB listing
  // on every poll that carries a change means, on a slow link with an agent
  // writing steadily, it never lands. When the change is known to be newer than
  // anything in flight (`owed`), the in-flight read may predate it, so one more
  // read follows once it lands. A reconcile needs no follow-up: any fresh read
  // will do.
  function refetchLists(id: string, owed: boolean) {
    for (const queryKey of [
      ["entries", id],
      ["changes", id],
    ]) {
      const inFlight = qc.isFetching({ queryKey }) > 0;
      const done = qc.invalidateQueries({ queryKey }, { cancelRefetch: false });
      if (owed && inFlight) {
        void done.then(() => qc.invalidateQueries({ queryKey }, { cancelRefetch: false }));
      }
    }
  }

  // On first sighting there is no earlier head to compare with. A listing
  // fetched this session is current (the feed it was read alongside is), but
  // one restored from IndexedDB may predate events that are already in the
  // restored feed, so it is reconciled once rather than trusted.
  function reconcileRestored(id: string) {
    const fetchedAt = qc.getQueryState(["entries", id])?.dataUpdatedAt;
    if (fetchedAt && fetchedAt < startedAt) refetchLists(id, false);
  }

  // A feed restored from IndexedDB is not a head worth recording: its fresh
  // answer, moments later, would show the events since and refetch the listing
  // a second time on every reload. The restored listing is already on screen,
  // so waiting for the network answer before reconciling costs nothing visible.
  const feedFresh = computed(() => feed.fetchedAt.value >= startedAt);

  watch(
    [workspaceId, feed.head, feedFresh],
    ([id, head, fresh]) => {
      // Wait for a real answer from this page load: an unloaded feed reads as
      // head 0 (an empty workspace's real head is 0 too), and a restored one is
      // as old as the listing it would be checked against.
      if (!id || !fresh) return;
      const prev = lastSeen.get(id);
      lastSeen.set(id, Math.max(prev ?? 0, head));
      if (prev === undefined) return reconcileRestored(id);
      if (head <= prev) return;
      // Skipping the refetch needs proof that everything since `prev` was a
      // comment. The feed is only the newest 200 events, so that proof holds
      // only when the window reaches back past `prev`; after a burst it doesn't,
      // and the safe answer is to refetch.
      const events = feed.events.value;
      const reachesBack = events.some((e) => e.seq <= prev);
      const fileChanged = events.some((e) => e.seq > prev && !isCommentOp(e.op));
      if (reachesBack && !fileChanged) return;
      refetchLists(id, true);
    },
    { immediate: true },
  );

  // The poll is also the first request to hear that this person was removed
  // from the workspace, or that it was deleted. The listing would otherwise sit
  // on its cached copy until it went stale; refetching it now runs into the same
  // refusal and the workspace view's own no-access handling takes over.
  watch(feed.errorStatus, (status) => {
    const id = workspaceId.value;
    if (!id || (status !== 403 && status !== 404)) return;
    void qc.invalidateQueries({ queryKey: ["entries", id] });
    void qc.invalidateQueries({ queryKey: ["workspace-meta", id] });
  });
}