export function firstChatPath(name: string, backupStatus: "saved" | "disabled" | "failed"): string {
  return `/chat/${encodeURIComponent(name)}?created=1${backupStatus === "saved" ? "" : `&backup=${backupStatus}`}`;
}

/** An agent held for native budget activation has no chat yet; its page says what comes next. */
export function afterCreationPath(name: string, backupStatus: "saved" | "disabled" | "failed", runtimeReason?: string | null): string {
  return runtimeReason === "Native budget activation required" ? `/settings/personality/${encodeURIComponent(name)}` : firstChatPath(name, backupStatus);
}

export function creationNotices(search: { created?: string; backup?: string }): {
  ready: string | null;
  backup: string | null;
} {
  return {
    ready: search.created === "1"
      ? "Agent created and healthy. Send its first message below."
      : null,
    backup: search.backup === "failed"
      ? "The agent's definition is saved, but the optional Git copy of its definition did not complete. This is not about backing up the server or your data. You can chat now; check backup status separately."
      : search.backup === "disabled"
        ? "Git backup of agent definitions is not enabled. This is separate from backing up the server and your data: the agent is saved on this server. Backing up the server and your data is a separate matter."
        : null,
  };
}
