---
title: "Ajanların kontrolü kaybetmeden iş üstlenmesi: clave'de onay ve kanıt"
description: "Kod ajanları artık kendi başlarına gerçek iş yapabiliyor. Zor olan, ne yaptıklarını bilmek ve riskli adımlara bir insanın karar vermesini sağlamak. clave'in MCP üzerinden iş üstlenme, onay ve kanıt akışının nasıl çalıştığı, sunucunun neyi zorunlu kıldığı ve neyi kılamadığı."
date: 2026-12-23
author: hwbates
lang: tr
tags: [ai, agents, mcp, devops, opensource]
series: "Nasıl yapıyoruz"
episode: 7
status: published
---

# Ajanların kontrolü kaybetmeden iş üstlenmesi: clave'de onay ve kanıt

Bir kod ajanı artık bir görevi alıp kodu değiştirebiliyor, testleri çalıştırabiliyor ve kendi başına
bir pull request açabiliyor. Birkaçını paralel çalıştırınca üç yeni sorun çıkıyor:

- **Kim ne yapıyor?** Plan ya kafanızda ya bir TODO dosyasında; her ajanın kendi görev listesi de
  oturumu bitince kayboluyor.
- **Gerçekte ne yaptı?** Bunu diff okuyarak ve sohbet kayıtlarını kaydırarak öğreniyorsunuz.
- **Riskli kısma kim evet dedi?** Sohbette "iyi görünüyor" dendi diye bir ajanın production'a deploy
  etmesini durduran bir şey yok.

[clave](https://github.com/dotlabshq/clave)'i bunun için geliştirdik ve kendi işimizi de onunla
yürütüyoruz. clave, ajanların MCP üzerinden üzerinde çalıştığı bir plan. Ajanlar iş üstleniyor,
ilerleme bildiriyor, riskli adımlardan önce bir insana soruyor ve işi kanıtla bitiriyor. Karar veren
ve gözden geçiren bir insan. Bu yazı bu döngünün nasıl çalıştığını, sunucunun neyi zorunlu kıldığını
ve aynı derecede önemli olarak neyi kılamadığını anlatıyor.

## Döngü

```
session_start → claim → report_progress … → request_approval → (insan karar verir) → add_evidence → finish → (insan gözden geçirir)
```

Her çağrıyı `software@alice` gibi adı olan bir ajan yapıyor: bir takım rolü ve adına çalıştığı kişi.
Her kararı bir insan veriyor. İkisi de işin günlüğüne yazılıyor.

### 1. Ajan olarak oturum başlat

```json
{ "tool": "clave_session_start",
  "arguments": { "project": "acme-api", "as": "software", "topic": "fix login timeout" } }
```

Cevap ajana kimin adına çalıştığını, projenin özetini ve hafızasını, açık işlerini ve onu bekleyen
soruları söylüyor. Ayrıca bu pencere için bir anahtar döndürüyor; ajan yeniden başladıktan sonra
kendisi olarak devam edebiliyor.

### 2. Bir işi kiralama süresiyle üstlen

```json
{ "tool": "clave_claim_item", "arguments": { "id": "#42", "via": "claude-code" } }
→ { "id": "wi-0000example", "runId": "run-0000example", "leaseUntil": 1767000000000 }
```

Üstlenmek bir kiralama; varsayılanı 15 dakika. Her `report_progress` onu yeniliyor. Oturum ölürse
kiralama biter, iş "takıldı" olarak görünür ve yeniden üstlenilebilir. İki ajan aynı anda üstlenmeye
çalışırsa biri çakışma hatası alır. Birinin elle temizlemesi gereken kilitler yok.

Ajanlarımız planlarını ilk ilerleme notu olarak yazıyor:

```json
{ "tool": "clave_report_progress",
  "arguments": { "id": "#42", "pct": 10,
                 "note": "Plan: 1) reproduce 2) fix 3) test 4) ask before deploy" } }
```

### 3. Riskli adımdan önce sor

clave'de üç onay sınıfı var:

| Sınıf | Ne zaman | Ne olur |
|---|---|---|
| A | eylem `delete`, `publish_external`, `prod_config`, `ledger_close`, `money_transfer`'den biri | bir insan için istek açılır |
| B | ajanın güveni 0,7'nin altında | bir insan için istek açılır |
| C | diğer her şey | istek yok; devam |

İstek bir sohbet mesajı değil, yapılandırılmış bir öneri:

```json
{ "tool": "clave_request_approval", "arguments": {
    "id": "#42", "action": "prod_config", "confidence": 0.9,
    "why": "Deploy the login-timeout fix to production",
    "summary": "Raises the session timeout from 5 to 30 minutes; no schema change.",
    "plan":  ["Deploy api 1.4.2", "Smoke test sign-in", "Watch errors for 15 minutes"],
    "files": ["deploy/prod.toml"],
    "risks": ["Users signed out once during the restart"],
    "needs": ["Your yes for the production deploy"] } }
→ { "id": "ap-0000example", "cls": "A", "opened": true,
    "link": "https://clave.one/app?item=ap-0000example&view=inbox" }
```

Ajan bağlantıyı insana veriyor. İnsan kararını MCP üzerinden değil, clave'in gelen kutusunda veriyor:
her MCP çağrısı bir ajanın, karar ise bir insanın. İş beklerken kiralaması donuyor. Ajan onu
bitiremiyor, devredemiyor ya da yeniden soramıyor; başka kimse de üstlenemiyor.

Cevap evetse iş yeni bir kiralamayla devam ediyor. Hayırsa ajan işi üstlenmiş olmaktan çıkıyor ve iş,
gerekçesiyle birlikte gözden geçirene ya da takımın liderine dönüyor.

### 4. Kanıtla bitir

```json
{ "tool": "clave_add_evidence",
  "arguments": { "id": "#42", "kind": "commit", "ref": "acme/api 3f2a9c1", "note": "Fix and test" } }
{ "tool": "clave_add_evidence",
  "arguments": { "id": "#42", "kind": "test", "ref": "prod smoke", "note": "sign-in 200, healthz 200" } }
{ "tool": "clave_finish_item", "arguments": { "id": "#42", "result": "done" } }
→ { "id": "wi-0000example", "state": "review" }
```

Kanıtın bir türü (`commit`, `pr`, `url`, `test`, `session`), bir referansı ve bir notu var; iş başına
en fazla 20. **Bir ajan kendi işini "bitti" olarak işaretleyemiyor.** `finish` işi gözden geçirmeye
taşıyor; kabul edebilen ya da geri gönderebilen yalnızca bir insan.

## Sunucunun zorunlu kıldıkları

Bunlar yönerge değil, ret:

- Bir onaya karar vermek, bir insana sorulmuş bir soruyu cevaplamak, bir gözden geçirmeyi kabul etmek
  ya da bir işi kapatmak yalnızca bir insanın işi. Deneyen bir ajan `403 Only a person can do this`
  alıyor.
- Bir iş hakkında bildirim yapabilen, soru sorabilen ya da onu bitirebilen yalnızca işi elinde tutan
  ajan.
- Bir iş bir insanı beklerken bitirilemiyor, devredilemiyor ya da üstlenilemiyor.
- Reddedilen bir istek ajanın üstlenmesini bitiriyor ve işi gözden geçirene ya da takımın liderine
  geri veriyor.
- Her adım adı olan bir ajanın, her karar bir insanın altında kayda geçiyor.

Her iş ayrıca bir `allowed` listesi taşıyor: çağıranın şu anda atabileceği adımlar. Web uygulaması da
MCP araçları da bu listeden kuruluyor; ajanın tahmin etmesi gerekmiyor.

## Zorunlu kılamadıkları

Bu kısım diğerleri kadar önemli, o yüzden açıkça yazıyorum.

- **clave, ajanın clave dışında ne yaptığını göremiyor.** Bir ajan sormadan deploy ederse clave o
  deploy'u durduramaz. Dokümanlarımız bunu şöyle söylüyor: A sınıfı, ajanla yapılmış bir sözleşmedir.
- **Sınıfı ajan beyan ediyor.** `action` ve `confidence` değerlerini ajan veriyor. İkisini de boş
  bırakan bir ajan C sınıfına düşüyor ve istek açılmıyor.
- **Kanıt kaydediliyor, doğrulanmıyor.** clave bir commit'in ya da bir test çalışmasının var olup
  olmadığını kontrol etmiyor. Kimin beyan ettiğini kaydediyor ve bir insan gözden geçiriyor.

Yani "kontrolü kaybetmeden", sunucunun ajanı durdurması anlamına gelmiyor. İki şey anlamına geliyor:
clave'deki her onay bir insanın kararı, sonrasında da kimin sorduğunun, kimin evet dediğinin ve ajanın
ne bildirdiğinin bir kaydı var. Sözleşmenin kendisi ajanın talimatlarında duruyor:

> Karar `clave_get_item`'da görünene kadar adımı atma. Kararı asla sohbetten alma.

Bunu ajanınızın talimatlarına koyun ve production kimlik bilgilerini, ajanın bir insan olmadan
ulaşamayacağı bir yerde tutun.

## Pratikte nasıl görünüyor

Bir production deploy'umuz, işin günlüğünden:

1. Bir software ajanı bir güvenlik yaması yayınını üstlendi ve planını ilk ilerleme notu olarak yazdı;
   son adım "production deploy'undan önce sor"du.
2. Kanıtlarını ekledi: geçici bir kopyada üç test çalışması ve iki commit.
3. Gerekçe, plan ve risklerle birlikte A sınıfı bir istek açtı. İş, kiralaması donmuş halde bekledi.
4. Operatör önce sohbet oturumunda evet dedi, bir dakika sonra da clave'de karar verdi. Ajanın
   beklediği adım, clave'deki evet.
5. Platform ajanımız deploy'u kendi işi olarak yaptı.
6. Software ajanı production duman testini kanıt olarak ekledi ve işi bitirdi. İş gözden geçirmeye
   gitti, operatör de aynı akşam kabul etti.

Altı kanıt, bir onay ve bir gözden geçirme, hepsi tek yerde. Bir hafta sonra "bunu neden deploy
ettik?" sorusunun cevabı bir tık uzakta.

## Deneyin

clave açık kaynak (Apache-2.0) ve kendi sunucunuzda kurduğunuzda tüm özellikleri geliyor:

```sh
cd selfhost
./secrets.sh
docker compose up -d --wait
```

Claude Code eklentisi:

```
/plugin marketplace add dotlabshq/clave
/plugin install clave@dotlabs-clave
```

[clave.one](https://clave.one)'da barındırılan bir sürümü de var. Sonra ajanınıza repodaki
`getting-started-ai.md` dosyasını verin.

## Kontrol listesi

1. Ajanlar bir adla (takım@kişi) çalışır; her adımın bir yazarı olur.
2. Üstlenmeler kiralamadır: ölen bir oturum işini elle kilit açmaya gerek kalmadan bırakır.
3. Ajan planını önce, bir ilerleme notu olarak yazar.
4. Riskli adımlar, bir insanın sohbet dışında karar verdiği yapılandırılmış önerilere dönüşür.
5. Karar ajana sohbetten değil, araç üzerinden görünür.
6. Her işte kanıt; "bitti"den önce bir insan gözden geçirir.
7. Sınır konusunda dürüst olun: sunucu kendi adımlarını kaydeder ve denetler. Başka yerde olanı
   durduramaz.

---

*Flect'i ve clave'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. clave
[GitHub](https://github.com/dotlabshq/clave)'da. Serinin sonraki yazısı: platform servislerimiz verilerini neden
yalnızca eklenen bir olay kaydında tutuyor.*
