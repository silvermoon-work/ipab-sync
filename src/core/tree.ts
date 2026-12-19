import type {
  AbsentNode,
  DirNode,
  FileNode,
  NodePath,
  ReadPathResult,
  TreeNode,
} from "./types.js";

const ABSENT_NODE: AbsentNode = Object.freeze({ kind: "absent" });

export function absent(): AbsentNode {
  return ABSENT_NODE;
}

export function file(value: string): FileNode {
  return { kind: "file", value };
}

export function dir(entries: Readonly<Record<string, TreeNode>> = {}): DirNode {
  const keys = Object.keys(entries).sort();
  const normalized: Record<string, TreeNode> = Object.create(null);
  for (const key of keys) {
    const child = entries[key];
    if (child !== undefined) {
      const norm = normalizeTree(child);
      if (norm.kind !== "absent") {
        normalized[key] = norm;
      }
    }
  }
  return { kind: "dir", entries: { ...normalized } };
}

export function childAt(parent: DirNode, name: string): TreeNode {
  return Object.hasOwn(parent.entries, name) ? parent.entries[name]! : ABSENT_NODE;
}

export function isValidNode(node: unknown): node is TreeNode {
  if (typeof node !== "object" || node === null) return false;
  const rec = node as Record<string, unknown>;
  const kind = rec["kind"];
  if (kind === "absent") return true;
  if (kind === "file") return typeof rec["value"] === "string";
  if (kind === "dir") {
    const entries = rec["entries"];
    if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
      return false;
    }
    for (const [k, v] of Object.entries(entries as Record<string, unknown>)) {
      if (k === "" || k === "." || k === ".." || k.includes("/")) return false;
      if (!isValidNode(v)) return false;
    }
    return true;
  }
  return false;
}

export function normalizeTree(node: TreeNode): TreeNode {
  if (node.kind === "absent") return ABSENT_NODE;
  if (node.kind === "file") return { kind: "file", value: node.value };
  return dir(node.entries);
}

export function treesEqual(a: TreeNode, b: TreeNode): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind) return false;
  if (a.kind === "absent") return true;
  if (a.kind === "file" && b.kind === "file") return a.value === b.value;
  if (a.kind === "dir" && b.kind === "dir") {
    const aKeys = Object.keys(a.entries).filter(
      (k) => a.entries[k] !== undefined && a.entries[k]!.kind !== "absent",
    );
    const bKeys = Object.keys(b.entries).filter(
      (k) => b.entries[k] !== undefined && b.entries[k]!.kind !== "absent",
    );
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      const av = a.entries[k];
      const bv = childAt(b, k);
      if (!av || !bv || !treesEqual(av, bv)) return false;
    }
    return true;
  }
  return false;
}

export function isValidPath(path: string): boolean {
  if (typeof path !== "string") return false;
  if (path === "") return true;
  if (path.startsWith("/") || path.endsWith("/")) return false;
  const segs = path.split("/");
  for (const seg of segs) {
    if (seg === "" || seg === "." || seg === "..") return false;
  }
  return true;
}

export function normalizePath(path: string): NodePath {
  if (!isValidPath(path)) {
    throw new Error(`Invalid node path: ${JSON.stringify(path)}`);
  }
  return path;
}

export function splitPath(path: NodePath): readonly string[] {
  if (path === "") return [];
  return path.split("/");
}

export function joinPath(parent: NodePath, child: string): NodePath {
  if (parent === "") return child;
  return `${parent}/${child}`;
}

export function isAncestor(ancestor: NodePath, descendant: NodePath): boolean {
  if (ancestor === "") return true;
  if (ancestor === descendant) return true;
  return descendant.startsWith(`${ancestor}/`);
}

export function isStrictAncestor(
  ancestor: NodePath,
  descendant: NodePath,
): boolean {
  return ancestor !== descendant && isAncestor(ancestor, descendant);
}

export function canonicalizeAntichain(
  paths: readonly NodePath[],
): readonly NodePath[] {
  const unique = Array.from(new Set(paths.map(normalizePath))).sort();
  const result: NodePath[] = [];
  for (const p of unique) {
    if (!result.some((existing) => isAncestor(existing, p))) {
      result.push(p);
    }
  }
  return result;
}

export function isAntichain(paths: readonly NodePath[]): boolean {
  if (!paths.every(isValidPath)) return false;
  for (let i = 0; i < paths.length; i++) {
    const a = paths[i]!;
    for (let j = i + 1; j < paths.length; j++) {
      const b = paths[j]!;
      if (isAncestor(a, b) || isAncestor(b, a)) return false;
    }
  }
  return true;
}

export function readPath(root: TreeNode, path: NodePath): ReadPathResult {
  if (!isValidPath(path)) return { readable: false };
  if (path === "") return { readable: true, value: normalizeTree(root) };
  const segs = splitPath(path);
  let cur: TreeNode = root;
  for (let i = 0; i < segs.length; i++) {
    if (cur.kind !== "dir") {
      return { readable: false };
    }
    const seg = segs[i]!;
    const next = childAt(cur, seg);
    if (i === segs.length - 1) {
      return { readable: true, value: normalizeTree(next) };
    }
    cur = next;
  }
  return { readable: false };
}

function writeSegments(
  root: TreeNode,
  segs: readonly string[],
  index: number,
  value: TreeNode,
): TreeNode {
  if (index === segs.length) {
    return normalizeTree(value);
  }
  const seg = segs[index]!;
  const baseEntries: Record<string, TreeNode> =
    Object.assign(Object.create(null), root.kind === "dir" ? root.entries : {});
  const existingChild = baseEntries[seg] ?? ABSENT_NODE;
  const updatedChild = writeSegments(existingChild, segs, index + 1, value);
  if (updatedChild.kind === "absent") {
    delete baseEntries[seg];
  } else {
    baseEntries[seg] = updatedChild;
  }
  return dir(baseEntries);
}

export function writePath(
  root: TreeNode,
  path: NodePath,
  value: TreeNode,
): TreeNode {
  const norm = normalizePath(path);
  if (norm === "") return normalizeTree(value);
  return writeSegments(root, splitPath(norm), 0, value);
}

function mixAt(
  currentPath: NodePath,
  underFrozen: TreeNode,
  outsideFrozen: TreeNode,
  frozenSet: readonly NodePath[],
): TreeNode {
  if (frozenSet.includes(currentPath)) {
    return normalizeTree(underFrozen);
  }
  const subFrozen = frozenSet.filter((p) => isStrictAncestor(currentPath, p));
  if (subFrozen.length === 0) {
    return normalizeTree(outsideFrozen);
  }

  const childNames = new Set<string>();
  if (underFrozen.kind === "dir") {
    for (const k of Object.keys(underFrozen.entries)) childNames.add(k);
  }
  if (outsideFrozen.kind === "dir") {
    for (const k of Object.keys(outsideFrozen.entries)) childNames.add(k);
  }
  const prefixLen = currentPath === "" ? 0 : currentPath.length + 1;
  for (const p of subFrozen) {
    const rest = p.slice(prefixLen);
    const slashIdx = rest.indexOf("/");
    const nextSeg = slashIdx === -1 ? rest : rest.slice(0, slashIdx);
    if (nextSeg !== "") childNames.add(nextSeg);
  }

  const entries: Record<string, TreeNode> = Object.create(null);
  for (const name of Array.from(childNames).sort()) {
    const childPath = joinPath(currentPath, name);
    const childUnder =
      underFrozen.kind === "dir"
        ? childAt(underFrozen, name)
        : ABSENT_NODE;
    const childOutside =
      outsideFrozen.kind === "dir"
        ? childAt(outsideFrozen, name)
        : ABSENT_NODE;
    const mixedChild = mixAt(childPath, childUnder, childOutside, subFrozen);
    if (mixedChild.kind !== "absent") {
      entries[name] = mixedChild;
    }
  }
  return dir(entries);
}

export function mix(
  frozenPaths: readonly NodePath[],
  underFrozen: TreeNode,
  outsideFrozen: TreeNode,
): TreeNode {
  const canonicalF = canonicalizeAntichain(frozenPaths);
  if (canonicalF.length === 0) return normalizeTree(outsideFrozen);
  if (canonicalF[0] === "") return normalizeTree(underFrozen);
  return mixAt("", underFrozen, outsideFrozen, canonicalF);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function contentDigest(value: unknown): string {
  const str = canonicalJson(value);
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < str.length; i++) {
    const c = str.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + ((i & 0xff) << 8);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `dag-${hex1}${hex2}`;
}
