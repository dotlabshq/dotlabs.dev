---
title: "Service names inside a tenant: how http://api:8080 resolves on a shared cluster"
description: "We used to hand every service its siblings' addresses as environment variables, and every move restarted the callers. Now a service just calls http://api:8080. How a small per-node DNS resolver answers names only inside the caller's own tenant and scope, on Nomad and Cilium."
date: 2026-12-22
author: hwbates
lang: en
tags: [dns, nomad, cilium, networking, devops]
series: "How we build it"
episode: 4
status: published
---

# Service names inside a tenant: how http://api:8080 resolves on a shared cluster

In Docker Compose, a service calls another by its name: `http://api:8080`. On a shared cluster, with
many customers' apps side by side, that simple thing is surprisingly hard. Whose `api`? The answer has
to depend on who is asking.

This post is how [Flect](https://flect.cloud), our deploy platform, made `http://api:8080` work on its
newer network, which runs Nomad with Cilium (episode 3 covers that setup).

## The old way: addresses in environment variables

A service declared who it calls in `flect.toml`:

```toml
[services.web]
calls = ["api"]
```

and the platform gave it `API_SERVICE_URL=http://<ip>:<port>`, rendered by a Nomad `template` into an
env file with `change_mode = "restart"`. It worked, and it had costs:

- The value was unknown until the target ran. When the target moved, **every caller restarted**.
- To stop restart storms, the template waited for 20 seconds of quiet. So every caller's start waited
  ~20 seconds too.
- Only the first healthy instance was written. A second replica got no traffic from callers.
- Every service repeated the same addresses in its settings.

What we wanted: the code says `http://api:8080`, and the network figures out the rest.

## The decision: a scope is the boundary

An app on Flect belongs to a tenant (an organisation) and a scope inside it, such as `prod` or
`staging`. We made three rules:

1. **A service is reached by its name in `flect.toml`**: `http://<service>:<port>`. The platform
   injects no address.
2. **A name resolves only inside the caller's own scope.** Another scope of the same tenant is as far
   away as another tenant. Same name, different answer.
3. **Resolving a name grants nothing.** `calls` is still required, because the network policy is
   generated from it. A name outside `calls` resolves, and the connection is dropped.

No internal load balancer, no sidecar proxy, no virtual IPs. Only DNS, answered differently per caller.

## Why a normal resolver can't do this

A DNS server sees a question, not a tenant. To answer `api` differently for two callers, the resolver
has to know who is asking. On this network it can find out, because Cilium knows every endpoint's
address and Nomad knows every allocation's tenant and scope.

So we added a DNS listener to [nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator),
the per-node daemon from episode 3. For each question it:

1. takes the **source address** of the question;
2. finds the local Cilium endpoint with that address;
3. maps the endpoint to its Nomad allocation;
4. reads the allocation's meta: tenant and scope;
5. answers with the healthy instances of that name **in the same tenant and scope**, on any node.

The source address can be trusted here for two reasons. Cilium drops packets an endpoint sends from an
address that isn't its own, and the listener runs on the same node, so the packet never crosses a
network.

## What it answers

| Who asks | What | Answer |
|---|---|---|
| a labelled app endpoint | a single-label name in its scope (`api`) | the healthy instances, shuffled, TTL 5 s |
| the same | a single-label name not in its scope | `NXDOMAIN`, with no SOA |
| an unknown address, an unlabelled endpoint, the host | a single-label name | `REFUSED` |
| anyone | anything with a dot (`example.com`) | forwarded upstream unchanged |

A few of these choices are worth explaining.

**Single-label names only.** A name with one label is internal; anything with a dot is someone else's
problem. No `.svc.cluster.local` suffix and no search domain. The resolver also never forwards a
single-label name. That matters more than it sounds: ask public DNS for `org.` and you get a valid
answer with no address, because `org` is a top-level domain. A service named `org` would break in
confusing ways.

**`NXDOMAIN` without SOA.** Resolvers cache a negative answer for as long as the SOA record in it
says. Leave the SOA out and nobody caches the "no". On a first deploy, a name that appears one second
later works at once.

**An empty answer for `AAAA`.** Clients often ask for IPv4 and IPv6 together. An empty `NOERROR` for
`AAAA` means they don't wait for it.

**Another tenant's name looks like a name that doesn't exist.** Both get the same `NXDOMAIN`, from
the same lookup. You can't use the resolver to find out what other tenants run.

From inside a service it looks like this (addresses are examples):

```console
$ cat /etc/resolv.conf
nameserver 10.10.0.10

$ dig +short api
10.10.2.17
10.10.3.41

$ dig billing            # exists only in another tenant
;; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN

$ curl -s http://api:8080/healthz
ok
```

## Exactly one resolver

Look at that `resolv.conf` again: one `nameserver`, nothing else. This is on purpose.

musl, the C library in Alpine images, sends a query to every listed nameserver at once and takes the
first final answer. If a second, ordinary resolver were in the list, its `NXDOMAIN` for `api` could
win the race. So app jobs list only the names listener, and it forwards everything else, so public
names keep working.

In the Nomad job:

```hcl
network {
  mode = "cni/cilium"
  port "http" { to = 8080 }
  dns {
    servers = ["10.10.0.10"]   # the names listener, and nothing else
  }
}
```

One resolver per node means it has to stay up. It checks itself every few seconds over UDP and TCP,
and only then tells systemd it is alive (`Type=notify`, `WatchdogSec=15s`). A hung listener is
restarted within 15 seconds. It keeps its table in a state file, so a restart while Nomad is
unreachable still answers from the last known state.

## Health comes from Nomad

The resolver answers with instances Nomad considers healthy: running, and marked healthy by their
deployment. During a rolling deploy, callers move to a new instance only once Nomad says it's healthy.

There is a gap: after the deployment finishes, Nomad stops judging health. Consul keeps checking, but
the resolver doesn't read Consul. So the platform adds `check_restart` to every health check on this
network:

```hcl
check {
  type         = "http"
  path         = "/healthz"
  interval     = "5s"
  timeout      = "2s"
  address_mode = "alloc"
  check_restart {
    limit = 3        # restart after 3 failures in a row,
    grace = "30s"    # which also takes it out of the answers
  }
}
```

## What changed for developers

```toml
[services.web]
port  = 3000
calls = ["api"]      # still required: policy is generated from it

[services.api]
port  = 8080
```

```js
// in web
const res = await fetch("http://api:8080/orders");
```

No environment variable for addresses. The same code runs unchanged in Docker Compose, where the
service name is also the host name.

One example from our own move: a JWT issuer (`iss`) stays the public URL, because it's an identifier,
not an address. Fetching the signing keys can go by name.

## Results

We tried it on a trial scope for about a day before moving real apps:

- **Redeploying a target restarted no callers.** Before, every caller restarted.
- **1,047 requests during a two-replica redeploy, 0 failed.** Old and new instances overlapped for
  about a second.
- With Nomad unreachable for five minutes from one node, the listener kept answering: 31 of 31.
- One endpoint sent 20,000 queries in 11 seconds. The per-caller limit dropped 1,159 of them; another
  tenant's service on the same node got 150 of 150 answers, the slowest in 33 ms.
- A hung listener was restarted by the watchdog at 15 seconds.

## The ~28 seconds we lost

Switching the first node, we took the old resolver off the address, then started the names listener.
App DNS was gone for about 28 seconds.

On the other nodes we did it the other way round: start the listener first (it retries binding the
address every 2 seconds), then take the old resolver off. The gap went under 2 seconds. The runbook now
says: names on, then the old resolver off.

The other lesson was about alerts: no alert fired for the kill or the hang, because the watchdog fixed
both before a two-minute "listener down" rule could. We added an alert that fires on any restart.

## Checklist

1. Single-label names are internal; anything with a dot goes upstream unchanged.
2. Identify the caller by source address, and only where the network guarantees it (on the same node,
   with spoofed sources dropped).
3. `NXDOMAIN` without SOA, empty `AAAA`: no cached "no", no waiting.
4. Exactly one resolver in the app's `resolv.conf`, and it forwards public names.
5. Health from the scheduler, plus `check_restart` for after the deployment.
6. Resolving is not reaching: keep the network policy separate.
7. When switching resolvers: new one on first, old one off second.
8. Alert on restarts, not only on "down for two minutes".

---

*I build Flect at [dotlabs](https://dotlabs.dev). The resolver is part of the open-source
[nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator). Next in this series:
don't hand apps their database passwords.*
