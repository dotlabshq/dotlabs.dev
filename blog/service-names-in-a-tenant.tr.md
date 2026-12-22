---
title: "Bir tenant içinde servis isimleri: http://api:8080 paylaşımlı bir kümede nasıl çözülüyor"
description: "Eskiden her servise kardeşlerinin adreslerini ortam değişkeni olarak veriyorduk; her taşınma çağıranları yeniden başlatıyordu. Artık bir servis doğrudan http://api:8080'i çağırıyor. Nomad ve Cilium üzerinde, isimleri yalnızca çağıranın kendi tenant'ı ve kapsamı içinde cevaplayan küçük, node başına bir DNS çözücüsü."
date: 2026-12-22
author: hwbates
lang: tr
tags: [dns, nomad, cilium, networking, devops]
series: "Nasıl yapıyoruz"
episode: 4
status: published
---

# Bir tenant içinde servis isimleri: http://api:8080 paylaşımlı bir kümede nasıl çözülüyor

Docker Compose'da bir servis diğerini adıyla çağırır: `http://api:8080`. Birçok müşterinin
uygulamasının yan yana çalıştığı paylaşımlı bir kümede bu basit şey şaşırtıcı derecede zor. Kimin
`api`'si? Cevap, kimin sorduğuna bağlı olmak zorunda.

Bu yazı, deploy platformumuz [Flect](https://flect.cloud)'in `http://api:8080`'i yeni ağında nasıl
çalışır hale getirdiğini anlatıyor. Bu ağ Nomad ile Cilium üzerinde çalışıyor (kurulumu 3. bölüm
anlatıyor).

## Eski yol: ortam değişkenlerinde adresler

Bir servis kimi çağırdığını `flect.toml`'da beyan ediyordu:

```toml
[services.web]
calls = ["api"]
```

platform da ona `API_SERVICE_URL=http://<ip>:<port>` veriyordu; bunu bir Nomad `template`'i
`change_mode = "restart"` ile bir env dosyasına yazıyordu. Çalışıyordu, ama bedelleri vardı:

- Değer, hedef çalışana kadar bilinmiyordu. Hedef taşındığında **her çağıran yeniden başlıyordu**.
- Yeniden başlatma fırtınalarını durdurmak için template 20 saniyelik bir sessizlik bekliyordu. Yani
  her çağıranın açılışı da ~20 saniye bekliyordu.
- Yalnızca ilk sağlıklı instance yazılıyordu. İkinci bir replika çağıranlardan trafik almıyordu.
- Her servis aynı adresleri kendi ayarlarında tekrarlıyordu.

İstediğimiz şuydu: kod `http://api:8080` desin, gerisini ağ halletsin.

## Karar: sınır kapsamdır

Flect'teki bir uygulama bir tenant'a (bir organizasyona) ve onun içindeki bir kapsama, örneğin
`prod` ya da `staging`'e ait. Üç kural koyduk:

1. **Bir servise `flect.toml`'daki adıyla ulaşılır**: `http://<servis>:<port>`. Platform adres
   enjekte etmez.
2. **Bir isim yalnızca çağıranın kendi kapsamı içinde çözülür.** Aynı tenant'ın başka bir kapsamı,
   başka bir tenant kadar uzaktır. Aynı isim, farklı cevap.
3. **Bir ismin çözülmesi hiçbir yetki vermez.** `calls` hâlâ zorunlu, çünkü ağ politikası ondan
   üretiliyor. `calls` dışındaki bir isim çözülür, bağlantı düşer.

İç yük dengeleyici yok, sidecar proxy yok, sanal IP yok. Yalnızca DNS; her çağırana farklı cevap
veren bir DNS.

## Normal bir çözücü bunu neden yapamaz

Bir DNS sunucusu bir soru görür, tenant görmez. `api`'yi iki çağırana farklı cevaplamak için çözücünün
kimin sorduğunu bilmesi gerekir. Bu ağda bunu öğrenebiliyor: Cilium her endpoint'in adresini, Nomad
da her allocation'ın tenant'ını ve kapsamını biliyor.

Bu yüzden 3. bölümdeki node başına çalışan daemon
[nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator)'a bir DNS dinleyicisi
ekledik. Her soru için:

1. sorunun **kaynak adresini** alıyor;
2. o adrese sahip yerel Cilium endpoint'ini buluyor;
3. endpoint'i Nomad allocation'ıyla eşleştiriyor;
4. allocation'ın meta'sını okuyor: tenant ve kapsam;
5. o ismin **aynı tenant ve kapsamdaki** sağlıklı instance'larıyla, hangi node'da olurlarsa olsunlar,
   cevap veriyor.

Kaynak adrese burada iki sebeple güvenilebiliyor. Cilium, bir endpoint'in kendine ait olmayan bir
adresten gönderdiği paketleri düşürüyor; dinleyici de aynı node'da çalıştığı için paket hiçbir ağı
geçmiyor.

## Neyi cevaplıyor

| Soran | Ne | Cevap |
|---|---|---|
| etiketli bir uygulama endpoint'i | kendi kapsamındaki tek etiketli bir isim (`api`) | sağlıklı instance'lar, karışık sırada, TTL 5 sn |
| aynısı | kendi kapsamında olmayan tek etiketli bir isim | SOA'sız `NXDOMAIN` |
| bilinmeyen bir adres, etiketsiz bir endpoint, host | tek etiketli bir isim | `REFUSED` |
| herkes | noktalı her şey (`example.com`) | değiştirilmeden yukarı iletilir |

Bu seçimlerin birkaçı açıklamaya değer.

**Yalnızca tek etiketli isimler.** Tek etiketli bir isim içeridedir; noktalı olan her şey başkasının
işidir. `.svc.cluster.local` gibi bir sonek yok, arama alanı (search domain) yok. Çözücü tek etiketli
bir ismi asla yukarı iletmiyor. Bu göründüğünden daha önemli: genel DNS'e `org.` diye sorarsanız
adressiz ama geçerli bir cevap alırsınız, çünkü `org` bir üst düzey alan adı. `org` adlı bir servis
kafa karıştırıcı şekillerde bozulurdu.

**SOA'sız `NXDOMAIN`.** Çözücüler olumsuz bir cevabı, içindeki SOA kaydının söylediği kadar önbellekte
tutar. SOA'yı koymazsanız kimse "yok" cevabını önbelleğe almaz. İlk deploy'da bir saniye sonra ortaya
çıkan bir isim hemen çalışır.

**`AAAA` için boş cevap.** İstemciler çoğu zaman IPv4 ve IPv6'yı birlikte sorar. `AAAA` için boş bir
`NOERROR`, onu beklemedikleri anlamına gelir.

**Başka bir tenant'ın ismi, var olmayan bir isimle aynı görünür.** İkisi de aynı aramadan aynı
`NXDOMAIN`'i alır. Çözücüyü başka tenant'ların ne çalıştırdığını öğrenmek için kullanamazsınız.

Bir servisin içinden şöyle görünüyor (adresler örnek):

```console
$ cat /etc/resolv.conf
nameserver 10.10.0.10

$ dig +short api
10.10.2.17
10.10.3.41

$ dig billing            # yalnızca başka bir tenant'ta var
;; ->>HEADER<<- opcode: QUERY, status: NXDOMAIN

$ curl -s http://api:8080/healthz
ok
```

## Tam olarak bir çözücü

`resolv.conf`'a tekrar bakın: bir `nameserver`, başka hiçbir şey. Bu bilerek böyle.

Alpine imajlarındaki C kütüphanesi musl, bir sorguyu listedeki her nameserver'a aynı anda gönderiyor
ve ilk kesin cevabı alıyor. Listede ikinci, sıradan bir çözücü olsaydı, onun `api` için verdiği
`NXDOMAIN` yarışı kazanabilirdi. Bu yüzden uygulama job'ları yalnızca isim dinleyicisini listeliyor;
o da diğer her şeyi yukarı iletiyor, böylece genel isimler çalışmaya devam ediyor.

Nomad job'ında:

```hcl
network {
  mode = "cni/cilium"
  port "http" { to = 8080 }
  dns {
    servers = ["10.10.0.10"]   # isim dinleyicisi, başka hiçbir şey
  }
}
```

Node başına tek çözücü, onun ayakta kalması gerektiği anlamına geliyor. Birkaç saniyede bir kendini
UDP ve TCP üzerinden kontrol ediyor ve ancak ondan sonra systemd'ye canlı olduğunu söylüyor
(`Type=notify`, `WatchdogSec=15s`). Takılan bir dinleyici 15 saniye içinde yeniden başlatılıyor.
Tablosunu bir durum dosyasında tutuyor; böylece Nomad'a ulaşılamazken yeniden başlasa bile bilinen son
durumdan cevap veriyor.

## Sağlık bilgisi Nomad'dan geliyor

Çözücü, Nomad'ın sağlıklı saydığı instance'larla cevap veriyor: çalışan ve deployment'ı tarafından
sağlıklı işaretlenmiş olanlar. Kademeli bir deploy sırasında çağıranlar yeni bir instance'a ancak
Nomad onun sağlıklı olduğunu söylediğinde geçiyor.

Bir boşluk var: deployment bittikten sonra Nomad sağlık değerlendirmeyi bırakıyor. Consul kontrol
etmeye devam ediyor ama çözücü Consul'u okumuyor. Bu yüzden platform bu ağdaki her sağlık kontrolüne
`check_restart` ekliyor:

```hcl
check {
  type         = "http"
  path         = "/healthz"
  interval     = "5s"
  timeout      = "2s"
  address_mode = "alloc"
  check_restart {
    limit = 3        # art arda 3 hatadan sonra yeniden başlat,
    grace = "30s"    # bu onu cevaplardan da çıkarır
  }
}
```

## Geliştiriciler için ne değişti

```toml
[services.web]
port  = 3000
calls = ["api"]      # hâlâ zorunlu: politika bundan üretiliyor

[services.api]
port  = 8080
```

```js
// web içinde
const res = await fetch("http://api:8080/orders");
```

Adresler için ortam değişkeni yok. Aynı kod, servis adının aynı zamanda host adı olduğu Docker
Compose'da da değişmeden çalışıyor.

Kendi geçişimizden bir örnek: bir JWT yayıncısı (`iss`) genel URL olarak kalıyor, çünkü o bir adres
değil, bir tanımlayıcı. İmza anahtarlarını çekmek ise isimle yapılabiliyor.

## Sonuçlar

Gerçek uygulamaları taşımadan önce bir deneme kapsamında yaklaşık bir gün denedik:

- **Bir hedefi yeniden deploy etmek hiçbir çağıranı yeniden başlatmadı.** Önceden her çağıran yeniden
  başlıyordu.
- **İki replikalı bir yeniden deploy sırasında 1.047 istek, 0 hata.** Eski ve yeni instance'lar
  yaklaşık bir saniye üst üste çalıştı.
- Bir node'dan Nomad'a beş dakika ulaşılamazken dinleyici cevap vermeye devam etti: 31'de 31.
- Bir endpoint 11 saniyede 20.000 sorgu gönderdi. Çağıran başına sınır bunların 1.159'unu düşürdü;
  aynı node'daki başka bir tenant'ın servisi 150'de 150 cevap aldı, en yavaşı 33 ms'de.
- Takılan bir dinleyici watchdog tarafından 15. saniyede yeniden başlatıldı.

## Kaybettiğimiz ~28 saniye

İlk node'u geçirirken önce eski çözücüyü adresten kaldırdık, sonra isim dinleyicisini başlattık.
Uygulamaların DNS'i yaklaşık 28 saniye yoktu.

Diğer node'larda tersini yaptık: önce dinleyiciyi başlat (adresi her 2 saniyede bir bağlamayı
deniyor), sonra eski çözücüyü kaldır. Kesinti 2 saniyenin altına indi. Runbook artık şunu söylüyor:
önce isimler açılır, sonra eski çözücü kapanır.

Diğer ders alarmlarla ilgiliydi: öldürme ve takılma için hiçbir alarm çalmadı, çünkü watchdog ikisini
de iki dakikalık "dinleyici kapalı" kuralından önce düzeltti. Her yeniden başlatmada çalan bir alarm
ekledik.

## Kontrol listesi

1. Tek etiketli isimler içeridedir; noktalı her şey değiştirilmeden yukarı gider.
2. Çağıranı kaynak adresle tanıyın, ama yalnızca ağın bunu garanti ettiği yerde (aynı node'da,
   sahte kaynaklar düşürülürken).
3. SOA'sız `NXDOMAIN`, boş `AAAA`: önbellekte "yok" kalmaz, bekleme olmaz.
4. Uygulamanın `resolv.conf`'unda tam olarak bir çözücü; o da genel isimleri iletir.
5. Sağlık bilgisi scheduler'dan, deployment sonrası için de `check_restart`.
6. Çözmek erişmek değildir: ağ politikasını ayrı tutun.
7. Çözücü değiştirirken: önce yenisini açın, sonra eskisini kapatın.
8. Yalnızca "iki dakikadır kapalı" için değil, yeniden başlatmalar için de alarm kurun.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Çözücü, açık kaynak
[nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator)'ın bir parçası. Serinin
sonraki yazısı: uygulamalara veritabanı parolalarını vermeyin.*
