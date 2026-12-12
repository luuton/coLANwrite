import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** 房间索引和协同文档始终使用同一目录。测试或独立实例可指定隔离目录。 */
export const DATA_DIR = process.env['COLANWRITE_DATA_DIR']
  ? resolve(process.env['COLANWRITE_DATA_DIR'])
  : fileURLToPath(new URL('../data/', import.meta.url))
