# ADR 0044 — Report a problem

**Date:** 2026-12-21
**Status:** Accepted
**Relates to:** ADR-0019 (integrations), ADR-0020 (conversations)

## Context

When something goes wrong, a person should be able to say "report this" and get a ready GitHub issue. The report is public, so what it may hold must be decided in one place, not in each door.

## Decision

1. **One shared module decides what a report holds** (`packages/agent-kit/src/problem-report.ts`). No door file and no role service writes report text or builds the link. A change that does is sent back (AGENTS.md, one solution for every door).
2. **An allowlist, not a scrub.** The diagnostics block holds only the release, the part that failed and the names of failing checks. Anything else a caller passes in is dropped. The few free-text fields are what the person told the agent; they are cleaned of key-shaped words, email addresses, logins in addresses and long digit runs as a second line, and the person reads them before sending.
3. **Nothing is sent.** The tool returns text and one pre-filled link to the public bug form. The person opens it and submits it themselves. The installation makes no call to GitHub.
4. **Who may ask.** Anyone signed in to the console, and the person in a direct message. A shared room never gets the tool.
5. **The release** is read from the identity fixed into the image. If it cannot be read, the draft says "release unknown". No database permission is needed.
6. **Link length.** A draft that would make the link longer than 6000 characters is shortened, longest field first, and says so.
7. **The repository name** is one constant in the module.
