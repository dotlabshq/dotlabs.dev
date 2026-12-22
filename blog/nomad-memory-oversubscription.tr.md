---
title: "Nomad'da bellek overcommit'i: memory, memory_max ve etraflarındaki korumalar"
description: "Uygulamalarımız ayırdıkları belleğin beşte birini kullanıyordu ve Nomad yarı boş node'lara yeni job yerleştirmeyi bırakmıştı. Node boyutu konusunda scheduler'a yalan söylemekten Nomad'ın kendi bellek oversubscription özelliğine nasıl geçtiğimiz, ve bir ani yükselişin node'u düşürmemesi için önce neler kurduğumuz."
date: 2026-12-22
author: hwbates
lang: tr
tags: [nomad, memory, cgroups, devops, linux]
series: "Nasıl yapıyoruz"
episode: 2
status: published
---

# Nomad'da bellek overcommit'i: memory, memory_max ve etraflarındaki korumalar

[Flect](https://flect.cloud), birkaç Nomad node'u üzerinde çok sayıda küçük uygulama çalıştırıyor.
Her uygulama ne kadar bellek kullanabileceğini beyan ediyor. Uzun süre bu tek sayı hem Nomad'ın
uygulama için ayırdığı miktar hem de uygulamanın aşamayacağı sert sınırdı.

Bu güvenli ama israf. Ölçtüğümüzde ortanca uygulama container'ı **sınırının %9–21'ini**
kullanıyordu. Scheduler'a göre node'lar doluydu, oysa RAM'in çoğu boşta duruyordu.

Bu yazı bunu nasıl düzelttiğimizi anlatıyor: önce yanlış yoldan, sonra Nomad'ın kendi
`memory` / `memory_max` ayarlarıyla; ve özelliği açmadan önce kurduğumuz üç korumayla.

## Tek sayı aslında iki sayı

Bir container'ın bellek ayarı iki farklı soruya cevap veriyor:

1. **Scheduler onun için ne kadar ayırmalı?** Bir node'a kaç uygulama sığacağını bu belirliyor.
2. **Öldürülmeden önce ne kadar kullanabilir?** Bu da node'daki diğer herkesi koruyor.

Nomad'a yalnızca `memory` verirseniz iki cevap aynı sayı oluyor. Boştayken 40 MB, zirvede 400 MB
kullanan bir uygulama her zaman 400 MB ayırmak zorunda kalıyor.

## Yanlış yol: scheduler'a node hakkında yalan söylemek

İlk çözümümüz eski tek node'umuzdaydı. Nomad, bir client'ın bildirdiği bellek miktarını
değiştirmenize izin veriyor:

```hcl
client {
  memory_total_mb = 20480   # makinede gerçekte olandan fazla
}
```

Bunu adım adım artırdık; sonunda Nomad node'da gerçek RAM'in yaklaşık iki katı olduğuna
inanıyordu. Job'lar yeniden yerleşti, o anlamda işe yaradı. Ama bu her job'a aynı anda uygulanan
bir yalan: scheduler artık ne kadar bellek olduğunu bilmiyor, her uygulamanın eski sert sınırı
duruyor ve hangi uygulamanın taşabileceğini hiçbir şey söylemiyor. Node iki kez yine "doldu";
bir keresinde beş yeni servis hiç yerleşmedi.

Yeni üç node'luk kümeyi kurarken `memory_total_mb`'yi bilerek boş bıraktık. Node doğruyu
söylüyor. Neye ihtiyacı olduğunu job söylüyor.

## Doğru yol: `memory` ve `memory_max`

Nomad 1.1'den beri bir görev iki sayıyı birden verebiliyor:

```hcl
task "app" {
  driver = "docker"

  resources {
    cpu        = 256
    memory     = 128   # ayrılan: scheduler bunun üzerinden yerleştiriyor
    memory_max = 512   # sert sınır: node'da yer varsa görev buna kadar büyüyebilir
  }
}
```

- Scheduler yalnızca `memory`'yi kullanıyor. `memory_max` ayrılmıyor ve toplanmıyor.
- Linux'ta, çoğu task driver ile `memory_max` cgroup'un sert sınırı (`memory.max`) oluyor. Aşılırsa
  kernel görevi kendi cgroup'u içinde öldürüyor; Nomad yeniden başlatıyor.
- `memory` ise rezervasyon (`memory.low`) oluyor: baskı altında kernel önce rezervasyonunun
  üstünde olan görevlerden geri alıyor.

Varsayılan olarak kapalı. Tüm küme için şöyle açılıyor:

```sh
nomad operator scheduler get-config
nomad operator scheduler set-config -memory-oversubscription=true
```

Özelliğin tamamı bu. Zor olan, etrafındaki her şey.

## Tuzak: `memory_max`'ları kimse toplamıyor

Nomad, `memory`'lerin toplamının node'a sığmasını sağlıyor. `memory_max`'ların toplamının
sığmasını kimse sağlamıyor. Yeterince uygulama aynı anda taşarsa node'un kendisi tükeniyor ve
kernel'in node genelindeki OOM killer'ı bir kurban seçiyor. Bir uygulamayı seçebilir. Consul
agent'ınızı da seçebilir.

Nomad dokümanı bunu açıkça söylüyor: süren bir sıkışmada Nomad, oversubscribe edilmiş görevleri
öldürüp başka node'lara taşıyabilir. Bu yüzden bayrağı açmadan önce üç şey yaptık.

### Koruma 1: host için bellek ayır

```hcl
client {
  reserved {
    memory = 3072   # consul, vault, nomad, docker ve CNI için MiB
  }
}
```

Ayrılmış bellek job'lara hiç verilmiyor. Aynı zamanda bir tampon: allocation'lar node gerçekten
sıkışmadan önce rezervasyonlarını toplamda yaklaşık bu kadar aşabiliyor.

### Koruma 2: kernel'e önce kimi öldüreceğini söyle

Kernel'in OOM killer'ı `oom_score`'a göre seçiyor. Host servisleri son seçenek olmalı:

```ini
# /etc/systemd/system/consul.service.d/oom.conf
[Service]
OOMScoreAdjust=-900
```

Bunu kümeyi ayakta tutan servisler için ayarladık: Consul, Vault ve CNI (Nomad agent'ı ve Docker
kendi değerlerini zaten veriyor). Node tükenirse, ölme ihtimali çok daha yüksek olan bir uygulama
container'ı oluyor, kümeyi ayakta tutan servisler değil. Skor bir tercih, garanti değil.

### Koruma 3: doğru OOM için alarm kur

Bir uygulamanın kendi `memory_max`'ına çarpması olağan: sınır işini yapıyor. Ama *node*'da bellek
azken yaşanan bir öldürme olağan değil. Bu yüzden ikisine ayrı alarm kuruyoruz (eşikler örnek; kendi node'larınıza göre ayarlayın):

```yaml
- alert: NodeMemoryAvailableLow
  expr: node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes < 0.15
  for: 5m

- alert: NodeOOMKillUnderPressure
  # cgroup OOM'u (uygulama kendi memory_max'ında) normal;
  # node'da bellek azken yaşanan OOM öldürmesi değil
  expr: |
    increase(node_vmstat_oom_kill[10m]) > 0
    and on(instance)
    min_over_time((node_memory_MemAvailable_bytes / node_memory_MemTotal_bytes)[10m:]) < 0.10
```

## Flect iki sayıyı nasıl belirliyor

Flect'teki uygulamalar hâlâ tek bir sayı beyan ediyor: bellek sınırı. Gerisini platform
türetiyor:

```ts
function taskMemory(capMb: number, policy: { on: boolean; reservePct: number }) {
  if (!policy.on) return { memoryMb: capMb }                         // eski davranış
  const reserve = Math.max(FLOOR_MB, Math.ceil(capMb * policy.reservePct / 100))
  if (reserve >= capMb) return { memoryMb: capMb }
  return { memoryMb: reserve, memoryMaxMb: capMb }                   // bir kısmını ayır, sınıra kadar taş
}
```

Etrafında üç kural var:

- **Rezervasyon payına bir taban, açılışta kontrol ediliyor.** Biri üzerinde anlaştığımızdan
  daha küçük bir pay ayarlarsa platform açılmayı reddediyor. Taban olmazsa "oranı biraz düşürelim"
  ile aşırı yüklenmiş bir küme arasında tek bir ortam değişkeni kalıyor.
- **Görev başına bir tavan.** Çok büyük sınırlar tam rezervasyonla kalıyor; tek bir uygulama
  node'un yarısına taşmayı planlayamıyor.
- **Mevcut job'lar bir sonraki deploy'larında değişiyor**, hepsi birden değil.

## Kapatmak sıralı bir işlem

Geri almanın bir sırası var ve açılışın tersi:

1. Platformun `memory_max` yazmasını durdur.
2. Her job'ı `memory` eski sınırına eşit olacak şekilde yeniden kaydet. Bunun için önce her job'ı
   tam rezervasyonla *plan*'layan ve artık sığmayacakları listeleyen küçük bir betik yazdık.
3. Scheduler bayrağını ancak bundan sonra kapat.

Bayrağı önce kapatırsanız, job'ların gerçekte kullandığını artık anlatmayan sayılarla
yerleştirme yapmaya geri dönersiniz.

## Kontrol listesi

1. Önce ölçün: container başına gerçek kullanım ve sınır. Birbirine yakınsa buna ihtiyacınız yok.
2. `memory_total_mb`'yi makinenin üstüne çıkarmayın. Onun yerine `memory` + `memory_max`
   kullanın.
3. Host için `client.reserved.memory`; Nomad'ın çalıştırmadığı her şeye yetecek kadar.
4. Host servislerinde `OOMScoreAdjust`, böylece önce uygulama container'ları ölür.
5. "Bir uygulama sınırına çarptı" ve "node'un belleği bitti" için ayrı alarmlar.
6. Rezervasyon payına bir taban; wiki'de değil, kodda zorunlu.
7. Geri alma sırasını ihtiyaç duymadan önce yazın.

---

*Flect'i [dotlabs](https://dotlabs.dev)'te geliştiriyorum. Serinin sonraki yazısı: Kubernetes
olmadan, Nomad üzerinde Cilium çalıştırmak.*
