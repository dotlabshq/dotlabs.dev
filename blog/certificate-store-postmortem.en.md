---
title: "Postmortem: a 1 MiB directory stopped all three of our edge proxies"
description: "On 15 December, one new TLS certificate took down every Traefik instance at our edge for about 35 seconds. The cause was a Nomad default most people never look at: the 1 MiB tmpfs behind a task's secrets/ directory. Timeline, root cause, fix, and how to check your own jobs."
date: 2026-12-22
author: hwbates
lang: en
tags: [nomad, traefik, postmortem, sre, devops]
series: "How we build it"
episode: 6
status: published
---

# Postmortem: a 1 MiB directory stopped all three of our edge proxies

On 15 December 2026 at 11:28 UTC, every Traefik instance at the edge of
[Flect](https://flect.cloud), our deploy platform, stopped at the same moment. For about 35 seconds
the load balancer had no healthy backend, and every site and API behind it failed. Then the proxies
came back on their own.

Nothing was wrong with the proxies, the nodes or the network. The cause was one Nomad default: a
task's `secrets/` directory is a 1 MiB tmpfs unless you say otherwise.

## Summary

- **Impact:** about 35 seconds with no healthy edge. All public HTTP(S) traffic failed. No data was
  lost.
- **Trigger:** a test deploy added a new public hostname, so a new TLS certificate was issued.
- **Root cause:** every edge re-rendered its ~600 KiB TLS configuration file into a directory that
  only had 1 MiB. The write failed with `ENOSPC`, and Nomad stopped the task. Most likely, replacing
  the file needs room for the old and the new copy at once.
- **Why all three:** all three edges render the same file from the same input, so they all re-rendered
  at the same moment.
- **Fix:** `resources { secrets = 16 }`. Rolled out the same evening and verified with a real
  certificate change.

## Background: how the edge gets its certificates

We run three stateless Traefik instances, one per node, behind a load balancer (episode 1 explains
the routing). One separate issuer gets certificates from Let's Encrypt. Each edge gets them through a
Nomad `template` that renders one TLS configuration file for Traefik, with every certificate in it.
Traefik watches that file and reloads it when it changes.

When any certificate changes, the template renders the whole file again on every edge. That's by
design: the edges stay identical, and none of them has to ask the issuer anything.

## Timeline (UTC, 15 December 2026)

| Time | What happened |
|---|---|
| shortly before 11:28 | A test deploy adds a new public hostname. The issuer gets a certificate for it. |
| **11:28:06** | All three edges re-render the TLS file (599 KiB). The write fails with `ENOSPC`. Nomad stops the Traefik task on all three. |
| ~11:28:40 | The edges are back by themselves. Total: about 35 seconds. |
| 11:33 | Root cause written down, fix prepared. Until it's live: no deploys that add or remove a public hostname. |
| 18:43–18:45 | Fix rolled out one node at a time. |
| 18:45:28 | Verification: a real certificate change (an old, unused one removed). |
| 18:45:33 | All three edges re-render the file. No error, no restart. |

## Root cause

**1. `secrets/` is small by default.** Every Nomad task gets a `secrets/` directory. On Linux it's a
tmpfs, kept in memory and off the disk, which is why it's the right place for secrets. Unless the job
says otherwise, its size is **1 MiB**. It isn't counted in the task's memory, so nothing warns you as
it fills up.

**2. The file had grown.** Our TLS file was 599 KiB.
That's still under 1 MiB, so it fit.

**3. The re-render ran out of space.** What we know: Nomad reported it failed writing a temporary
file in `secrets/`, with `no space left on device`. Right after the outage the tmpfs was 1 MiB, with a
~599 KiB file in it and 604 KiB used.

The likely mechanism: Nomad's template engine doesn't overwrite a file in place. It writes the new
content to a temporary file next to the old one and then renames it over the old one. That's the right
way to do it, because a reader never sees a half-written file. For a moment, though, both copies
exist, and 599 KiB + 599 KiB is more than 1 MiB. Nobody measured the tmpfs at that exact moment, so
this step isn't proven, but it fits the numbers and the error, and the fix covers it either way.

**4. Nomad stopped the task.** Nomad treated the failed render as a task failure and stopped Traefik.

**5. On all three at once.** The three edges are independent copies, which protects against losing a
node. Here they shared an input: one certificate change reached all three within the same second, and
each failed the same way. Rolling updates don't help with this: they pace deploys, not changes in the
data a template reads.

They most likely came back because a restarted task gets a fresh, empty `secrets/`, and a first
render needs room for only one copy of the file.

## The fix

```hcl
resources {
  cpu     = 500
  memory  = 256
  secrets = 16   # MiB of tmpfs for secrets/. The default is 1.
                 # A re-render needs room for the old and the new file at once.
}
```

We rolled it out one node at a time the same evening. Then we checked it with a real certificate
change rather than trusting the rollout: removing an old certificate made all three edges re-render,
with no error and no restart.

## What we take from it

- **Defaults have sizes.** We had looked at memory, CPU and disk for this job. Nobody had looked at
  `secrets`, because it was never written down in the job.
- **An atomic write can need double the space.** Writing to a temporary file and renaming is the
  right pattern, and it needs room for two copies. Size directories for twice your largest file.
- **Identical replicas fail identically.** Three copies protect against a node failing. They don't
  protect against an input that all three read. Ask what your replicas share.
- **Verify a fix with the thing that broke it.** The rollout passing told us little; a real
  certificate change re-rendering cleanly told us the fix worked.
- **Freeze the trigger until the fix is in.** For the hours in between, we stopped deploys that add or
  remove a public hostname.

## Check your own jobs

Look at what your templates render into `secrets/`, and how big it is:

```sh
nomad alloc exec -task <task> <alloc-id> df -h /secrets        # size and use
nomad alloc exec -task <task> <alloc-id> du -sh /secrets/*     # what fills it
nomad alloc status <alloc-id>                                  # look for "Template failed" in Recent Events
```

Rule of thumb: twice your largest rendered file, plus everything else in `secrets/`, must fit. If it's
close to 1 MiB, set `resources { secrets = … }` before a certificate renewal sets it for you.

---

*I build Flect at [dotlabs](https://dotlabs.dev). Next in this series: letting agents claim work
without losing control.*
