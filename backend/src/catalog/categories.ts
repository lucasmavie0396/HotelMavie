export const categoryWithParent = { select: { name: true, parent: { select: { name: true } } } } as const;

export function categoryName(category: { name: string; parent?: { name: string } | null } | null | undefined, fallback: string) {
  if (!category) return fallback;
  return category.parent ? `${category.parent.name} > ${category.name}` : category.name;
}
