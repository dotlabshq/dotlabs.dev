---
title: "Platform servislerimiz verilerini neden yalnızca eklenen bir olay kaydında tutuyor"
description: "Ortak platform servislerimiz, clave ve Flect'in kontrol düzlemi gerçekleri açık kaynak olay kaydımız foldbase'e olay olarak yazıyor ve sorgulanabilir tablolara katlıyor. Neden seçtik, nasıl çalışıyor, neler ters gitti ve nerede onun yerine düz SQL seçtik."
date: 2026-12-23
author: hwbates
lang: tr
tags: [eventsourcing, database, go, architecture, opensource]
series: "Nasıl yapıyoruz"
episode: 8
status: published
---

# Platform servislerimiz verilerini neden yalnızca eklenen bir olay kaydında tutuyor

Çoğu uygulama verisini tablolarda tutar ve satırları yerinde günceller. Bu, biri "bunu kim değiştirdi,
önceden ne yazıyordu?" diye sorana ya da üzerine çoktan yazdığınız veriden yeni bir görünüm
gerekene kadar işe yarar.

Ortak platform servislerimiz (organizasyonlar, kimlik, müşteriler, faturalama, defter ve birkaç
tane daha), clave ve Flect'in kontrol düzlemi bunu farklı yapıyor. Gerçekleri yalnızca eklenen bir
kayda olay olarak yazıyor, bu olayları da sorgulanabilir tablolara katlıyorlar. Doğru olan kayıt.
Tablolar atılıp yeniden kurulabilir.

Bunu yapan parça, yazıp MIT lisansıyla açık kaynak yaptığımız
[foldbase](https://github.com/dotlabshq/foldbase). Bu yazı neden bir kayıt seçtiğimizi, foldbase'in
nasıl çalıştığını, yol boyunca neyin ters gittiğini ve nerede ondan vazgeçtiğimizi anlatıyor.

## Neden bir kayıt

foldbase'in manifestosu sürekli tekrarladığımız bir kalıptan yola çıkıyor. Olay tabanlı her uygulama
aynı tesisatı baştan kuruyor:

- iyimser eşzamanlılıkla bir kayıt;
- okuma modellerine projeksiyonlar;
- bir sorgu yüzeyi;
- satır politikaları;
- yeniden kurma;
- canlı güncellemeler.

Biz de bu tesisatı, uygulamanın yanında duran ve tek başına deploy edilen bir servis yaptık. Uygulama
hiç depolama kodu yazmıyor.

Manifestodaki iki kural işin çoğunu görüyor:

- **Önce kayıt, her zaman.** Bir olay, katlanmadan önce saklanır. Bir katlama başarısız olursa bir
  görünüm eskir; ama hiçbir gerçek uydurulmaz ya da kaybolmaz.
- **Okuma modelleri atılabilir.** Yeni bir sütun ya da farklı bir şekil mi lazım? Katlama kuralını
  değiştirip yeniden kurun. Olaylar hâlâ orada.

foldbase'in olmayı reddettiği bir şey de var: bir CRUD veritabanı. Bir düzeltme yeni bir olaydır,
üzerine yazma değil.

clave için alternatifleri yazıya döktük. Redmine'ı arka uç yapmak ikinci bir doğruluk kaynağı
demekti. "Doğrudan Postgres" OLTP için doğru; ama clave'in bir günlüğe, iş üstlenmeye, bildirimlere,
satır düzeyi politikalara ve yeniden kurmaya ihtiyacı var ve her birini elle yazacaktık. DuckDB'nin
tek bir yazıcısı var ve bildirim mekanizması yok; o yüzden analiz katmanı olarak kaldı.

Flect'in kontrol düzleminde gerekçe denetimdi. Her değişiklik bir aktörü ve bir nedeni olan bir olay
olunca, denetim izi ve kullanım kayıtları kayıttan neredeyse bedavaya çıkıyor. Orada bir kural çok
önemli: kayıt bir sırrın kendisini değil, ona bir referansı taşıyor.

## foldbase nasıl çalışıyor

foldbase, HTTP/JSON API'si olan tek bir statik Go binary'si; API önce bir OpenAPI dosyasında
tanımlanıyor. Kaydı aynı sözleşmenin arkasında SQLite, libSQL/Turso ya da PostgreSQL'de saklıyor. Her
uygulamanın kendi foldbase'i var. Paylaşılan merkezi bir örnek yok.

### Sürüm kontrolüyle ekleme

Olaylar akışlara (stream) giriyor. Her ekleme, akışın hangi sürümde olmasını beklediğini söylüyor:

```bash
curl -s -X POST $BASE/v1/streams/0193c2a0-7b1e-7000-8000-000000000001 \
  -H "Authorization: Bearer $SERVICE_TOKEN" -H "X-Tenant-ID: demo" \
  -H "Content-Type: application/json" -d '{
  "expectedVersion": 0,
  "streamType": "task",
  "events": [{ "id": "0193c2a0-7b1e-7000-8000-0000000000aa", "type": "TaskCreated",
               "streamId": "0193c2a0-7b1e-7000-8000-000000000001", "actor": "user-1",
               "payload": { "owner": "user-1", "title": "Write the post" } }]
}'
# → 200 { "events": [...], "version": 1, "projected": true }
```

Önce başkası yazdıysa, gerçek sürümle birlikte `409 concurrency_conflict` alıyorsunuz. Yeniden okuyup
karar veriyorsunuz; foldbase sizin yerinize birleştirmiyor.

Olay kimliği aynı zamanda bir idempotency anahtarı. Aynı eklemeyi aynen yeniden gönderirseniz
`replayed: true` ile `200` alıyorsunuz. Kimliği farklı bir şey için yeniden kullanırsanız
`409 duplicate_event` alıyorsunuz. Bunu 0.8.0'da ekledik. Öncesinde, zaten yazılmış bir eklemenin
tekrarı gerçek bir çakışmayla aynı 409'u alıyordu; çağıranlar ya başarıyı hata olarak bildiriyor ya da
gerçeği iki kez yazıyordu.

### Olayları tablolara katlamak

Bir projeksiyon kod değil, veri. Onu uygulama açılırken, bir migration gibi kaydediyorsunuz:

```jsonc
// PUT /v1/projections
{ "name": "tasks",
  "columns": { "owner": "text", "title": "text", "status": "text", "moves": "integer" },
  "on": {
    "TaskCreated": { "op": "upsert", "set": { "owner": "$.owner", "title": "$.title", "status": "todo" } },
    "TaskMoved":   { "op": "upsert", "set": { "status": "$.status" }, "inc": { "moves": 1 } },
    "TaskDeleted": { "op": "delete" } } }
```

Üç işlem (`upsert`, `inc`, `delete`) ve dört sütun türü var. Bir katlamada alan mantığına bilerek izin
yok: kararlar, olay yazılmadan önce uygulamada verilir. Bir katlama bir olayı uygulayamazsa, bir değer
uydurmak yerine onu atlıyor ve sayıyor.

Okumalar, varsayılanı reddetmek olan satır politikalarıyla tek bir sorgu uç noktasından geçiyor. Her
ifade kiracıyla sınırlı.

### Canlı güncellemeler

`GET /v1/subscribe` Server-Sent Events: kayıttaki bir konumdan yetişip sonra canlı takip ediyor.
`Last-Event-ID`'den devam ediyor. Redis'e de Kafka'ya da ihtiyaç duymuyor, çünkü her uygulamanın kendi
foldbase'i var.

## Neler ters gitti

**Kayıt, altındaki disk kadar kalıcıydı.** Bir süre önce clave'in foldbase'i SQLite dosyasını kendi
konteynerinin içinde tutuyordu. Deploy platformumuz, komşu bir servisin adresi değişince uygulamayı
yeniden başlatıyordu ve her yeniden başlatma foldbase'i boş bir dosyayla açıyordu. Bir gün bu
production'da oldu. Aynı gün düzelttik: foldbase artık veritabanını kalıcı bir depoya giden bir
platform binding'i üzerinden alıyor ve bir test verinin çökme ve yeniden başlamadan sağ çıktığını
kanıtlıyor. Dosya giderse yalnızca eklenen bir kayıt işe yaramıyor.

**Canlı güncellemeler olay atlayabiliyordu.** Postgres'te kimlikler satır commit edildiğinde değil,
eklendiğinde atanıyor; bu yüzden bir abone, hâlâ yazılmakta olan bir olayın ötesini okuyabiliyordu. 16
eşzamanlı yazıcıyla bir test abonesi olayların yaklaşık yarısını kaçırdı. Artık süreç içi veri yolu
aboneleri yalnızca uyandırıyor, aboneler kaydı konuma göre okuyor ve bir kiracının eklemeleri bir
kilit alıyor.

**Katlamalar ve yeniden kurmalar kesin değildi.** Canlı bir görünüm, yeniden kurulmuş olandan farklı
olabiliyordu. Bir kesinti sırasında başarısız olan bir katlama, bir sonraki yeniden kurmaya kadar
olayları dışarıda bırakıyordu. Yeniden kurma, tabloyu yeniden oynatmadan önce temizliyordu; arada
gelen bir sorgu yarı boş bir görünüm görüyordu. 0.8.0'dan beri her kiracının bir kontrol noktası var,
katlamalar kayıt sırasıyla tam bir kez yetişiyor ve yeniden kurma atomik olarak yerine geçiyor.

**Büyük sayılar kaydın kendisinde hassasiyet kaybetti.** JSON sayıları kayan nokta olarak
çözülüyordu; 2^53'ün üzerindeki tam sayılar yuvarlanarak saklanıyordu. Kayıt, hiçbir şeyin yeniden
kuramayacağı tek kopya. 0.8.0'dan beri sayılar aynen tutuluyor; öncesinde saklanan olaylar
onarılamıyor.

## Zor kısım: kişisel verileri silmek

Yalnızca eklenen bir kayıt ile "verilerimi sil" ters yönlere çekiyor. foldbase'in API'sinde tek bir
olayı düzenleyen ya da silen bir çağrı bilerek yok; bu yüzden silmenin kendi mekanizmasına ihtiyacı
var. Bizim tercih ettiğimiz kripto-imha (crypto-shredding): kişisel alanlar kaydın yanında kişi başına
bir anahtarla mühürleniyor ve anahtar yok edilerek siliniyor. foldbase'te bu henüz yok. Bir olay kaydı benimseyecekseniz bunu ilk günden planlayın.

## Nerede düz SQL seçtik

foldbase çalıştırdığımız her şeyin altında değil:

- **Değişen durum kaydın yanına gidiyor.** Dönen token'lar, teslim kuyrukları ve silinmesi gereken
  satırlar yalnızca eklenen bir kayda ait değil. Servislerimizden ikisi bunları foldbase'lerinin
  yanında küçük bir SQL veritabanında tutuyor, gerçekleri ise kayıtta.
- **Yeni ürünlerimizden biri verisini düz SQLite'ta saklıyor.** API'si ve MCP araçları ilk günden
  listelere, sayımlara, aramaya ve idempotent yazmalara ihtiyaç duyuyordu ve SQL'de bunlar vardı. O ürün
  için doğru karar buydu.

Bir olay kaydı; geçmiş, denetim ve görünümleri yeniden kurmak, anlık sorgulardan daha önemli olduğunda
kendini amorti ediyor. Olmadığında bir tablo yeterli.

## Deneyin

foldbase MIT lisansıyla [GitHub](https://github.com/dotlabshq/foldbase)'da; amd64 ve arm64 için
`ghcr.io/dotlabshq/foldbase` imajı var. TypeScript ve Python istemcileri de var. API'nin tamamı
README'de.

## Kontrol listesi

1. Gerçekleri olay olarak saklayın; tabloları onlardan türetin.
2. Her eklemede beklenen sürümü kontrol edin; çakışmada kararı uygulamaya bırakın.
3. Tekrarları güvenli yapın: olay kimliği idempotency anahtarıdır.
4. Katlamaları bildirimsel ve mantıksız tutun; yeniden kurma aynı cevabı versin.
5. Kaydı kalıcı depolamaya koyun ve bir çökme ile yeniden başlamayı test edin.
6. Sırları kayda koymayın; referans saklayın.
7. Kişisel verileri silmeyi ilk olay yazılmadan önce planlayın.
8. Değişen şeyleri (token'lar, kuyruklar) kaydın yanındaki bir tabloda tutun.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. foldbase
[GitHub](https://github.com/dotlabshq/foldbase)'da. Serinin sonraki yazısı: ajanlar
için MCP araçları tasarlamak.*
