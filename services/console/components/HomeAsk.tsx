"use client";

import React, { useState } from "react";
import { useRouter } from "next/navigation";
import { AgentAvatar } from "@lares/ui/patterns";
import { Button } from "@lares/ui/primitives/button";
import { Textarea } from "@lares/ui/primitives/textarea";
import { chatSessionKey, homeHandoffKey } from "../lib/chat-session";
import styles from "./HomeAsk.module.css";

/**
 * The top of Home: the agent's picture and name, one line on what it is, and a "What's on your
 * mind?" box. Enter opens Chat with that message sent. The words travel in this tab's own
 * session storage, read once and removed by Chat — never in the address or a form post, so they
 * reach no address bar, history entry or server log.
 */
export function HomeAsk({ name, displayName, avatarVersion, role, line, memberId }: {
  name: string;
  displayName: string;
  avatarVersion?: string;
  role: string;
  line: string;
  memberId: string;
}) {
  const router = useRouter();
  const [text, setText] = useState("");
  const [note, setNote] = useState<string | null>(null);

  function submit() {
    const message = text.trim();
    if (!message) return;
    try {
      window.sessionStorage.setItem(homeHandoffKey(chatSessionKey(memberId, name)), message);
    } catch {
      setNote("Your browser would not carry the message over. Open Chat and type it there.");
      return;
    }
    router.push(`/chat/${encodeURIComponent(name)}`);
  }

  return (
    <section className={styles.ask} aria-label={`Talk to ${displayName}`}>
      <div className={styles.who}>
        <AgentAvatar
          role={role}
          src={avatarVersion ? `/api/agents/${encodeURIComponent(name)}/avatar?v=${avatarVersion}` : undefined}
        />
        <div>
          <h2 className={styles.name}>{displayName}</h2>
          <p className="lares-muted">{line}</p>
        </div>
      </div>
      <form
        className={styles.form}
        onSubmit={(e) => { e.preventDefault(); submit(); }}
      >
        <Textarea
          aria-label="What's on your mind?"
          placeholder="What's on your mind?"
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              submit();
            }
          }}
        />
        <Button type="submit" disabled={!text.trim()}>Send</Button>
      </form>
      {note && <p role="status" className="lares-muted">{note}</p>}
    </section>
  );
}
