import { add, type Prepared } from "./migration-workspace-model";

/** Preserve depth-first creation order without depending on the JS stack limit.
 * An unselected row can block a child but must never be added to the write set. */
export function orderMigrationRows(selected: Prepared[], byId: Map<number, Prepared>, edges: Map<number, number[]>) {
  const included = new Set(selected.map(p => p.id));
  const ordered: Prepared[] = [], visiting = new Set<number>(), visited = new Set<number>();
  const dependents = new Map<number, Prepared[]>();
  for (const p of selected) {
    for (const id of edges.get(p.id) ?? []) {
      const children = dependents.get(id) ?? [];
      children.push(p);
      dependents.set(id, children);
    }
    if (visited.has(p.id)) continue;
    const stack = [{ row: p, next: 0 }];
    visiting.add(p.id);
    while (stack.length) {
      const frame = stack[stack.length - 1], row = frame.row;
      const parentId = edges.get(row.id)?.[frame.next++];
      if (parentId === undefined) {
        stack.pop();
        visiting.delete(row.id);
        visited.add(row.id);
        ordered.push(row);
      } else if (included.has(parentId) && !visited.has(parentId)) {
        const parent = byId.get(parentId)!;
        if (visiting.has(parentId)) add(parent, "parentCode", "部门/分类存在循环或自引用", "migration_dependency_cycle");
        else { visiting.add(parentId); stack.push({ row: parent, next: 0 }); }
      }
    }
  }
  // Each blocking record only needs to notify its direct children once.
  const queue = Array.from(byId.values()).filter(p => p.issues.some(i => i.severity === "blocking"));
  const blocked = new Set(queue.map(p => p.id));
  for (let i = 0; i < queue.length; i++) {
    for (const child of dependents.get(queue[i].id) ?? []) {
      add(child, "dependencies", "依赖记录存在错误，请先修正关联资料", "migration_dependency_blocked");
      if (!blocked.has(child.id)) { blocked.add(child.id); queue.push(child); }
    }
  }
  return ordered;
}
