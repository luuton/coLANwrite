/**
 * 本机记录的「我创建的应用」。
 *
 * 收集表和选课系统默认只对创建者开放完整内容，服务端只保存凭证摘要。
 * 创建时返回的 ownerToken 只在本机 localStorage 保存一次，用于管理接口和
 * 协同鉴权；换浏览器/清空数据后不再能恢复完整管理视图，只能以填写者/学生身份访问。
 *
 * 凭证与规范化后端 origin 绑定：读取/列表/清理按当前 origin 隔离，
 * 同一短码在不同后端互不覆盖；旧的无 origin 记录保留但不自动读取或发送。
 */
import { isValidOwnerToken } from './roomOwner.ts'
import { normalizeCredentialOrigin, resolveCredentialOrigin } from './credentialScope.ts'

export type OwnedFeatureKind = 'collect' | 'enroll'

export interface OwnedFeature {
  id: string
  token: string
  title: string
  createdAt: number
  /** 绑定的规范化后端 origin */
  origin?: string
}

const STORAGE_KEYS: Record<OwnedFeatureKind, string> = {
  collect: 'colanwrite:ownedCollectForms',
  enroll: 'colanwrite:ownedEnrollSystems',
}

function storageKey(kind: OwnedFeatureKind): string | null {
  return Object.prototype.hasOwnProperty.call(STORAGE_KEYS, kind) ? STORAGE_KEYS[kind] : null
}

function readRawEntries(key: string): unknown[] {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function isFeatureRecord(value: unknown): value is Omit<OwnedFeature, 'origin'> & { origin?: unknown } {
  return typeof value === 'object' && value !== null &&
    typeof (value as OwnedFeature).id === 'string' &&
    typeof (value as OwnedFeature).token === 'string' &&
    isValidOwnerToken((value as OwnedFeature).token) &&
    typeof (value as OwnedFeature).title === 'string' &&
    typeof (value as OwnedFeature).createdAt === 'number'
}

function recordOrigin(value: unknown): string | null {
  if (!isFeatureRecord(value)) return null
  return typeof value.origin === 'string' ? normalizeCredentialOrigin(value.origin) : null
}

function isScopedFeature(value: unknown, scope: string, id: string): boolean {
  return isFeatureRecord(value) && value.id === id && recordOrigin(value) === scope
}

function saveRaw(kind: OwnedFeatureKind, key: string, list: unknown[]): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(list))
    return true
  } catch {
    // 隐私模式或存储配额不足：返回失败，让调用方阻止在未保存凭证时继续跳转。
    return false
  }
}

/** 读取当前 origin 下创建过的应用列表（旧无 origin 记录不返回）。 */
export function loadOwnedFeatures(kind: OwnedFeatureKind, origin?: string): OwnedFeature[] {
  const key = storageKey(kind)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return []
  return readRawEntries(key)
    .flatMap((item): OwnedFeature[] => {
      if (!isFeatureRecord(item) || recordOrigin(item) !== scope) return []
      return [{ id: item.id, token: item.token, title: item.title, createdAt: item.createdAt, origin: scope }]
    })
    .sort((a, b) => b.createdAt - a.createdAt)
}

/** 保存应用凭证（绑定当前/显式 origin，保留其他 origin 与旧记录）。 */
export function rememberOwnedFeature(
  kind: OwnedFeatureKind,
  feature: OwnedFeature,
  origin?: string,
): boolean {
  const key = storageKey(kind)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return false
  if (!isValidOwnerToken(feature.token)) return false
  const current = readRawEntries(key)
  const list = current.filter((item) => !isScopedFeature(item, scope, feature.id))
  list.push({
    id: feature.id,
    token: feature.token,
    title: feature.title,
    createdAt: feature.createdAt,
    origin: scope,
  })
  return saveRaw(kind, key, list)
}

/** 在创建/兑换凭证前探测本地存储是否可写，避免服务端返回的一次性凭证丢失。 */
export function canPersistOwnedFeatures(): boolean {
  const probe = 'colanwrite:ownedFeaturesProbe'
  try {
    localStorage.setItem(probe, '1')
    localStorage.removeItem(probe)
    return true
  } catch {
    return false
  }
}

export function getOwnedFeature(kind: OwnedFeatureKind, id: string, origin?: string): OwnedFeature | null {
  return loadOwnedFeatures(kind, origin).find((item) => item.id === id) ?? null
}

export function getOwnedFeatureToken(kind: OwnedFeatureKind, id: string, origin?: string): string | null {
  return getOwnedFeature(kind, id, origin)?.token ?? null
}

export function forgetOwnedFeature(kind: OwnedFeatureKind, id: string, origin?: string): void {
  const key = storageKey(kind)
  const scope = resolveCredentialOrigin(origin)
  if (!key || !scope) return
  const current = readRawEntries(key)
  const next = current.filter((item) => !isScopedFeature(item, scope, id))
  if (next.length === current.length) return
  saveRaw(kind, key, next)
}
