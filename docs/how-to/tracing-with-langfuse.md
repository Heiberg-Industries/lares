# Tracing agents with Langfuse

Langfuse is a viewer for what an agent did: each question, answer and tool step. Lares can send an
agent's traces to it. This page says what works today, and what does not.

## What works today

- **Hosted Langfuse, at one fixed address.** Traces go to `https://cloud.langfuse.com`. The code
  calls this the EU region; that has not been checked independently here.
- **Off unless a key file exists.** The agent reads a file with two lines: your Langfuse public key,
  then your secret key. The path is `/run/secrets/langfuse-keys` unless `LANGFUSE_KEY_FILE` names
  another. A file with only one non-empty line is refused with an error that names the file.
- **When there is no key file**, the agent runs without tracing and logs one warning at start:
  "Langfuse key file unreadable — running WITHOUT trace export".
- **Traced:** every door except web chat. Web chat is never traced.

## What does not work today

Running your own Langfuse, or using any other address, is **not possible on a managed installation**:

- The address setting, `LANGFUSE_HOST` (default `https://cloud.langfuse.com`), cannot be set for a
  managed agent. Do not set it.
- The agents' firewall allows exactly one Langfuse host, `cloud.langfuse.com`.

This waits for a later code change.

## Binding the key file

Only the installation's root-owned configuration can bind the key file into an agent
(`LANGFUSE_KEY_FILE`, file name `langfuse-keys`). The install guide has no owner-facing step for it,
so this page gives none. Binding it is not something the console does.

## Before you switch it on

- **Traces hold the full text** of each conversation: prompts and answers, nothing masked.
- **Deleting traces** is Langfuse's own feature, see [Langfuse's documentation](https://langfuse.com/docs).
  It is not checked here. [Erasing a person](erasing-a-person.md) in Lares does not reach Langfuse;
  that was not checked either.

## What has been tried

Tested path: none. A hand-run check of the trace format exists
(`services/chief-of-staff/tests/live/langfuse-trace-content.live.mts`, needs real keys); whether it
has been run is not recorded. Treat the whole setup as **not tried**.
