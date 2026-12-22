---
title: "Routing on Nomad with Traefik: Consul tags, automatic TLS, and the 404s we shipped with every deploy"
description: "How Flect routes HTTP to apps on a Nomad cluster with Traefik and Consul tags, gets certificates for its own and customers' domains, and why every deploy briefly broke unrelated routes until we fixed four things."
date: 2026-12-22
author: hwbates
lang: en
tags: [nomad, traefik, consul, tls, devops]
series: "How we build it"
episode: 1
status: published
---

# Routing on Nomad with Traefik: Consul tags, automatic TLS, and the 404s we shipped with every deploy

We run [Flect](https://flect.cloud), our deploy platform, on HashiCorp Nomad. You describe an
app in a `flect.toml`, run `flect deploy`, and it gets a URL with TLS. Underneath there is no
Kubernetes and no ingress controller: just Nomad, Consul and Traefik.

This post shows how that routing works, with the config you can copy, and the bug that made
every deploy break *other* apps' routes for up to a minute and a half.

## The path of a request

```
visitor
  → DNS (app host → load balancer)
  → load balancer (TCP 80/443) → three Traefik "edge" instances, one per node
  → Traefik router, matched from Consul catalog tags
  → Consul: only instances with a passing health check
  → the Nomad allocation running the app
```

The edges hold no state. A fourth Traefik instance, the *issuer*, takes no public traffic: it is
the only one that talks to Let's Encrypt (more on that below).

## Routes are tags on the Nomad service

Traefik's Consul catalog provider reads routers from service tags. So a route is just part of the
Nomad job that runs the app:

```hcl
service {
  name     = "shop-web"
  port     = "http"
  provider = "consul"
  tags = [
    "traefik.enable=true",
    "traefik.http.routers.shop-web.rule=Host(`shop.example.com`)",
    "traefik.http.routers.shop-web.priority=1",
    "traefik.http.routers.shop-web.entrypoints=websecure",
    "traefik.http.routers.shop-web.tls=true",
    "traefik.http.routers.shop-web.tls.certresolver=letsencrypt",
  ]
  check {
    type     = "http"
    path     = "/healthz"
    interval = "5s"
    timeout  = "3s"
  }
}
```

and Traefik only needs the provider:

```yaml
providers:
  consulCatalog:
    prefix: traefik
    exposedByDefault: false   # nothing is public unless it says traefik.enable=true
    watch: true               # see "Fix 4"
    refreshInterval: 5s
```

Several services can share one host by path. Flect writes those as:

```
traefik.http.routers.shop-api.rule=Host(`shop.example.com`) && (Path(`/v1/orders`) || PathPrefix(`/v1/orders/`))
traefik.http.routers.shop-api.priority=110
traefik.http.routers.shop-api.middlewares=shop-api-strip
traefik.http.middlewares.shop-api-strip.stripprefix.prefixes=/v1/orders
```

Two details we learned the hard way:

- **`Path(x) || PathPrefix(x/)`, not `PathPrefix(x)`.** A bare `PathPrefix(/v1/order)` also
  matches `/v1/orders-export`. Bound the prefix at a segment.
- **Set priorities yourself.** Traefik's default priority is the length of the rule. A long
  `Host(...)` rule on a host-only router can outrank a short path router on the same host and
  swallow its traffic. We pin them: host-only routers at `1`, path routers at `100 + length of
  the prefix` (so the longest prefix wins), the HTTP→HTTPS redirect at `100000`, and the ACME
  challenge at `200000`.

## Certificates: one issuer, two challenges

Every router says which resolver gets its certificate:

```yaml
certificatesResolvers:
  letsencrypt:          # DNS-01, for zones we control
    acme:
      storage: /data/acme.json
      dnsChallenge:
        provider: cloudflare
  letsencrypt-http:     # HTTP-01, for customers' own domains
    acme:
      storage: /data/acme.json
      httpChallenge:
        entryPoint: web
```

DNS-01 works for our own zones because we hold their DNS API. A customer's own domain points at
us with a CNAME, so the only proof we can give is HTTP-01.

Why one issuer instead of every edge doing ACME? Three edges each asking Let's Encrypt for the
same certificate is three times the rate limit and three `acme.json` files that drift apart. So
only the issuer runs ACME. It reads the same Consul catalog as the edges, sees every
`certresolver`, and obtains or renews. The finished certificates are copied out to the edges,
which only ever read them.

HTTP-01 has a catch with that design: Let's Encrypt calls
`http://customer-domain/.well-known/acme-challenge/...`, and that request lands on *an edge*, not
on the issuer. The fix is a route, declared as tags on the issuer's own service:

```
traefik.enable=true
traefik.http.routers.acme-challenge.rule=PathPrefix(`/.well-known/acme-challenge/`)
traefik.http.routers.acme-challenge.entrypoints=web
traefik.http.routers.acme-challenge.priority=200000
```

Priority `200000` puts it above the edges' HTTP→HTTPS redirect (`100000`), so the challenge is
answered over plain HTTP instead of being redirected.

## The bug: every deploy broke routes it did not touch

One day we deployed a new version of one web app. Nothing else changed. For about 40 seconds,
paths of *other* services on the same host answered 404 and 502. The next day, 90 seconds. A few
days later, adding one service to an app took three other paths down for 54–74 seconds each.

It was not one bug. It was four, stacked.

**1. The old instance left before the new one was ready.** With one replica and Nomad's default
rolling update, the old allocation stopped first. The service vanished from Consul, Traefik
removed its router, and its path fell through to the next matching router: the host's catch-all.
404.

**2. Instances died while Traefik still sent them traffic.** When an allocation stops, it leaves
Consul at once, but Traefik only learns that on its next refresh. Requests in between went to a
process that was gone. 502.

**3. A restart chain.** Our apps found each other through addresses rendered into an env file:

```hcl
template {
  data        = <<EOT
API_URL={{ with service "shop-api" }}{{ with index . 0 }}http://{{ .Address }}:{{ .Port }}{{ end }}{{ end }}
EOT
  destination = "secrets/siblings.env"
  env         = true
  change_mode = "restart"
}
```

When `shop-api` moved to a new port, every caller re-rendered the file and **restarted**, and each
restart was its own trip out of and back into Consul. That is how deploying one service took down
paths of services that had not changed. (Two services that called each other once restarted each
other in a loop.)

**4. Traefik was 15 seconds behind.** Without `watch`, the Consul catalog provider polls every
15 seconds. Every "gone" and every "back" was seen up to 15 seconds late, on top of everything
above.

## The fixes

**Fix 1 — canary deploys.** Start the new version next to the old one and switch when it is
healthy:

```hcl
update {
  max_parallel     = 1
  canary           = 1        # = the number of replicas
  auto_promote     = true
  auto_revert      = true
  min_healthy_time = "10s"
  healthy_deadline = "3m"
}
```

(Not possible for jobs on static ports or with a single-writer volume; those keep a rolling
update.)

**Fix 2 — keep answering after leaving Consul.**

```hcl
task "app" {
  shutdown_delay = "5s"
}
```

Nomad deregisters the service, waits five seconds, *then* stops the task. Together with a 5 s
health-check interval (it was 15 s), the window for a 502 closes.

**Fix 3 — damp the restart chain.** A `wait` on the template folds a burst of changes into one
render, and an in-place restart of a dependency no longer restarts its callers:

```hcl
wait {
  min = "20s"
  max = "120s"
}
```

**Fix 4 — `watch: true`.** With `watch`, Traefik uses Consul blocking queries and sees a change
in about a second instead of up to fifteen. `refreshInterval: 5s` stays as a fallback. If you run
Traefik on Consul and change one line after reading this, make it this one.

## What is still not perfect

Fix 3 damps the chain; it does not remove it. A service that gets its dependencies' addresses
through a template still restarts when a dependency really moves, and on our older network setup
that still shows as a gap of up to about 12 seconds. The real fix is to stop injecting addresses
at all and call services by a stable name. That is how Flect works on its newer network, and it
is the subject of a later post in this series.

## Checklist

If you route to Nomad jobs with Traefik and Consul:

1. `watch: true` on the `consulCatalog` provider.
2. `canary` equal to the replica count, with `auto_promote` and `auto_revert`.
3. `shutdown_delay` of a few seconds on every task behind Traefik.
4. Health checks every few seconds, not every 15.
5. Explicit router priorities; bound path prefixes with `Path(x) || PathPrefix(x/)`.
6. One ACME issuer, not one per edge; route `/.well-known/acme-challenge/` to it above your
   HTTP→HTTPS redirect.
7. Avoid `change_mode = "restart"` on templates that render other services' addresses, or at least
   give them a `wait`.

---

*I build Flect at [dotlabs](https://dotlabs.dev). Next in this series: overcommitting memory on
Nomad with `memory` and `memory_max`.*
