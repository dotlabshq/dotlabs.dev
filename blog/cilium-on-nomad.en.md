---
title: "Running Cilium without Kubernetes, on Nomad"
description: "Cilium can run without Kubernetes: etcd instead of CRDs, policy from files, Nomad's CNI support for the plumbing. The one missing piece is labels, so we wrote a small operator for it. How the setup works, the gotchas, and the config."
date: 2026-12-22
author: hwbates
lang: en
tags: [cilium, nomad, ebpf, networking, devops]
series: "How we build it"
episode: 3
status: published
---

# Running Cilium without Kubernetes, on Nomad

[Flect](https://flect.cloud), our deploy platform, runs on HashiCorp Nomad. Apps from different
customers share the same nodes, so the network between them matters as much as anything else we
build: an app must reach only what it is allowed to reach.

We wanted Cilium for that. Policy is enforced in the kernel with eBPF, by workload identity rather
than by IP address. A sidecar proxy can be bypassed by a process that opens its own socket; a packet
the kernel drops is dropped.

Almost every Cilium guide assumes Kubernetes. We don't run Kubernetes. It turns out Cilium doesn't
need it, with one gap that we had to fill ourselves. This post is how that works.

## Cilium without Kubernetes: the three swaps

In a Kubernetes cluster, Cilium gets three things from the API server: where to keep cluster state,
where policies come from, and which labels a pod has. Without Kubernetes you replace each one.

**1. State goes to etcd.** The agent runs in kvstore mode and keeps identities, nodes and IP state in
a small etcd cluster:

```sh
cilium-agent \
  --enable-k8s=false \
  --kvstore=etcd --kvstore-opt=etcd.config=/etc/cilium-etcd/etcd.yaml \
  --identity-allocation-mode=kvstore \
  --cluster-name=example --cluster-id=1 \
  --ipam=kubernetes --ipv4-range=10.10.1.0/24 \
  --routing-mode=tunnel --tunnel-protocol=vxlan \
  --enable-wireguard \
  --enable-policy=always \
  --static-cnp-path=/etc/cilium/policies
```

`--ipam=kubernetes` sounds wrong here, but with `--ipv4-range` it simply means "hand out addresses
from this node's own range". No Kubernetes is involved. etcd only holds state the agents can rebuild:
losing it costs a re-registration, not data.

We run the agent as a systemd unit that starts the Cilium container, not as a Nomad job. The network
under the scheduler shouldn't depend on the scheduler.

**2. Policy comes from files.** `--static-cnp-path` points at a directory of ordinary
`CiliumNetworkPolicy` documents, the same YAML you would `kubectl apply`. The agent picks up new,
changed and deleted files within seconds. (One trap: it silently skips a file whose name isn't a
lowercase RFC 1123 name.)

**3. Labels: this is the gap.** More on it below.

## Plugging it into Nomad

Nomad supports CNI networks directly. Put `cilium-cni` in Nomad's CNI plugin directory and a conflist
next to it:

```json
{
  "cniVersion": "1.0.0",
  "name": "cilium",
  "plugins": [
    { "type": "cilium-cni" },
    { "type": "portmap", "capabilities": { "portMappings": true }, "snat": true }
  ]
}
```

Restart the Nomad client once so it fingerprints the plugin, and a job can opt in:

```hcl
group "api" {
  meta {
    tenant = "acme"
    app    = "api"
  }

  network {
    mode = "cni/cilium"            # "cilium" is the conflist's name
    port "http" { to = 8080 }
  }

  service {
    name         = "api"
    port         = "http"
    address_mode = "alloc"          # register the endpoint IP, not a host port
    check {
      type         = "http"
      path         = "/health"
      interval     = "10s"
      timeout      = "2s"
      address_mode = "alloc"
    }
  }
}
```

Two lines in there cost us real time:

- **`"cniVersion": "1.0.0"`, not `0.3.1`.** Version 0.3.1 has no CNI `CHECK`. When a Nomad client
  restarts, it checks the networks of the allocations it already runs; without `CHECK` it re-runs
  `ADD`, which fails because the interface already exists, and Nomad kills the allocation. A routine
  client restart took down every Cilium allocation on that node until we changed one number.
- **`address_mode = "alloc"`.** Traffic that comes in through a host port arrives at the app with the
  identity of a remote node, and default-deny policy drops it. Register and health-check the endpoint
  address itself.

## The gap: endpoints without labels

Here is the problem nobody mentions. When `cilium-cni` creates an endpoint for a Nomad allocation, the
endpoint has **no labels**. The CNI plugin only knows how to read Kubernetes pod fields, and there is
no way to pass labels through Nomad's CNI arguments.

An endpoint without labels has the identity `reserved:init`. Under default deny it can reach nothing,
and no policy can tell one workload from another. Every selector in every policy is useless.

The only way to set labels is the agent's local REST API, on a unix socket on each node. So something
on each node has to watch Nomad, find each allocation's endpoint, and write its labels.

## nomad-cilium-operator

That something is [nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator), a
small open-source Go daemon with no dependencies, which we run on every node:

```sh
NCO_META_KEYS=tenant,app \
NCO_REQUIRED_KEYS=tenant \
NCO_K8S_NAMESPACE_FROM=meta:tenant \
NCO_CLUSTER_NAME=default \
NCO_TRUSTED_NAMESPACES=apps \
NCO_NOMAD_TOKEN_FILE=/etc/nomad-cilium-operator/nomad-token \
nomad-cilium-operator
```

What it does on each pass:

1. List the local Cilium endpoints.
2. Map each one to its Nomad allocation. Nomad passes the allocation id as the CNI container id, and
   Cilium records it on the endpoint as `cni-attachment-id`. That is the join key.
3. Read the allocation's group `meta`, keep only the keys you listed, check required keys and allowed
   values.
4. Write them as labels (`nomad:tenant=acme`, `nomad:app=api`) if they differ.

A few design choices matter more than the code:

- **Level-triggered, not event-driven.** It reconciles every second, also follows Nomad's event stream
  to react faster, and resyncs every five minutes. If it misses an event, the next pass fixes it.
- **Fail closed.** A missing required key means no labels, so the endpoint stays at `reserved:init`
  and reaches nothing. The operator never invents a default.
- **A host service, not a Nomad job.** The agent socket can relabel *any* endpoint on the node.
  Mounting it into a job means allowing host volumes for jobs; we'd rather not.

### The namespace trick

Cilium's selectors implicitly require two Kubernetes-shaped labels: a namespace and a cluster. If an
endpoint doesn't have them, no namespaced policy matches it. The operator always writes both, and
takes the namespace from a meta key. We use the **tenant** as the namespace.

That gives us a tenant boundary by default. A namespaced `CiliumNetworkPolicy` selects endpoints in
its own namespace, so a policy written for one tenant does not match another tenant's apps unless a
rule names that tenant:

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: api-accepts-client
  namespace: acme            # the tenant
spec:
  endpointSelector:
    matchLabels: { "nomad:app": api }
  ingress:
    - fromEndpoints:
        - matchLabels: { "nomad:app": client }
```

The labels are only as trustworthy as the job's meta. Whoever can submit a job can write its meta, so
they can claim any tenant. Only the platform may submit jobs in the namespaces the operator trusts,
and `NCO_TRUSTED_NAMESPACES` limits it to those. By default it trusts all of them.

### Two Cilium quirks it works around

- **Label updates are compared by key only.** Change `app=api` to `app=web` and the agent keeps the old
  value. The operator deletes the key first, then sends the full set.
- **`reserved:init` lingers** next to the new labels until a label request arrives that changes
  nothing. So the operator sends its labels twice.

Both came from reading the agent's source after things behaved strangely. They are written up in the
repo's compatibility notes.

## Where policy comes from in Flect

On Flect's newer network, apps declare who they call in `flect.toml`. The platform turns that into one policy per app:
ingress from its callers on its port, egress to its callees on theirs. Before a job is submitted, the
platform waits until every Cilium node has acknowledged the new policy revision. The order is: widen
the policy, deploy, then narrow it.

Services there call each other by name: `http://api:8080`. The operator has an optional small DNS resolver
on each node that answers a single-label name only with instances inside the caller's own tenant and
scope. A name resolving grants nothing, though: if `calls` doesn't allow it, the connection is still
dropped.

## What you give up without Kubernetes

- **Hubble UI** needs a Kubernetes API. The Hubble CLI through Relay works fine, and every drop shows
  the source and destination identity.
- **No upstream promise.** Cilium doesn't promise compatibility for non-Kubernetes use. Pin the
  version and rerun your checks before upgrading.
- **Labels are your job.** That is what the operator is for.

## Checklist

1. Agent in kvstore mode (`--enable-k8s=false`, etcd) as a host service, not a Nomad job.
2. `--enable-policy=always` and policies from `--static-cnp-path`, with lowercase RFC 1123 file names.
3. conflist with `cniVersion` `1.0.0` (anything with CNI `CHECK`), never `0.3.1`.
4. `network { mode = "cni/<name>" }` and `address_mode = "alloc"` for services and checks.
5. Something that writes labels from Nomad meta, failing closed.
6. Namespace label = tenant, so a namespaced policy stays inside its tenant unless a rule names another.
7. `NCO_TRUSTED_NAMESPACES` set to the Nomad namespaces only the platform can submit jobs to.
8. Check what you built: `cilium-dbg endpoint list` shows labels and identity per endpoint.

---

*I build Flect at [dotlabs](https://dotlabs.dev). The operator is open source:
[github.com/dotlabshq/nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator).
Next in this series: service names inside a tenant.*
