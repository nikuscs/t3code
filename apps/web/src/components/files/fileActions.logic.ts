import type { KeybindingShortcut, VcsStatusResult } from "@t3tools/contracts";
import {
  isMacPlatform,
  matchesKeybindingShortcut,
  type ShortcutEventLike,
} from "@t3tools/shared/keybindingMatching";

import { resolveDiffPathForWorkspace } from "~/diffFileActions";
import { formatShortcutLabel } from "~/keybindings";

export function parentPath(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf("/")));
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

export function joinPath(directory: string, name: string): string {
  return directory === "" ? name : `${directory}/${name}`;
}

/** Drops paths already covered by a selected ancestor folder, keeping the selection order. */
export function topLevelPaths(paths: readonly string[]): string[] {
  const unique = [...new Set(paths)];
  return unique.filter((path) => !unique.some((other) => path.startsWith(`${other}/`)));
}

/** Whether any path has Git changes at or below it; `changedFiles` are relative to the same root. */
export function hasChangedEntries(
  paths: readonly string[],
  changedFiles: ReadonlySet<string>,
): boolean {
  for (const path of paths) {
    if (changedFiles.has(path)) return true;
    const prefix = `${path}/`;
    for (const file of changedFiles) if (file.startsWith(prefix)) return true;
  }
  return false;
}

export function changedFilesForWorkspace(
  status: Pick<VcsStatusResult, "isRepo" | "workingTree"> | null | undefined,
  workspaceRoot: string | undefined,
): Set<string> {
  const files = new Set<string>();
  if (!status?.isRepo || !workspaceRoot) return files;
  const repositoryRoot = status.workingTree.rootPath ?? workspaceRoot;
  for (const file of status.workingTree.files) {
    const relative = resolveDiffPathForWorkspace({
      filePath: file.path,
      workspaceRoot,
      repositoryRoot,
    });
    if (relative !== null) files.add(relative);
  }
  return files;
}

type FileTreeShortcutAction =
  | "rename"
  | "cut"
  | "copy"
  | "paste"
  | "delete"
  | "copy-path"
  | "copy-relative-path";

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

const fileTreeShortcutBinding = (
  action: FileTreeShortcutAction,
  platform: string,
): KeybindingShortcut =>
  action === "delete"
    ? isMacPlatform(platform)
      ? shortcut("backspace", { modKey: true })
      : shortcut("delete")
    : SHORTCUTS[action];

/** The Files tree's VS Code-style shortcuts (F2 is handled by Pierre directly). */
export function fileTreeShortcutAction(
  event: ShortcutEventLike,
  platform = navigator.platform,
): FileTreeShortcutAction | null {
  return (
    (["delete", "copy-relative-path", "copy-path", "cut", "copy", "paste"] as const).find(
      (action) =>
        matchesKeybindingShortcut(event, fileTreeShortcutBinding(action, platform), platform),
    ) ?? null
  );
}

export function fileTreeShortcutHint(
  action: FileTreeShortcutAction,
  platform = navigator.platform,
): string {
  return formatShortcutLabel(fileTreeShortcutBinding(action, platform), platform);
}
