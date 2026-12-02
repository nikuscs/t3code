export type EntryNameProblem = "empty" | "reserved" | "invalid-character" | "whitespace" | "taken";

const INVALID_NAME_CHARACTER = /[/\\\0]/;

/** Mirrors the server's checks so the inline field can explain a bad name before submitting. */
export function entryNameProblem(
  name: string,
  siblingNames: ReadonlySet<string>,
  currentName?: string,
): EntryNameProblem | null {
  if (name.length === 0 || name.trim().length === 0) return "empty";
  if (name === "." || name === "..") return "reserved";
  if (INVALID_NAME_CHARACTER.test(name)) return "invalid-character";
  if (name !== name.trim()) return "whitespace";
  if (name !== currentName && siblingNames.has(name)) return "taken";
  return null;
}

/** The stem of a file name, so typing replaces `name` and keeps `.ext`, as in VS Code. */
export function entryNameSelectionEnd(name: string, isDirectory: boolean): number {
  if (isDirectory) return name.length;
  const dot = name.lastIndexOf(".");
  return dot > 0 ? dot : name.length;
}

export function parentPath(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(directory: string, name: string): string {
  return directory === "" ? name : `${directory}/${name}`;
}

function isSameOrInside(path: string, ancestor: string): boolean {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

/** Drops paths already covered by a selected ancestor folder, keeping the selection order. */
export function topLevelPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths)];
  return unique.filter(
    (path) => !unique.some((other) => other !== path && isSameOrInside(path, other)),
  );
}

/** Paths with Git changes at or below each entry; `changedFiles` are relative to the same root. */
export function entriesWithChanges(
  paths: readonly string[],
  changedFiles: ReadonlySet<string>,
): string[] {
  return paths.filter((path) => {
    if (changedFiles.has(path)) return true;
    const prefix = `${path}/`;
    for (const file of changedFiles) if (file.startsWith(prefix)) return true;
    return false;
  });
}

/** Maps repository-relative paths onto a workspace inside that repository. */
export function workspaceRelativeChangedFiles(
  repositoryFiles: readonly string[],
  repositoryRoot: string,
  workspaceRoot: string,
): Set<string> {
  // Git reports real paths; on macOS `/tmp` and `/var` are links into `/private`.
  const normalize = (value: string) =>
    value
      .replace(/\\/g, "/")
      .replace(/\/+$/, "")
      .replace(/^\/private(?=\/(?:tmp|var|etc)\/)/, "");
  const root = normalize(repositoryRoot);
  const workspace = normalize(workspaceRoot);
  if (workspace !== root && !workspace.startsWith(`${root}/`)) return new Set();
  const prefix = workspace === root ? "" : `${workspace.slice(root.length + 1)}/`;
  const files = new Set<string>();
  for (const file of repositoryFiles) {
    if (prefix === "") files.add(file);
    else if (file.startsWith(prefix)) files.add(file.slice(prefix.length));
  }
  return files;
}

export type FileTreeShortcutAction =
  | "rename"
  | "cut"
  | "copy"
  | "paste"
  | "delete"
  | "copy-path"
  | "copy-relative-path";

interface ShortcutKeyEvent {
  readonly key: string;
  readonly code: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
}

/** The Files tree's VS Code-style shortcuts; letters match by `code` so ⌥ layouts still work. */
export function fileTreeShortcutAction(
  event: ShortcutKeyEvent,
  mac: boolean,
): FileTreeShortcutAction | null {
  const mod = mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  const plain = !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey;
  if (plain && event.key === "F2") return "rename";
  if (
    mac
      ? mod && !event.altKey && !event.shiftKey && event.key === "Backspace"
      : plain && event.key === "Delete"
  )
    return "delete";
  if (!mod) return null;
  if (event.code === "KeyC" && event.altKey)
    return event.shiftKey ? "copy-relative-path" : "copy-path";
  if (event.altKey || event.shiftKey) return null;
  if (event.code === "KeyX") return "cut";
  if (event.code === "KeyC") return "copy";
  if (event.code === "KeyV") return "paste";
  return null;
}

export function fileTreeShortcutHint(action: FileTreeShortcutAction, mac: boolean): string {
  switch (action) {
    case "rename":
      return "F2";
    case "delete":
      return mac ? "⌘⌫" : "Delete";
    case "cut":
      return mac ? "⌘X" : "Ctrl+X";
    case "copy":
      return mac ? "⌘C" : "Ctrl+C";
    case "paste":
      return mac ? "⌘V" : "Ctrl+V";
    case "copy-path":
      return mac ? "⌥⌘C" : "Ctrl+Alt+C";
    case "copy-relative-path":
      return mac ? "⌥⇧⌘C" : "Ctrl+Alt+Shift+C";
  }
}
