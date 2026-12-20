/**
 * 本机记录的「我创建的应用」。
 *
 * 收集表和选课系统默认只对创建者开放完整内容，服务端只保存凭证摘要。
 * 创建时返回的 ownerToken 只在本机 localStorage 保存一次，用于管理接口和
 * 协同鉴权；换浏览器/清空数据后不再能恢复完整管理视图，只能以填写者/学生身份访问。
 */
import { isValidOwnerToken } from './roomOwner.ts'

export type OwnedFeatureKind = 'collect' | 'enroll'

export interface OwnedFeature {
  id: string
  token: string
  title: string
  createdAt: number
}

const STORAGE_KEYS: Record<OwnedFeatureKind, string> = {
  collect: 'colanwrite:ownedCollectForms',
  enroll: 'colanwrite:ownedEnrollSystems',
}

export function loadOwnedFeatures(kind: OwnedFeatureKind): OwnedFeature[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS[kind])
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item): item is OwnedFeature =>
        typeof item === 'object' && item !== null &&
        typeof (item as OwnedFeature).id === 'string' &&
        typeof (item as OwnedFeature).token === 'string' &&
        isValidOwnerToken((item as OwnedFeature).token) &&
        typeof (item as OwnedFeature).title === 'string' &&
        typeof (item as OwnedFeature).createdAt === 'number'
      )
      .sort((a, b) => b.createdAt - a.createdAt)
  } catch {
    return []
  }
}

function save(kind: OwnedFeatureKind, list: OwnedFeature[]): boolean {
  try {
    localStorage.setItem(STORAGE_KEYS[kind], JSON.stringify(list))
    return true
  } catch {
    // 隐私模式或存储配额不足：返回失败，让调用方阻止在未保存凭证时继续跳转。
    return false
  }
}

export function rememberOwnedFeature(kind: OwnedFeatureKind, feature: OwnedFeature): boolean {
  if (!isValidOwnerToken(feature.token)) return false
  const list = loadOwnedFeatures(kind).filter((item) => item.id !== feature.id)
  list.push(feature)
  return save(kind, list)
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

export function getOwnedFeature(kind: OwnedFeatureKind, id: string): OwnedFeature | null {
  return loadOwnedFeatures(kind).find((item) => item.id === id) ?? null
}

export function getOwnedFeatureToken(kind: OwnedFeatureKind, id: string): string | null {
  return getOwnedFeature(kind, id)?.token ?? null
}

export function forgetOwnedFeature(kind: OwnedFeatureKind, id: string): void {
  save(kind, loadOwnedFeatures(kind).filter((item) => item.id !== id))
}
