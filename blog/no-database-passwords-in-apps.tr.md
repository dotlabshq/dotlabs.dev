---
title: "Uygulamalara veritabanı parolalarını vermeyin: isimle binding'ler, kaynak başına tek kapsamlı kimlik bilgisi"
description: "Flect'te bir uygulamanın ortamında ne veritabanı URL'si, ne Redis parolası, ne de S3 anahtarı var. Tek bir dar token tutuyor ve veritabanını çalışma anında adıyla istiyor. Binding'lerin nasıl çalıştığı, her kimlik bilgisinin nereye erişebildiği ve zorunlu kontrolü açınca ortaya çıkan hata."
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
Token yine de önemli: onu elinde tutan, iptal edilene kadar o uygulamanın binding'lerini çözebilir;
bu yüzden dar tutuluyor.

## Tek token

`FLECT_TOKEN`, platformun bir uygulamanın ortamına koyduğu tek kimlik bilgisi; bu yüzden dar
tutuluyor:

- **Yalnızca binding çözebiliyor.** Yönetim API'si onu kabul etmiyor. Deploy edemiyor, log okuyamıyor,
  bir şey listeleyemiyor.
- **Tek bir kapsama ve tek bir uygulamaya bağlı.** O kapsamın dışında hiçbir şeyi çözemiyor.
- **Her deploy'da yenileniyor.** Eskisi, yeni deployment gönderildikten sonra iptal ediliyor. Gönderim
  başarısız olursa iptal edilen yenisi oluyor.
- **Uygulama silindiğinde iptal ediliyor** ve en geç 90 günde süresi doluyor.

## Her kimlik bilgisi nereye erişiyor

Her binding'in arkasında **tam olarak tek bir kaynağa** kapsamlı bir kimlik bilgisi var:

| Kaynak | Kimlik bilgisi | Erişebildiği |
|---|---|---|
| Veritabanı (libSQL / sqld) | broker'ın imzaladığı bir JWT | tek bir veritabanı namespace'inde okuma ve yazma |
| KV (Valkey) | bir ACL kullanıcısı | tek bir önek altındaki anahtarlar |
| Nesne depolama (Garage) | bir erişim anahtarı | tek bir bucket, sahiplik yetkisi olmadan |

Veritabanı tokenının claim'leri küçük. Tüm yük şu:

```json
{ "p": { "rw": { "ns": ["acme-notesdb-1a2b3c4d"] } } }
```

KV kullanıcısı kendi anahtar önekiyle sınırlı. Yönetim komutları ve anahtarları listeleyen ya da
veritabanı değiştiren komutlar elinden alınmış.

Uygulama isimlerinin tenant kısmını da hiç görmüyor. Namespace, anahtar öneki ve bucket adı tenant'ı
içeriyor ve SDK bunları uygulama adına uyguluyor. Uygulama kodu yalnızca `DB` diyor.

Veritabanı kontrolünü açtığımızda bir uygulamanın içinden test ettik: kendi veritabanı cevap verdi,
komşunun namespace'i "yok" dedi, tokensız istek `401` aldı.

## `uses`: tek bir uygulama içinde en az yetki

Başlarda bir uygulamanın her servisi, uygulamanın her binding'ini çözebiliyordu. Küçük bir frontend
servisi, arkasındaki API ile aynı veritabanı erişimine sahipti.

Artık her servis kullandığı binding'leri listeliyor ve broker onu bu listeye bağlı tutuyor. Listelemediği birini
isteyen servis `403 BINDING_NOT_USED` alıyor ve bu ret, her çözümleme gibi denetim kaydına yazılıyor.

## Platformun kendi sırları oraya nasıl ulaşıyor

Broker'ın gerçek anahtarlara ihtiyacı var: veritabanı tokenlarını imzalayan anahtar, her altyapının
yönetici kimlik bilgileri. Bunlar Vault'tan geliyor. Nomad'ın workload identity'si broker'ın task'ını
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

## Zorunlu kontrolün bulduğu hata

Veritabanı kontrolünü açmak, sessizce orada duran bir hatayı ortaya çıkardı.

`@hono/node-server`'ın `serve()` fonksiyonu global `Request` sınıfını değiştiriyor. SDK'mızın libSQL
sarmalayıcısı `Authorization` başlığını eklemeden önce `input instanceof Request` kontrolü yapıyordu.
hono altında bu kontrol false dönüyor ve başlık sessizce düşüyordu. Hiçbir şey hata vermiyordu, çünkü
veritabanı henüz kontrol etmiyordu. Kontrol etmeye başladığı gün, bir hono uygulamasından gelen her
sorgu `401` alacaktı.

Bunu üretimde değil, geçiş kontrolünde yakaladık. Çözüm, isteği sınıfına göre değil şekline göre
tanımaktı. Ders: **henüz açmadığınız bir güvenlik kontrolü, henüz çalıştırmadığınız bir testtir.** Ona
güvenmeden önce onu gerçek bir yerde açın.

## Listede hâlâ duranlar

- **Rotasyon.** Bugün, 1. aşama dediğimiz yerde, bir binding'in arkasındaki kimlik bilgileri uzun
  ömürlü: kaynak başına veriliyorlar ve henüz döndürülmüyorlar. Token'ı iptal etmek yeni çözümlemeleri
  durdurur; daha önce verilmiş bir kimlik bilgisini iptal etmez. Manifest bir son kullanma zamanı taşıyor
  ve SDK süre dolmadan yeniden çözüyor, ama aynı kimlik bilgisini geri alıyor. 2. aşama, kendiliğinden
  süresi dolan Vault dinamik kimlik bilgileri; broker'ın arayüzü buna göre kurulu, gerisi henüz
  yapılmadı.
- **Dokümanlar.** Genel `flect.toml` referansımız hâlâ eski bağlantı dizesi değişkenlerini anlatıyor.
  Düzeltiyoruz.

## Kontrol listesi

1. Bağlantı sırlarını ortamın dışında tutun. Uygulamaya tek bir dar token verin ve isimle çözün.
2. Token çözer ve başka hiçbir şey yapmaz; onu tek bir uygulamaya bağlayın; her deploy'da yenileyin.
3. Kaynak başına bir kimlik bilgisi, o kaynakla sınırlı: bir namespace, bir anahtar öneki, bir bucket.
4. KV kullanıcılarından listeleme ve veritabanı değiştirmeyi alın (`-keys`, `-scan`, `-select`).
5. İsimlerin tenant kısmını uygulama kodundan gizleyin.
6. Servis başına `uses`, retler denetim kaydında.
7. Platform anahtarları Vault'tan, `secrets/` içinde dosya olarak, `0400` izniyle; job env'de değil.
8. Zorunlu kontrolü erken, gerçek bir ortamda açın: hata bulur.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Serinin sonraki yazısı: bir postmortem,
edge'imizi durduran 1 MiB'lık sertifika deposu.*
