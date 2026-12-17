import type { ApiKeyInfo } from "#workspace-ui/composables/useTreehouseApi";

/**
 * Where a key reaches, in words, for the API keys list: "All your workspaces",
 * a workspace's name, or a folder. A folder in the workspace that's open needs
 * no workspace name; one in another workspace does, or it reads as if it were
 * here.
 */
export function describeKeyReach(
  meta: ApiKeyInfo["metadata"],
  workspaceNames: ReadonlyMap<string, string>,
  openWorkspaceId: string | null,
): string {
  const id = meta?.workspaceId;
  if (!id) return "All your workspaces";
  const name = workspaceNames.get(id) ?? "One workspace";
  const folder = meta?.scope?.folder;
  if (!folder) return name;
  return id === openWorkspaceId ? folder : `${name} / ${folder}`;
}
/** Who a key acts as, as the change feed says it; nothing for a key from before actor types. */
export function actorLabel(actorType: string | undefined): "Agent" | "Human" | null {
  if (actorType === "agent") return "Agent";
  if (actorType === "human") return "Human";
  return null;
}

/** Where a key being made reaches: a folder, "" for the open workspace, null for all. */
export function newKeyReach(reach: string | null): string {
  if (reach === null) return "All your workspaces";
  return reach || "This workspace";
}