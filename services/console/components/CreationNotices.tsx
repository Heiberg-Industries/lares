"use client";

import React, { useEffect, useState } from "react";
import { Notice } from "@lares/ui/patterns";

/**
 * The notices a new agent's first chat opens with. They arrive in the address (`?created=1&backup=…`)
 * and are kept in this component's state, so the address can be cleaned straight away: a reload or a
 * return to the chat does not show them a second time, and a backup failure stays on screen until the
 * person leaves the page.
 */
export function CreationNotices({ ready, backup }: { ready: string | null; backup: string | null }) {
  const [shown] = useState({ ready, backup });
  useEffect(() => {
    if (shown.ready === null && shown.backup === null) return;
    const url = new URL(window.location.href);
    if (!url.searchParams.has("created") && !url.searchParams.has("backup")) return;
    url.searchParams.delete("created");
    url.searchParams.delete("backup");
    window.history.replaceState(window.history.state, "", url.pathname + url.search + url.hash);
  }, [shown]);
  return (
    <>
      {shown.ready === null ? null : <Notice>{shown.ready}</Notice>}
      {shown.backup === null ? null : <Notice>{shown.backup}</Notice>}
    </>
  );
}
