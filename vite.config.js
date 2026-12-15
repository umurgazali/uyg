import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
const apiTarget = `http://127.0.0.1:${process.env.API_PORT || 3002}`
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
}
// Vite injects an inline React Refresh preamble in development HTML. Keep the
// exception local to the loopback development server; production stays strict.
const developmentHeaders = {
  ...securityHeaders,
  'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self' ws: wss:; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
}

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    headers: developmentHeaders,
    proxy: {
      '/api': {
        target: apiTarget,
        configure(proxy) {
          proxy.on('error', (error, _request, response) => {
            console.error(`Yerel API bağlantı hatası (${apiTarget}): ${error.message}`)
            if (!response.headersSent) {
              response.writeHead(502, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
              response.end(JSON.stringify({ error: 'Yerel API sunucusuna ulaşılamadı. API sunucusunun çalıştığını kontrol edin.' }))
            }
          })
        },
      },
    },
  },
  preview: { headers: securityHeaders },
})
