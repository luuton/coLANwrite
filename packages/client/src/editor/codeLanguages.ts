import { createLowlight } from 'lowlight'
import bash from 'highlight.js/lib/languages/bash'
import c from 'highlight.js/lib/languages/c'
import cpp from 'highlight.js/lib/languages/cpp'
import css from 'highlight.js/lib/languages/css'
import java from 'highlight.js/lib/languages/java'
import javascript from 'highlight.js/lib/languages/javascript'
import json from 'highlight.js/lib/languages/json'
import markdown from 'highlight.js/lib/languages/markdown'
import python from 'highlight.js/lib/languages/python'
import sql from 'highlight.js/lib/languages/sql'
import typescript from 'highlight.js/lib/languages/typescript'
import xml from 'highlight.js/lib/languages/xml'
import yaml from 'highlight.js/lib/languages/yaml'

/**
 * 代码块语法高亮。
 *
 * 关键点：高亮是**视图层装饰**，文档里仍然只存纯文本 + `language` 属性。
 * - 不会因为高亮而改变同步体积或 CRDT 结构
 * - 导出 Markdown 直接复用 `language` 写成 ```lang
 * - 旧文档里的代码块没有 language，按纯文本显示，选中后可在工具栏指定
 *
 * 语言按需逐个引入（而不是 `common` 全量），控制包体；当前 13 种覆盖课设与常见场景。
 */
export const lowlight = createLowlight({
  bash, c, cpp, css, java, javascript, json, markdown, python, sql, typescript, xml, yaml,
})

// TipTap 在 language 为空时会调用 highlightAuto 猜语言，"纯文本"因此也会被着色。
// 这里把自动检测换成空实现：不指定语言就不产生任何 token，语义与界面一致。
lowlight.highlightAuto = ((text: string) => {
  void text
  // 返回空 hast Root；消费方按 result.value || result.children 取值，两者都给
  return { type: 'root', children: [], value: [], relevance: 0 }
}) as unknown as typeof lowlight.highlightAuto

export interface CodeLanguage {
  id: string
  label: string
}

/** 工具栏下拉的顺序：常用的排前面 */
export const CODE_LANGUAGES: readonly CodeLanguage[] = [
  { id: 'javascript', label: 'JavaScript' },
  { id: 'typescript', label: 'TypeScript' },
  { id: 'python', label: 'Python' },
  { id: 'java', label: 'Java' },
  { id: 'c', label: 'C' },
  { id: 'cpp', label: 'C++' },
  { id: 'sql', label: 'SQL' },
  { id: 'json', label: 'JSON' },
  { id: 'bash', label: 'Shell' },
  { id: 'yaml', label: 'YAML' },
  { id: 'xml', label: 'HTML / XML' },
  { id: 'css', label: 'CSS' },
  { id: 'markdown', label: 'Markdown' },
]

/** 语言 id 是否可用；未登记的语言按纯文本处理，避免低亮插件报错 */
export function isKnownLanguage(value: string | null | undefined): boolean {
  return !!value && CODE_LANGUAGES.some((language) => language.id === value)
}
