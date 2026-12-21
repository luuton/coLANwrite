import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './ui/App.tsx'
import { DialogProvider } from './ui/Dialog.tsx'
import { ErrorBoundary } from './ui/ErrorBoundary.tsx'
import { initPwa } from './pwa/register.ts'
import { installGlobalErrorHandlers } from './log.ts'
import { initTheme } from './ui/theme.ts'
import './ui/styles/base.css'
import './ui/styles/editor.css'
import './ui/styles/lobby.css'
import './ui/styles/dialogs.css'
import './ui/styles/guide.css'
import './ui/styles/status.css'
import './ui/styles/panels.css'
import './ui/styles/enroll.css'
import './ui/styles/collect.css'
import './ui/styles/enroll-admin.css'
import './ui/styles/sheet.css'
import './ui/styles/responsive.css'
import './ui/styles/slash-menu.css'
import './ui/styles/export-jobs.css'
import './ui/workbench.css'
import './ui/workspace.css'
import './ui/management.css'
import './ui/reference.css'
import './ui/styles/touch.css'

// 尽早注册，让页面壳在首次访问后即可离线打开
initTheme()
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
