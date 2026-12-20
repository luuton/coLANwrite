import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './ui/App.tsx'
import { DialogProvider } from './ui/Dialog.tsx'
import { ErrorBoundary } from './ui/ErrorBoundary.tsx'
import { initPwa } from './pwa/register.ts'
import { installGlobalErrorHandlers } from './log.ts'
import './ui/styles.css'
import './ui/workbench.css'
import './ui/workspace.css'
import './ui/management.css'
import './ui/reference.css'

// 尽早注册，让页面壳在首次访问后即可离线打开
initPwa()
installGlobalErrorHandlers()

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 容器')

createRoot(container).render(
  <React.StrictMode>
    <ErrorBoundary>
      <DialogProvider>
        <App />
      </DialogProvider>
    </ErrorBoundary>
  </React.StrictMode>
)
