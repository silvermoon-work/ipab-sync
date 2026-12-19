import {
  childAt,
  canonicalizeAntichain,
  dir,
  joinPath,
  normalizeTree,
  treesEqual,
} from "./tree.js";
import type { MergeResult, NodePath, TreeNode } from "./types.js";

export interface TreePlanComputation {
  readonly merged: TreeNode;
  readonly conflicts: readonly NodePath[];
}

export function merge3(base: TreeNode, x: TreeNode, y: TreeNode): MergeResult {
  if (treesEqual(x, y)) return { conflict: false, value: normalizeTree(x) };
  if (treesEqual(x, base)) return { conflict: false, value: normalizeTree(y) };
  if (treesEqual(y, base)) return { conflict: false, value: normalizeTree(x) };
  return { conflict: true };
}

function computeAt(
  path: NodePath,
  bl: TreeNode,
  br: TreeNode,
  s: TreeNode,
  el: TreeNode,
  er: TreeNode,
  protectedScopes: ReadonlySet<NodePath>,
): TreePlanComputation {
  const canDescend =
    !protectedScopes.has(path) &&
    bl.kind === "dir" &&
    br.kind === "dir" &&
    s.kind === "dir" &&
    el.kind === "dir" &&
    er.kind === "dir";

  if (canDescend) {
    const childNames = new Set<string>();
    for (const node of [bl, br, s, el, er]) {
      for (const k of Object.keys(node.entries)) {
        childNames.add(k);
      }
    }
    const entries: Record<string, TreeNode> = Object.create(null);
    const conflicts: NodePath[] = [];
    for (const name of Array.from(childNames).sort()) {
      const childPath = joinPath(path, name);
      const sub = computeAt(
        childPath,
        childAt(bl, name),
        childAt(br, name),
        childAt(s, name),
        childAt(el, name),
        childAt(er, name),
        protectedScopes,
      );
      if (sub.merged.kind !== "absent") {
        entries[name] = sub.merged;
      }
      conflicts.push(...sub.conflicts);
    }
    return {
      merged: dir(entries),
      conflicts: canonicalizeAntichain(conflicts),
    };
  }

  const localL = merge3(bl, s, el);
  const localR = merge3(br, s, er);
  if (localL.conflict || localR.conflict) {
    return { merged: normalizeTree(s), conflicts: [path] };
  }
  const combined = merge3(s, localL.value, localR.value);
  if (combined.conflict) {
    return { merged: normalizeTree(s), conflicts: [path] };
  }
  return { merged: combined.value, conflicts: [] };
}

export function computeTreePlan(
  BL: TreeNode,
  BR: TreeNode,
  S: TreeNode,
  EL: TreeNode,
  ER: TreeNode,
  protectedScopes: ReadonlySet<NodePath>,
): TreePlanComputation {
  return computeAt(
    "",
    normalizeTree(BL),
    normalizeTree(BR),
    normalizeTree(S),
    normalizeTree(EL),
    normalizeTree(ER),
    protectedScopes,
  );
}
