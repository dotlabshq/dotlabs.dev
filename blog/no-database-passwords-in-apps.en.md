---
title: "Don't hand apps their database passwords: bindings by name, one scoped credential per resource"
description: "On Flect, an app's environment holds no database URL, no Redis password and no S3 key. It holds one narrow token and asks for its database by name at runtime. How bindings work, what each credential can reach, and the bug that enforcement turned up."
date: 2026-12-22
author: hwbates
lang: en
tags: [security, secrets, nomad, sqlite, devops]
series: "How we build it"
episode: 5
status: published
---

# Don't hand apps their database passwords: bindings by name, one scoped credential per resource

The usual way to give an app a database is an environment variable: `DATABASE_URL=postgres://user:pass@host/db`.
It's simple, and the secret ends up everywhere: in the job spec, in `docker inspect`, in a debug dump
of `process.env`, in a crash report, in a teammate's `.env` file.

On [Flect](https://flect.cloud), our deploy platform, an app's environment holds no database URL, no
Redis password and no S3 key. This post is how that works.

## Bindings: ask by name

An app declares its resources in `flect.toml`, each under a **binding name**, and each service says
which bindings it uses:

```toml
[[databases]]
binding = "DB"
id      = "res_ab12cd"

[[kv]]
binding = "CACHE"
id      = "res_ef34gh"

[[stores]]
binding = "FILES"
id      = "res_ij56kl"

[services.api]
port = 3000
uses = ["DB", "CACHE", "FILES"]
```

In code, it asks for them by that name:

```ts
import { createEnv } from "@dotlabshq/flect-sdk"

const env   = createEnv()              // reads FLECT_BROKER_URL and FLECT_TOKEN
const db    = await env.db("DB")       // @libsql/client
const cache = await env.kv("CACHE")    // ioredis
const files = await env.store("FILES") // @aws-sdk/client-s3
```

The SDK returns the official clients, so the rest of the code is ordinary libSQL, Redis and S3 code.
If you have used bindings on Cloudflare Workers, this will feel familiar. That was the idea.

## What the container actually holds

```
FLECT_BROKER_URL=https://broker.example
FLECT_TOKEN=<opaque runtime token>
NODE_ENV=production
```

plus the app's own settings and secrets. No connection strings, no passwords, no keys.

When the app calls `env.db("DB")`, the SDK sends its token to the platform's broker and gets back a
**manifest**: where to connect and with what. The connection details live only in the process's
memory, inside the SDK's cache and the client object. Dump the environment and you find the token,
not the credentials. The token still matters: whoever holds it can resolve that app's bindings until
it is revoked, so it is kept narrow.

## The one token

`FLECT_TOKEN` is the only credential the platform puts in an app's environment, so it is kept narrow:

- **It can only resolve bindings.** The management API doesn't accept it. It can't deploy, read logs
  or list anything.
- **It is bound to one scope and one app.** It cannot resolve anything outside that scope.
- **It is replaced on every deploy.** The old one is revoked once the new deployment is submitted. If
  the submit fails, the new one is revoked instead.
- **It is revoked when the app is deleted**, and it expires after 90 days at most.

## What each credential can reach

Behind every binding is a credential scoped to **exactly one resource**:

| Resource | Credential | Reaches |
|---|---|---|
| Database (libSQL / sqld) | a JWT signed by the broker | read and write on one database namespace |
| KV (Valkey) | an ACL user | keys under one prefix |
| Object storage (Garage) | an access key | one bucket, without owner rights |

The database token's claims are small. This is the whole payload:

```json
{ "p": { "rw": { "ns": ["acme-notesdb-1a2b3c4d"] } } }
```

The KV user is limited to its key prefix. Administrative commands, and the commands that list keys or
switch databases, are taken away.

The app also doesn't see the tenant part of its names. The namespace, the key prefix and the bucket
name all carry the tenant, and the SDK applies them for the app. App code just says `DB`.

When we turned on the database check, we tested it from inside an app: its own database answered, a
neighbour's namespace answered "doesn't exist", and no token got `401`.

## `uses`: least privilege inside one app

Early on, any service of an app could resolve any of the app's bindings. A small frontend service had
the same database access as the API behind it.

Now each service lists the bindings it uses, and the broker holds it to that list. A service asking for one it
didn't list gets `403 BINDING_NOT_USED`, and that refusal is written to the audit log like every
resolve.

## How the platform's own secrets get there

The broker needs real keys: the key that signs database tokens, the admin credentials for each
substrate. Those come from Vault. Nomad's workload identity logs the broker's task in to Vault, and
Nomad templates write the keys as files into the task's `secrets/` directory, readable only by the
task:

```hcl
template {
  data        = <<EOT
{{- with secret "secret/data/example/signing" }}{{ .Data.data.key }}{{- end }}
EOT
  destination = "secrets/signing.pem"
  perms       = "0400"
}

vault {
  role = "example-broker"
}
```

The event log, which is our source of truth, stores references to secrets, not the secrets
themselves.

## The bug enforcement found

Turning the database check on exposed a bug that had been sitting there quietly.

`@hono/node-server`'s `serve()` replaces the global `Request` class. Our SDK's libSQL wrapper checked
`input instanceof Request` before adding the `Authorization` header. Under hono that check was false,
and the header was silently dropped. Nothing failed, because the database wasn't checking yet. The day
it started checking, every query from a hono app would have got `401`.

We caught it in the rollout check, not in production. The fix was to recognise a request by its shape
instead of its class. The lesson: **a security check you haven't turned on yet is also a test you
haven't run yet.** Turn it on somewhere real before you depend on it.

## What's still on the list

- **Rotation.** Today, in what we call Phase 1, the credentials behind a binding are long-lived: they
  are issued per resource and are not rotated yet. Revoking the token stops new resolves; it does not
  cancel a credential that was already handed out. The manifest carries an expiry and the SDK resolves
  again before it runs out, but it gets the same credential back. Phase 2 is Vault dynamic credentials
  that expire on their own; the broker's interface is built for it, the rest is not done yet.
- **The docs.** Our public `flect.toml` reference still describes the old connection-string
  variables. We are fixing that.

## Checklist

1. Keep connection secrets out of the environment. Give the app one narrow token and resolve by name.
2. The token resolves and does nothing else; tie it to one app; replace it on every deploy.
3. One credential per resource, scoped to that resource: a namespace, a key prefix, a bucket.
4. Take listing and switching away from KV users (`-keys`, `-scan`, `-select`).
5. Hide the tenant part of names from app code.
6. Per-service `uses`, with refusals audited.
7. Platform keys from Vault as files in `secrets/`, mode `0400`, rather than in job env.
8. Turn enforcement on in a real environment early: it finds bugs.

---

*I build Flect at [dotlabs](https://dotlabs.dev). Next in this series: a postmortem, the 1 MiB
certificate store that stopped our edge.*
