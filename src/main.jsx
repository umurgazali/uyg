import { Component, StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import './App.css'
import App from './App.jsx'

class AppErrorBoundary extends Component {
  state = { error: null }

  componentDidMount() {
    window.__EERP_BOOTED__ = true
  }

  static getDerivedStateFromError(error) {
    return { error }
  }

  componentDidCatch(error, info) {
    console.error('Uygulama açılış hatası:', error, info.componentStack)
  }

  render() {
    if (this.state.error) {
      return (
        <main className="app-error-screen" role="alert">
          <img src="/logos/e-icon.jpeg" alt="e-ERP" />
          <h1>Uygulama açılamadı</h1>
          <p>Açılış sırasında bir hata oluştu. Hata mesajını destek ekibinizle paylaşın.</p>
          <pre>{this.state.error.message || String(this.state.error)}</pre>
          <button onClick={() => window.location.reload()}>Yeniden yükle</button>
        </main>
      )
    }

    return this.props.children
  }
}

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
)
