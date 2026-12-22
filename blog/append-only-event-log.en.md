---
title: "Why our platform services keep their data in an append-only event log"
description: "Our shared platform services, clave and Flect's control plane store facts as events in foldbase, our open-source event log, and fold them into tables you can query. Why we chose it, how it works, what went wrong, and where we chose plain SQL instead."
date: 2026-12-23
author: hwbates
lang: en
tags: [eventsourcing, database, go, architecture, opensource]
series: "How we build it"
episode: 8
status: published
---

# Why our platform services keep their data in an append-only event log

Most apps keep their data in tables and update rows in place. That works until someone asks "who
changed this, and what was it before?", or until you need a new view of data you have already
overwritten.

Our shared platform services (organizations, identity, customers, billing, the ledger and a few more),
clave and Flect's control plane do it differently. They write facts as events into an append-only
log, and fold those events into tables they can query. The log is the truth. The tables can be thrown
away and rebuilt.

The piece that does this is [foldbase](https://github.com/dotlabshq/foldbase), which we wrote and
open-sourced under MIT. This post covers why we chose a log, how foldbase works, what went wrong
along the way, and where we decided against it.

## Why a log

foldbase's manifesto starts from a pattern we kept repeating. Every event-sourced app rebuilds the
same plumbing:

- a log with optimistic concurrency;
- projections into read models;
- a query surface;
- row policies;
- rebuilds;
- live updates.

So we made that plumbing one deployable service that sits next to the app. The app writes no storage
code.

Two rules in that manifesto do most of the work:

- **Log first, always.** An event is stored before anything is folded. If a fold fails, a view is
  stale, but no fact is invented or lost.
- **Read models are disposable.** Need a new column or a different shape? Change the fold rule and
  rebuild. The events are still there.

And one thing foldbase refuses to be: a CRUD database. A correction is a new event, not a rewrite.

For clave, we wrote down the alternatives. A Redmine back end would have been a second source of
truth. "Postgres directly" is right for OLTP, but clave needs a journal, claims, notifications,
row-level policies and rebuilds, and we would have written each one by hand. DuckDB has a single
writer and no notifications, so it stayed as the analytics layer.

For Flect's control plane the argument was audit. When every change is an event with an actor and a
cause, the audit trail and usage records come out of the log almost for free. One rule there matters
a lot: the log carries a reference to a secret, never the secret itself.

## How foldbase works

foldbase is a single static Go binary with an HTTP/JSON API, defined first in an OpenAPI file. It
stores the log in SQLite, libSQL/Turso or PostgreSQL, behind the same contract. Each app gets its own
foldbase. There is no shared central instance.

### Appending, with a version check

Events go into streams. Each append says which version it expects the stream to be at:

```bash
curl -s -X POST $BASE/v1/streams/0193c2a0-7b1e-7000-8000-000000000001 \
  -H "Authorization: Bearer $SERVICE_TOKEN" -H "X-Tenant-ID: demo" \
  -H "Content-Type: application/json" -d '{
  "expectedVersion": 0,
  "streamType": "task",
  "events": [{ "id": "0193c2a0-7b1e-7000-8000-0000000000aa", "type": "TaskCreated",
               "streamId": "0193c2a0-7b1e-7000-8000-000000000001", "actor": "user-1",
               "payload": { "owner": "user-1", "title": "Write the post" } }]
}'
# → 200 { "events": [...], "version": 1, "projected": true }
```

If someone else wrote first, you get `409 concurrency_conflict` with the actual version. You re-read
and decide; foldbase doesn't merge for you.

The event id doubles as an idempotency key. Send exactly the same append again and you get `200`
with `replayed: true`. Reuse the id for something different and you get `409 duplicate_event`. We
added this in 0.8.0. Before that, a retried append that had already landed got the same 409 as a
real conflict, so callers either reported a success as a failure or wrote the fact twice.

### Folding events into tables

A projection is data, not code. You register it when the app boots, like a migration:

```jsonc
// PUT /v1/projections
{ "name": "tasks",
  "columns": { "owner": "text", "title": "text", "status": "text", "moves": "integer" },
  "on": {
    "TaskCreated": { "op": "upsert", "set": { "owner": "$.owner", "title": "$.title", "status": "todo" } },
    "TaskMoved":   { "op": "upsert", "set": { "status": "$.status" }, "inc": { "moves": 1 } },
    "TaskDeleted": { "op": "delete" } } }
```

There are three operations (`upsert`, `inc`, `delete`) and four column types. No domain logic is
allowed in a fold, on purpose: the decisions belong in the app, before the event is written. If a
fold can't apply an event, it skips and counts it rather than inventing a value.

Reads go through one query endpoint, with row policies that deny by default. Every statement is
scoped to the tenant.

### Live updates

`GET /v1/subscribe` is Server-Sent Events: catch up from a position in the log, then follow it live.
It resumes from `Last-Event-ID`. It needs no Redis and no Kafka, because each app has its own
foldbase.

## What went wrong

**The log was only as durable as the disk under it.** Earlier this year, clave's foldbase kept its SQLite
file inside its container. Our deploy platform restarted the app when a neighbouring service's
address changed, and each restart started foldbase on an empty file. One day that happened in
production. We fixed it the same day: foldbase now gets its database through a platform binding to a
durable store, and a test proves the data survives a crash and restart. Append-only doesn't help if
the file is gone.

**Live updates could skip events.** On Postgres, ids are assigned when a row is inserted, not when it
commits, so a subscriber could read past an event that was still being written. With 16 concurrent
writers, a test subscriber lost about half the events. Now the in-process bus only wakes subscribers
up, they read the log by position, and appends for one tenant take a lock.

**Folds and rebuilds were not exact.** A live view could differ from a rebuilt one. A fold that
failed during an outage left events out until the next rebuild. A rebuild cleared a table before
replaying it, so a query in between saw a half-empty view. Since 0.8.0 each tenant has a checkpoint,
folds catch up in log order exactly once, and a rebuild swaps in atomically.

**Large numbers lost precision in the log itself.** JSON numbers were decoded as floating point, so
integers above 2^53 were stored rounded. The log is the one copy nothing can rebuild. Since 0.8.0
numbers are kept exactly; events stored before that can't be repaired.

## The hard part: deleting personal data

An append-only log and "delete my data" pull in opposite directions. foldbase's API has no call that
edits or deletes a single event, by design, so erasure needs its own mechanism. The one we favour is
crypto-shredding: personal fields sealed beside the log with a key per person, and erased by
destroying the key. foldbase doesn't have it yet. If you adopt an event log, plan for this on day one.

## Where we chose plain SQL

foldbase isn't under everything we run:

- **Mutable state goes beside the log.** Rotating tokens, delivery queues and rows that are meant to be
  deleted don't belong in an append-only log. Two of our services keep those in a small SQL database
  next to their foldbase, and keep the facts in the log.
- **One of our newer products stores its data in plain SQLite.** Its API and MCP tools needed lists,
  counts, search and idempotent writes on day one, and SQL had them. That was the right call for that
  product.

An event log earns its keep when history, audit and rebuilding views matter more than ad-hoc queries.
When they don't, a table is fine.

## Try it

foldbase is on [GitHub](https://github.com/dotlabshq/foldbase) under MIT, with an image at
`ghcr.io/dotlabshq/foldbase` for amd64 and arm64. There are TypeScript and Python clients. The README
has the full API.

## Checklist

1. Store facts as events; derive tables from them.
2. Check the expected version on every append; let the app decide on a conflict.
3. Make retries safe: the event id is the idempotency key.
4. Keep folds declarative and logic-free, so a rebuild gives the same answer.
5. Put the log on durable storage, and test a crash and restart.
6. Keep secrets out of the log; store references.
7. Plan for deleting personal data before the first event is written.
8. Keep mutable things (tokens, queues) in a table beside the log.

---

*I build Flect at [dotlabs](https://dotlabs.dev). foldbase is on
[GitHub](https://github.com/dotlabshq/foldbase). Next in this series: designing MCP
tools for agents.*
