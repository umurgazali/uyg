# PrefabrikOS

Prefabrik ve konteyner işletmeleri için Türkçe CRM, teklif, sipariş, üretim ve malzeme satın alma yönetimi MVP'si.

## Yerel geliştirme

Node.js 20 veya üstü gerekir.

İlk kez çalıştırmadan önce `.env.example` dosyasını `.env` olarak kopyalayın. Üç hesap parolasını ve `SESSION_SECRET` değerini güçlü, size özel değerlerle değiştirin. `.env` Git'e eklenmez. Mevcut yerel veri klasörünüz varsa kullanıcı hesapları korunur.

```bash
npm install
npm run dev
```

React arayüzü ve Node.js API'si birlikte başlar. Vite varsayılan olarak `http://localhost:5173` adresini kullanır; bu port doluysa sıradaki boş porta (ör. `5174`) geçer. Geliştirme API'si `3002` portundadır. İlk çalıştırmada örnek kayıtlar `data/state.json` dosyasına oluşturulur; sonraki açılışlarda kayıtlar korunur. Durdurmak için terminalde `Ctrl+C` kullanın.

İlk kurulumdaki yönetici, satın alma ve super admin hesapları `.env` içindeki kullanıcı adı/parola ayarlarıyla oluşturulur. Platform yöneticisi Super admin ekranından şirket tenantları ve şirket kullanıcılarını yönetir. Her şirketin CRM, teklif, sipariş ve satın alma verileri ayrı `data/companies/<şirket-kimliği>.json` dosyasında; şirket ve kullanıcı hesapları `data/platform.json` içinde tutulur. Mevcut Marmara Yapı Sistemleri verileri `data/state.json` dosyasında korunur.

## Malzeme satın alma

Malzeme Siparişleri ve Malzeme Fiyat Listesi ayrı ekranlardır. Bir siparişte birden fazla malzeme satırı açılabilir; yeni malzeme sipariş sırasında da tanımlanabilir. Kodlar artan `MAL-000001` sırasıyla eklenir ve liste sırası sabittir. Her teslimat gerçek miktar/fiyat ve belge numarasıyla kaydedilir; stok hareketi ve fiyat geçmişi tek işlemde oluşur. Tedarikçi ödemeleri ve iadeler/mahsuplar finans kaydına bağlanır; API tekrar isteklerini kayıt kimliğiyle engeller. Fiyat listesi `.xlsx` olarak indirilebilir.

Satın alma işlemleri, stok girişi, finans hareketi, durum/not geçmişleri ve fiyat düzeltmeleri sunucu tarafında denetlenir. Yönetici fiyat düzeltmesi ekleyebilir; satın alma hesabı sipariş ve teslimat işlemlerini yürütebilir. Ticari siparişler ve malzeme kayıtları fiziksel olarak silinmez.

## Teklifler ve ekler

Tekliflerde müşteri, teklif/geçerlilik/takip tarihleri, konu ve durum tutulur. Ürün/hizmet kalemlerinden toplam otomatik hesaplanır. Teklife 20 adede kadar, her biri en fazla 8 MB olan PDF, görsel, Office, CSV veya metin dosyası eklenebilir. Dosyalar `DATA_DIR/uploads` altında, teklif kayıtları ayrı olarak `DATA_DIR/state.json` içinde saklanır.

## Bildirim, departman ve SLA

Bildirim merkezi yeni CRM/teklif/sipariş olaylarını, departman devirlerini ve SLA uyarılarını gösterir. Bir iş devri aktarılır, hedef kullanıcı tarafından teslim alınır, başlatılır, tamamlanır veya gerekçeyle geri gönderilir; adımlar zaman ve kullanıcı bilgisiyle kaydedilir. Firma yöneticisi departmanları ve departman bazlı ilk yanıt/tamamlama hedeflerini ayarlar. SLA süreleri şu an takvim dakikasıyla işler; iş günü/tatil takvimi henüz tanımlanmamıştır.

Firma yöneticisi SMTP sunucu bilgilerini İş Akışı ekranından kaydedip test e-postası gönderebilir. SMTP parolası AES-256-GCM ile şifrelenir; dağıtımda sabit ve gizli `SESSION_SECRET` kullanın, anahtarı değiştirirseniz parolayı SMTP ayarlarından yeniden girin. Bekleyen e-postalar otomatik yeniden denenir; kalıcı hatalar yönetici ekranındaki kuyrukta görünür. Kullanıcı e-posta adresleri Super admin kullanıcı erişimleri bölümünden tanımlanır.

Bu geliştirme müşteri VPS Agent/Gateway bileşenini içermez. Müşterilerin kendi Türkiye VPS ortamlarına kuruluma geçmeden önce Agent/Gateway, yedekleme ve merkezi sürüm yönetimi ayrıca tamamlanmalıdır.

## Tek firmaya özel sunucu

Bir müşterinin verisini kendi sunucusunda tutmak için her firma adına ayrı Coolify uygulaması oluşturun. Her uygulamada `DEPLOYMENT_MODE=tenant` ve o kuruluma özel `COMPANY_NAME` ayarlayın. `ADMIN_PASSWORD`, `PURCHASING_PASSWORD`, `SUPERADMIN_PASSWORD` ve `SESSION_SECRET` için her kurulumda farklı, güçlü değerler kullanın. İstenirse üç `*_USERNAME` değişkeniyle ilk hesap adlarını belirleyin. HTTPS arkasında `COOKIE_SECURE=true` kullanın.

Her firma uygulamasına ayrı ve kalıcı `/app/data` volume bağlayın. Tenant kurulumu ilk açılışta yalnızca bu firmanın boş veri klasörünü kabul eder; mevcut platform veya başka firma verisi içeren klasörde başlamayı reddeder. Firma adı `COMPANY_NAME` ile yönetilir ve bu kurulumda başka firma eklenemez. İlk `SUPERADMIN_USERNAME` hesabı “Firma Yetkilisi” olarak kendi sunucusundaki kullanıcıları, rolleri, departmanları ve parolaları yönetir. `ADMIN_USERNAME` uygulama içi yönetici, `PURCHASING_USERNAME` satın alma hesabıdır.

Bu kurulumlar birbirinden bağımsızdır: merkezi platform ekranı müşteri VPS'lerini yönetmez ve Agent/Gateway, merkezi yedekleme veya merkezi sürüm yönetimi bu sürümde yoktur. Her firmanın yedeğini ve güncellemesini kendi sunucu kurulumu için ayrıca planlayın.

## Üretim / Coolify

Coolify'da bu klasör için Dockerfile dağıtımını seçin. Uygulama `3001` portunda çalışır. Kalıcı veriler için `/app/data` yoluna bir volume bağlayın. `ADMIN_PASSWORD`, `PURCHASING_PASSWORD`, `SUPERADMIN_PASSWORD` ve `SESSION_SECRET` ortam değişkenlerini güçlü değerlerle ayarlayın; üretim modu bunlar olmadan başlamaz. Merkezi platform için `DEPLOYMENT_MODE=platform` (varsayılan), tek firmaya özel sunucu için `DEPLOYMENT_MODE=tenant` ve `COMPANY_NAME` kullanın. Kullanıcı adları için `ADMIN_USERNAME`, `PURCHASING_USERNAME` ve `SUPERADMIN_USERNAME` değerleri de ayarlanabilir.

Bu sürüm yerel inceleme ve iş akışı doğrulaması içindir. Platform ve her şirketin verileri ayrı JSON dosyalarında tutulur; yüksek eşzamanlı üretim yükü için PostgreSQL/nesne depolama altyapısı sonraki ölçekleme aşamasıdır. Stok ve finans kayıtları malzeme satın alma akışı için çalışır; genel depo yönetimi, cari hesaplar, fatura/irsaliye belge saklama ve mevcut bir muhasebe sistemine entegrasyon sonraki aşamadır. İlk CRM kayıtları örnek veridir.

### API güvenlik ayarları

Üretimde HTTPS kullanın ve `COOKIE_SECURE=true` ayarlayın. `TRUST_PROXY` boş bırakılırsa `X-Forwarded-For` başlığına güvenilmez; proxy arkasında gerçek istemci IP'siyle oturum sınırlandırması yapmak için buraya yalnızca Coolify/Nginx proxy'sinin güvenilir IP veya CIDR adreslerini virgülle ayırarak yazın (ör. `172.20.0.1,10.0.0.0/8`). `LOG_LEVEL` varsayılan olarak `info` seviyesindedir. SMTP ayarları yalnızca genel IP'lere çözümlenen sunuculara bağlanabilir.

API, kiracı verisini ve yazma sırasını tek bir Node süreci içinde önbelleğe alır/kilitleyerek yönetir. Bu nedenle aynı `DATA_DIR` klasörünü birden fazla API kopyasında paylaşmayın; yatay ölçeklemeden önce PostgreSQL ve paylaşımlı kilit/iş kuyruğuna geçilmelidir. Durdurma sinyallerinde açık istekler ve sıradaki yazmalar tamamlanarak sunucu kapatılır.

## Sipariş departman akışı

F/M/T/S sipariş türleri kendi aşama sırasını korur. Her aktif aşama Satış, Finans, Maliyet Kontrolü, Teknik Ofis, Satın Alma, Depo, Üretim, Kalite Kontrol, Montaj veya Sevkiyat departmanına yönlendirilir. Departman devri teslim alındı ve işleme başladı adımlarından sonra tamamlanır; tamamlanınca sipariş sunucuda atomik biçimde sonraki aşamaya taşınır ve yeni birim için bildirim/SLA kaydı açılır. Eski aktif siparişler ilk yüklemede mevcut aşamalarına göre otomatik yönlendirilir. Departman yöneticisi atanmamışsa sipariş firma yöneticisine bildirilir; ekip hesaplarını ilgili departmana bağlayarak yönlendirmeyi özelleştirebilirsiniz.
