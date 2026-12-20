import type { OwnedFeature } from '@colanwrite/shared/ownedFeatures'

export function filterOwnedFeatures(items: OwnedFeature[], query: string): OwnedFeature[] {
  const normalized = query.trim().toLowerCase()
  if (!normalized) return items
  return items.filter((item) =>
    item.id.toLowerCase().includes(normalized) || item.title.toLowerCase().includes(normalized),
  )
}

export function getSelectedOwnedFeatures(items: OwnedFeature[], selectedIds: Set<string>): OwnedFeature[] {
  return items.filter((item) => selectedIds.has(item.id))
}

export function toggleOwnedFeatureSelection(selectedIds: Set<string>, id: string): Set<string> {
  const next = new Set(selectedIds)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  return next
}

export function toggleVisibleOwnedFeatureSelection(
  selectedIds: Set<string>,
  visibleItems: OwnedFeature[],
): Set<string> {
  const next = new Set(selectedIds)
  const allVisibleSelected = visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.id))
  for (const item of visibleItems) {
    if (allVisibleSelected) next.delete(item.id)
    else next.add(item.id)
  }
  return next
}
