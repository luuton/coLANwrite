/**
 * 启动参数解析（纯函数，便于测试）。
 *
 * 管理令牌支持三种来源，优先级：
 *   1. 启动参数 --admin-token <值> 或 --admin-token=<值>
 *   2. 环境变量 ADMIN_TOKEN
 *   3. 未提供时随机生成并打印
 */
export const MIN_ADMIN_TOKEN_LENGTH = 8
export const MAX_ADMIN_TOKEN_LENGTH = 128

export interface ParsedAdminToken {
  /** 解析出的令牌；未提供时为 undefined */
  value?: string
  /** 参数存在但不可用时的说明 */
  error?: string
}

function validate(value: string): ParsedAdminToken {
  if (value.length < MIN_ADMIN_TOKEN_LENGTH) {
    return { error: "管理令牌至少 " + MIN_ADMIN_TOKEN_LENGTH + " 个字符" }
  }
  if (value.length > MAX_ADMIN_TOKEN_LENGTH) {
    return { error: "管理令牌不能超过 " + MAX_ADMIN_TOKEN_LENGTH + " 个字符" }
  }
  return { value }
}

export function parseAdminTokenArg(argv: string[]): ParsedAdminToken {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === "--admin-token") {
      const next = argv[i + 1]
      if (!next || next.startsWith("--")) {
        return { error: "--admin-token 后面需要一个值" }
      }
      return validate(next)
    }
    if (arg.startsWith("--admin-token=")) {
      return validate(arg.slice("--admin-token=".length))
    }
  }
  return {}
}
