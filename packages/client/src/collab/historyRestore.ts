import type { HistoryRecorder } from '@colanwrite/shared'
import type { JSONContent } from '@tiptap/core'
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap'

/** TipTap 的 Collaboration 扩展固定使用这个 fragment 名 */
const FRAGMENT_NAME = 'default'

/**
 * 取历史某一帧的 ProseMirror JSON，用于「恢复到某版本」。
 *
 * 为什么走 JSON 而不是直接 apply 快照：Yjs 的删除是墓碑，
 * 把旧快照 apply 进当前文档只会**合并**（旧内容加回来，现有内容还在），
 * 得不到"覆盖"效果。转成 ProseMirror JSON 后交给 editor.commands.setContent，
 * 才会产生"删除现有 + 插入旧内容"的正常编辑操作，既受 schema 校验，
 * 也能进协作撤销栈。
 *
 * @param seq 目标历史帧序号（即 HistoryEntry.seq）
 * @returns 该帧的文档 JSON；序号早于第一条记录时返回 null
 */
export function snapshotJsonAt(history: HistoryRecorder, seq: number): JSONContent | null {
  const snapshot = history.replay(seq, { fragmentName: FRAGMENT_NAME })
  try {
    // at 为 null 表示这一帧之前没有任何记录，没有可恢复的内容
    if (!snapshot.at) return null
    const raw = yXmlFragmentToProsemirrorJSON(snapshot.doc.getXmlFragment(FRAGMENT_NAME))
    // 工具函数的内容数组元素可能是嵌套数组，摊平后再交给 TipTap
    const content = (raw.content ?? []).flat() as JSONContent[]
    return { type: 'doc', content }
  } finally {
    // 快照是临时 Doc，用完立刻释放，避免长时间持有历史副本
    snapshot.doc.destroy()
  }
}
