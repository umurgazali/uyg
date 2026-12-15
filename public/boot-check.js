(() => {
  const show = (title, detail) => {
    const fallback = document.getElementById('app-boot-fallback')
    if (!fallback || window.__EERP_BOOTED__) return

    const heading = fallback.querySelector('strong')
    const message = fallback.querySelector('span')
    if (heading) heading.textContent = title
    if (message) message.textContent = detail
  }

  window.addEventListener('error', event => {
    const resource = event.target?.src || event.target?.href
    if (resource && !window.__EERP_BOOTED__) {
      show('Uygulama dosyası yüklenemedi', `Yüklenemeyen dosya: ${resource}`)
    } else if (event.message && !window.__EERP_BOOTED__) {
      show('Uygulama başlatılamadı', `Tarayıcı hatası: ${event.message}`)
    }
  }, true)

  window.addEventListener('unhandledrejection', event => {
    if (!window.__EERP_BOOTED__) {
      show('Uygulama başlatılamadı', `Başlatma hatası: ${event.reason?.message || String(event.reason)}`)
    }
  })

  window.setTimeout(() => {
    if (!window.__EERP_BOOTED__) {
      const entry = [...document.scripts].find(script => script.type === 'module' && script.src)?.src || 'main.jsx'
      show('Giriş dosyası kontrol ediliyor…', `Sunucu yanıtı bekleniyor: ${entry}`)
      const controller = new AbortController()
      const timeout = window.setTimeout(() => controller.abort(), 4000)
      fetch(entry, { cache: 'no-store', signal: controller.signal })
        .then(async response => {
          const contentType = response.headers.get('content-type') || 'içerik türü yok'
          const preview = (await response.text()).slice(0, 100).replace(/\s+/g, ' ')
          const state = response.ok ? 'dosya sunucudan geldi' : 'dosya isteği başarısız'
          show('Uygulama başlatılamadı', `${state}: HTTP ${response.status} · ${contentType} · ${entry}${preview ? ` · Yanıt başlangıcı: ${preview}` : ''}`)
        })
        .catch(error => show('Giriş dosyasına ulaşılamadı', `${entry} · ${error.name || 'Hata'}: ${error.message || String(error)}`))
        .finally(() => window.clearTimeout(timeout))
    }
  }, 6000)
})()
