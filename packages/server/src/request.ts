import { clientAddressForPolicy, type AdminGuardEnv, type AdminGuardRequest } from './adminGuard.ts'

/** 限流、审计和管理入口在同一信任边界上解析连接来源。 */
export function requestIp(req: AdminGuardRequest, env?: AdminGuardEnv): string {
  return clientAddressForPolicy(req, env) ?? 'unknown'
}
