/**
 * 管理端鉴权。
 *
 * 管理接口能关掉任意房间，比创建者关闭权限更大，因此必须单独保护。
 *
 * 策略：
 * - 优先读环境变量 ADMIN_TOKEN
 * - 未配置时，启动时生成随机 token 并打印到日志（类似 Jupyter Notebook）
 *   —— 本地开发开箱可用，公网部署时管理员从服务器日志取用
 * - 使用恒定时间比较，避免时序侧信道
 *
 * 为什么不做成「未配置就完全禁用」：
 * 课设场景下本地起服务要立刻能用；随机 token + 日志提示
 * 在可用性与安全性之间更平衡，且不会出现「忘了配就误以为有保护」。
 */
import { timingSafeEqual } from '@colanwrite/shared/roomAuth'
import { logger } from './logger.ts'

const log = logger.child('admin')

const TOKEN_BYTES = 24

/** 推荐的管理令牌最小长度；短于该值但 >= 8 仍兼容接受，仅告警提示 */
export const RECOMMENDED_ADMIN_TOKEN_LENGTH = 32
const MIN_ADMIN_TOKEN_LENGTH = 8

function randomToken(): string {
  const bytes = new Uint8Array(TOKEN_BYTES)
  crypto.getRandomValues(bytes)
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
}

let cached: string | null = null

/** 取当前管理令牌（环境变量优先，否则生成一次并缓存） */
export function adminToken(): string {
  if (cached) return cached
  const fromEnv = process.env['ADMIN_TOKEN']
  if (fromEnv && fromEnv.length < MIN_ADMIN_TOKEN_LENGTH) {
    // 显式配置却太短时给出原因，避免用户以为自定义令牌已生效
    log.warn('token-too-short', { length: fromEnv.length, fallback: 'random' })
  } else if (fromEnv && fromEnv.length < RECOMMENDED_ADMIN_TOKEN_LENGTH) {
    // 兼容旧配置（>=8 仍可用），但建议使用 >=32 位随机串，降低被猜解风险
    log.warn('token-short-recommendation', {
      length: fromEnv.length,
      recommended: RECOMMENDED_ADMIN_TOKEN_LENGTH,
    })
  }
  cached = fromEnv && fromEnv.length >= MIN_ADMIN_TOKEN_LENGTH ? fromEnv : randomToken()
  return cached
}

/** 是否来自环境变量（用于区分「用户设定」与「系统生成」） */
export function adminTokenFromEnv(): boolean {
  const fromEnv = process.env['ADMIN_TOKEN']
  return !!fromEnv && fromEnv.length >= MIN_ADMIN_TOKEN_LENGTH
}

/**
 * 校验请求携带的管理令牌。
 * 接受两种传法：Authorization: Bearer <token> 或 X-Admin-Token: <token>
 */
export function verifyAdmin(
  headers: Record<string, string | string[] | undefined>
): boolean {
  const expected = adminToken()
  let provided = ''

  const xAdmin = headers['x-admin-token']
  if (typeof xAdmin === 'string') provided = xAdmin

  if (!provided) {
    const auth = headers['authorization']
    if (typeof auth === 'string' && auth.startsWith('Bearer ')) {
      provided = auth.slice(7)
    }
  }

  return provided.length === expected.length && timingSafeEqual(provided, expected)
}

/** 启动时打印令牌提示（仅打印一次，避免日志刷屏） */
let printed = false
export function printAdminTokenOnce(): void {
  if (printed) return
  printed = true
  const t = adminToken()
  const src = adminTokenFromEnv() ? '来自启动配置（ADMIN_TOKEN 或 --admin-token）' : '系统随机生成，重启后会变化'
  console.log('')
  console.log('=== 管理面板 ===')
  console.log('  地址: /admin')
  console.log(`  令牌: ${t}`)
  console.log(`  来源: ${src}`)
  console.log('  提示: 管理接口可关闭任意房间，请勿泄露此令牌')
  console.log('')
}
