---
title: "Uygulamalara veritabanı parolalarını vermeyin: isimle binding'ler, kaynak başına tek kapsamlı kimlik bilgisi"
description: "Flect'te bir uygulamanın ortamında ne veritabanı URL'si, ne Redis parolası, ne de S3 anahtarı var. Tek bir dar token tutuyor ve veritabanını çalışma anında adıyla istiyor. Binding'lerin nasıl çalıştığı ve her kimlik bilgisinin nereye erişebildiği."
date: 2026-12-22
author: hwbates
lang: tr
tags: [security, secrets, nomad, sqlite, devops]
series: "Nasıl yapıyoruz"
episode: 5
status: published
---

# Uygulamalara veritabanı parolalarını vermeyin: isimle binding'ler, kaynak başına tek kapsamlı kimlik bilgisi

Bir uygulamaya veritabanı vermenin alışılmış yolu bir ortam değişkeni:
`DATABASE_URL=postgres://user:pass@host/db`. Basit, ve sır her yere dağılıyor: job tanımına,
`docker inspect` çıktısına, `process.env`'in bir debug dökümüne, bir hata raporuna, bir takım
arkadaşının `.env` dosyasına.

Deploy platformumuz [Flect](https://flect.cloud)'te bir uygulamanın ortamında ne veritabanı URL'si, ne
Redis parolası, ne de S3 anahtarı var. Bu yazı bunun nasıl çalıştığını anlatıyor.

## Binding'ler: adıyla iste

Bir uygulama kaynaklarını `flect.toml`'da, her birini bir **binding adı** altında beyan ediyor; her
servis de hangi binding'leri kullandığını söylüyor:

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

Kodda onları bu adla istiyor:

```ts
import { createEnv } from "@dotlabshq/flect-sdk"

const env   = createEnv()              // FLECT_BROKER_URL ve FLECT_TOKEN'ı okur
const db    = await env.db("DB")       // @libsql/client
const cache = await env.kv("CACHE")    // ioredis
const files = await env.store("FILES") // @aws-sdk/client-s3
```

SDK resmi istemcileri döndürüyor; kodun geri kalanı sıradan libSQL, Redis ve S3 kodu. Cloudflare
Workers'ta binding kullandıysanız tanıdık gelecek. Amaç da buydu.

## Container'da gerçekte ne var

```
FLECT_BROKER_URL=https://broker.example
FLECT_TOKEN=<opak çalışma tokenı>
NODE_ENV=production
```

artı uygulamanın kendi ayarları ve sırları. Bağlantı dizesi yok, parola yok, anahtar yok.

Uygulama `env.db("DB")` dediğinde SDK tokenını platformun broker'ına gönderiyor ve bir **manifest**
alıyor: nereye ve neyle bağlanacağı. Bağlantı bilgileri yalnızca sürecin belleğinde, SDK'nın
önbelleğinde ve istemci nesnesinde yaşıyor. Ortamı dökün; kimlik bilgilerini değil, token'ı bulursunuz.

## Tek token

`FLECT_TOKEN`, platformun bir uygulamanın ortamına koyduğu tek kimlik bilgisi; bu yüzden dar
tutuluyor:

- **Yalnızca binding çözebiliyor.** Yönetim API'si onu kabul etmiyor. Deploy edemiyor, log okuyamıyor,
  bir şey listeleyemiyor.
- **Tek bir kapsama ve tek bir uygulamaya bağlı.** O kapsamın dışında hiçbir şeyi çözemiyor.
- **Her deploy'da yenileniyor.** Eskisi, yeni deployment gönderildikten sonra iptal ediliyor. Gönderim
  başarısız olursa iptal edilen yenisi oluyor.
- **Uygulama silindiğinde iptal ediliyor** ve süresi doluyor.

## Her kimlik bilgisi nereye erişiyor

Her binding'in arkasında **tam olarak tek bir kaynağa** kapsamlı bir kimlik bilgisi var:

| Kaynak | Kimlik bilgisi | Erişebildiği |
|---|---|---|
| Veritabanı (libSQL / sqld) | broker'ın imzaladığı bir JWT | tek bir veritabanı namespace'inde okuma ve yazma |
| KV (Valkey) | bir ACL kullanıcısı | tek bir önek altındaki anahtarlar |
| Nesne depolama (Garage) | bir erişim anahtarı | tek bir bucket, sahiplik yetkisi olmadan |

KV kullanıcısı kendi anahtar önekiyle sınırlı. Yönetim komutları ve anahtarları listeleyen ya da
veritabanı değiştiren komutlar elinden alınmış.

Uygulama isimlerinin tenant kısmını da görmüyor. Uygulama kodu yalnızca `DB` diyor.

## `uses`: tek bir uygulama içinde en az yetki

Her servis kullandığı binding'leri listeliyor ve broker onu bu listeye bağlı tutuyor. Listelemediği birini
isteyen servis `403 BINDING_NOT_USED` alıyor ve bu ret, her çözümleme gibi denetim kaydına yazılıyor.

## Platformun kendi sırları oraya nasıl ulaşıyor

Platformun kendi anahtarları Vault'tan geliyor. Nomad'ın workload identity'si broker'ın task'ını
Vault'a giriş yaptırıyor; Nomad template'leri de anahtarları task'ın `secrets/` dizinine, yalnızca
task'ın okuyabileceği dosyalar olarak yazıyor:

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

Gerçeğin kaynağı olan olay kaydı, sırların kendisini değil, onlara referansları tutuyor.

## Kontrol listesi

1. Bağlantı sırlarını ortamın dışında tutun. Uygulamaya tek bir dar token verin ve isimle çözün.
2. Token çözer ve başka hiçbir şey yapmaz; onu tek bir uygulamaya bağlayın; her deploy'da yenileyin.
3. Kaynak başına bir kimlik bilgisi, o kaynakla sınırlı: bir namespace, bir anahtar öneki, bir bucket.
4. KV kullanıcılarından listeleme ve veritabanı değiştirmeyi alın.
5. İsimlerin tenant kısmını uygulama kodundan gizleyin.
6. Servis başına `uses`, retler denetim kaydında.
7. Platform anahtarları Vault'tan, `secrets/` içinde dosya olarak, `0400` izniyle; job env'de değil.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Serinin sonraki yazısı: [ajanların kontrolü
kaybetmeden iş üstlenmesi](https://dotlabs.dev/tr/blog/agents-claim-work/).*
