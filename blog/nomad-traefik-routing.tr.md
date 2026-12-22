---
title: "Nomad üzerinde Traefik ile yönlendirme: Consul etiketleri, otomatik TLS ve her deploy'da yaşadığımız 404'ler"
description: "Flect, Nomad kümesindeki uygulamalara HTTP trafiğini Traefik ve Consul etiketleriyle nasıl yönlendiriyor, kendi ve müşterilerin alan adlarına nasıl sertifika alıyor; ve neden her deploy, dört şeyi düzeltene kadar ilgisiz route'ları kısa süreliğine bozdu."
date: 2026-12-22
author: hwbates
lang: tr
tags: [nomad, traefik, consul, tls, devops]
series: "Nasıl yapıyoruz"
episode: 1
status: published
---

# Nomad üzerinde Traefik ile yönlendirme: Consul etiketleri, otomatik TLS ve her deploy'da yaşadığımız 404'ler

Deploy platformumuz [Flect](https://flect.cloud)'i HashiCorp Nomad üzerinde
çalıştırıyoruz. Uygulamanızı bir `flect.toml` dosyasında tanımlıyorsunuz, `flect deploy`
diyorsunuz ve TLS'li bir adrese kavuşuyor. Altta Kubernetes ya da ingress controller yok:
yalnızca Nomad, Consul ve Traefik var.

Bu yazıda bu yönlendirmenin nasıl çalıştığını, kopyalayabileceğiniz konfigürasyonla anlatıyorum.
Bir de her deploy'un *başka* uygulamaların route'larını bir buçuk dakikaya kadar bozduğu hatayı.

## Bir isteğin yolu

```
ziyaretçi
  → DNS (uygulama adresi → yük dengeleyici)
  → yük dengeleyici (TCP 80/443) → her node'da bir tane, üç Traefik "edge"
  → Consul catalog etiketlerinden eşleşen Traefik router'ı
  → Consul: yalnızca sağlık kontrolünü geçen instance'lar
  → uygulamayı çalıştıran Nomad allocation'ı
```

Edge'ler durum (state) tutmuyor. Dördüncü bir Traefik, *issuer*, dışarıdan trafik almıyor:
Let's Encrypt ile konuşan tek instance o (aşağıda anlatıyorum).

## Route'lar, Nomad servisinin etiketleri

Traefik'in Consul catalog sağlayıcısı router'ları servis etiketlerinden okuyor. Yani bir route,
uygulamayı çalıştıran Nomad job'ının bir parçası:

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

Traefik tarafında da yalnızca sağlayıcı gerekiyor:

```yaml
providers:
  consulCatalog:
    prefix: traefik
    exposedByDefault: false   # traefik.enable=true demeyen hiçbir şey dışarı açılmaz
    watch: true               # bkz. "Düzeltme 4"
    refreshInterval: 5s
```

Birden fazla servis aynı adresi yol (path) ile paylaşabiliyor. Flect bunları şöyle yazıyor:

```
traefik.http.routers.shop-api.rule=Host(`shop.example.com`) && (Path(`/v1/orders`) || PathPrefix(`/v1/orders/`))
traefik.http.routers.shop-api.priority=110
traefik.http.routers.shop-api.middlewares=shop-api-strip
traefik.http.middlewares.shop-api-strip.stripprefix.prefixes=/v1/orders
```

Zor yoldan öğrendiğimiz iki ayrıntı:

- **`PathPrefix(x)` değil, `Path(x) || PathPrefix(x/)`.** Çıplak bir `PathPrefix(/v1/order)`,
  `/v1/orders-export` ile de eşleşir. Önekin bir segment sınırında bitmesini sağlayın.
- **Öncelikleri kendiniz verin.** Traefik'in varsayılan önceliği kuralın uzunluğu. Yalnızca
  adres eşleyen uzun bir `Host(...)` kuralı, aynı adresteki kısa bir path router'ını geçip onun
  trafiğini yutabiliyor. Biz sabitliyoruz: yalnızca adres eşleyen router'lar `1`, path
  router'ları `100 + önek uzunluğu` (en uzun önek kazansın diye), HTTP→HTTPS yönlendirmesi
  `100000`, ACME doğrulaması `200000`.

## Sertifikalar: tek issuer, iki doğrulama yöntemi

Her router, sertifikasını hangi resolver'ın alacağını söylüyor:

```yaml
certificatesResolvers:
  letsencrypt:          # DNS-01, kendi yönettiğimiz alan adları için
    acme:
      storage: /data/acme.json
      dnsChallenge:
        provider: cloudflare
  letsencrypt-http:     # HTTP-01, müşterilerin kendi alan adları için
    acme:
      storage: /data/acme.json
      httpChallenge:
        entryPoint: web
```

Kendi alan adlarımızda DNS-01 çalışıyor, çünkü DNS API'si elimizde. Müşterinin kendi alan adı
bize bir CNAME ile geliyor; verebileceğimiz tek kanıt HTTP-01.

Neden her edge değil de tek bir issuer ACME yapıyor? Üç edge'in her biri aynı sertifikayı
Let's Encrypt'ten isterse limitin üç katını harcar ve birbirinden kopan üç ayrı `acme.json`
oluşur. Bu yüzden ACME'yi yalnızca issuer çalıştırıyor. Edge'lerle aynı Consul catalog'u okuyor,
her `certresolver`'ı görüyor, sertifikayı alıyor ya da yeniliyor. Hazır sertifikalar edge'lere
kopyalanıyor; edge'ler onları yalnızca okuyor.

Bu tasarımda HTTP-01'in bir tuzağı var: Let's Encrypt
`http://müşteri-alanadı/.well-known/acme-challenge/...` adresini çağırıyor ve bu istek issuer'a
değil, *bir edge'e* düşüyor. Çözüm, issuer'ın kendi servisinde etiketle tanımlanan bir route:

```
traefik.enable=true
traefik.http.routers.acme-challenge.rule=PathPrefix(`/.well-known/acme-challenge/`)
traefik.http.routers.acme-challenge.entrypoints=web
traefik.http.routers.acme-challenge.priority=200000
```

`200000` önceliği onu edge'lerin HTTP→HTTPS yönlendirmesinin (`100000`) üstüne koyuyor;
doğrulama isteği yönlendirilmek yerine düz HTTP üzerinden cevaplanıyor.

## Hata: her deploy, dokunmadığı route'ları bozuyordu

Bir gün tek bir web uygulamasının yeni sürümünü deploy ettik. Başka hiçbir şey değişmemişti.
Aynı adresteki *diğer* servislerin path'leri yaklaşık 40 saniye boyunca 404 ve 502 döndü.
Ertesi gün 90 saniye. Birkaç gün sonra bir uygulamaya tek bir servis eklemek, diğer üç path'i
54–74 saniye boyunca düşürdü.

Tek bir hata değildi. Üst üste binmiş dört hataydı.

**1. Eski instance, yenisi hazır olmadan gidiyordu.** Tek replika ve Nomad'ın varsayılan
rolling update'i ile önce eski allocation duruyordu. Servis Consul'dan kayboluyor, Traefik
router'ını siliyor ve path, eşleşen bir sonraki router'a düşüyordu: adresin genel yakalayıcısına.
404.

**2. Instance'lar, Traefik hâlâ onlara trafik gönderirken ölüyordu.** Bir allocation durduğunda
Consul'dan hemen çıkıyor ama Traefik bunu ancak bir sonraki yenilemede öğreniyor. Aradaki
istekler artık olmayan bir sürece gidiyordu. 502.

**3. Bir yeniden başlatma zinciri.** Uygulamalarımız birbirini bir env dosyasına yazılan
adreslerle buluyordu:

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

`shop-api` yeni bir porta taşındığında onu çağıran her servis dosyayı yeniden üretip
**yeniden başlıyordu**, ve her yeniden başlatma Consul'dan çıkıp geri girmek demekti. Tek bir
servisi deploy etmek, değişmemiş servislerin path'lerini böyle düşürüyordu. (Birbirini çağıran
iki servis bir keresinde birbirini sonsuz döngüde yeniden başlattı.)

**4. Traefik 15 saniye geriden geliyordu.** `watch` olmadan Consul catalog sağlayıcısı 15
saniyede bir soruyor. Her "gitti" ve her "geldi", yukarıdakilerin üstüne 15 saniyeye kadar geç
fark ediliyordu.

## Düzeltmeler

**Düzeltme 1 — canary deploy.** Yeni sürümü eskisinin yanında başlat, sağlıklı olunca geç:

```hcl
update {
  max_parallel     = 1
  canary           = 1        # = replika sayısı
  auto_promote     = true
  auto_revert      = true
  min_healthy_time = "10s"
  healthy_deadline = "3m"
}
```

(Sabit port kullanan ya da tek yazarlı volume'ü olan job'larda mümkün değil; onlar rolling
update ile kalıyor.)

**Düzeltme 2 — Consul'dan çıktıktan sonra da cevap vermeye devam et.**

```hcl
task "app" {
  shutdown_delay = "5s"
}
```

Nomad servisin kaydını siliyor, beş saniye bekliyor, *sonra* görevi durduruyor. 5 saniyelik
sağlık kontrolü aralığıyla birlikte (önceden 15 saniyeydi) 502 penceresi kapanıyor.

**Düzeltme 3 — zinciri yavaşlat.** Template'e eklenen bir `wait`, art arda gelen değişiklikleri
tek bir üretime topluyor; bir bağımlılığın yerinde yeniden başlaması artık onu çağıranları
yeniden başlatmıyor:

```hcl
wait {
  min = "20s"
  max = "120s"
}
```

**Düzeltme 4 — `watch: true`.** `watch` ile Traefik, Consul'un blocking query'lerini kullanıyor
ve bir değişikliği on beş saniye yerine yaklaşık bir saniyede görüyor. `refreshInterval: 5s`
yedek olarak kalıyor. Traefik'i Consul ile kullanıyorsanız ve bu yazıdan sonra tek bir satır
değiştirecekseniz, bu satır olsun.

## Hâlâ mükemmel olmayan

Düzeltme 3 zinciri yavaşlatıyor, ortadan kaldırmıyor. Bağımlılıklarının adreslerini template ile
alan bir servis, bağımlılığı gerçekten taşındığında hâlâ yeniden başlıyor; eski ağ kurulumumuzda
bu hâlâ 12 saniyeye kadar bir kesinti olarak görünüyor. Asıl çözüm, adres enjekte etmeyi
tamamen bırakıp servisleri sabit bir isimle çağırmak. Flect yeni ağında böyle çalışıyor; bu,
serinin ilerideki bir yazısının konusu.

## Kontrol listesi

Nomad job'larına Traefik ve Consul ile yönlendirme yapıyorsanız:

1. `consulCatalog` sağlayıcısında `watch: true`.
2. Replika sayısına eşit `canary`, `auto_promote` ve `auto_revert` ile.
3. Traefik arkasındaki her görevde birkaç saniyelik `shutdown_delay`.
4. Sağlık kontrolü 15 saniyede bir değil, birkaç saniyede bir.
5. Açık router öncelikleri; path öneklerini `Path(x) || PathPrefix(x/)` ile sınırlayın.
6. Her edge'de değil, tek bir ACME issuer; `/.well-known/acme-challenge/` isteklerini
   HTTP→HTTPS yönlendirmesinin üstünde ona yönlendirin.
7. Başka servislerin adreslerini üreten template'lerde `change_mode = "restart"` kullanmaktan
   kaçının, ya da en azından bir `wait` verin.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Serinin sonraki yazısı: Nomad'da
`memory` ve `memory_max` ile bellek overcommit'i.*
