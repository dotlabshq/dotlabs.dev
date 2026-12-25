---
title: "Modus: Markdown that notices when the code it describes has changed"
description: "Docs that describe code go stale without anyone noticing, and coding agents read them before they work. Modus is an experimental tool that marks sentences in Markdown, ties them to the files they describe, and flags them for review when those files change. What it is, what problem it is for, what it does and what it doesn't."
date: 2026-12-25
author: hwbates
lang: en
tags: [ai, agents, documentation, go, opensource]
series: "How we build it"
episode: 11
status: published
---

# Modus: Markdown that notices when the code it describes has changed

Code changes. The documents that describe the code don't notice.

A README says the server listens on port 3000. Someone changes the config to 8080, and the README
still says 3000. A person who reads it might notice the mismatch. A coding agent reads `AGENTS.md`
before it starts work and may take it at its word.

[Modus](https://github.com/dotlabshq/modus) is our attempt at that problem. It is **experimental**,
and **"Modus" is a working name**: it collides with existing projects, so it may change. It is
open source under MIT.

## The idea

Mark the sentences that matter, and say which files each one depends on. When one of those files
changes, the sentence is flagged for a person or an agent to read again. Nothing runs in the
background: the flag appears the next time someone, or CI, runs `modus stale`. That's the whole idea.

Modus doesn't decide whether a sentence is true. It only notices that the ground under it moved.

## The format

A Markdown file opts in with its first line:

```markdown
<!-- modus 0.1 -->
```

After that, a list item that starts with a type is a **statement**. Everything else in the file is
ordinary Markdown, and the file still reads normally on GitHub.

There are seven types:

| Type | Meaning |
|---|---|
| `@fact` | something the author states as known |
| `@guess` | something we believe but haven't checked |
| `@unknown` | an open question |
| `@want` | something we'd like to be true |
| `@must` | a rule |
| `@never` | a prohibition |
| `@decided` | a choice made among alternatives |

A statement can carry fields as nested list items. Two of them do the work:

- **`watch`** names the files or patterns the sentence depends on.
- **`pin`** records the files' state when someone last confirmed the sentence: the first 12 hex digits
  of a SHA-256 over the watched files' paths and content hashes, so renaming a watched file flags the
sentence too. `modus confirm` writes it; you don't
  edit it by hand.

Other fields are prose for the reader, such as `source`, `because` and `by` (who decided; free text,
not verified).

A short example:

```markdown
<!-- modus 0.1 -->

# Notes for agents

- @fact The server listens on port 3000.
  - source: src/server.ts
  - watch: `src/server.ts`
  - pin: 18f170f29fe9

- @never Log a request body.
```

## What triggers a review

There are two triggers:

1. **`changed`**: the digest of the watched files no longer matches the pin.
2. **`overdue`**: a review date has passed. You set it with `as_of` and `recheck`, for example
   `recheck: 90d`.

A statement whose state can't be worked out, such as a `watch` with no `pin`, is listed too. A
statement with neither `watch` nor `recheck` is counted as untracked, and nothing flags it.

Why a digest of file contents and not a git commit id? A digest survives a rebase, a squash merge
and a shallow clone. It also works without git.

## What it looks like

In the example above, change `src/server.ts` from `export const PORT = 3000` to
`export const PORT = 8080`. Then:

```
$ modus stale
CHANGED  AGENTS.md:5  @fact The server listens on port 3000.
    watched files changed: `src/server.ts` (1 file); pin 18f170f29fe9, now 5b00d9c5ad99

2 statements: 1 changed, 1 untracked
1 statement needs review.
```

You correct the sentence to 8080. It stays flagged until you confirm it, which writes the new pin:

```
$ modus confirm AGENTS.md:5
confirmed AGENTS.md:5  pin 5b00d9c5ad99
```

The new pin shows up in the diff, so a reviewer can see that the sentence was confirmed again.

## The CLI

It is one Go binary that uses only the standard library. There's no language model and no service;
the only program it starts is `git ls-files`. Release binaries are built for macOS, Linux and Windows,
each on x86-64 and ARM64.

| Command | What it does |
|---|---|
| `modus validate` | checks the statements' syntax |
| `modus query` | lists statements by type or state; `--watching PATH` shows what depends on a file before you edit it |
| `modus stale` | lists what needs review; with `--fail` it exits with 1 when something needs review or a document has errors, for CI |
| `modus confirm FILE:LINE` | records your review of one statement: a new pin, a new date, or both |
| `modus confirm --missing` | writes first pins only |
| `modus export` | prints every statement as JSON |

There's deliberately no command that confirms every changed statement at once. Each one is meant to
be read.

## The agent skill

Modus comes with instructions for coding agents. They are instructions, not enforcement. They tell
the agent to:

- **before planning**, look up the rules, and the statements that depend on the files it is about to
  change;
- **after a change**, run `modus stale`;
- read each flagged sentence against the code, then correct it or confirm it, one at a time;
- **ask a person** before rewriting a `@must`, a `@never` or a `@decided`;
- **before a commit**, run `modus validate && modus stale --fail` again, and not confirm anything just
  to get a clean result.

## What we chose not to build

These are design choices, written down in the repo:

- **Line-based rules** instead of a full Markdown syntax tree.
- **No new file format.** It is Markdown that reads normally without the tool.
- **No confidence scores.** Numbers nobody has measured would give false precision.
- **No running of checks.** A statement can name a `check`, but Modus doesn't execute it.
- **No authority or permissions in the format.** `@decided` marks a decision; it doesn't give
  anyone the right to make it.
- **No "confirm everything" command.**

## What it doesn't do

- **It doesn't tell you a sentence is true.** "Unchanged" only means none of the watched files changed
  since the last confirm. A sentence that was wrong when it was first pinned stays unflagged until a
  watched file changes.
- **Anyone can confirm without reading,** agents included. The new pin shows in the diff; nothing else
  stops it.
- **It only sees annotated sentences, and only changes in the files they name.** "All endpoints
  require auth" can't be covered by a list of paths. A watch that is too wide gives needless flags.
- **It says that the watched files changed, not which one or what changed.**
- **It gives no authority and doesn't stop prompt injection.** A statement is text an agent reads,
  like any other. In the spec's words, a pin detects accidental drift; it isn't a security feature.
  Anyone who can edit the file can write a `@must`, so in a repository you don't trust, don't let your
  agent treat it as an order.
- **Line endings matter.** Converting LF to CRLF changes the pins; the README shows the
  `.gitattributes` setting that prevents it.
- **Known defects are open,** listed in the repo's test report. The Windows ARM64 binary hasn't been
  tested.

## Is it worth it?

We don't know yet. We've started using Modus in our own projects, and we'll see the results together.

## Try it

Modus is on [GitHub](https://github.com/dotlabshq/modus) under MIT, with release binaries. Add
`<!-- modus 0.1 -->` to the top of an `AGENTS.md`, mark two or three sentences you'd want to hear
about, give each a `watch` with the files it depends on, check them against the code, run
`modus confirm --missing` to pin them, and run `modus stale` after your next change.

---

*I build Flect at [dotlabs](https://dotlabs.dev). Modus is on
[GitHub](https://github.com/dotlabshq/modus). Next in this series: whose turn is it? A CRM built
around one question.*
