export interface CategoryRef {
  id: number;
  name: string;
  parent?: { id: number; name: string } | null;
}

export const categoryLabel = (category: CategoryRef | null | undefined, fallback = '') =>
  category ? (category.parent ? `${category.parent.name} › ${category.name}` : category.name) : fallback;

export const topCategory = (category: CategoryRef | null | undefined) => (category ? (category.parent ?? category) : null);

export function categoryTree<T extends { id: number; name: string; parentId: number | null; sortOrder: number }>(categories: T[]) {
  const order = (a: T, b: T) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name);
  return categories
    .filter((category) => !category.parentId)
    .sort(order)
    .map((category) => ({ category, children: categories.filter((child) => child.parentId === category.id).sort(order) }));
}
