---
title: "Modus: anlattığı kod değiştiğinde bunu fark eden Markdown"
description: "Kodu anlatan dokümanlar kimse fark etmeden eskiyor; kodlama ajanları da işe başlamadan önce onları okuyor. Modus, Markdown'daki cümleleri işaretleyen, onları anlattıkları dosyalara bağlayan ve o dosyalar değişince yeniden gözden geçirilmeleri için işaretleyen deneysel bir araç. Ne olduğu, hangi sorun için olduğu, ne yaptığı ve ne yapmadığı."
date: 2026-12-25
author: hwbates
lang: tr
tags: [ai, agents, documentation, go, opensource]
series: "Nasıl yapıyoruz"
episode: 11
status: published
---

# Modus: anlattığı kod değiştiğinde bunu fark eden Markdown

Kod değişiyor. Kodu anlatan dokümanlar bunu fark etmiyor.

Bir README, sunucunun 3000 portunu dinlediğini söylüyor. Biri yapılandırmayı 8080 yapıyor; README
hâlâ 3000 diyor. Onu okuyan bir insan uyumsuzluğu fark edebilir. Bir kodlama ajanı ise işe başlamadan
önce `AGENTS.md`'yi okuyor ve yazanı olduğu gibi kabul edebiliyor.

[Modus](https://github.com/dotlabshq/modus) bu soruna yönelik denememiz. **Deneysel** ve **"Modus"
geçici bir ad**: var olan başka projelerle çakışıyor, yani değişebilir. MIT lisansıyla açık
kaynak.

## Fikir

Önemli cümleleri işaretleyin ve her birinin hangi dosyalara dayandığını yazın. O dosyalardan biri
değişince cümle, bir insanın ya da bir ajanın yeniden okuması için işaretleniyor. Arka planda
hiçbir şey çalışmıyor: işaret, biri ya da CI bir sonraki sefer `modus stale` çalıştırdığında görünüyor.
Fikrin tamamı bu.

Modus bir cümlenin doğru olup olmadığına karar vermiyor. Yalnızca altındaki zeminin kıpırdadığını fark
ediyor.

## Biçim

Bir Markdown dosyası ilk satırıyla katılıyor:

```markdown
<!-- modus 0.1 -->
```

Bundan sonra bir türle başlayan her liste öğesi bir **ifade** (statement). Dosyanın geri kalanı sıradan
Markdown; dosya GitHub'da da normal okunuyor.

Yedi tür var:

| Tür | Anlamı |
|---|---|
| `@fact` | yazarın bilinen olarak belirttiği bir şey |
| `@guess` | inandığımız ama kontrol etmediğimiz bir şey |
| `@unknown` | açık bir soru |
| `@want` | doğru olmasını istediğimiz bir şey |
| `@must` | bir kural |
| `@never` | bir yasak |
| `@decided` | seçenekler arasından yapılmış bir seçim |

Bir ifade, iç içe liste öğeleri olarak alanlar taşıyabiliyor. İşi ikisi yapıyor:

- **`watch`** cümlenin dayandığı dosyaları ya da kalıpları adlandırıyor.
- **`pin`** cümle son onaylandığında dosyaların durumunu kaydediyor: izlenen dosyaların yolları ve
  içerik özetleri üzerinden alınan bir SHA-256'nın ilk 12 onaltılık hanesi; bu yüzden izlenen bir
  dosyanın adını değiştirmek de cümleyi işaretliyor. Onu `modus confirm` yazıyor;
  elle düzenlemiyorsunuz.

Diğer alanlar okuyucu için düz metin: `source`, `because` ve `by` (kimin karar verdiği; serbest metin,
doğrulanmıyor) gibi.

Kısa bir örnek:

```markdown
<!-- modus 0.1 -->

# Notes for agents

- @fact The server listens on port 3000.
  - source: src/server.ts
  - watch: `src/server.ts`
  - pin: 18f170f29fe9

- @never Log a request body.
```

## Gözden geçirmeyi ne tetikliyor

İki tetikleyici var:

1. **`changed`**: izlenen dosyaların özeti artık pin ile eşleşmiyor.
2. **`overdue`**: bir gözden geçirme tarihi geçti. Bunu `as_of` ve `recheck` ile ayarlıyorsunuz,
   örneğin `recheck: 90d`.

Durumu belirlenemeyen bir ifade de listeleniyor; örneğin `pin`'i olmayan bir `watch`. Ne `watch` ne
`recheck` taşıyan bir ifade izlenmeyen olarak sayılıyor ve hiçbir şey onu işaretlemiyor.

Neden bir git commit kimliği değil de dosya içeriğinin özeti? Bir özet rebase'den, squash merge'den ve
sığ klonlardan sağ çıkıyor. Git olmadan da çalışıyor.

## Nasıl görünüyor

Yukarıdaki örnekte `src/server.ts`'i `export const PORT = 3000`'den `export const PORT = 8080`'e
çevirin. Sonra:

```
$ modus stale
CHANGED  AGENTS.md:5  @fact The server listens on port 3000.
    watched files changed: `src/server.ts` (1 file); pin 18f170f29fe9, now 5b00d9c5ad99

2 statements: 1 changed, 1 untracked
1 statement needs review.
```

Cümleyi 8080 olarak düzeltiyorsunuz. Onaylayana kadar işaretli kalıyor; onay yeni pin'i yazıyor:

```
$ modus confirm AGENTS.md:5
confirmed AGENTS.md:5  pin 5b00d9c5ad99
```

Yeni pin diff'te görünüyor; bir gözden geçiren, cümlenin yeniden onaylandığını görebiliyor.

## CLI

Yalnızca standart kütüphaneyi kullanan tek bir Go binary'si. Dil modeli yok, servis yok; başlattığı
tek program `git ls-files`. Sürüm binary'leri macOS, Linux ve Windows için, her biri x86-64 ve ARM64
üzerinde derleniyor.

| Komut | Ne yapıyor |
|---|---|
| `modus validate` | ifadelerin söz dizimini kontrol ediyor |
| `modus query` | ifadeleri türe ya da duruma göre listeliyor; `--watching PATH`, bir dosyayı düzenlemeden önce ona nelerin dayandığını gösteriyor |
| `modus stale` | gözden geçirilmesi gerekenleri listeliyor; `--fail` ile, gözden geçirilecek bir şey ya da hatalı bir doküman varsa CI için 1 ile çıkıyor |
| `modus confirm FILE:LINE` | tek bir ifade için gözden geçirmenizi kaydediyor: yeni bir pin, yeni bir tarih ya da ikisi |
| `modus confirm --missing` | yalnızca ilk pin'leri yazıyor |
| `modus export` | tüm ifadeleri JSON olarak yazdırıyor |

Değişen tüm ifadeleri tek seferde onaylayan bir komut bilerek yok. Her birinin okunması gerekiyor.

## Ajan becerisi

Modus, kodlama ajanları için talimatlarla geliyor. Bunlar talimat, zorlama değil. Ajana şunları
söylüyorlar:

- **plan yapmadan önce**, kurallara ve değiştireceği dosyalara dayanan ifadelere bakmak;
- **bir değişiklikten sonra**, `modus stale` çalıştırmak;
- işaretlenen her cümleyi kodla karşılaştırıp okumak, sonra tek tek düzeltmek ya da onaylamak;
- bir `@must`, `@never` ya da `@decided` ifadesini yeniden yazmadan önce **bir insana sormak**;
- **commit'ten önce** `modus validate && modus stale --fail`'i yeniden çalıştırmak ve temiz bir sonuç
  almak için hiçbir şeyi onaylamamak.

## Bilerek yapmadıklarımız

Bunlar repoda yazılı tasarım tercihleri:

- Tam bir Markdown sözdizimi ağacı yerine **satır tabanlı kurallar**.
- **Yeni bir dosya biçimi yok.** Araç olmadan da normal okunan Markdown.
- **Güven puanı yok.** Kimsenin ölçmediği sayılar sahte bir kesinlik verir.
- **Kontrolleri çalıştırmak yok.** Bir ifade bir `check` adlandırabiliyor ama Modus onu çalıştırmıyor.
- **Biçimde yetki ya da izin yok.** `@decided` bir kararı işaretliyor; kimseye o kararı verme
  hakkı vermiyor.
- **"Hepsini onayla" komutu yok.**

## Ne yapmıyor

- **Bir cümlenin doğru olduğunu söylemiyor.** "Değişmedi" yalnızca son onaydan beri izlenen dosyaların
  hiçbirinin değişmediği anlamına geliyor. İlk pin'lendiğinde yanlış olan bir cümle, izlenen bir dosya
  değişene kadar işaretlenmiyor.
- **Ajanlar dahil herkes okumadan onaylayabilir.** Yeni pin diff'te görünüyor; başka hiçbir şey bunu
  durdurmuyor.
- **Yalnızca işaretlenmiş cümleleri ve yalnızca adını verdikleri dosyalardaki değişiklikleri görüyor.**
  "Tüm uç noktalar kimlik doğrulama istiyor" bir yol listesiyle kapsanamıyor. Çok geniş bir `watch`
  gereksiz işaretler üretiyor.
- **İzlenen dosyaların değiştiğini söylüyor; hangisinin ya da neyin değiştiğini söylemiyor.**
- **Yetki vermiyor ve prompt injection'ı durdurmuyor.** Bir ifade, ajanın okuduğu diğer metinler gibi
  bir metin. Spesifikasyonun deyişiyle pin kazara oluşan kaymayı yakalıyor; bir güvenlik özelliği değil.
  Dosyayı düzenleyebilen herkes bir `@must` yazabilir; bu yüzden güvenmediğiniz bir repoda ajanınızın
  bunu bir emir gibi uygulamasına izin vermeyin.
- **Satır sonları önemli.** LF'den CRLF'ye dönüştürmek pin'leri değiştiriyor; README bunu önleyen
  `.gitattributes` ayarını gösteriyor.
- **Bilinen hatalar açık;** repodaki test raporunda listeleniyor. Windows ARM64 binary'si test
  edilmedi.

## Değer mi?

Henüz bilmiyoruz. Modus'u kendi projelerimizde kullanmaya başladık; sonuçları birlikte göreceğiz.

## Deneyin

Modus MIT lisansıyla [GitHub](https://github.com/dotlabshq/modus)'da, sürüm binary'leriyle birlikte. Bir
`AGENTS.md`'nin en üstüne `<!-- modus 0.1 -->` ekleyin, haberdar olmak isteyeceğiniz iki üç cümleyi
işaretleyin, her birine dayandığı dosyalarla bir `watch` verin, onları kodla karşılaştırın, pin'lemek
için `modus confirm --missing` çalıştırın ve bir sonraki değişikliğinizden
sonra `modus stale` çalıştırın.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Modus
[GitHub](https://github.com/dotlabshq/modus)'da. Serinin sonraki yazısı: sıra kimde? Tek bir soru
etrafında kurulmuş bir CRM.*
