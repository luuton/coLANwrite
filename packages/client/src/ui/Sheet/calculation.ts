import {
  SHEET_MAX_CELL_TEXT_LENGTH, SHEET_MAX_ROWS, SHEET_MAX_COLS, sheetColumnIndex,
  type SheetCell, type SheetEntry, type SheetGrid,
} from '@colanwrite/shared/sheet'

export function entryText(cell: SheetEntry, inList = false): string {
  if (cell === null) return ''
  if (typeof cell === 'object') return cell.formula
  if (typeof cell === 'boolean') return cell ? 'TRUE' : 'FALSE'
  return !inList && typeof cell === 'string' && /^[=']/.test(cell) ? "'" + cell : String(cell)
}

/** 仅显式编辑/粘贴时识别公式。数字前导零、普通等号文本和 XLSX 导入值保持原样。 */
export function parseCellInput(text: string, inList = false): SheetEntry {
  if (text.length > SHEET_MAX_CELL_TEXT_LENGTH) throw new Error(`单元格内容不能超过 ${SHEET_MAX_CELL_TEXT_LENGTH} 个字符`)
  // 下拉项是精确的文本标签，粘贴、键入和选择都保留原样，包括 1.0、true 和 =开头的选项。
  if (inList) return text || null
  if (text.startsWith("'")) return text.slice(1)
  if (text.startsWith('=')) return { formula: text }
  if (text.trim() === '') return null
  if (text !== text.trim()) return text
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) {
    const value = Number(text)
    if (Number.isFinite(value)) return value
  }
  if (/^(true|false)$/i.test(text)) return text.toUpperCase() === 'TRUE'
  return text
}

export function parseSheetPaste(text: string, inList?: (row: number, col: number) => boolean): SheetEntry[][] {
  if (text.length > 2_000_000) throw new Error('粘贴内容过大，请分批粘贴')
  const lines = text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n', SHEET_MAX_ROWS + 1)
  if (lines.length > SHEET_MAX_ROWS) throw new Error('粘贴行数超出上限')
  return lines.map((line, row) => {
    const cells = line.split('\t', SHEET_MAX_COLS + 1)
    if (cells.length > SHEET_MAX_COLS) throw new Error('粘贴列数超出上限')
    return cells.map((value, col) => parseCellInput(value, inList?.(row, col)))
  })
}

class FormulaError extends Error {}
const address = /^([A-Z]+)(\d+)$/
const functions = new Set(['SUM', 'AVERAGE', 'MAX', 'MIN', 'COUNT'])

function finite(n: number): number {
  if (!Number.isFinite(n)) throw new FormulaError('#NUM!')
  return n
}

function numeric(value: SheetCell): number {
  if (typeof value === 'string') throw new FormulaError('#VALUE!')
  return Number(value)
}

/**
 * 受限的递归下降解析器。仅接受标量、同表引用、四则运算与白名单函数。
 * 范围在聚合时流式遍历，不展开为数组。解析和跨单元格引用共享深度与工作量上限。
 */
function evaluate(
  source: string,
  resolve: (row: number, col: number, depth: number) => SheetCell,
  depth: number,
  spend: (amount: number) => void,
): SheetCell {
  if (source.length > 2048) throw new FormulaError('#LIMIT!')
  spend(source.length)
  const tokens: string[] = []
  const lexer = /\s+|(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?|[a-z]+\d*|#REF!|[-+*/():,]/iy
  for (let offset = 1; offset < source.length;) {
    lexer.lastIndex = offset
    const token = lexer.exec(source)?.[0]
    if (!token) throw new FormulaError('#ERROR!')
    if (token.trim()) tokens.push(token.toUpperCase())
    offset += token.length
  }
  let i = 0
  function take(token: string): boolean {
    if (tokens[i] !== token) return false
    i++
    return true
  }
  function requireToken(token: string) {
    if (!take(token)) throw new FormulaError('#ERROR!')
  }
  function coordinates(token: string): [number, number] {
    const match = address.exec(token)
    if (!match || match[2]!.startsWith('0')) throw new FormulaError('#REF!')
    return [Number(match[2]) - 1, sheetColumnIndex(match[1]!)]
  }

  function aggregate(name: string, level: number): number {
    if (!functions.has(name)) throw new FormulaError('#NAME?')
    requireToken('(')
    let total = 0, count = 0, min = Infinity, max = -Infinity
    function include(cell: SheetCell) {
      if (typeof cell !== 'number') return
      total += cell
      count++
      min = Math.min(min, cell)
      max = Math.max(max, cell)
    }
    do {
      if (tokens[i + 1] === ':') {
        const [r1, c1] = coordinates(tokens[i]!)
        const [r2, c2] = coordinates(tokens[i + 2] ?? '')
        i += 3
        if (Math.max(r1, r2) >= SHEET_MAX_ROWS || Math.max(c1, c2) >= SHEET_MAX_COLS) {
          throw new FormulaError('#REF!')
        }
        spend((Math.abs(r2 - r1) + 1) * (Math.abs(c2 - c1) + 1))
        for (let r = Math.min(r1, r2); r <= Math.max(r1, r2); r++) {
          for (let c = Math.min(c1, c2); c <= Math.max(c1, c2); c++) include(resolve(r, c, level))
        }
      } else include(expression(level))
    } while (take(','))
    requireToken(')')
    switch (name) {
      case 'COUNT': return count
      case 'MIN': return count ? min : 0
      case 'MAX': return count ? max : 0
      case 'AVERAGE':
        if (!count) throw new FormulaError('#DIV/0!')
        return finite(total / count)
      default: return finite(total)
    }
  }

  function atom(level: number): SheetCell {
    if (level > 80) throw new FormulaError('#LIMIT!')
    if (take('-')) return -numeric(atom(level + 1))
    if (take('+')) return numeric(atom(level + 1))
    if (take('(')) {
      const value = expression(level + 1)
      requireToken(')')
      return value
    }
    const token = tokens[i++]
    if (!token) throw new FormulaError('#ERROR!')
    if (token === '#REF!') throw new FormulaError('#REF!')
    if (address.test(token)) {
      const [r, c] = coordinates(token)
      return resolve(r, c, level + 1)
    }
    if (/^[A-Z]+$/.test(token)) return aggregate(token, level + 1)
    if (/^[.\d]/.test(token)) return finite(Number(token))
    throw new FormulaError('#ERROR!')
  }

  function product(level: number): SheetCell {
    let value = atom(level)
    while (tokens[i] === '*' || tokens[i] === '/') {
      const op = tokens[i++]
      const rhs = numeric(atom(level))
      if (op === '/' && rhs === 0) throw new FormulaError('#DIV/0!')
      value = finite(op === '*' ? numeric(value) * rhs : numeric(value) / rhs)
    }
    return value
  }

  function expression(level: number): SheetCell {
    let value = product(level)
    while (tokens[i] === '+' || tokens[i] === '-') {
      const op = tokens[i++]
      const rhs = numeric(product(level))
      value = finite(op === '+' ? numeric(value) + rhs : numeric(value) - rhs)
    }
    return value
  }
  const result = expression(depth)
  if (i !== tokens.length) throw new FormulaError('#ERROR!')
  return result ?? 0
}

/** 按本次快照缓存求值结果和错误。仅读取原始值，不回写协同文档。 */
export function calculateSheet(entries: SheetEntry[][]): SheetGrid {
  const cache = new Map<number, SheetCell | FormulaError>()
  const visiting = new Set<number>()
  let budget = 2_000_000
  const spend = (amount: number) => {
    budget -= amount
    if (budget < 0) throw new FormulaError('#LIMIT!')
  }
  function resolve(row: number, col: number, depth: number): SheetCell {
    const value = entries[row]?.[col]
    if (value === undefined) throw new FormulaError('#REF!')
    if (value === null || typeof value !== 'object') return value
    const index = row * SHEET_MAX_COLS + col
    const previous = cache.get(index)
    if (previous instanceof FormulaError) throw previous
    if (previous !== undefined) return previous
    if (visiting.has(index)) throw new FormulaError('#CYCLE!')
    visiting.add(index)
    try {
      const result = evaluate(value.formula, resolve, depth, spend)
      cache.set(index, result)
      return result
    } catch (cause) {
      const error = cause instanceof FormulaError ? cause : new FormulaError('#ERROR!')
      // 依赖链过深只影响当前求值路径。较靠后的单元格独立计算时仍可能成功。
      if (depth === 0 || error.message !== '#LIMIT!') cache.set(index, error)
      throw error
    } finally { visiting.delete(index) }
  }
  return entries.map((row, r) => row.map((cell, c) => {
    if (cell === null || typeof cell !== 'object') return cell
    try { return resolve(r, c, 0) } catch (cause) {
      return cause instanceof FormulaError ? cause.message : '#ERROR!'
    }
  }))
}
