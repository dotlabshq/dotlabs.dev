---
title: "Ajanlar için MCP araçları tasarlamak: neye izin olduğunu söyleyin, tekrarları güvenli yapın, insanların geri almasına izin verin"
description: "Bir ajan araç listenizi okur, tahmin eder, tekrar dener ve devam eder. Üç ürünümüzün (clave, quillpath, tallyroll) MCP sunucularından kalıplar: izin listeleri, ajanın üzerine iş yapabileceği retler, idempotency anahtarları, geri alma ve ters kayıt, kimin ne yazdığını kaydetmek ve insanların kararlarını MCP'nin dışında tutmak."
date: 2026-12-24
author: hwbates
lang: tr
tags: [mcp, ai, agents, api, opensource]
series: "Nasıl yapıyoruz"
episode: 9
status: published
---

# Ajanlar için MCP araçları tasarlamak: neye izin olduğunu söyleyin, tekrarları güvenli yapın, insanların geri almasına izin verin

Ajanlar için bir MCP sunucusu, istemcisi doküman sayfanızı okuyamayan bir API'dir. Araç adlarını,
açıklamalarını ve bir blok sunucu talimatını okur, sonra çağırır. Bir çağrı başarısız olursa tahmin
eder. Bağlantı koparsa tekrar dener. Emin değilse başka bir şey dener.

Üç ürünümüz için MCP sunucusu yazdık:

- [clave](https://github.com/dotlabshq/clave): ajanların üzerinde çalıştığı bir plan;
- [quillpath](https://github.com/dotlabshq/quillpath): "sıra kimde?" sorusu etrafında kurulmuş bir CRM;
- [tallyroll](https://github.com/dotlabshq/tallyroll): bir yapay zekâ ajanının tuttuğu çift taraflı
  defter.

Üçü de Apache-2.0 ile açık kaynak. Aşağıdakiler elimizde kalan kalıplar ve bize bunları öğreten
hatalar.

## 1. Ajana neye izni olduğunu her cevapta söyleyin

clave'de bir ajanın okuduğu her iş bir `allowed` listesi taşıyor:

```json
{ "tool": "clave_get_item", "arguments": { "id": "#42" } }
→ { "id": "wi-7f3a9c", "title": "Rotate the staging certificate",
    "status": "active", "agent_state": "claimed",
    "allowed": ["progress", "request_approval", "ask", "finish", "comment", "add_evidence"] }
```

Liste tek bir geçiş tablosundan geliyor. Web uygulamasının bir insana ne gösterdiğine ve sunucunun
neyi reddettiğine de aynı tablo karar veriyor; bu yüzden o adımlar için ajanın listesi, butonlar ve
retler birbiriyle uyumlu kalıyor. Ajan bir işi bitirip bitiremeyeceğini tahmin etmek zorunda değil; listeyi okuyor.

tallyroll aynısını tüm organizasyon düzeyinde yapıyor. Talimatları önce `tallyroll_status`'u
çağırmasını söylüyor:

```json
{ "tool": "tallyroll_status", "arguments": {} }
→ { "books": "open", "functional_currency": "TRY",
    "counts": { "open_invoices": 3, "flagged_entries": 1 } }
```

`books` değeri `off` ise organizasyon defter tutmuyor. Satışlar ve ödemeler yine kaydediliyor, gider
araçları reddediliyor ve ajan kişiye hesaplar hakkında soru sormaması gerektiğini biliyor.

## 2. Ajanın üzerine iş yapabileceği şekilde reddedin

Bir ret, arayüzün parçası. Ona sabit bir kod ve sonra ne yapılacağını söyleyen bir cümle verin:

```json
{ "tool": "clave_finish_item", "arguments": { "id": "#42", "result": "done" } }
→ { "error": "not_holder", "message": "You don't hold this item: claim it first" }
```

İşe yarayan iki şey daha:

- **Katı girdiler.** Ortak MCP katmanımız eskiden bilinmeyen argümanları sessizce atıyordu; bir yazım
  hatası "çalışan" ama yanlış şeyi yapan bir çağrıya dönüşüyordu. Artık bilinmeyen bir argüman bir
  ipucuyla reddediliyor:

  ```
  unknown argument 'lines[0].curency' (did you mean 'currency'?) for ledger_post_entry;
  known in lines[]: account, debit, credit, memo, currency, amount, rate
  ```

- **"Engellendi, hiçbir şey yazılmadı."** tallyroll'un akış araçları hiçbir şey yazmadıklarında bir
  sorun listesiyle birlikte `blocked: true` dönüyor; ajan yarım bir adımın olup olmadığını çözmek
  zorunda kalmıyor.

  ```json
  → { "blocked": true,
      "problems": [ { "code": "product_no_account", "message": "…", "blocking": true } ],
      "invoice": null, "entry": null }
  ```

## 3. Tekrarları güvenli yapın

Ajanlar tekrar dener. Bağlantılar yazma ile cevap arasında kopar. Tekrarlanması güvenli olmayan bir
yazma aracı er ya da geç iki kez yazar.

quillpath her yazmada isteğe bağlı bir `idempotencyKey` alıyor ve onu isteğin bir özetiyle (hash)
birlikte saklıyor:

```json
{ "tool": "quillpath_move_ball",
  "arguments": { "id": "deal_01HX…", "ball": "theirs", "idempotencyKey": "mail-acme-0042" } }
→ { "dealId": "deal_01HX…", "commandId": "cmd_01HY…" }
```

- Aynı anahtar ve aynı istek aynı cevabı döndürüyor ve hiçbir şey yazmıyor.
- Aynı anahtar ve farklı bir istek sessiz bir başarı değil, bir `conflict`.

tallyroll kaydın kendi `id`'sini kullanıyor. Aynı `id` farklı satırlarla gelirse kayıt `id_reused` ile
reddediliyor ve ajana yeni kayda kendi id'sini vermesi söyleniyor. clave'in toplu `create_items` aracı
bir anahtar alıyor ve tekrarda `replay: true` dönüyor.

Üçünden çıkardığımız kural: aynı şeyin tekrarı ilk seferki gibi cevaplanır, anahtarın farklı bir şey
için yeniden kullanılması ise yüksek sesle başarısız olur.

## 4. İnsanların geri almasına izin verin

Ajanlar hata yapar ve kişinin, ajana bağlı olmayan bir geri dönüş yoluna ihtiyacı var.

- **quillpath: komutla geri alma.** Her yazma bir `commandId` döndürüyor. `quillpath_undo` birini
  geri alıyor ve kendisi de yeni bir komut; geçmiş ikisini de tutuyor.

  ```json
  { "tool": "quillpath_undo", "arguments": { "commandId": "cmd_01HY…" } }
  → { "dealId": "deal_01HX…", "commandId": "cmd_01HZ…" }
  ```

- **tallyroll: düzeltme değil, ters kayıt.** Defterde, işlenmiş bir kaydı değiştirmezsiniz. Bir hata
  `ledger_reverse_entry` ile geri alınıyor; bu aracın aynadaki karşılığını işliyor, sonra doğru kayıt
  yeniden işleniyor. Denk olmayan bir kayıt reddediliyor ve hiç saklanmıyor.
- **clave: silme değil, arşivleme.** Kayıt olanı tutuyor; plan kayıtları silinmek yerine arşivleniyor.

Ajan emin değilse, tallyroll'un talimatları ona tahmin etmemesini söylüyor. `flagged: true` ve "Bunun
hangi faturayı ödediğini sor" gibi bir `todo` ile bir askı hesabına kaydediyor. Bir muhasebeci bunu
sonra uygulamada temizliyor.

## 5. Kimin ne yazdığını kaydedin

Kayıt bir kişiye üç şey söylemeli: bunu hangi ajan yaptı, kimin adına ve hangi araç üzerinden.

- clave her adımı `software@ada` gibi adı olan bir ajanın altında kaydediyor (bir rol ve adına
  çalıştığı kişi). Yeni sürümler her ajan olayında kişiyi, pencereyi ve istemciyi de kaydediyor.
- quillpath MCP yazmalarını aktör türü `mcp` ile kaydediyor. Değişiklik akışı önceki ve sonraki
  değerleri gösteriyor.
- İkisinde de ajanın bir imleçle sorgulayabileceği bir akış var: clave'in `my_updates { since }`
  aracı (ajanın kendi adımlarını dışarıda bırakıyor) ve quillpath'in `changes_since` aracı.

Sınırlar konusunda dürüst olun. İstemcinin gönderdiği bir `via` etiketi bir beyan; kanıt değil. Düz
bir API anahtarıyla yapılan bir yazma, bir ajan adının değil, o anahtarın sahibinin altında kaydediliyor.
Her ajana kendi kimliğini veren, OAuth ile oturum açmak.

## 6. İnsanların kararlarını MCP'nin dışında tutun

Bazı adımlar bir insana ait; o yüzden onları hiç araç olarak sunmuyoruz:

- clave'de bir ajan onay isteyebiliyor ve bir bağlantı alıyor. Karar clave'in web uygulamasında
  veriliyor; bunun için bir MCP aracı yok.
- quillpath'te MCP araçları bir müşteriye hiçbir şey göndermiyor. Bir ajan `quillpath_raise_suggestion`
  ile bir takip öneriyor, bir insan da uygulamada karar veriyor.

tallyroll farklı. Plan araçları hiçbir şey yazmıyor ve neyin kaydedileceğini gösteriyor; talimatları
da ajana kaydetmeden önce kişiye sormasını söylüyor. Kayıt araçları ise var; bu yüzden o adım ajanın
talimatlara uymasına dayanıyor. Bir hata önlenmiyor, ters kayıtla düzeltiliyor.

Bir araç varsa, bir ajan er ya da geç onu çağırır. En güvenli insan adımı, aracı olmayandır.

## 7. Anahtar değil, oturum açma

Üç sunucu da aynı ortak MCP katmanı üzerinden OAuth kullanıyor: sunucuyu URL'siyle ekleyip oturum
açıyorsunuz. Böylece bir yapılandırma dosyasına kopyalanacak token yok. İstemcinin token'ı araçlara
geçirilmiyor ve sonuçlardan, token'larımıza benzeyen metinler temizleniyor.

## 8. Sunucu talimatlarını kısa tutun

Sunucu talimatları, bir ajanın README'ye en yakın şeyi. Zarar önleyen kuralları en başa koyun: önce
status çağrısı, hangi adımların yalnızca insana ait olduğu, tekrarların nasıl çalıştığı, tutarların
hangi birimde olduğu. Bir MCP istemcisinin ajana bir sunucunun talimatlarının yalnızca ilk 2.048
karakterini gösterdiğini gördük; sonrasında gelen hiç okunmayabilir.

## Yol boyunca ters gidenler

- **Yeniden bağlandıktan sonra kimlik.** clave'de bir ajanın oturumu bitebiliyor (bir yeniden başlatma,
  bir saat hareketsizlik); sonraki çağrılar, ajan yeniden oturum başlatana kadar bağlantının varsayılan
  ajanı olarak çalışıyor. Sunucu talimatları artık bunu söylüyor ve oturum anahtarı ajanın kendisi
  olarak devam etmesini sağlıyor.
- **Sessizce atılan argümanlar.** Katı girdilerle düzeltildi (2. bölüm).
- **"Defter yok" diye okunan bir ret.** tallyroll bir keresinde bir defter reddini organizasyonun
  defter tutmadığı şeklinde yorumladı. Artık status çağrısı bu soruyu açıkça cevaplıyor.
- **Bazı düzenlemeleri kaçıran bir değişiklik akışı.** quillpath'te uçtan uca bir deneme, bazı
  düzenlemelerin değişiklik akışında ve geri almada olmadığını buldu. Tüm döngüyü bir ajanın
  kullandığı gibi test etmek, birim testlerinin yakalamadığını yakaladı.

## Kontrol listesi

1. Ajan tahmin etmesin diye bir `allowed` listesi (ya da bir status çağrısı) döndürün.
2. Listeyi, arayüzü ve retleri tek bir tablodan kurun.
3. Sabit bir kod ve bir sonraki adımla reddedin; bilinmeyen argümanları reddedin.
4. Hiçbir şey yazılmadıysa "hiçbir şey yazılmadı" deyin.
5. Yazmalarda bir idempotency anahtarı alın: aynı istek, aynı cevap; farklı istek, çakışma.
6. Her yazmaya, bir insanın geri alabileceği ya da ters kayıtla düzeltebileceği bir kimlik verin.
7. Emin değilseniz, tahmin etmek yerine bir insan için işaretleyip bir kenara koyun.
8. Hangi ajan, kimin adına ve hangi istemciyle yaptı, kaydedin; kendi beyan ettiği etiketleri beyan
   olarak görün.
9. Yalnızca insana ait adımları araç olarak sunmayın.
10. OAuth kullanın ve önemli kuralları kısa talimatların en başına koyun.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. clave [GitHub](https://github.com/dotlabshq/clave)'da
ve [clave.one](https://clave.one)'da. Serinin sonraki yazısı: içeriden foldbase, yalnızca eklenen bir olay
kaydı.*
