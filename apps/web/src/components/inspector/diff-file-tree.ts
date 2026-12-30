import type { UnifiedDiffFile } from "../../lib/chat-stream.js";

export type DiffFileChangeStatus = "M" | "A" | "D" | "R";

export interface DiffFileTreeEntry {
  key: string;
  fileName: string;
  oldFileName?: string;
  baseName: string;
  status: DiffFileChangeStatus;
  additions: number;
  deletions: number;
  isBinary?: boolean;
  commentCount?: number;
}

export interface DiffFileTreeFolderNode {
  kind: "folder";
  id: string;
  name: string;
  fullPath: string;
  children: DiffFileTreeNode[];
  fileCount: number;
  additions: number;
  deletions: number;
}

export interface DiffFileTreeFileNode {
  kind: "file";
  id: string;
  name: string;
  fullPath: string;
  entry: DiffFileTreeEntry;
}

export type DiffFileTreeNode = DiffFileTreeFolderNode | DiffFileTreeFileNode;

function normalizeDiffPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/")
    .trim();
}

/**
 * Infers a crisp single-letter Git status badge (`R`, `A`, `D`, `M`) from a parsed `UnifiedDiffFile`.
 */
export function resolveDiffFileStatus(
  file: Pick<UnifiedDiffFile, "isRenamed" | "isNew" | "isDeleted" | "hunks">,
): DiffFileChangeStatus {
  if (file.isRenamed) return "R";
  if (file.isNew) return "A";
  if (file.isDeleted) return "D";
  const firstPatch = file.hunks?.[0] ?? "";
  if (firstPatch) {
    if (/^new file mode /m.test(firstPatch) || /^--- \/dev\/null$/m.test(firstPatch)) {
      return "A";
    }
    if (/^deleted file mode /m.test(firstPatch) || /^\+\+\+ \/dev\/null$/m.test(firstPatch)) {
      return "D";
    }
  }
  return "M";
}

/**
 * Extracts the basename of a normalized diff file path.
 */
export function getDiffPathBaseName(filePath: string): string {
  const clean = normalizeDiffPath(filePath);
  if (!clean) return filePath;
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

/**
 * Filters diff file entries by case-insensitive substring match against `fileName` or `oldFileName`.
 */
export function filterDiffFileEntries(
  entries: readonly DiffFileTreeEntry[],
  query: string,
): DiffFileTreeEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [...entries];
  return entries.filter((entry) => {
    if (entry.fileName.toLowerCase().includes(q)) return true;
    if (entry.oldFileName && entry.oldFileName.toLowerCase().includes(q)) return true;
    return false;
  });
}

interface MutableFolderBucket {
  name: string;
  fullPath: string;
  folders: Map<string, MutableFolderBucket>;
  files: DiffFileTreeFileNode[];
}

function finalizeFolderBucket(bucket: MutableFolderBucket): DiffFileTreeFolderNode {
  const childFolders: DiffFileTreeFolderNode[] = [];
  for (const sub of bucket.folders.values()) {
    childFolders.push(finalizeFolderBucket(sub));
  }
  childFolders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const childFiles = [...bucket.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );

  // Smart single-child folder path compression (matches GitHub / VS Code / Cursor):
  // If a folder contains strictly 1 child folder and 0 direct files, merge `a` + `b` -> `a/b`.
  if (childFolders.length === 1 && childFiles.length === 0) {
    const onlyChild = childFolders[0]!;
    return {
      kind: "folder",
      id: onlyChild.id,
      name: `${bucket.name}/${onlyChild.name}`,
      fullPath: onlyChild.fullPath,
      children: onlyChild.children,
      fileCount: onlyChild.fileCount,
      additions: onlyChild.additions,
      deletions: onlyChild.deletions,
    };
  }

  let fileCount = childFiles.length;
  let additions = 0;
  let deletions = 0;
  for (const f of childFiles) {
    additions += f.entry.additions;
    deletions += f.entry.deletions;
  }
  for (const sub of childFolders) {
    fileCount += sub.fileCount;
    additions += sub.additions;
    deletions += sub.deletions;
  }

  return {
    kind: "folder",
    id: `dir:${bucket.fullPath}`,
    name: bucket.name,
    fullPath: bucket.fullPath,
    children: [...childFolders, ...childFiles],
    fileCount,
    additions,
    deletions,
  };
}

/**
 * Builds a nested hierarchical directory tree from changed diff files with:
 * - Smart single-child folder path compaction (`apps/desktop-tauri/src-tauri/src` -> 1 folder node)
 * - Folders sorted first (A-Z), then files (A-Z)
 * - Aggregated `fileCount`, `additions`, and `deletions` per folder
 */
export function buildDiffFileTree(entries: readonly DiffFileTreeEntry[]): DiffFileTreeNode[] {
  const root: MutableFolderBucket = {
    name: "",
    fullPath: "",
    folders: new Map(),
    files: [],
  };

  for (const entry of entries) {
    const cleanPath = normalizeDiffPath(entry.fileName);
    const segments = cleanPath.split("/").filter(Boolean);
    if (segments.length <= 1) {
      const leafName = segments[0] ?? entry.baseName ?? entry.fileName;
      root.files.push({
        kind: "file",
        id: `file:${entry.key}`,
        name: leafName,
        fullPath: cleanPath || entry.fileName,
        entry,
      });
      continue;
    }

    let cursor = root;
    let runningPath = "";
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      runningPath = runningPath ? `${runningPath}/${seg}` : seg;
      let next = cursor.folders.get(seg);
      if (!next) {
        next = {
          name: seg,
          fullPath: runningPath,
          folders: new Map(),
          files: [],
        };
        cursor.folders.set(seg, next);
      }
      cursor = next;
    }

    const leafName = segments[segments.length - 1]!;
    cursor.files.push({
      kind: "file",
      id: `file:${entry.key}`,
      name: leafName,
      fullPath: cleanPath,
      entry,
    });
  }

  const topFolders: DiffFileTreeFolderNode[] = [];
  for (const sub of root.folders.values()) {
    topFolders.push(finalizeFolderBucket(sub));
  }
  topFolders.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));

  const topFiles = [...root.files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { sensitivity: "base" }),
  );

  return [...topFolders, ...topFiles];
}

/**
 * Collects all folder node IDs in a tree (useful for expand-all / collapse-all state).
 */
export function collectAllDiffTreeFolderIds(nodes: readonly DiffFileTreeNode[]): string[] {
  const ids: string[] = [];
  const walk = (list: readonly DiffFileTreeNode[]) => {
    for (const node of list) {
      if (node.kind === "folder") {
        ids.push(node.id);
        walk(node.children);
      }
    }
  };
  walk(nodes);
  return ids;
}
