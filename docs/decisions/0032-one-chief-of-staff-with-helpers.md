# ADR 0032 — One chief of staff with helpers and skills is the default; a named agent is for a separate audience

**Date:** 2026-11-30
**Status:** Accepted
**Supersedes:** —
**Amends / reconciles:** ADR-0015 (agents are definitions). Nothing in it is withdrawn; this record says which definitions an owner is expected to make, and what "create from a description" means.

## In plain language

1. An owner starts with one familiar assistant: the chief of staff. That is the product. There is one door, one memory and one budget to understand.
2. New kinds of work, such as creative work, research or writing, do not mean a new agent. They arrive as **skills** the chief of staff uses inside its own turn.
3. When a job is big enough to hand off, the chief of staff may use a **helper**: a temporary worker for one assignment. A helper is bounded: one level deep (a helper cannot start helpers), two at a time, ten minutes each, sharing the chief of staff's budget. The first release of this is read and draft only. A helper inherits only the access its assignment needs.
4. A separate named agent is for a **separate audience, set of permissions or identity**. For example, an assistant that other people talk to, or one that speaks for a brand. It is not for a different kind of work.
5. "Create from a description" means describing a helper or a skill for the chief of staff. It never widens what the chief of staff may touch.
6. A genuinely new tool still comes from outside: an outside tool connected through MCP, or a contribution to the engine.
7. Nothing is removed. Named agents keep working; they are just not the main path.

## Context

Lares was built so that an installation is data (ADR-0015): any number of agents, each a definition on an engine image. That freedom invited the question of whether every kind of work should become its own named agent. The owner's earlier answers, in order:

- **2026-11-10:** research and writing live inside the chief of staff as responsibilities. Optional named specialists would be new definitions on the same image, not new images.
- **2026-11-11:** named specialists are hidden by default; a separate agent exists only when the owner creates one.
- **2026-11-17:** people start with one familiar assistant. A durable named agent with its own audience is different from a temporary helper on one assignment, and the familiar assistant may delegate bounded tasks.
- **2026-11-30 (this record):** the owner confirmed that reading and fixed it as the product direction, so it is not argued again each release.

Reasons it fits what was measured and built:

- One assistant means one door, one memory and one budget. Every named agent also needs its own chat app in each door it appears in.
- Research and writing need no tools the chief of staff lacks, so they are skills, not agents.
- The cost of an extra agent is smaller than first feared (a started agent measured well under the early 2.6 GB estimate), so memory is not the reason. The reason is that most work does not need a separate identity.
- A named agent is still the right tool when audience or permissions differ: it has its own identity, its own secrets, its own network rules and its own crash isolation.

### eve's built-in sub-agents stay off

The framework offers sub-agents. They stay disabled, for recorded reasons:

1. **Hooks are not inherited.** A sub-agent inherits nothing from its parent, so the engine's safety hooks would not run inside it.
2. **Built-in tools return.** Each child brings back the framework's own tools that the engine deliberately disabled.
3. **Routing bypasses the gateway.** A child created on the fly routes models outside the owner's own gateway.
4. **Each specialist needs a code folder.** That breaks "an installation adds definitions and settings, nothing else" (ADR-0015 rule 9).

Cancelling a running child is also best effort only. Helpers are therefore built by Lares as its own bounded task mechanism, under the delegation limits above, not by switching the framework feature on.

## Decision

1. **The default is one chief of staff.** A new installation has one agent. Documentation, the console's first run and examples lead with it.
2. **Extra kinds of work are skills first.** Creative, research and writing work run as skills inside the chief of staff's turn, under its existing grants and the never-widen rule (ADR-0015 rule 8).
3. **Helpers are bounded and temporary.** One level deep, at most two at a time, ten minutes each, drawing on the chief of staff's shared budget. The first release is limited to reading and drafting; anything that writes, sends or spends still goes through the chief of staff's own approvals. A helper holds only the access its assignment needs, never more than its parent.
4. **A named agent needs a reason of audience, permission or identity.** Examples: an assistant other people or a brand talk to; an agent that must hold different secrets or network rules than the chief of staff. "A different kind of work" is not such a reason.
5. **eve's built-in sub-agents stay off.** Turning them on needs a new decision that answers each reason in the Context.
6. **"Create from a description" describes a helper or skill for the chief of staff.** The result is instructions, voice and a requested set of permissions, checked against the chief of staff's grants before it is saved and again when a session starts. A description cannot create a tool. New tools come through an outside tool (MCP, ADR-0019) or a contribution to the engine.
7. **ADR-0015 stays in force.** An agent is still a definition and a named agent is still made the same way. This record changes which agents an owner is steered towards, not how agents are built. If a later change makes one record contradict the other, the later one says so and supersedes the affected rule.

## Consequences

- The creative role template stays for now, as the base for an agent with its own audience or brand. It is no longer the answer to "I want creative help"; that is a skill.
- The limit on how many agents an installation may run, and the console's named-agent features (adding, addressing and naming agents), remain but are not the main path. They are not promoted in first-run flows.
- The delegation work is built as the mechanism in decision 3. Whether it counts against the agent limit is decided there, not here.
- The agent builder's description-based flow is redesigned around helpers and skills (decision 6); the existing form for named agents is unchanged.
- Documentation and the persona text keep saying the chief of staff does not start sub-agents of the framework's own kind.
- Revisit this record if an installation shows a need for a separate audience that the named-agent path does not meet, or if the framework's sub-agents change on the four points above.
