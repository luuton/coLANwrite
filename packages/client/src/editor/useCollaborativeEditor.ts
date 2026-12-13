import { useEffect, useState } from 'react'
import * as Y from 'yjs'
import { useEditor, type Editor } from '@tiptap/react'
import Collaboration from '@tiptap/extension-collaboration'
import CollaborationCaret from '@tiptap/extension-collaboration-caret'
import type { CollabProvider, PeerInfo } from '@colanwrite/shared'
import { createEditorExtensions } from './extensions.ts'
import { reportBlockedImage, stripInlineImages } from './image.ts'

export interface UseEditorOptions {
  doc: Y.Doc | null
  provider: CollabProvider | null
  user: PeerInfo
  editable: boolean
}

/**
 * TipTap 协作编辑器。
 *
 * 三处 v2 与 v3 的差异（文档 §5.9），照抄旧示例一定会踩：
 * 1. StarterKit 必须关闭内置 undoRedo，否则与 Yjs 的撤销栈冲突
 * 2. 远程光标的 CSS class 是 collaboration-carets__caret（v3），不是 collaboration-cursor__caret
 * 3. 撤销/重做由 Collaboration 扩展内置的 yUndoPlugin 提供，无需额外安装
 */
export function useCollaborativeEditor(opts: UseEditorOptions): {
  editor: Editor | null
  remoteCursors: number
} {
  const { doc, provider, user, editable } = opts
  const readOnly = provider?.access === 'readonly'
  const effectiveEditable = editable && !readOnly
  const [remoteCursors, setRemoteCursors] = useState(0)
  const extensions = createEditorExtensions()
  if (doc && provider) {
    extensions.push(
      Collaboration.configure({ document: doc }),
      CollaborationCaret.configure({
        provider,
        // CollaborationCaret 会替换整个 awareness.user，需同时保留观察者标记。
        user: { name: user.name, color: user.color, readOnly: user.readOnly },
      }),
    )
  }

  const editor = useEditor(
    {
      // doc/provider 就绪前不渲染内容，避免出现两个编辑器实例
      editable: effectiveEditable,
      extensions,
      editorProps: {
        attributes: {
          class: 'colanwrite-editor',
          spellcheck: 'false',
        },
        // 从网页复制图片会带上 base64 的 <img>，这里剥掉，只留外链图片
        transformPastedHTML: stripInlineImages,
        // 直接粘贴/拖入图片文件同样拒绝：本应用不托管图片
        handlePaste: (_view, event) => {
          const files = Array.from(event.clipboardData?.files ?? []).filter((f) => f.type.startsWith('image/'))
          if (files.length === 0) return false
          event.preventDefault()
          reportBlockedImage(files.length, 'file')
          return true
        },
        handleDrop: (_view, event) => {
          const files = Array.from((event as DragEvent).dataTransfer?.files ?? []).filter((f) => f.type.startsWith('image/'))
          if (files.length === 0) return false
          event.preventDefault()
          reportBlockedImage(files.length, 'file')
          return true
        },
      },
    },
    // 手动重连也可能替换 awareness，光标插件必须重新绑定。
    [doc, provider, provider?.awareness]
  )

  useEffect(() => {
    if (!editor || editor.isDestroyed) return
    editor.setEditable(effectiveEditable)
    // 权限切换不会重建任务节点，需要同时更新已有的复选框。
    for (const checkbox of editor.view.dom.querySelectorAll<HTMLInputElement>('input[type=checkbox]')) {
      checkbox.disabled = !effectiveEditable
    }
  }, [editor, effectiveEditable])

  // 统计远程光标数量，用于界面提示（不参与实际渲染）
  useEffect(() => {
    if (!provider) {
      setRemoteCursors(0)
      return
    }
    const update = (): void => {
      setRemoteCursors(Math.max(0, provider.status.peers.length))
    }
    update()
    const off = provider.on('status', update)
    return off
  }, [provider])

  return { editor, remoteCursors }
}
