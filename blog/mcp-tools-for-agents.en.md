---
title: "Designing MCP tools for agents: say what's allowed, make retries safe, let people undo"
description: "An agent reads your tool list, guesses, retries and moves on. Patterns from the MCP servers of three of our products (clave, quillpath, tallyroll): allowed lists, refusals an agent can act on, idempotency keys, undo and reversal, recording who wrote what, and keeping people's decisions out of MCP."
date: 2026-12-24
author: hwbates
lang: en
tags: [mcp, ai, agents, api, opensource]
series: "How we build it"
episode: 9
status: published
---

# Designing MCP tools for agents: say what's allowed, make retries safe, let people undo

An MCP server for agents is an API whose client can't read your docs page. It reads tool names,
descriptions and a block of server instructions, then calls things. When a call fails, it guesses.
When the connection drops, it retries. When it isn't sure, it tries something else.

We've built MCP servers for three of our products:

- [clave](https://github.com/dotlabshq/clave), a plan that agents work on;
- [quillpath](https://github.com/dotlabshq/quillpath), a CRM built around "whose turn is it?";
- [tallyroll](https://github.com/dotlabshq/tallyroll), double-entry books an AI agent keeps.

All three are open source under Apache-2.0. These are the patterns we kept, and the mistakes that
taught us them.

## 1. Tell the agent what it may do, on every answer

In clave, every item an agent reads carries an `allowed` list:

```json
{ "tool": "clave_get_item", "arguments": { "id": "#42" } }
→ { "id": "wi-7f3a9c", "title": "Rotate the staging certificate",
    "status": "active", "agent_state": "claimed",
    "allowed": ["progress", "request_approval", "ask", "finish", "comment", "add_evidence"] }
```

The list comes from one transition table. The same table decides what the web app shows a person
and what the server refuses, so for those steps the agent's list, the buttons and the refusals stay in
line. The agent doesn't have to guess whether it may finish an item; it reads the list.

tallyroll does the same at the level of the whole organization. Its instructions say to call
`tallyroll_status` first:

```json
{ "tool": "tallyroll_status", "arguments": {} }
→ { "books": "open", "functional_currency": "TRY",
    "counts": { "open_invoices": 3, "flagged_entries": 1 } }
```

If `books` is `off`, the organization keeps no books. Sales and payments are still recorded, the
expense tools are refused, and the agent knows not to ask the person about accounts.

## 2. Refuse in a way the agent can act on

A refusal is part of the interface. Give it a stable code and a sentence that says what to do next:

```json
{ "tool": "clave_finish_item", "arguments": { "id": "#42", "result": "done" } }
→ { "error": "not_holder", "message": "You don't hold this item: claim it first" }
```

Two more that paid off:

- **Strict inputs.** Our shared MCP layer used to drop unknown arguments silently, so a typo became a
  call that "worked" and did the wrong thing. Now an unknown argument is refused with a hint:

  ```
  unknown argument 'lines[0].curency' (did you mean 'currency'?) for ledger_post_entry;
  known in lines[]: account, debit, credit, memo, currency, amount, rate
  ```

- **"Blocked, nothing written."** tallyroll's flow tools answer `blocked: true` with a list of
  problems when they wrote nothing, so an agent never has to work out whether a half-step happened.

  ```json
  → { "blocked": true,
      "problems": [ { "code": "product_no_account", "message": "…", "blocking": true } ],
      "invoice": null, "entry": null }
  ```

## 3. Make retries safe

Agents retry. Connections drop between the write and the answer. A write tool that isn't safe to repeat
will, sooner or later, write twice.

quillpath takes an optional `idempotencyKey` on every write and stores it with a hash of the request:

```json
{ "tool": "quillpath_move_ball",
  "arguments": { "id": "deal_01HX…", "ball": "theirs", "idempotencyKey": "mail-acme-0042" } }
→ { "dealId": "deal_01HX…", "commandId": "cmd_01HY…" }
```

- The same key with the same request returns the same answer and writes nothing.
- The same key with a different request is a `conflict`, not a silent success.

tallyroll uses the entry's own `id`. If the same `id` comes back with different lines, the entry is
refused with `id_reused` and the agent is told to give the new entry its own id. clave's batch
`create_items` takes a key and answers `replay: true` on a repeat.

The rule we took from all three: a retry of the same thing answers like the first time, and reuse for a
different thing fails loudly.

## 4. Let people take it back

Agents make mistakes, and the person needs a way back that doesn't depend on the agent.

- **quillpath: undo by command.** Every write returns a `commandId`. `quillpath_undo` takes one back
  and is itself a new command, so the history keeps both.

  ```json
  { "tool": "quillpath_undo", "arguments": { "commandId": "cmd_01HY…" } }
  → { "dealId": "deal_01HX…", "commandId": "cmd_01HZ…" }
  ```

- **tallyroll: reverse, don't edit.** In books, you don't change an entry that's already posted. A
  mistake is undone with `ledger_reverse_entry`, which posts the mirror image, and then the right entry
  is posted again. An entry that doesn't balance is refused and never stored.
- **clave: archive, don't delete.** The log keeps what happened; plan records are archived rather than
  deleted.

When the agent isn't sure, tallyroll's instructions tell it not to guess. It posts to a suspense
account with `flagged: true` and a `todo` such as "Ask which invoice this pays". An accountant clears
it later in the app.

## 5. Record who wrote what

The record should tell a person three things: which agent did this, for whom, and through which tool.

- clave records each step under a named agent, such as `software@ada` (a role plus the person it works
  for). Recent versions also record the person, the window and the client on every agent event.
- quillpath records MCP writes with actor type `mcp`. Its change feed shows before and after values.
- Both have a feed an agent can poll with a cursor: clave's `my_updates { since }` (which leaves out
  the agent's own steps) and quillpath's `changes_since`.

Be honest about the limits. A `via` label the client sends is a claim, not proof. A write made with a
plain API key is recorded under that key's owner, not under an agent name. Sign-in by OAuth is what
gives each agent its own identity.

## 6. Keep people's decisions out of MCP

Some steps belong to a person, so we don't offer them as tools at all:

- In clave, an agent can ask for approval and gets a link. The decision is made in clave's web app;
  there is no MCP tool for it.
- In quillpath, the MCP tools send nothing to a client. An agent proposes a follow-up with
  `quillpath_raise_suggestion`, and a person decides in the app.

tallyroll is different. Its plan tools write nothing and show what would be recorded, and its
instructions tell the agent to ask the person before recording. The recording tools do exist, so that
step rests on the agent following the instructions. A mistake is reversed, not prevented.

If a tool exists, an agent will eventually call it. The safest human-only step is the one with no tool.

## 7. Sign-in, not keys

All three servers use OAuth through the same shared MCP layer: you add the server by its URL and sign
in. That way there's no token to copy into a config file. The client's token isn't passed to the
tools, and text that looks like one of our tokens is scrubbed from results.

## 8. Keep the server instructions short

The server instructions are the closest thing an agent has to a README. Put the rules that prevent
damage first: call status first, which steps are human-only, how retries work, what units amounts are
in. We've seen an MCP client show the agent only the first 2,048 characters of a server's
instructions, so whatever comes after that may never be read.

## What went wrong along the way

- **Identity after a reconnect.** In clave, an agent's session can end (a restart, an hour idle), and
  the next calls then run as the connection's default agent until the agent starts a session again.
  The server instructions now say so, and the session key lets the agent resume as itself.
- **Silent argument drops.** These were fixed with strict inputs (section 2).
- **A refusal read as "no books".** tallyroll once took a ledger refusal to mean the organization keeps
  no books. Now the status call answers that question explicitly.
- **A change feed that missed some edits.** An end-to-end run in quillpath found that some edits
  weren't in the change feed or in undo. Testing the whole loop the way an agent uses it caught what
  unit tests didn't.

## Checklist

1. Return an `allowed` list (or a status call) so the agent doesn't guess.
2. Build the list, the UI and the refusals from one table.
3. Refuse with a stable code and a next step; refuse unknown arguments.
4. Say "nothing written" when nothing was written.
5. Take an idempotency key on writes: same request, same answer; different request, conflict.
6. Give every write an id a person can undo or reverse.
7. When unsure, park it with a flag for a person instead of guessing.
8. Record which agent, for whom, and through which client; treat self-declared labels as claims.
9. Don't offer human-only steps as tools.
10. Use OAuth, and put the important rules at the top of short instructions.

---

*I build Flect at [dotlabs](https://dotlabs.dev). clave is on
[GitHub](https://github.com/dotlabshq/clave) and at [clave.one](https://clave.one). Next in this
series: foldbase, an append-only event log, from the inside.*
