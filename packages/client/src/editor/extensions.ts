import type { Extensions } from '@tiptap/core'
import CharacterCount from '@tiptap/extension-character-count'
import Highlight from '@tiptap/extension-highlight'
import Image from '@tiptap/extension-image'
import { TaskItem, TaskList } from '@tiptap/extension-list'
import Placeholder from '@tiptap/extension-placeholder'
import TextAlign from '@tiptap/extension-text-align'
import { Color, TextStyle } from '@tiptap/extension-text-style'
import CodeBlockLowlight from '@tiptap/extension-code-block-lowlight'
import { TableKit } from '@tiptap/extension-table'
import StarterKit from '@tiptap/starter-kit'
import { normalizeEditorLink } from './link.ts'
import { lowlight } from './codeLanguages.ts'

// 原生任务项在只读时会回滚勾选。保留它的事件处理，并禁用新同步进来的复选框。
const EditorTaskItem = TaskItem.extend({
  addNodeView() {
    const render = this.parent?.()
    if (!render) return null
    return (props) => {
      const view = render(props)
      const checkbox = view.dom.querySelector<HTMLInputElement>('input[type=checkbox]')
      if (checkbox) checkbox.disabled = !props.editor.options.editable
      return view
    }
  },
})

/** 连接前后使用相同的文档结构，撤销栈交给 Yjs。 */
export function createEditorExtensions(): Extensions {
  return [
    // 同优先级快捷键逆序执行，让列表缩进先于表格的 Tab 换格。
    TableKit.configure({ table: { renderWrapper: true } }),
    StarterKit.configure({
      undoRedo: false,
      // 代码块换成低亮版本；StarterKit 自带的那个必须先关掉，否则重复注册
      codeBlock: false,
      link: {
        openOnClick: false,
        defaultProtocol: 'https',
        isAllowedUri: (href, { defaultValidate }) =>
          normalizeEditorLink(href) !== null && defaultValidate(href),
        // 选中文字后粘贴 URL 的处理器只调用 shouldAutoLink。
        shouldAutoLink: (href) => normalizeEditorLink(href) !== null,
      },
    }),
    TaskList,
    EditorTaskItem.configure({
      nested: true,
      a11y: { checkboxLabel: (node) => '任务状态 ' + (node.textContent || '未命名任务') },
    }),
    // 下划线不用单独装：StarterKit v3 默认注册 Underline（options.underline !== false），
    // 再引一次会触发 "Duplicate extension names" 警告。
    // 高亮仅作视图装饰，文档仍存纯文本 + language 属性
    CodeBlockLowlight.configure({ lowlight, defaultLanguage: null }),
    // 文字颜色挂在 textStyle 标记上，需要先注册它。
    // 文字背景色已移除：它与高亮（<mark> 语义 + 6 色）功能完全重叠。
    TextStyle,
    Color,
    // 只对块级文本节点生效；表格单元格里的段落同样适用
    TextAlign.configure({ types: ['heading', 'paragraph'] }),
    Placeholder.configure({ placeholder: '开始输入，或键入 / 插入标题、列表和表格…' }),
    Highlight.configure({ multicolor: true }),
    // 只允许外链：allowBase64 关掉，避免 <img src="data:..."> 被解析进文档
    Image.configure({ inline: false, allowBase64: false }),
    CharacterCount,
  ]
}
