import type { KeybindingShortcut } from "@t3tools/contracts";

import { resolveDiffPathForWorkspace } from "~/diffFileActions";
import { formatShortcutLabel } from "~/keybindings";
import { isMacPlatform } from "~/lib/utils";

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

export function changedFilesForWorkspace(
  repositoryFiles: readonly string[],
  repositoryRoot: string,
  workspaceRoot: string,
): Set<string> {
  const files = new Set<string>();
  for (const filePath of repositoryFiles) {
    const relative = resolveDiffPathForWorkspace({ filePath, workspaceRoot, repositoryRoot });
    if (relative !== null) files.add(relative);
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

const shortcut = (
  key: string,
  mods: Partial<Omit<KeybindingShortcut, "key">> = {},
): KeybindingShortcut => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
  ...mods,
});

const SHORTCUTS: Record<Exclude<FileTreeShortcutAction, "delete">, KeybindingShortcut> = {
  rename: shortcut("f2"),
  cut: shortcut("x", { modKey: true }),
  copy: shortcut("c", { modKey: true }),
  paste: shortcut("v", { modKey: true }),
  "copy-path": shortcut("c", { modKey: true, altKey: true }),
  "copy-relative-path": shortcut("c", { modKey: true, altKey: true, shiftKey: true }),
};

export function fileTreeShortcutHint(
  action: FileTreeShortcutAction,
  platform = navigator.platform,
): string {
  const binding =
    action === "delete"
      ? isMacPlatform(platform)
        ? shortcut("backspace", { modKey: true })
        : shortcut("delete")
      : SHORTCUTS[action];
  return formatShortcutLabel(binding, platform);
}
