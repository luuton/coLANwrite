import { Icon } from '../LobbyIcons.tsx'
import { WorkspaceIcon } from '../WorkspaceIcon.tsx'
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type JSX,
  type KeyboardEvent as ReactKeyboardEvent,
  type UIEvent,
} from 'react'
import type * as Y from 'yjs'
import {
  SHEET_MAX_COLS,
  SHEET_MAX_ROWS,
  SHEET_MAX_SHEETS,
  addSheet,
  appendColumns,
  appendRows,
  countNonEmptyCells,
  deleteColumns,
  deleteRows,
  deleteSheet,
  ensureDefaultSheet,
  appendSheets,
  listSheets,
  readSheetEntries,
  readSheetRules,
  setSheetRule,
  listOptions,
  renameSheet,
  replaceSheets,
  writeSheetRange,
  sheetColumnName,
  type SheetCell,
  type SheetEntry,
  type SheetListRule,
  type SheetInfo,
} from '@colanwrite/shared/sheet'
import { XLSX_MIME } from '@colanwrite/shared/xlsx'
import type { CollabSession } from '../../collab/useCollab.ts'
import { buildFileName, downloadBlob } from '../export/download.ts'
import { useDialog } from '../Dialog.tsx'
import { PresencePanel } from '../PresencePanel.tsx'
import { BackendPanel } from '../BackendPanel.tsx'
import { TrafficPanel } from '../TrafficPanel.tsx'
import { PwaPanel } from '../PwaPanel.tsx'
import { REPO_URL } from '../SiteFooter.tsx'
import { withBackendQuery } from '../navigation.ts'
import { buildWorkbookXlsxAsync, loadXlsxWorkbook } from './xlsxIo.ts'
import { calculateSheet, entryText, parseCellInput, parseSheetPaste } from './calculation.ts'
import { SheetRuleEditor } from './SheetRuleEditor.tsx'
import './sheetCalculation.css'

const ROW_HEIGHT = 28
const HEADER_HEIGHT = 28
const OVERSCAN_ROWS = 6
const ROW_HEADER_WIDTH = 44
const COL_WIDTH = 96

function isComposing(event: ReactKeyboardEvent): boolean {
  return event.nativeEvent.isComposing || event.keyCode === 229
}

export interface SheetWorkspaceProps {
  collab: CollabSession
  room: string
  loading: boolean
  isReadOnly: boolean
  selfName: string
  selfColor: string
  ready: boolean
  seedInitial?: boolean
  onSeedApplied?: () => void
}

interface Selection {
  row: number
  col: number
}

interface EditState {
  inBar: boolean
  original: string
  row: number
  col: number
  value: string
}

interface RenameState {
  id: string
  value: string
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function cellToText(cell: SheetCell): string {
  if (cell === null) return ''
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE'
  return String(cell)
}

/** 只展示面向用户的中文错误，避免把浏览器内部英文异常直接暴露出去 */
function userMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && /[一-鿿]/.test(error.message)) return error.message
  return fallback
}

interface SheetRowProps {
  rowIndex: number
  row: SheetCell[] | undefined
  entries: SheetEntry[] | undefined
  colNames: string[]
  rules: Map<number, SheetListRule>
  selectedCol: number
  editingCol?: number
  editor: JSX.Element | null
  canEditCells: boolean
  selectCell: (row: number, col: number, focus?: boolean) => void
  beginEdit: (row: number, col: number) => void
  writeValue: (row: number, col: number, value: SheetEntry) => void
}

// 滚动、输入和在线状态更新不再重建全部可见单元格。只有编辑行接收输入框。
const SheetRow = memo(function SheetRow({
  rowIndex, row, entries, colNames, rules, selectedCol, editingCol, editor,
  canEditCells, selectCell, beginEdit, writeValue,
}: SheetRowProps) {
  const cells: JSX.Element[] = []
  for (let col = 0; col < colNames.length; col++) {
    const cell = row?.[col] ?? null
    const isSelected = col === selectedCol
    const isEditingCell = col === editingCol
    const options = listOptions(rules.get(col), rowIndex)
    const text = cellToText(cell)
    const expression = entries?.[col]
    const formula = expression && typeof expression === 'object' ? expression.formula : undefined
    const invalid = options && (!!formula || (text !== '' && !options.includes(text)))
    cells.push(
      <td
        key={col}
        role="gridcell"
        aria-colindex={col + 2}
        aria-selected={isSelected}
        data-cell={`${rowIndex}:${col}`}
        data-formula={formula ? 'true' : undefined}
        title={invalid ? '内容不符合当前下拉列表' : formula}
        aria-invalid={invalid || undefined}
        className={`sheet-cell${isSelected ? ' is-selected' : ''}${isEditingCell ? ' is-editing' : ''}`}
        onClick={() => { if (!isEditingCell && !options) selectCell(rowIndex, col) }}
        onDoubleClick={() => { if (canEditCells && !options) beginEdit(rowIndex, col) }}
      >
        {isEditingCell ? editor : options ? (
          <select className="sheet-cell-select" value={text} disabled={!canEditCells}
            aria-label={`${colNames[col]}${rowIndex + 1} 下拉选项`}
            onFocus={() => selectCell(rowIndex, col, false)}
            onChange={event => writeValue(rowIndex, col, event.target.value || null)}>
            <option value=""></option>
            {invalid && !options.includes(text) && <option disabled value={text}>{text}</option>}
            {options.map(option => <option key={option}>{option}</option>)}
          </select>
        ) : (
          <span className="sheet-cell-text">{text}</span>
        )}
      </td>
    )
  }
  return (
    <tr className="sheet-row" aria-rowindex={rowIndex + 2}>
      <th
        scope="row"
        aria-colindex={1}
        className={`sheet-rowhead${selectedCol >= 0 ? ' is-selected' : ''}`}
      >
        {rowIndex + 1}
      </th>
      {cells}
    </tr>
  )
})

export function SheetWorkspace({
  collab,
  room,
  loading,
  isReadOnly,
  selfName,
  selfColor,
  ready,
  seedInitial = false,
  onSeedApplied,
}: SheetWorkspaceProps): JSX.Element {
  const dialog = useDialog()
  const doc = collab.doc
  const editable = !isReadOnly
  const [version, setVersion] = useState(0)
  const [activeSheetId, setActiveSheetId] = useState<string | null>(null)
  const [selection, setSelection] = useState<Selection>({ row: 0, col: 0 })
  const [editing, setEditing] = useState<EditState | null>(null)
  const [renaming, setRenaming] = useState<RenameState | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(360)
  const [importing, setImporting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [ioNote, setIoNote] = useState<string | null>(null)
  const [ioError, setIoError] = useState<string | null>(null)

  const editingRef = useRef<EditState | null>(null)
  const renamingRef = useRef<RenameState | null>(null)
  const seededDocRef = useRef<Y.Doc | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const exportingRef = useRef(false)

  // 订阅文档更新（本地与远端都会触发）；只在 effect 里订阅，不在渲染期改文档
  useEffect(() => {
    if (!doc) return
    const onUpdate = (): void => {
      setVersion((value) => value + 1)
    }
    doc.on('update', onUpdate)
    setVersion((value) => value + 1)
    return () => {
      doc.off('update', onUpdate)
    }
  }, [doc])

  const sheets = useMemo<SheetInfo[]>(
    () => (doc ? listSheets(doc) : []),
    [doc, version]
  )

  const active = useMemo<SheetInfo | null>(() => {
    if (sheets.length === 0) return null
    if (activeSheetId) {
      const found = sheets.find((sheet) => sheet.id === activeSheetId)
      if (found) return found
    }
    return sheets[0] ?? null
  }, [sheets, activeSheetId])

  const activeId = active?.id ?? ''
  const rowCount = active?.rowCount ?? 0
  const colCount = active?.colCount ?? 0
  const hasSheets = sheets.length > 0

  const entries = useMemo(
    () => (doc && activeId ? readSheetEntries(doc, activeId) : []),
    [doc, activeId, version]
  )
  const grid = useMemo(() => calculateSheet(entries), [entries])
  const rules = useMemo(
    () => doc && activeId ? readSheetRules(doc, activeId) : new Map<number, SheetListRule>(),
    [doc, activeId, version]
  )

  const colNames = useMemo<string[]>(
    () => Array.from({ length: colCount }, (_, index) => sheetColumnName(index)),
    [colCount]
  )

  const selRow = Math.min(selection.row, Math.max(0, rowCount - 1))
  const selCol = Math.min(selection.col, Math.max(0, colCount - 1))

  const canEdit = editable && !!doc && !importing
  const canEditCells = canEdit && !!active
  const canImport = canEdit && !loading && !exporting
  const canExport = !!doc && !loading && !importing && !exporting
  const editScope = useRef({ doc, activeId, editable, canEditCells })
  useEffect(() => {
    editScope.current = { doc, activeId, editable, canEditCells }
    if (!canEditCells) {
      editingRef.current = null
      setEditing(null)
      renamingRef.current = null
      setRenaming(null)
    }
    return () => {
      editScope.current.editable = false
      editScope.current.canEditCells = false
    }
  }, [doc, activeId, editable, canEditCells])

  const configureRule = () => {
    if (!doc || !canEditCells) return
    void dialog.custom({
      title: `数据验证 · ${sheetColumnName(selCol)} 列`,
      description: '每列可设置一段下拉列表。允许留空，已有内容需符合选项。起止行相同时只验证一格。',
      render: ({ close }) => (
        <SheetRuleEditor initial={rules.get(selCol)} row={selRow} rows={rowCount} close={close}
          apply={rule => {
            const current = editScope.current
            if (current.doc !== doc || current.activeId !== activeId || !current.canEditCells) {
              throw new Error('工作表或编辑权限已变化，请重新打开')
            }
            setSheetRule(doc, activeId, selCol, rule)
            setError(null)
            setNote(rule ? '已应用下拉列表' : '已移除验证规则')
          }} />
      ),
    })
  }

  // 首次进入空白电子表格时种一个默认工作表；已有工作表则不覆盖
  useEffect(() => {
    if (!doc || !ready || !editable || !seedInitial) return
    if (seededDocRef.current === doc) return
    seededDocRef.current = doc
    try {
      if (listSheets(doc).length === 0) {
        const info = ensureDefaultSheet(doc, 'Sheet1')
        setActiveSheetId(info.id)
      }
    } catch (cause) {
      setError(userMessage(cause, '创建工作表失败'))
    }
    onSeedApplied?.()
  }, [doc, ready, editable, seedInitial, onSeedApplied])

  // 切换工作表/文档时退出编辑与重命名，重置选区与滚动位置
  useEffect(() => {
    editingRef.current = null
    setEditing(null)
    renamingRef.current = null
    setRenaming(null)
    setSelection({ row: 0, col: 0 })
    setScrollTop(0)
    const element = scrollRef.current
    if (element) {
      element.scrollTop = 0
      element.scrollLeft = 0
    }
  }, [activeId, doc])

  // 观察网格滚动容器高度，供虚拟化计算可视窗口
  useEffect(() => {
    const element = scrollRef.current
    if (!element) return
    const update = (): void => {
      setViewportHeight(element.clientHeight || 360)
    }
    update()
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(update)
      observer.observe(element)
      return () => observer.disconnect()
    }
    window.addEventListener('resize', update)
    return () => window.removeEventListener('resize', update)
  }, [doc, activeId, hasSheets, loading])

  const clearStatus = useCallback((): void => {
    setNote(null)
    setError(null)
  }, [])

  const clearIoStatus = (): void => {
    setIoNote(null)
    setIoError(null)
  }

  const focusGrid = useCallback((): void => {
    const element = scrollRef.current
    if (element) element.focus({ preventScroll: true })
  }, [])

  const ensureCellVisible = (row: number, col: number): void => {
    const element = scrollRef.current
    if (!element) return
    if (element.clientHeight > 0) {
      const contentTop = HEADER_HEIGHT + row * ROW_HEIGHT
      const contentBottom = contentTop + ROW_HEIGHT
      const visibleTop = element.scrollTop + HEADER_HEIGHT
      const visibleBottom = element.scrollTop + element.clientHeight
      if (contentTop < visibleTop) {
        element.scrollTop = Math.max(0, contentTop - HEADER_HEIGHT)
      } else if (contentBottom > visibleBottom) {
        element.scrollTop = contentBottom - element.clientHeight
      }
    }
    if (element.clientWidth > 0) {
      const contentLeft = ROW_HEADER_WIDTH + col * COL_WIDTH
      const contentRight = contentLeft + COL_WIDTH
      const visibleLeft = element.scrollLeft + ROW_HEADER_WIDTH
      const visibleRight = element.scrollLeft + element.clientWidth
      if (contentLeft < visibleLeft) {
        element.scrollLeft = Math.max(0, contentLeft - ROW_HEADER_WIDTH)
      } else if (contentRight > visibleRight) {
        element.scrollLeft = contentRight - element.clientWidth
      }
    }
  }

  const selectCell = useCallback((row: number, col: number, focus = true): void => {
    setSelection({ row, col })
    if (focus && !editingRef.current) focusGrid()
  }, [focusGrid])

  const inList = useCallback((row: number, col: number): boolean => !!listOptions(rules.get(col), row), [rules])
  const editorText = useCallback((row: number, col: number): string =>
    entryText(entries[row]?.[col] ?? null, inList(row, col)), [entries, inList])

  const beginEdit = useCallback((row: number, col: number, inBar = false, replacement?: string): void => {
    if (!canEditCells) return
    const original = editorText(row, col)
    const next: EditState = { row, col, original, inBar, value: replacement ?? original }
    editingRef.current = next
    setEditing(next)
    setSelection({ row, col })
  }, [canEditCells, editorText])

  const updateEditingValue = (value: string): void => {
    const current = editingRef.current
    if (!current) return
    const next: EditState = { ...current, value }
    editingRef.current = next
    setEditing(next)
  }

  const commitEditing = (move?: 'down' | 'next' | 'prev'): void => {
    const current = editingRef.current
    if (!current) return
    editingRef.current = null
    setEditing(null)

    if (doc && activeId && canEditCells && current.value !== current.original) {
      try {
        const value = parseCellInput(current.value, inList(current.row, current.col))
        writeSheetRange(doc, activeId, current.row, current.col, [[value]])
        clearStatus()
      } catch (cause) {
        setError(userMessage(cause, '保存单元格失败'))
        if (move) window.setTimeout(focusGrid, 0)
        return
      }
    }

    if (!move) return
    let nextRow = current.row
    let nextCol = current.col
    if (move === 'down') {
      nextRow += 1
    } else if (move === 'next') {
      nextCol += 1
      if (nextCol >= colCount) {
        nextCol = 0
        nextRow += 1
      }
    } else {
      nextCol -= 1
      if (nextCol < 0) {
        nextCol = Math.max(0, colCount - 1)
        nextRow -= 1
      }
    }
    nextRow = Math.max(0, Math.min(Math.max(0, rowCount - 1), nextRow))
    nextCol = Math.max(0, Math.min(Math.max(0, colCount - 1), nextCol))
    setSelection({ row: nextRow, col: nextCol })
    ensureCellVisible(nextRow, nextCol)
    window.setTimeout(focusGrid, 0)
  }

  const cancelEditing = (): void => {
    editingRef.current = null
    setEditing(null)
    window.setTimeout(focusGrid, 0)
  }

  const handleEditorKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>): void => {
    if (isComposing(event)) return
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      cancelEditing()
      return
    }
    if (event.key === 'Enter') {
      event.preventDefault()
      event.stopPropagation()
      commitEditing('down')
      return
    }
    if (event.key === 'Tab') {
      event.preventDefault()
      event.stopPropagation()
      commitEditing(event.shiftKey ? 'prev' : 'next')
    }
  }

  const moveSelection = (row: number, col: number): void => {
    const nextRow = Math.max(0, Math.min(Math.max(0, rowCount - 1), row))
    const nextCol = Math.max(0, Math.min(Math.max(0, colCount - 1), col))
    setSelection({ row: nextRow, col: nextCol })
    ensureCellVisible(nextRow, nextCol)
  }

  const writeValue = useCallback((row: number, col: number, value: SheetEntry) => {
    if (!doc || !canEditCells) return
    try {
      writeSheetRange(doc, activeId, row, col, [[value]])
      clearStatus()
    } catch (cause) {
      setError(userMessage(cause, '保存单元格失败'))
    }
  }, [doc, activeId, canEditCells, clearStatus])

  const handlePaste = (event: ClipboardEvent<HTMLElement>) => {
    if (!doc || !canEditCells) return
    // 公式栏与单元格输入框交给原生单行粘贴，避免拦截多行/多列内容或丢弃未提交输入。
    if (event.target instanceof HTMLInputElement) return
    const text = event.clipboardData.getData('text/plain')
    if (!text) return
    event.preventDefault()
    try {
      const values = parseSheetPaste(text, (r, c) => inList(selRow + r, selCol + c))
      writeSheetRange(doc, activeId, selRow, selCol, values)
      if (editingRef.current) cancelEditing()
      clearStatus()
    } catch (cause) {
      setError(userMessage(cause, '粘贴失败'))
    }
  }

  const handleGridKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (!active || editingRef.current || event.target instanceof HTMLSelectElement || isComposing(event)) return
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveSelection(selRow - 1, selCol)
    } else if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveSelection(selRow + 1, selCol)
    } else if (event.key === 'ArrowLeft') {
      event.preventDefault()
      moveSelection(selRow, selCol - 1)
    } else if (event.key === 'ArrowRight') {
      event.preventDefault()
      moveSelection(selRow, selCol + 1)
    } else if (event.key === 'Tab') {
      const step = event.shiftKey ? -1 : 1
      let nextRow = selRow
      let nextCol = selCol + step
      if (nextCol >= colCount) {
        nextCol = 0
        nextRow += 1
      } else if (nextCol < 0) {
        nextCol = Math.max(0, colCount - 1)
        nextRow -= 1
      }
      // 已在网格首/末边界时放行默认 Tab，避免键盘焦点被困在网格中。
      if (nextRow < 0 || nextRow >= rowCount) return
      event.preventDefault()
      moveSelection(nextRow, nextCol)
    } else if (event.key === 'Delete' || event.key === 'Backspace') {
      event.preventDefault()
      writeValue(selRow, selCol, null)
    } else if (event.key === 'Enter' || event.key === 'F2') {
      if (canEditCells) {
        event.preventDefault()
        beginEdit(selRow, selCol)
      }
    } else if (canEditCells && !event.altKey && !event.metaKey && !event.ctrlKey && event.key.length === 1) {
      event.preventDefault()
      beginEdit(selRow, selCol, false, event.key)
    }
  }

  const handleScroll = (event: UIEvent<HTMLDivElement>): void => {
    // 虚拟窗口按行移动，行内滚动交给浏览器。
    setScrollTop(Math.floor(event.currentTarget.scrollTop / ROW_HEIGHT) * ROW_HEIGHT)
  }

  const startRename = (sheet: SheetInfo): void => {
    if (!canEdit) return
    const next: RenameState = { id: sheet.id, value: sheet.name }
    renamingRef.current = next
    setRenaming(next)
  }

  const updateRenameValue = (value: string): void => {
    const current = renamingRef.current
    if (!current) return
    const next: RenameState = { ...current, value }
    renamingRef.current = next
    setRenaming(next)
  }

  const commitRename = (): void => {
    const current = renamingRef.current
    if (!current) return
    renamingRef.current = null
    setRenaming(null)
    if (!doc || !canEdit) return
    try {
      const info = renameSheet(doc, current.id, current.value)
      setNote(`工作表已重命名为“${info.name}”`)
      setError(null)
    } catch (cause) {
      setError(userMessage(cause, '重命名工作表失败'))
    }
  }

  const cancelRename = (): void => {
    renamingRef.current = null
    setRenaming(null)
  }

  const handleCreateFirstSheet = (): void => {
    if (!doc || !canEdit) return
    clearStatus()
    try {
      const info = ensureDefaultSheet(doc, 'Sheet1')
      setActiveSheetId(info.id)
      setNote(`已新建工作表“${info.name}”`)
    } catch (cause) {
      setError(userMessage(cause, '新建工作表失败'))
    }
  }

  const handleAddSheet = (): void => {
    if (!doc || !canEdit) return
    clearStatus()
    try {
      const info = addSheet(doc, `Sheet${sheets.length + 1}`)
      setActiveSheetId(info.id)
      setNote(`已新建工作表“${info.name}”`)
    } catch (cause) {
      setError(userMessage(cause, '新建工作表失败'))
    }
  }

  const handleDeleteSheet = async (): Promise<void> => {
    if (!doc || !active || !canEdit || sheets.length <= 1) return
    const ok = await dialog.confirm({
      title: `删除工作表「${active.name}」？`,
      description: '该工作表的全部单元格会立即同步删除，且没有撤销按钮；此操作不可恢复。',
      confirmText: '删除工作表',
      danger: true,
    })
    if (!ok) return
    clearStatus()
    try {
      const index = sheets.findIndex((sheet) => sheet.id === active.id)
      const nextSheet = sheets[index + 1] ?? sheets[index - 1] ?? null
      const removedName = active.name
      deleteSheet(doc, active.id)
      setActiveSheetId(nextSheet?.id ?? null)
      setNote(`已删除工作表“${removedName}”`)
    } catch (cause) {
      setError(userMessage(cause, '删除工作表失败'))
    }
  }

  const handleSelectSheet = (sheetId: string): void => {
    if (sheetId !== activeId) setActiveSheetId(sheetId)
    clearStatus()
  }

  const handleTabListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    if (event.target instanceof HTMLInputElement) return
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return
    const tabs = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
    if (tabs.length === 0) return
    const selectedIndex = tabs.findIndex((tab) => tab.getAttribute('aria-selected') === 'true')
    const base = selectedIndex >= 0 ? selectedIndex : 0
    let nextIndex = base
    if (event.key === 'ArrowLeft') nextIndex = (base - 1 + tabs.length) % tabs.length
    else if (event.key === 'ArrowRight') nextIndex = (base + 1) % tabs.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = tabs.length - 1
    event.preventDefault()
    const next = tabs[nextIndex]!
    const nextId = next.dataset.sheetId
    if (nextId) handleSelectSheet(nextId)
    next.focus()
  }

  const handleAddRow = (): void => {
    if (!doc || !active || !canEditCells) return
    clearStatus()
    try {
      appendRows(doc, active.id, 1)
      setNote('已在末尾添加 1 行')
    } catch (cause) {
      setError(userMessage(cause, '添加行失败'))
    }
  }

  const handleAddColumn = (): void => {
    if (!doc || !active || !canEditCells) return
    clearStatus()
    try {
      appendColumns(doc, active.id, 1)
      setNote('已在末尾添加 1 列')
    } catch (cause) {
      setError(userMessage(cause, '添加列失败'))
    }
  }

  const handleDeleteRow = async (): Promise<void> => {
    if (!doc || !active || !canEditCells || active.rowCount <= 1) return
    const removedRow = selRow + 1
    const ok = await dialog.confirm({
      title: `删除第 ${removedRow} 行？`,
      description: '该行内容会立即同步删除，下方行整体上移；此操作不可恢复。',
      confirmText: '删除行',
      danger: true,
    })
    if (!ok) return
    clearStatus()
    try {
      deleteRows(doc, active.id, selRow, 1)
      setSelection({
        row: Math.max(0, Math.min(selRow, active.rowCount - 2)),
        col: selCol,
      })
      setNote(`已删除第 ${removedRow} 行`)
    } catch (cause) {
      setError(userMessage(cause, '删除行失败'))
    }
  }

  const handleDeleteColumn = async (): Promise<void> => {
    if (!doc || !active || !canEditCells || active.colCount <= 1) return
    const removedCol = sheetColumnName(selCol)
    const ok = await dialog.confirm({
      title: `删除 ${removedCol} 列？`,
      description: '该列内容会立即同步删除，右侧列整体左移；此操作不可恢复。',
      confirmText: '删除列',
      danger: true,
    })
    if (!ok) return
    clearStatus()
    try {
      deleteColumns(doc, active.id, selCol, 1)
      setSelection({
        row: selRow,
        col: Math.max(0, Math.min(selCol, active.colCount - 2)),
      })
      setNote(`已删除 ${removedCol} 列`)
    } catch (cause) {
      setError(userMessage(cause, '删除列失败'))
    }
  }

  const handleImportFile = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file || !doc) return
    if (!editable) {
      setIoError('只读模式下不能导入')
      return
    }
    if (importing) return
    clearIoStatus()
    setImporting(true)
    try {
      const inputs = await loadXlsxWorkbook(file)
      // 解析期间切换房间、卸载或失去编辑权限后，不能继续写入。
      if (editScope.current.doc !== doc || !editScope.current.editable) {
        throw new Error('工作表或编辑权限已变化，请重新导入')
      }
      if (inputs.length === 0) throw new Error('文件中没有可导入的工作表')

      const currentEmpty = countNonEmptyCells(doc) === 0 &&
        !listSheets(doc).some(sheet => readSheetRules(doc, sheet.id).size > 0)
      let imported: SheetInfo[]
      if (currentEmpty) {
        imported = replaceSheets(doc, inputs)
      } else {
        const beforeIds = new Set(listSheets(doc).map((sheet) => sheet.id))
        const after = appendSheets(doc, inputs)
        imported = after.filter((sheet) => !beforeIds.has(sheet.id))
      }

      const first = imported[0] ?? listSheets(doc)[0] ?? null
      if (first) setActiveSheetId(first.id)
      const count = imported.length
      if (count > 0) {
        const names = imported.slice(0, 4).map((sheet) => sheet.name)
        const more = imported.length > 4 ? ' 等' : ''
        setIoNote(`已导入 ${count} 个工作表（${names.join('、')}${more}）`)
      } else {
        setIoNote('已导入 0 个工作表')
      }
    } catch (cause) {
      setIoError(userMessage(cause, '导入 Excel 失败，请检查文件后重试'))
    } finally {
      setImporting(false)
    }
  }

  const handleExport = async (): Promise<void> => {
    if (!doc) return
    if (exportingRef.current) return
    exportingRef.current = true
    clearIoStatus()
    setExporting(true)
    try {
      const bytes = await buildWorkbookXlsxAsync(doc)
      // 压缩路径返回完整 Uint8Array；避免额外再复制一份字节
      const blob = new Blob([bytes as unknown as BlobPart], { type: XLSX_MIME })
      const fileName = buildFileName({ code: room, extension: 'xlsx' })
      downloadBlob(fileName, blob)
      setIoNote(`已导出 ${fileName} · ${formatBytes(bytes.byteLength)}`)
    } catch (cause) {
      setIoError(userMessage(cause, '导出 Excel 失败'))
    } finally {
      exportingRef.current = false
      setExporting(false)
    }
  }

  const sidebar = (
    <aside className="app-sidebar" id="workspace-sidebar">
      <PresencePanel peers={collab.status.peers} selfName={selfName} selfColor={selfColor} selfReadOnly={isReadOnly} mode={collab.provider?.mode} />
      <section className="export-panel" aria-label="导入导出电子表格">
        <header className="panel-header">
          <h2><WorkspaceIcon name="transfer" size={17} /> 导入 / 导出</h2>
        </header>
        <div className="export-group">
          <span className="export-group-label">导出</span>
          <div className="export-grid">
            <button
              type="button"
              className="export-btn export-btn-wide"
              disabled={!canExport}
              aria-busy={exporting || undefined}
              title="导出为 Excel 文件（.xlsx）"
              onClick={() => { void handleExport() }}
            >
              {exporting ? '正在生成…' : 'Excel (.xlsx)'}
            </button>
          </div>
        </div>
        <div className="export-group">
          <span className="export-group-label">导入</span>
          <button
            type="button"
            className="export-import"
            disabled={!canImport}
            title={editable ? '从 Excel 文件导入（最大 5 MB）' : '只读模式下不能导入'}
            onClick={() => fileInputRef.current?.click()}
          >
            <svg className="export-import-icon" width="13" height="13" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
              <path d="M8 2v8m0 0 3-3m-3 3L5 7M3 13h10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </svg>
            {importing ? '正在读取…' : '导入 Excel'}
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
            hidden
            disabled={!canImport}
            aria-label="选择 Excel 文件"
            onChange={(event) => { void handleImportFile(event) }}
          />
        </div>
        {ioNote && <p className="export-note" role="status">{ioNote}</p>}
        {ioError && <p className="field-error export-error" role="alert">{ioError}</p>}
        <p className="export-hint">
          {editable
            ? '导出为只读副本；空工作簿导入会替换默认空表，已有内容会追加工作表（.xlsx 最大 5 MB）。'
            : '导出为只读副本，观察者同样可用。'}
        </p>
      </section>
      <BackendPanel backend={collab.backend} />
      <TrafficPanel
        lastUpdateBytes={collab.lastUpdateBytes}
        totalUpdateBytes={collab.totalUpdateBytes}
        persistence={collab.persistence}
      />
      <PwaPanel />
      <section className="help-panel">
        <header className="panel-header"><h2><Icon name="guide" size={17} /> 提示</h2></header>
        <ul>
          <li>电子表格支持导入与导出 Excel，观察者可以查看但不能修改。</li>
          <li>使用 P2P 直连时，请等状态显示“已同步”后再停止服务。</li>
          <li>超过 13 人建议切回服务器模式。</li>
          <li>断网后仍可继续编辑，恢复网络会自动合并。</li>
          <li>
            <a className="inline-link" href={withBackendQuery('/guide')}>使用指南</a>
            <span aria-hidden="true"> · </span>
            <a className="inline-link" href={withBackendQuery('/status')}>连接诊断</a>
            <span aria-hidden="true"> · </span>
            <a className="inline-link" href={REPO_URL} target="_blank" rel="noreferrer noopener">
              GitHub
            </a>
            <span className="help-version">v{__APP_VERSION__}</span>
          </li>
        </ul>
      </section>
    </aside>
  )

  if (loading || !doc) {
    return (
      <main className="app-main">
        <section className="sheet-workspace" aria-label="电子表格">
          <div className="sheet-state" role="status">正在加载表格…</div>
        </section>
        {sidebar}
      </main>
    )
  }

  // 只渲染可视窗口内的行，避免 2000 行工作表产生过多 DOM 节点
  const contentTop = Math.max(0, scrollTop - HEADER_HEIGHT)
  const rawStartRow = Math.floor(contentTop / ROW_HEIGHT) - OVERSCAN_ROWS
  const startRow = rowCount > 0 ? Math.min(rowCount - 1, Math.max(0, rawStartRow)) : 0
  const rawEndRow = Math.ceil(
    (contentTop + Math.max(viewportHeight, ROW_HEIGHT)) / ROW_HEIGHT
  ) + OVERSCAN_ROWS + 1
  const endRow = rowCount > 0 ? Math.max(startRow, Math.min(rowCount, rawEndRow)) : 0
  const topSpacerHeight = startRow * ROW_HEIGHT
  const bottomSpacerHeight = Math.max(0, (rowCount - endRow) * ROW_HEIGHT)
  const visibleRows: number[] = []
  for (let row = startRow; row < endRow; row++) visibleRows.push(row)
  const tableWidth = 44 + colCount * 96

  return (
    <main className="app-main">
    <section className="sheet-workspace" aria-label="电子表格">
      <div className="sheet-toolbar" role="toolbar" aria-label="电子表格工具栏">
        <div className="sheet-toolbar-track">
        <div className="sheet-tool-group">
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEditCells || rowCount >= SHEET_MAX_ROWS}
            title="在末尾添加一行"
            aria-label="添加行"
            onClick={handleAddRow}
          >
            <WorkspaceIcon name="rowAdd" size={16} /> 添加行
          </button>
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEditCells || colCount >= SHEET_MAX_COLS}
            title="在末尾添加一列"
            aria-label="添加列"
            onClick={handleAddColumn}
          >
            <WorkspaceIcon name="colAdd" size={16} /> 添加列
          </button>
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEditCells || rowCount <= 1}
            title="删除当前选中的行"
            aria-label="删除行"
            onClick={() => void handleDeleteRow()}
          >
            <WorkspaceIcon name="rowRemove" size={16} /> 删除行
          </button>
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEditCells || colCount <= 1}
            title="删除当前选中的列"
            aria-label="删除列"
            onClick={() => void handleDeleteColumn()}
          >
            <WorkspaceIcon name="colRemove" size={16} /> 删除列
          </button>
        </div>

        <span className="sheet-tool-sep" aria-hidden="true" />
        <div className="sheet-tool-group">
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEdit || sheets.length >= SHEET_MAX_SHEETS}
            title="新建工作表"
            aria-label="新建工作表"
            onClick={handleAddSheet}
          >
            <Icon name="add" size={16} /> 新建工作表
          </button>
          <button
            type="button"
            className="sheet-btn"
            disabled={!canEdit || !active}
            title="重命名当前工作表"
            aria-label="重命名当前工作表"
            onClick={() => { if (active) startRename(active) }}
          >
            <Icon name="edit" size={16} /> 重命名
          </button>
          <button
            type="button"
            className="sheet-btn sheet-btn-danger"
            disabled={!canEdit || !active || sheets.length <= 1}
            title="删除当前工作表（至少保留一个）"
            aria-label="删除当前工作表"
            onClick={() => void handleDeleteSheet()}
          >
            <WorkspaceIcon name="trash" size={16} /> 删除工作表
          </button>
        </div>
        </div>

        <span className="sheet-selection" role="status" aria-live="polite">
          {active
            ? `选区 ${sheetColumnName(selCol)}${selRow + 1} · ${rowCount} 行 × ${colCount} 列`
            : '暂无工作表'}
        </span>
      </div>

      {!editable && (
        <p className="sheet-banner" role="status">只读模式：可以查看和导出，不能编辑或导入</p>
      )}
      {note && <p className="sheet-note" role="status">{note}</p>}
      {error && <p className="sheet-error" role="alert">{error}</p>}

      {active && (
        <div className="sheet-formula-bar">
          <span className="sheet-address">{colNames[selCol]}{selRow + 1}</span>
          <span aria-hidden="true" className="sheet-fx">ƒx</span>
          <input aria-label="单元格内容或公式" placeholder="输入内容或公式，如 =SUM(A1:A5)"
            value={editing?.value ?? editorText(selRow, selCol)}
            readOnly={!canEditCells}
            onFocus={() => beginEdit(selRow, selCol, true)}
            onChange={event => updateEditingValue(event.target.value)}
            onKeyDown={handleEditorKeyDown}
            onPaste={handlePaste}
            onBlur={() => { if (editingRef.current?.inBar) commitEditing() }} />
          <button type="button" className="sheet-btn" disabled={!canEditCells}
            title="为当前列设置下拉选项和行范围" onClick={configureRule}>
            <WorkspaceIcon name="☑" size={16} /> 数据验证
          </button>
        </div>
      )}

      {hasSheets && (
        <div className="sheet-tabbar" role="tablist" aria-label="工作表" onKeyDown={handleTabListKeyDown}>
          {sheets.map((sheet) => {
            const isActive = sheet.id === activeId
            if (renaming && renaming.id === sheet.id) {
              return (
                <span key={sheet.id} className="sheet-tab is-active is-renaming">
                  <input
                    className="sheet-tab-input"
                    autoFocus
                    value={renaming.value}
                    maxLength={31}
                    aria-label="工作表名称"
                    onChange={(event) => updateRenameValue(event.target.value)}
                    onFocus={(event) => event.currentTarget.select()}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (isComposing(event)) return
                      if (event.key === 'Enter') {
                        event.preventDefault()
                        commitRename()
                      } else if (event.key === 'Escape') {
                        event.preventDefault()
                        cancelRename()
                      }
                    }}
                  />
                </span>
              )
            }
            return (
              <button
                key={sheet.id}
                id={`sheet-tab-${sheet.id}`}
                type="button"
                role="tab"
                aria-selected={isActive}
                aria-controls="sheet-grid-panel"
                tabIndex={isActive ? 0 : -1}
                data-sheet-id={sheet.id}
                className={`sheet-tab${isActive ? ' is-active' : ''}`}
                title={canEdit ? '点击切换工作表，双击重命名' : '点击切换工作表'}
                onClick={() => handleSelectSheet(sheet.id)}
                onDoubleClick={() => { if (canEdit) startRename(sheet) }}
              >
                {sheet.name}
              </button>
            )
          })}
        </div>
      )}

      {!hasSheets ? (
        <div className="sheet-empty">
          <p>{editable ? '当前工作簿还没有工作表' : '暂无工作表'}</p>
          {editable && (
            <button
              type="button"
              className="sheet-btn sheet-btn-primary"
              disabled={!canEdit}
              onClick={handleCreateFirstSheet}
            >
              <Icon name="add" size={16} /> 新建工作表
            </button>
          )}
        </div>
      ) : active ? (
        <div
          ref={scrollRef}
          id="sheet-grid-panel"
          className="sheet-grid-scroll"
          tabIndex={0}
          role="tabpanel"
          aria-labelledby={`sheet-tab-${activeId}`}
          onScroll={handleScroll}
          onKeyDown={handleGridKeyDown}
          onPaste={handlePaste}
        >
          <table
            className="sheet-table"
            role="grid"
            aria-label={`工作表 ${active.name}`}
            aria-rowcount={rowCount + 1}
            aria-colcount={colCount + 1}
            style={{ width: tableWidth }}
          >
            <thead>
              <tr aria-rowindex={1}>
                <th scope="col" className="sheet-corner" aria-label="行号" aria-colindex={1}>#</th>
                {colNames.map((name, col) => (
                  <th
                    key={col}
                    scope="col"
                    aria-colindex={col + 2}
                    className={`sheet-colhead${col === selCol ? ' is-selected' : ''}`}
                  >
                    {name}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {topSpacerHeight > 0 && (
                <tr className="sheet-spacer-row" aria-hidden="true">
                  <td
                    colSpan={colCount + 1}
                    className="sheet-spacer-cell"
                    style={{ height: topSpacerHeight }}
                  />
                </tr>
              )}
              {visibleRows.map(rowIndex => {
                const edit = editing && !editing.inBar && editing.row === rowIndex ? editing : null
                return (
                  <SheetRow key={rowIndex} rowIndex={rowIndex} row={grid[rowIndex]} entries={entries[rowIndex]}
                    colNames={colNames} rules={rules} selectedCol={rowIndex === selRow ? selCol : -1}
                    canEditCells={canEditCells} selectCell={selectCell} beginEdit={beginEdit} writeValue={writeValue}
                    editingCol={edit?.col}
                    editor={edit ? (
                      <input
                        className="sheet-cell-input"
                        autoFocus
                        value={edit.value}
                        aria-label={`第 ${rowIndex + 1} 行 ${colNames[edit.col] ?? sheetColumnName(edit.col)} 列`}
                        onChange={(event) => updateEditingValue(event.target.value)}
                        onKeyDown={handleEditorKeyDown}
                        onBlur={() => commitEditing()}
                        onClick={(event) => event.stopPropagation()}
                        onDoubleClick={(event) => event.stopPropagation()}
                      />
                    ) : null}
                  />
                )
              })}
              {bottomSpacerHeight > 0 && (
                <tr className="sheet-spacer-row" aria-hidden="true">
                  <td
                    colSpan={colCount + 1}
                    className="sheet-spacer-cell"
                    style={{ height: bottomSpacerHeight }}
                  />
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : null}

      <p className="sheet-hint">
        输入 = 开始计算，支持四则运算、SUM、AVERAGE、MIN、MAX 和 COUNT。用单引号开头可保留文本。Excel 导入与导出只保留公式结果。
      </p>
    </section>
    {sidebar}
    </main>
  )
}
