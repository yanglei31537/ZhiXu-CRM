/**
 * Scan the complete source before splitting it into write batches. A match
 * means "possible category", not permission to create or modify a category.
 * The map retains only one example descendant per code, never the source rows.
 * @param {Iterable<string>} codes
 * @returns {Map<string, string>}
 */
export function productHierarchy(codes) {
  const unique = new Set();
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    if (code) unique.add(code);
  }
  const parents = new Map();
  for (const child of unique) {
    // Match whole segments only. For example, A is not an ancestor of AB.1.
    // No adjacency or language-specific sorting assumptions. A.B.C also
    // identifies A when the intermediate A.B row is absent.
    if (child.startsWith(".") || child.endsWith(".") || child.includes("..")) continue;
    for (let i = child.indexOf("."); i >= 0; i = child.indexOf(".", i + 1)) {
      const parent = child.slice(0, i);
      if (unique.has(parent) && !parents.has(parent)) parents.set(parent, child);
    }
  }
  return parents;
}
