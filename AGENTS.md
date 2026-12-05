<!-- The shared process above the marker is generated (agent kit v0.5.4) and
     kept in step by the maintainer. Edit only below the marker. -->

# AGENTS.md

Read by every coding agent in this repo: Codex directly, Claude Code through CLAUDE.md.

## Shared process

This section is the same in every project that uses this kit and applies to every coding
agent (Claude Code, Codex or any other). The project's own section further down overrides it
where they conflict.

### Session start

Before any work, read whichever of these the project has:

1. `.claude/PROJECT.md`: the project profile. Its tracker, its path to main, where its
   status notes and lessons live, its owners and its overriding rules.
2. The project's status notes: current focus, recent changes, next priorities, what works,
   what is blocked, and any interrupted work to resume. By default these are
   `docs/HANDOFF.md`, `docs/CURRENT_STATUS.md` and `docs/SESSION_CONTEXT.md`; a project that
   keeps them in its tracker says so in its profile or its own section.
3. The project's lessons (by default `docs/solutions/`): search them first when debugging a
   known-hard problem.

### Working style

The owner (the person directing the work) defines what should happen; the agent
implements. Assume the owner is not a software developer.

- **Before implementing:** explain the approach in plain language and get approval.
- **After implementing:** give verification steps the owner can run.
- **On failures:** explain what went wrong in non-technical terms.
- **If unsure:** ask. Say "I'm not sure how X works. Should I investigate?"
- **Don't assume** knowledge of dev workflow, git terminology or programming concepts.
- Work reaches main by the one path the project names, for the owner and agents alike.

### Task fidelity routing

Classify every task before starting:

| Level | When | Workflow |
| --- | --- | --- |
| **F1, trivial** | Single file, clear change | Read, change, verify |
| **F2, standard** | Multi-file, follows patterns | State plan, consult rules, implement, verify |
| **F3, discovery** | Unclear scope, new patterns | Research, written plan (`docs/plans/`, or where the project keeps plans), get approval, implement incrementally |

If during F1 or F2 you discover larger scope, stop and re-classify. For a vague F3 request:
read the codebase first, ask clarifying questions one at a time, then propose two or three
approaches.

### Before any code edit

1. **Read** the files you are about to modify.
2. **Search** for usages of the functions and components you will change.
3. **Consult** the relevant checklist, if the project has them (F2 and F3; see the index
   below).
4. **State** your plan before editing.
5. **Verify** after editing with the project's typecheck or test command (named in the
   project section or in `.claude/kit.config.json`).

Never hardcode values that exist in config or the database. Never assume a function
signature. Never add a new file when editing an existing one works. Never guess at types.

### Proactive questions (F2 and F3)

Before implementing, raise the two or three most relevant:

- **Data:** what happens to existing data? Will old records still work?
- **Failure:** what if this fails? Is there a fallback?
- **Dependencies:** what depends on this, and what does it depend on?
- **Validation:** what prevents invalid input?
- **Edge cases:** loops, nulls, empty states, limits?

After completing, ask yourself: what was the hardest decision, what alternatives were
rejected and why, what are you least confident about?

### Session end

After significant F2 or F3 work, always, without asking:

1. Update the project's status notes where the project keeps them. Not when you work
   unattended from a ticket (see below).
2. Write up any non-trivial problem solved as a lesson where the project keeps them (by
   default a new `docs/solutions/<date>-<slug>.md` file).
3. Record gotchas or patterns discovered where the project keeps them.
4. Propose a new checklist if the work revealed a pattern worth enforcing.

### Two writers, one repo

Several people and agents may work in the same repo at once. Never `git add -A`; add
explicit paths. Before trusting a locally modified doc, compare it with the main branch on
the remote; a local copy can be older than main.

An agent working unattended from a ticket (started by the tracker, not by a person) never edits
status docs in the repo (`docs/HANDOFF.md`, `docs/CURRENT_STATUS.md`,
`docs/SESSION_CONTEXT.md`). Every session writes at their top, so such an edit conflicts with
main, and a conflicted PR gets no CI. Put the handoff note in the PR description; put a lesson
future sessions need where the project keeps lessons (a new `docs/solutions/<date>-<slug>.md`
file, or the ticket when the project keeps lessons in its tracker). The owner's sessions fold
the results into the project's status notes.

<!-- Project section: hand-owned. Everything below this line is kept as written. -->

## This project: Lares

Lares is a self-hosted fleet of named agents that runs the operating overhead of a small business on a server the owner controls. This repo is the ENGINE. It contains nothing about any installation: no personas, no server names, no secrets references, no owner ids in configuration. An installation is DATA on the owner's server: agent definitions under `/srv/lares/agents/<name>/` (`agent.json`, `duties.md`, `voice.md`), settings and secrets — resolved at runtime on engine images (ADR-0015). A private overlay repo that builds per-agent images is transition machinery for one older installation, not the model.

Internal planning, status, handoff notes and lessons live in the project tracker, not in this repository. Durable engine decisions are the records under `docs/decisions/`.

### Rules that must always hold

- **This repo is public.** Nothing committed here, this file included, names or describes any installation: no server names, hosts or addresses, no owner or agent ids, no personas, no secrets or references to where secrets live, no private trackers or internal tooling. Examples use neutral placeholders.
- **Work reaches main through a pull request and the merge queue**, for maintainers and agents alike.

### Before building anything

- **Look before you build.** In this order: (1) is it needed now; (2) does something already in
  the dependency tree do it; (3) does the framework's own open-source family (eve, the AI SDK,
  Workflow, the Chat SDK and their siblings) provide it when run self-hosted; (4) one short,
  targeted look elsewhere, for that one need; (5) only then build it, once, in the shared kit
  (`packages/agent-kit`), with a thin adapter per door or per role service. State the answers to
  1–4 in the pull request description. No broad surveys of other ecosystems.
- **One solution for every door.** A door (web chat, Slack, Telegram, and any later one) is an
  adapter. The rules, records and wording a person meets through a door live once, in the shared
  kit. A change that puts the same logic into two door files or two role services is sent back. A
  new shared layer ships with its decision record under `docs/decisions/`, in the same pull
  request.
- **Self-hosted still decides.** A library that needs a hosted service to process or store data,
  or that reports usage with no switch to turn it off, is not an option. Money, custody of secrets
  and approvals stay this project's own code.
- **Every release candidate gets a dependency version check** before it is cut: pinned versus
  latest for each SDK, framework and pinned image; security fixes and superseded pre-releases are
  updated first; the result is recorded with the release. The steps are in
  [docs/release-dependency-check.md](docs/release-dependency-check.md).

### Rules that already cost something

- **A fixture is what we believe an API does. Only a live call is what it does.** Any branch on a third-party response ships with a committed live probe `tests/live/<api>.live.mts`, run by hand, named in the ticket.
- **Never build on the box.** Images are built in CI, pulled by digest. The runtime image never runs `pnpm install` or `eve build`.
- **An installation adds definitions and settings. Nothing else.** If an installation needs engine code to change, that is a contribution. Tools an installation wants that the engine does not ship come in through MCP, outside the engine (ADR-0019) — there is no plug-in folder.
- **Every role service ships a NEUTRAL default `agent.json` + `agent/voice.md`** (from `packages/agent-kit/templates/<role>/`). Tests run against it. An overlay's build overwrites it. A test that only passes with one installation's persona belongs in that installation's overlay, not here.
- **Nothing phones home.** No telemetry from installations. The console's update check reads a public releases feed and sends nothing.
- **Root pnpm patches break every image** unless the Dockerfile copies `patches/` before `pnpm install`.
- **The image probe only runs in CI, and it applies every `services/box/sql` file, in number order, to an empty pgvector database.** The schema is one baseline file (`001_baseline.sql`) plus whatever numbered files come after it, so a new file that needs something the baseline does not create has to be made to run on that database in `services/keeper/tests/runtime-image.probe.py` in the same change. A pull request that touches `services/box/sql/**`, an image probe, `.github/workflows/**`, a `Dockerfile` or `images/**` starts the "keeper and neutral runtime images" check by itself, and its result is part of the required check `CI passed` (also in the merge queue); a pull request that touches none of those is not held up by it. You do not start it by hand for those. A manual run (`gh workflow run "keeper and neutral runtime images" --ref <branch>`) is still how to try it before opening a pull request. Green local tests say nothing about these changes.
- Tools are resolved per SESSION from the agent's definition (ADR-0015); the never-widen check on skills runs when a definition is saved and again when a session starts, and an invalid definition fails closed — the agent keeps its last valid one.
- **Save a container's log before replacing or removing it.** A plain restart keeps the log, but recreating the container discards it: `up -d` after its image or settings changed (as `lares update` does), `up -d --force-recreate`, `down` or `rm`, and it is the evidence of what went wrong.
- **Read the state before repeating a state-changing step.** A button press or command that writes may already have worked. The exception is a command whose documented contract says running it again is safe, such as the installer and the update script: when it says to run the same command again, do that.

### Run commands

- `pnpm test` — every workspace package (Docker running: stores use testcontainers)
- `pnpm -C services/chief-of-staff run assemble:check` — the assembled persona is byte-identical to the committed one
- `docker build -f services/chief-of-staff/Dockerfile .` — the role BUILDER image, from the repo root
- `node scripts/check-namespace.mjs` — generic leak checks; with `LARES_DENYLIST_FILE` pointing at a private file of regex lines (kept outside this repo) it also rejects those words, preserving negative privacy assertions and geographic names. CI runs it on every pull request; maintainers keep the list in the repository Actions secret `LARES_DENYLIST` (without it, for example on forks, CI runs only the generic checks)

### AI-assisted contribution attribution

Record substantial AI assistance honestly in the commit message, for example `Assisted-by: OpenAI Codex` or `Assisted-by: Anthropic Claude`, naming only tools that worked on that change. Preserve existing co-author trailers. Use `Co-authored-by` only with an established attribution identity; do not invent an email address or GitHub account to populate the contributor graph. Do not rewrite published history solely to change attribution.

### Decisions to read before changing…

- **Use the Lares decision records as authoritative for the engine.** Historical numbering has gaps; never renumber records or assume a missing number is a lost file. `docs/decisions/README.md` explains the inherited numbering and references that need reconciliation.
- `…memory, notes, facts, dreaming: docs/decisions/0017-the-vault.md, 0018-learning-and-dreaming.md`
- `…an integration or an outside API: docs/decisions/0019-integrations.md`
- `…conversations, logs, retention, erasure: docs/decisions/0020-conversations.md`
- `…eve, releases, migrations: docs/decisions/0021-releases-and-upgrades.md`
- `…install, first run, wording about support: docs/decisions/0022-the-tested-install-path.md ("tested path", never "supported")`
- `…search quality: run pnpm -C packages/memory-evals test — it fails if recall drops below the recorded baseline`
