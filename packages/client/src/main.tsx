import React from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './ui/App.tsx'
import { DialogProvider } from './ui/Dialog.tsx'
import { initPwa } from './pwa/register.ts'
import './ui/styles.css'

// 尽早注册，让页面壳在首次访问后即可离线打开
initPwa()

const container = document.getElementById('root')
if (!container) throw new Error('缺少 #root 容器')

createRoot(container).render(
  <React.StrictMode>
    <DialogProvider>
      <App />
    </DialogProvider>
  </React.StrictMode>
)
