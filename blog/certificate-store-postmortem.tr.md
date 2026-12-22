---
title: "Postmortem: 1 MiB'lık bir dizin üç edge proxy'mizin üçünü de durdurdu"
description: "15 Aralık'ta tek bir yeni TLS sertifikası, edge'imizdeki tüm Traefik instance'larını yaklaşık 35 saniyeliğine düşürdü. Sebep, çoğu kişinin hiç bakmadığı bir Nomad varsayılanıydı: bir task'ın secrets/ dizininin arkasındaki 1 MiB'lık tmpfs. Zaman çizelgesi, kök neden, düzeltme ve kendi job'larınızı nasıl kontrol edeceğiniz."
date: 2026-12-22
author: hwbates
lang: tr
tags: [nomad, traefik, postmortem, sre, devops]
series: "Nasıl yapıyoruz"
episode: 6
status: published
---

# Postmortem: 1 MiB'lık bir dizin üç edge proxy'mizin üçünü de durdurdu

15 Aralık 2026, 11:28 UTC'de deploy platformumuz [Flect](https://flect.cloud)'in edge'indeki tüm
Traefik instance'ları aynı anda durdu. Yaklaşık 35 saniye boyunca load balancer'ın sağlıklı bir
backend'i yoktu ve arkasındaki her site ve API hata verdi. Sonra proxy'ler kendiliğinden geri geldi.

Proxy'lerde, node'larda ya da ağda bir sorun yoktu. Sebep tek bir Nomad varsayılanıydı: aksini
söylemezseniz bir task'ın `secrets/` dizini 1 MiB'lık bir tmpfs.

## Özet

- **Etki:** yaklaşık 35 saniye sağlıklı edge yok. Tüm genel HTTP(S) trafiği başarısız oldu. Veri
  kaybı olmadı.
- **Tetikleyici:** bir test deploy'u yeni bir genel hostname ekledi, bu yüzden yeni bir TLS sertifikası
  alındı.
- **Kök neden:** her edge ~600 KiB'lık TLS yapılandırma dosyasını yalnızca 1 MiB'ı olan bir dizine
  yeniden üretti. Yazma `ENOSPC` ile başarısız oldu ve Nomad task'ı durdurdu. Büyük ihtimalle dosyayı
  değiştirmek, aynı anda hem eski hem yeni kopyaya yer gerektiriyor.
- **Neden üçü birden:** üç edge de aynı dosyayı aynı girdiden üretiyor, bu yüzden hepsi aynı anda
  yeniden üretti.
- **Düzeltme:** `resources { secrets = 16 }`. Aynı akşam yayına alındı ve gerçek bir sertifika
  değişikliğiyle doğrulandı.

## Arka plan: edge sertifikalarını nasıl alıyor

Bir load balancer'ın arkasında, her node'da bir tane olmak üzere üç durumsuz Traefik instance'ı
çalıştırıyoruz (yönlendirmeyi 1. bölüm anlatıyor). Ayrı bir sertifika alıcısı Let's Encrypt'ten
sertifikaları alıyor. Her edge onları, Traefik için tüm sertifikaları içeren tek bir TLS yapılandırma
dosyası üreten bir Nomad `template`'i üzerinden alıyor. Traefik o dosyayı izliyor ve değişince yeniden
yüklüyor.

Herhangi bir sertifika değiştiğinde template bütün dosyayı her edge'de yeniden üretiyor. Bu bilinçli
bir tasarım: edge'ler aynı kalıyor ve hiçbiri sertifika alıcısına bir şey sormak zorunda kalmıyor.

## Zaman çizelgesi (UTC, 15 Aralık 2026)

| Zaman | Ne oldu |
|---|---|
| 11:28'den kısa süre önce | Bir test deploy'u yeni bir genel hostname ekliyor. Sertifika alıcısı onun için bir sertifika alıyor. |
| **11:28:06** | Üç edge de TLS dosyasını yeniden üretiyor (599 KiB). Yazma `ENOSPC` ile başarısız oluyor. Nomad üçünde de Traefik task'ını durduruyor. |
| ~11:28:40 | Edge'ler kendiliğinden geri geliyor. Toplam: yaklaşık 35 saniye. |
| 11:33 | Kök neden yazıya döküldü, düzeltme hazırlandı. Yayına girene kadar: genel hostname ekleyen ya da kaldıran deploy yok. |
| 18:43–18:45 | Düzeltme node node yayına alındı. |
| 18:45:28 | Doğrulama: gerçek bir sertifika değişikliği (eski, kullanılmayan bir sertifika kaldırıldı). |
| 18:45:33 | Üç edge de dosyayı yeniden üretiyor. Hata yok, yeniden başlatma yok. |

## Kök neden

**1. `secrets/` varsayılan olarak küçük.** Her Nomad task'ının bir `secrets/` dizini var. Linux'ta
bir tmpfs: bellekte ve diskin dışında tutuluyor, sırlar için doğru yer olmasının sebebi de bu. Job
aksini söylemezse boyutu **1 MiB**. Task'ın belleğine sayılmıyor, yani dolarken sizi uyaran bir şey
yok.

**2. Dosya büyümüştü.** TLS dosyamız 599 KiB'tı. Hâlâ 1 MiB'ın altındaydı, yani sığıyordu.

**3. Yeniden üretimde yer kalmadı.** Bildiğimiz şu: Nomad, `secrets/` içinde geçici bir dosyayı
yazamadığını `no space left on device` (cihazda yer kalmadı) hatasıyla bildirdi. Kesintiden hemen
sonra tmpfs 1 MiB'tı; içinde ~599 KiB'lık bir dosya vardı ve 604 KiB doluydu.

Muhtemel mekanizma: Nomad'ın template motoru bir dosyanın üzerine yerinde yazmıyor. Yeni içeriği
eskisinin yanına geçici bir dosyaya yazıyor, sonra adını değiştirip eskisinin yerine koyuyor. Doğru
yöntem bu, çünkü okuyan hiçbir zaman yarım yazılmış bir dosya görmüyor. Ama bir anlığına iki kopya
birden var ve 599 KiB + 599 KiB, 1 MiB'tan fazla. O anda tmpfs'i kimse ölçmediği için bu adım kanıtlı
değil, ama sayılara ve hataya uyuyor ve düzeltme her iki durumda da bunu karşılıyor.

**4. Nomad task'ı durdurdu.** Nomad başarısız üretimi bir task hatası olarak gördü ve Traefik'i
durdurdu.

**5. Üçünde birden.** Üç edge birbirinden bağımsız kopyalar; bu, bir node'u kaybetmeye karşı koruyor.
Burada bir girdiyi paylaşıyorlardı: tek bir sertifika değişikliği aynı saniye içinde üçüne de ulaştı
ve her biri aynı şekilde başarısız oldu. Kademeli güncellemeler burada işe yaramıyor: deploy'ların
hızını ayarlıyorlar, bir template'in okuduğu verideki değişiklikleri değil.

Büyük ihtimalle geri geldiler çünkü yeniden başlayan bir task temiz, boş bir `secrets/` alıyor ve ilk
üretim dosyanın yalnızca tek kopyasına yer istiyor.

## Düzeltme

```hcl
resources {
  cpu     = 500
  memory  = 256
  secrets = 16   # secrets/ için MiB cinsinden tmpfs. Varsayılan 1.
                 # Yeniden üretim, eski ve yeni dosyaya aynı anda yer ister.
}
```

Aynı akşam node node yayına aldık. Sonra yayına almaya güvenmek yerine gerçek bir sertifika
değişikliğiyle kontrol ettik: eski bir sertifikayı kaldırmak üç edge'in de dosyayı yeniden üretmesine
yol açtı; hata yok, yeniden başlatma yok.

## Bundan ne çıkarıyoruz

- **Varsayılanların boyutu vardır.** Bu job için belleğe, CPU'ya ve diske bakmıştık. `secrets`'e kimse
  bakmamıştı, çünkü job'da hiç yazılı değildi.
- **Atomik bir yazma iki katı yer isteyebilir.** Geçici dosyaya yazıp adını değiştirmek doğru desen, ve iki
  kopyaya yer ister. Dizinleri en büyük dosyanızın iki katına göre boyutlandırın.
- **Aynı kopyalar aynı şekilde bozulur.** Üç kopya bir node'un düşmesine karşı korur. Üçünün de okuduğu
  bir girdiye karşı korumaz. Kopyalarınızın neyi paylaştığını sorun.
- **Bir düzeltmeyi, onu bozan şeyle doğrulayın.** Yayına almanın geçmesi bize az şey söyledi; gerçek bir
  sertifika değişikliğinin temiz şekilde yeniden üretilmesi düzeltmenin çalıştığını söyledi.
- **Düzeltme gelene kadar tetikleyiciyi dondurun.** Aradaki saatlerde genel hostname ekleyen ya da
  kaldıran deploy'ları durdurduk.

## Kendi job'larınızı kontrol edin

Template'lerinizin `secrets/` içine ne ürettiğine ve ne kadar büyük olduğuna bakın:

```sh
nomad alloc exec -task <task> <alloc-id> df -h /secrets        # boyut ve kullanım
nomad alloc exec -task <task> <alloc-id> du -sh /secrets/*     # onu ne dolduruyor
nomad alloc status <alloc-id>                                  # Recent Events'te "Template failed" arayın
```

Pratik kural: en büyük üretilen dosyanızın iki katı, artı `secrets/` içindeki diğer her şey sığmalı.
1 MiB'a yakınsa, bir sertifika yenilemesi sizin yerinize ayarlamadan önce
`resources { secrets = … }` ayarlayın.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Serinin sonraki yazısı: ajanların kontrolü
kaybetmeden iş üstlenmesi.*
