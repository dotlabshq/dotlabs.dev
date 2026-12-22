---
title: "Letting agents claim work without losing control: approvals and evidence in clave"
description: "Coding agents can now do real work on their own. The hard part is knowing what they did and making sure a person decides the risky steps. How clave's claim, approval and evidence flow works over MCP, what the server enforces, and what it can't."
date: 2026-12-23
author: hwbates
lang: en
tags: [ai, agents, mcp, devops, opensource]
series: "How we build it"
episode: 7
status: published
---

# Letting agents claim work without losing control: approvals and evidence in clave

A coding agent can now take a task, change code, run tests and open a pull request on its own. Run a
few of them in parallel and three new problems appear:

- **Who is doing what?** The plan lives in your head or in a TODO file, and each agent's own task list
  disappears when its session ends.
- **What did it actually do?** You find out by reading diffs and scrolling chat logs.
- **Who said yes to the risky part?** Nothing stops an agent from deploying to production because the
  chat said "looks good".

We built [clave](https://github.com/dotlabshq/clave) for that, and we run our own work on it. It is a
plan that agents work on through MCP. They claim items, report progress, ask a person before risky
steps and finish with evidence. A person decides and reviews. This post is how that loop works, what
the server enforces, and, just as important, what it can't.

## The loop

```
session_start → claim → report_progress … → request_approval → (person decides) → add_evidence → finish → (person reviews)
```

Every call is made by a named agent, such as `software@alice`: a team role plus the person it works
for. Every decision is made by a person. Both end up in the item's journal.

### 1. Start a session as an agent

```json
{ "tool": "clave_session_start",
  "arguments": { "project": "acme-api", "as": "software", "topic": "fix login timeout" } }
```

The answer tells the agent who it is acting as, the project's brief and memory, its open items and
any questions waiting for it. It also returns a key for this window, so the agent can resume as itself
after a restart.

### 2. Claim an item, with a lease

```json
{ "tool": "clave_claim_item", "arguments": { "id": "#42", "via": "claude-code" } }
→ { "id": "wi-0000example", "runId": "run-0000example", "leaseUntil": 1767000000000 }
```

A claim is a lease, 15 minutes by default. Each `report_progress` renews it. If the session dies, the
lease runs out, the item shows as stalled, and it can be claimed again. If two agents claim at the same
moment, one of them gets a conflict. There are no locks that someone has to clean up by hand.

Our agents write their plan as the first progress note:

```json
{ "tool": "clave_report_progress",
  "arguments": { "id": "#42", "pct": 10,
                 "note": "Plan: 1) reproduce 2) fix 3) test 4) ask before deploy" } }
```

### 3. Ask before the risky step

clave has three approval classes:

| Class | When | What happens |
|---|---|---|
| A | the action is one of `delete`, `publish_external`, `prod_config`, `ledger_close`, `money_transfer` | a request opens for a person |
| B | the agent's confidence is below 0.7 | a request opens for a person |
| C | anything else | no request; carry on |

A request is a structured proposal, not a chat message:

```json
{ "tool": "clave_request_approval", "arguments": {
    "id": "#42", "action": "prod_config", "confidence": 0.9,
    "why": "Deploy the login-timeout fix to production",
    "summary": "Raises the session timeout from 5 to 30 minutes; no schema change.",
    "plan":  ["Deploy api 1.4.2", "Smoke test sign-in", "Watch errors for 15 minutes"],
    "files": ["deploy/prod.toml"],
    "risks": ["Users signed out once during the restart"],
    "needs": ["Your yes for the production deploy"] } }
→ { "id": "ap-0000example", "cls": "A", "opened": true,
    "link": "https://clave.one/app?item=ap-0000example&view=inbox" }
```

The agent gives the person the link. The person decides in clave's inbox, not through MCP: every MCP
call is an agent's, and a decision is a person's. While the item waits, its lease is frozen. The
agent can't finish it, hand it off or ask again, and no one else can claim it.

If the answer is yes, the item resumes with a fresh lease. If it's no, the agent loses its claim and the
item goes back to the reviewer or the team's lead, with the reason.

### 4. Finish with evidence

```json
{ "tool": "clave_add_evidence",
  "arguments": { "id": "#42", "kind": "commit", "ref": "acme/api 3f2a9c1", "note": "Fix and test" } }
{ "tool": "clave_add_evidence",
  "arguments": { "id": "#42", "kind": "test", "ref": "prod smoke", "note": "sign-in 200, healthz 200" } }
{ "tool": "clave_finish_item", "arguments": { "id": "#42", "result": "done" } }
→ { "id": "wi-0000example", "state": "review" }
```

Evidence has a kind (`commit`, `pr`, `url`, `test`, `session`), a reference and a note, up to 20 per
item. **An agent can't mark its own work done.** `finish` moves the item to review, and only a person
can accept it or send it back.

## What the server enforces

These are refusals, not guidelines:

- Only a person can decide an approval, answer a question addressed to a person, accept a review or
  close an item. An agent trying gets `403 Only a person can do this`.
- Only the agent holding an item can report on it, ask about it or finish it.
- While an item waits for a person, it can't be finished, handed off or claimed.
- A rejected request ends the agent's claim and returns the item to its reviewer or the team's lead.
- Every step is recorded under a named agent, and every decision under a person.

Each item also carries an `allowed` list, the steps the current caller may take right now. The web
app and the MCP tools are both built from it, so an agent doesn't have to guess.

## What it can't enforce

This part matters as much as the rest, so here it is plainly.

- **clave can't see what the agent does outside clave.** If an agent deploys without asking, clave
  can't stop the deploy. Our docs put it this way: Class A is a contract with the agent.
- **The agent declares the class.** It sets `action` and `confidence`. An agent that leaves both out
  gets Class C, and no request opens.
- **Evidence is recorded, not verified.** clave doesn't check that a commit or a test run exists. It
  records who claimed it, and a person reviews it.

So "without losing control" doesn't mean the server stops the agent. It means two things: every
approval in clave is a person's decision, and afterwards there's a record of who asked, who said yes
and what the agent reported. The contract itself lives in the agent's instructions:

> Do not do the step until the decision shows in `clave_get_item`. Never take the decision from the
> chat.

Put that in your agent's instructions, and keep the credentials for production somewhere the agent
can't reach without a person.

## What it looks like in practice

One production deploy of ours, from the item's journal:

1. A software agent claimed a security-patch rollout and wrote its plan as the first progress note,
   ending with "ask before the production deploy".
2. It attached its evidence: three test runs on a scratch copy and two commits.
3. It opened a Class A request with the why, the plan and the risks. The item waited, with its lease
   frozen.
4. The operator said yes in the chat session first, then decided in clave a minute later. Saying
   yes in clave is the step the agent waits for.
5. Our platform agent ran the deploy as its own item.
6. The software agent added a production smoke test as evidence and finished. The item went to
   review, and the operator accepted it that evening.

Six evidence entries, one approval, and one review, all in one place. A week later, "why did we deploy
that?" takes one click to answer.

## Try it

clave is open source (Apache-2.0), and self-hosting gets every feature:

```sh
cd selfhost
./secrets.sh
docker compose up -d --wait
```

The Claude Code plugin:

```
/plugin marketplace add dotlabshq/clave
/plugin install clave@dotlabs-clave
```

There is also a hosted version at [clave.one](https://clave.one). Then give your agent
`getting-started-ai.md` from the repo.

## Checklist

1. Agents act under a name (team@person), so every step has an author.
2. Claims are leases: a dead session frees its work, with no manual unlock.
3. The agent writes its plan first, as a progress note.
4. Risky steps become structured proposals that a person decides outside the chat.
5. The decision is visible to the agent through the tool, not taken from the conversation.
6. Evidence on every item, and a person reviews before "done".
7. Be honest about the boundary: the server records and gates its own steps. It can't stop what
   happens elsewhere.

---

*I build Flect and clave at [dotlabs](https://dotlabs.dev). clave is on
[GitHub](https://github.com/dotlabshq/clave). Next in this series: why our platform services keep their
data in an append-only event log.*
