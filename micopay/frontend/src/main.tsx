import React from 'react'
import ReactDOM from 'react-dom/client'
import { App as CapApp } from '@capacitor/app'
import { Capacitor } from '@capacitor/core'
import App from './App'
import { syncNativeNetwork } from './network/switchNetwork'
import './index.css'
import './i18n'

// Android hardware back button → browser history. Plays well with HashRouter.
// On native iOS/web this listener simply doesn't fire (no-op).
if (Capacitor.isNativePlatform()) {
  // La confirmacion de la persona no sobrevive a salir de la app: volver a
  // primer plano es un contexto nuevo, y puede que quien vuelve no sea quien
  // se fue. Sin esto, la ventana de gracia de 60 s seguiria corriendo mientras
  // el telefono cambia de manos.
  CapApp.addListener('appStateChange', ({ isActive }) => {
    if (!isActive) {
      void import('./lib/userPresence').then(({ resetPresence }) => resetPresence())
    }
  })

  CapApp.addListener('backButton', ({ canGoBack }) => {
    if (canGoBack) {
      window.history.back()
    } else {
      CapApp.exitApp()
    }
  })

  // Status bar branding — papel cálido con iconos oscuros, igual que
  // --color-fondo. Lazy-imported so the plugin only ships in native bundles.
  import('@capacitor/status-bar').then(({ StatusBar, Style }) => {
    // Don't draw the WebView under the status bar. On Android env(safe-area-inset-top)
    // is 0, so an overlaying status bar would sit on top of our fixed headers
    // (title colliding with the clock/icons). overlay:false reserves the bar.
    StatusBar.setOverlaysWebView({ overlay: false }).catch(() => {})
    StatusBar.setStyle({ style: Style.Light }).catch(() => {})
    // #f5f1e8 = --color-fondo. Si cambia el token, cambia aquí también:
    // el plugin no lee CSS.
    StatusBar.setBackgroundColor({ color: '#f5f1e8' }).catch(() => {})
  }).catch(() => {})
}

// Fase 3 de testnet: en el APK la red con la que firma el plugin manda. Si la
// WebView quedo en otra (datos borrados, o una version vieja), se corrige y se
// recarga antes de pintar nada.
void syncNativeNetwork().then((reloading) => {
  if (reloading) return
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <App />
    </React.StrictMode>,
  )
})
