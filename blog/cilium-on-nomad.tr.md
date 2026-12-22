---
title: "Kubernetes olmadan, Nomad üzerinde Cilium çalıştırmak"
description: "Cilium Kubernetes olmadan da çalışabiliyor: CRD yerine etcd, dosyadan gelen politikalar, altyapıyı da Nomad'ın CNI desteği sağlıyor. Eksik olan tek parça etiketler; onun için küçük bir operatör yazdık. Kurulumun nasıl çalıştığı, tuzaklar ve konfigürasyon."
date: 2026-12-22
author: hwbates
lang: tr
tags: [cilium, nomad, ebpf, networking, devops]
series: "Nasıl yapıyoruz"
episode: 3
status: published
---

# Kubernetes olmadan, Nomad üzerinde Cilium çalıştırmak

Deploy platformumuz [Flect](https://flect.cloud) HashiCorp Nomad üzerinde çalışıyor. Farklı
müşterilerin uygulamaları aynı node'ları paylaşıyor; bu yüzden aralarındaki ağ, kurduğumuz her şey
kadar önemli: bir uygulama yalnızca erişmesine izin verilen yere erişmeli.

Bunun için Cilium istedik. Politika kernel'de eBPF ile, IP adresine göre değil iş yükünün
kimliğine göre uygulanıyor. Bir sidecar proxy'yi, kendi soketini açan bir süreç atlatabilir;
kernel'in düşürdüğü paket ise düşmüştür.

Neredeyse her Cilium rehberi Kubernetes varsayıyor. Biz Kubernetes çalıştırmıyoruz. Cilium'un da
ona ihtiyacı olmadığı ortaya çıktı; yalnızca bir boşluğu kendimiz doldurmamız gerekti. Bu yazı bunun
nasıl çalıştığını anlatıyor.

## Kubernetes'siz Cilium: üç değişiklik

Bir Kubernetes kümesinde Cilium API sunucusundan üç şey alıyor: küme durumunu nerede tutacağı,
politikaların nereden geleceği ve bir pod'un hangi etiketlere sahip olduğu. Kubernetes yoksa her
birini başka bir şeyle değiştiriyorsunuz.

**1. Durum etcd'ye gidiyor.** Agent kvstore modunda çalışıyor ve kimlikleri, node'ları ve IP
durumunu küçük bir etcd kümesinde tutuyor:

```sh
cilium-agent \
  --enable-k8s=false \
  --kvstore=etcd --kvstore-opt=etcd.config=/etc/cilium-etcd/etcd.yaml \
  --identity-allocation-mode=kvstore \
  --cluster-name=example --cluster-id=1 \
  --ipam=kubernetes --ipv4-range=10.10.1.0/24 \
  --routing-mode=tunnel --tunnel-protocol=vxlan \
  --enable-wireguard \
  --enable-policy=always \
  --static-cnp-path=/etc/cilium/policies
```

`--ipam=kubernetes` burada yanlış duruyor, ama `--ipv4-range` ile birlikte yalnızca "bu node'un kendi
aralığından adres dağıt" anlamına geliyor. İşin içinde Kubernetes yok. etcd yalnızca agent'ların
yeniden kurabileceği durumu tutuyor: kaybetmek veri değil, yeniden kayıt maliyeti demek.

Agent'ı bir Nomad job'ı olarak değil, Cilium container'ını başlatan bir systemd birimi olarak
çalıştırıyoruz. Scheduler'ın altındaki ağ, scheduler'a bağımlı olmamalı.

**2. Politika dosyalardan geliyor.** `--static-cnp-path` sıradan `CiliumNetworkPolicy`
belgelerinden oluşan bir dizini gösteriyor; `kubectl apply` ile uygulayacağınız YAML'ın aynısı.
Agent yeni, değişen ve silinen dosyaları saniyeler içinde alıyor. (Bir tuzak: adı küçük harfli bir
RFC 1123 adı olmayan dosyayı sessizce atlıyor.)

**3. Etiketler: boşluk burada.** Aşağıda anlatıyorum.

## Nomad'a bağlamak

Nomad CNI ağlarını doğrudan destekliyor. `cilium-cni`'yi Nomad'ın CNI eklenti dizinine, yanına da
bir conflist koyun:

```json
{
  "cniVersion": "1.0.0",
  "name": "cilium",
  "plugins": [
    { "type": "cilium-cni" },
    { "type": "portmap", "capabilities": { "portMappings": true }, "snat": true }
  ]
}
```

Nomad client'ını eklentiyi tanıması için bir kez yeniden başlatın; artık bir job katılmayı
seçebilir:

```hcl
group "api" {
  meta {
    tenant = "acme"
    app    = "api"
  }

  network {
    mode = "cni/cilium"            # "cilium", conflist'teki ad
    port "http" { to = 8080 }
  }

  service {
    name         = "api"
    port         = "http"
    address_mode = "alloc"          # host port'u değil, endpoint IP'sini kaydet
    check {
      type         = "http"
      path         = "/health"
      interval     = "10s"
      timeout      = "2s"
      address_mode = "alloc"
    }
  }
}
```

Buradaki iki satır bize ciddi zaman kaybettirdi:

- **`0.3.1` değil, `"cniVersion": "1.0.0"`.** 0.3.1 sürümünde CNI `CHECK` yok. Nomad client'ı yeniden
  başladığında çalıştırdığı allocation'ların ağlarını kontrol ediyor; `CHECK` yoksa `ADD`'i yeniden
  çalıştırıyor, arayüz zaten var olduğu için bu başarısız oluyor ve Nomad allocation'ı öldürüyor.
  Sıradan bir client yeniden başlatması, tek bir sayıyı değiştirene kadar o node'daki tüm Cilium
  allocation'larını düşürdü.
- **`address_mode = "alloc"`.** Host port üzerinden gelen trafik uygulamaya uzak bir node'un
  kimliğiyle ulaşıyor ve varsayılan-red politikası onu düşürüyor. Kaydı ve sağlık kontrolünü
  endpoint adresinin kendisi üzerinden yapın.

## Boşluk: etiketsiz endpoint'ler

Kimsenin bahsetmediği sorun şu: `cilium-cni` bir Nomad allocation'ı için endpoint oluşturduğunda
endpoint'in **hiç etiketi olmuyor**. CNI eklentisi yalnızca Kubernetes pod alanlarını okumayı
biliyor ve etiketleri Nomad'ın CNI argümanlarından geçirmenin bir yolu yok.

Etiketsiz bir endpoint'in kimliği `reserved:init`. Varsayılan-red altında hiçbir yere erişemiyor ve
hiçbir politika bir iş yükünü diğerinden ayıramıyor. Her politikadaki her seçici işe yaramaz oluyor.

Etiket koymanın tek yolu, her node'da bir unix soketinde duran agent'ın yerel REST API'si. Yani her
node'da bir şeyin Nomad'ı izlemesi, her allocation'ın endpoint'ini bulması ve etiketlerini yazması
gerekiyor.

## nomad-cilium-operator

O şey [nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator): her node'da
çalıştırdığımız, bağımlılığı olmayan küçük, açık kaynak bir Go daemon'ı:

```sh
NCO_META_KEYS=tenant,app \
NCO_REQUIRED_KEYS=tenant \
NCO_K8S_NAMESPACE_FROM=meta:tenant \
NCO_CLUSTER_NAME=default \
NCO_TRUSTED_NAMESPACES=apps \
NCO_NOMAD_TOKEN_FILE=/etc/nomad-cilium-operator/nomad-token \
nomad-cilium-operator
```

Her turda yaptıkları:

1. Yerel Cilium endpoint'lerini listeliyor.
2. Her birini Nomad allocation'ıyla eşleştiriyor. Nomad allocation id'sini CNI container id'si
   olarak veriyor, Cilium da bunu endpoint'e `cni-attachment-id` olarak yazıyor. Eşleştirme anahtarı
   bu.
3. Allocation'ın grup `meta`'sını okuyor, yalnızca listelediğiniz anahtarları alıyor, zorunlu
   anahtarları ve izin verilen değerleri kontrol ediyor.
4. Farklıysa bunları etiket olarak yazıyor (`nomad:tenant=acme`, `nomad:app=api`).

Birkaç tasarım kararı koddan daha önemli:

- **Olay odaklı değil, durum odaklı.** Her saniye uzlaştırıyor, daha hızlı tepki vermek için Nomad'ın
  olay akışını da izliyor ve beş dakikada bir baştan senkronize ediyor. Bir olayı kaçırırsa bir
  sonraki tur düzeltiyor.
- **Kapalı başarısız oluyor.** Zorunlu bir anahtar eksikse etiket yok; endpoint `reserved:init`'te
  kalıyor ve hiçbir yere erişemiyor. Operatör hiçbir zaman varsayılan bir değer uydurmuyor.
- **Nomad job'ı değil, host servisi.** Agent soketi node'daki *herhangi* bir endpoint'in etiketini
  değiştirebiliyor. Onu bir job'a bağlamak job'lar için host volume'lerine izin vermek demek; bunu
  istemedik.

### Namespace hilesi

Cilium'un seçicileri örtük olarak Kubernetes biçiminde iki etiket istiyor: bir namespace ve bir
cluster. Bir endpoint'te bunlar yoksa namespace'li hiçbir politika ona uymuyor. Operatör ikisini de
her zaman yazıyor ve namespace'i bir meta anahtarından alıyor. Biz namespace olarak **tenant**'ı
kullanıyoruz.

Bu bize varsayılan olarak bir tenant sınırı veriyor. Namespace'li bir `CiliumNetworkPolicy` kendi
namespace'indeki endpoint'leri seçiyor; yani bir tenant için yazılmış politika, bir kural o tenant'ı
adıyla anmadıkça başka bir tenant'ın uygulamalarıyla eşleşmiyor:

```yaml
apiVersion: cilium.io/v2
kind: CiliumNetworkPolicy
metadata:
  name: api-accepts-client
  namespace: acme            # tenant
spec:
  endpointSelector:
    matchLabels: { "nomad:app": api }
  ingress:
    - fromEndpoints:
        - matchLabels: { "nomad:app": client }
```

Etiketler, job'ın meta'sı kadar güvenilir. Job gönderebilen herkes onun meta'sını yazabilir, yani
herhangi bir tenant'ı sahiplenebilir. Operatörün güvendiği namespace'lere yalnızca platform job
gönderebiliyor ve `NCO_TRUSTED_NAMESPACES` operatörü bunlarla sınırlıyor. Varsayılan olarak hepsine
güveniyor.

### Etrafından dolaştığı iki Cilium tuhaflığı

- **Etiket güncellemeleri yalnızca anahtara göre karşılaştırılıyor.** `app=api`'yi `app=web` yaparsanız
  agent eski değeri tutuyor. Operatör önce anahtarı siliyor, sonra tüm seti gönderiyor.
- **`reserved:init` yeni etiketlerin yanında kalıyor**, ta ki hiçbir şeyi değiştirmeyen bir etiket
  isteği gelene kadar. Bu yüzden operatör etiketlerini iki kez gönderiyor.

İkisi de işler tuhaf davrandıktan sonra agent'ın kaynak kodunu okuyarak bulundu. Repodaki
uyumluluk notlarında yazılı.

## Flect'te politika nereden geliyor

Flect'in yeni ağında uygulamalar kimi çağırdıklarını `flect.toml`'da beyan ediyor. Platform bunu uygulama
başına bir politikaya çeviriyor: kendi portuna çağıranlarından giriş, çağırdıklarına onların
portlarından çıkış. Bir job gönderilmeden önce platform her Cilium node'unun yeni politika sürümünü
onaylamasını bekliyor. Sıra şöyle: politikayı genişlet, deploy et, sonra daralt.

Orada servisler birbirini isimle çağırıyor: `http://api:8080`. Operatörün her node'da çalışan isteğe bağlı
küçük bir DNS çözücüsü var; tek etiketli bir ismi yalnızca çağıranın kendi tenant'ı ve kapsamı
içindeki instance'larla cevaplıyor. Ama bir ismin çözülmesi hiçbir yetki vermiyor: `calls` izin
vermiyorsa bağlantı yine düşüyor.

## Kubernetes olmadan nelerden vazgeçiyorsunuz

- **Hubble UI** bir Kubernetes API'si istiyor. Relay üzerinden Hubble CLI sorunsuz çalışıyor ve her
  düşürülen paket kaynak ve hedef kimliğini gösteriyor.
- **Upstream garantisi yok.** Cilium, Kubernetes dışı kullanım için uyumluluk sözü vermiyor. Sürümü
  sabitleyin ve yükseltmeden önce kontrollerinizi yeniden çalıştırın.
- **Etiketler sizin işiniz.** Operatör tam da bunun için var.

## Kontrol listesi

1. Agent kvstore modunda (`--enable-k8s=false`, etcd), Nomad job'ı olarak değil host servisi olarak.
2. `--enable-policy=always` ve politikalar `--static-cnp-path`'ten, küçük harfli RFC 1123 dosya
   adlarıyla.
3. conflist'te `cniVersion` `1.0.0` (CNI `CHECK` olan herhangi bir sürüm), asla `0.3.1`.
4. `network { mode = "cni/<ad>" }` ve servisler ile kontroller için `address_mode = "alloc"`.
5. Nomad meta'sından etiket yazan ve kapalı başarısız olan bir şey.
6. Namespace etiketi = tenant; böylece namespace'li bir politika, bir kural başka bir tenant'ı adıyla
   anmadıkça kendi tenant'ında kalır.
7. `NCO_TRUSTED_NAMESPACES`, yalnızca platformun job gönderebildiği Nomad namespace'lerine ayarlı.
8. Kurduğunuzu kontrol edin: `cilium-dbg endpoint list` her endpoint için etiketleri ve kimliği
   gösteriyor.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Operatör açık kaynak:
[github.com/dotlabshq/nomad-cilium-operator](https://github.com/dotlabshq/nomad-cilium-operator).
Serinin sonraki yazısı: bir tenant içinde servis isimleri.*
