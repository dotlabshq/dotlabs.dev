---
title: "Overcommitting memory on Nomad: memory, memory_max, and the guards around them"
description: "Our apps used a fifth of the memory they reserved, and Nomad stopped placing new jobs on half-empty nodes. How we moved from lying to the scheduler about node size to Nomad's own memory oversubscription, and what we put in place first so a burst can't take the node down."
date: 2026-12-22
author: hwbates
lang: en
tags: [nomad, memory, cgroups, devops, linux]
series: "How we build it"
episode: 2
status: published
---

# Overcommitting memory on Nomad: memory, memory_max, and the guards around them

[Flect](https://flect.cloud) runs many small apps on a few Nomad nodes. Each app declares how much
memory it may use. For a long time that one number was both what Nomad reserved for the app and
the hard limit the app could not cross.

That is safe, and it is wasteful. When we measured, the median app container used **9–21 % of its
limit**. Nodes looked full to the scheduler while most of their RAM sat idle.

This post is about how we fixed that: first the wrong way, then with Nomad's own
`memory` / `memory_max`, and the three guards we set up before turning it on.

## One number is two numbers

A container's memory setting answers two different questions:

1. **How much should the scheduler set aside for it?** This decides how many apps fit on a node.
2. **How much may it use before it is killed?** This protects everyone else on the node.

If you give Nomad only `memory`, both answers are the same number. An app that idles at 40 MB and
peaks at 400 MB has to reserve 400 MB all the time.

## The wrong way: lie to the scheduler about the node

Our first fix was on our old single node. Nomad lets you override how much memory a client
reports:

```hcl
client {
  memory_total_mb = 20480   # more than the machine really has
}
```

We raised it step by step, until Nomad believed the node had about twice its real RAM. It
worked, in the sense that jobs placed again. But it is a lie that applies to every job at once:
the scheduler no longer knows how much memory exists, every app still has its old hard limit,
and nothing says which apps are allowed to burst. Twice the node ran "full" again; once, five new
services never placed at all.

When we built the new three-node cluster, we left `memory_total_mb` unset on purpose. The node
tells the truth. The job says what it needs.

## The right way: `memory` and `memory_max`

Since Nomad 1.1, a task can give both numbers:

```hcl
task "app" {
  driver = "docker"

  resources {
    cpu        = 256
    memory     = 128   # reserved: the scheduler bin-packs on this
    memory_max = 512   # hard limit: the task may grow to this if the node has room
  }
}
```

- The scheduler only uses `memory`. `memory_max` is not reserved and not summed.
- On Linux, with most task drivers, `memory_max` becomes the cgroup's hard limit (`memory.max`). Cross it and the kernel
  kills the task inside its own cgroup; Nomad restarts it.
- `memory` becomes the reservation (`memory.low`): under pressure the kernel reclaims from tasks
  that are above their reservation first.

It is off by default. You turn it on for the whole cluster:

```sh
nomad operator scheduler get-config
nomad operator scheduler set-config -memory-oversubscription=true
```

That is the whole feature. The hard part is everything around it.

## The catch: nobody adds up `memory_max`

Nomad makes sure the sum of `memory` fits on a node. Nobody makes sure the sum of `memory_max`
does. If enough apps burst at the same moment, the node itself runs out, and the kernel's
node-wide OOM killer picks a victim. It might pick an app. It might pick your Consul agent.

The Nomad docs say it plainly: under persistent contention, Nomad may kill oversubscribed tasks
and reschedule them. So before flipping the flag, we did three things.

### Guard 1: keep memory for the host

```hcl
client {
  reserved {
    memory = 3072   # MiB for consul, vault, nomad, docker, the CNI
  }
}
```

Reserved memory is never given to jobs. It is also a buffer: allocations can go past their
reservations by about this much in total before the node is actually contended.

### Guard 2: tell the kernel who to kill first

The kernel's OOM killer picks by `oom_score`. Host services should be the last choice:

```ini
# /etc/systemd/system/consul.service.d/oom.conf
[Service]
OOMScoreAdjust=-900
```

We set this for the services that hold the cluster together: Consul, Vault and the CNI (the Nomad
agent and Docker already set their own). If the node runs out, an app container is far more likely
to die than the things that hold the cluster together. The score is a preference, not a guarantee.

### Guard 3: alert on the right OOM

An app hitting its own `memory_max` is routine: that is the limit doing its job. A kill while the
*node* is short of memory is not. So we alert on those separately (example thresholds; tune them for your nodes):

```yaml
- alert: NodeMemoryAvailableLow
  expr: node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes < 0.15
  for: 5m

- alert: NodeOOMKillUnderPressure
  # a cgroup OOM (an app at its own memory_max) is normal;
  # an OOM kill while the node is low on memory is not
  expr: |
    increase(node_vmstat_oom_kill[10m]) > 0
    and on(instance)
    min_over_time((node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)[10m:]) < 0.10
```

## How Flect sets the two numbers

Apps on Flect still declare one number, their memory limit. The platform derives the rest:

```ts
function taskMemory(capMb: number, policy: { on: boolean; reservePct: number }) {
  if (!policy.on) return { memoryMb: capMb }                         // old behaviour
  const reserve = Math.max(FLOOR_MB, Math.ceil(capMb * policy.reservePct / 100))
  if (reserve >= capMb) return { memoryMb: capMb }
  return { memoryMb: reserve, memoryMaxMb: capMb }                   // reserve part, burst to the cap
}
```

Three rules sit around it:

- **A floor on the reservation share, checked at startup.** The platform refuses to start if
  someone configures a smaller share than the one we agreed on. Without a floor, "just lower the
  ratio" is one environment variable away from an overcommitted cluster.
- **A per-task ceiling.** Very large limits keep a full reservation; one app can't plan to burst
  into half a node.
- **Existing jobs change on their next deploy**, not all at once.

## Turning it off is an ordered operation

Rollback has an order, and it is the reverse of the rollout:

1. Stop the platform from writing `memory_max`.
2. Re-register every job with `memory` set to its old limit. We wrote a small script that first
   *plans* every job at full reservation and lists the ones that would no longer fit.
3. Only then turn the scheduler flag off.

If you turn the flag off first, you are back to scheduling on numbers that no longer describe what
the jobs use.

## Checklist

1. Measure first: real use vs. limits per container. If they are close, you don't need this.
2. Don't raise `memory_total_mb` above the machine. Use `memory` + `memory_max` instead.
3. `client.reserved.memory` for the host, sized for everything Nomad does not run.
4. `OOMScoreAdjust` on host services so app containers are killed first.
5. Separate alerts for "an app hit its limit" and "the node is out of memory".
6. A floor on the reservation share, enforced in code, not in a wiki.
7. Write the rollback order down before you need it.

---

*I build Flect at [dotlabs](https://dotlabs.dev). Next in this series: running Cilium without
Kubernetes, on Nomad.*
