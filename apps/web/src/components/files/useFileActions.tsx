import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ProjectFileActionError,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
  type KeybindingShortcut,
  type VcsStatusResult,
} from "@t3tools/contracts";
import {
  isMacPlatform,
  matchesKeybindingShortcut,
  type ShortcutEventLike,
} from "@t3tools/shared/keybindingMatching";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT } from "gt-react";
import { useContext } from "react";

import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";
import { resolveDiffPathForWorkspace } from "~/diffFileActions";
import {
  useFileContextMenu,
  type FileContextMenuAction,
  type FileContextMenuTarget,
} from "~/fileContextMenu";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { formatShortcutLabel } from "~/keybindings";
import { readLocalApi } from "~/localApi";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

export const parentPath = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
export const baseName = (path: string) => path.slice(path.lastIndexOf("/") + 1);
export const joinPath = (dir: string, name: string) => (dir ? `${dir}/${name}` : name);

const topLevelPaths = (paths: readonly string[]) => {
  const unique = [...new Set(paths)];
  return unique.filter((path) => !unique.some((other) => path.startsWith(`${other}/`)));
};

export const hasChangedEntries = (paths: readonly string[], changedFiles: ReadonlySet<string>) =>
  paths.some((path) => {
    if (changedFiles.has(path)) return true;
    for (const file of changedFiles) if (file.startsWith(`${path}/`)) return true;
    return false;
  });

export function changedFilesForWorkspace(
  status: Pick<VcsStatusResult, "isRepo" | "workingTree"> | null | undefined,
  workspaceRoot: string | undefined,
) {
  const files = new Set<string>();
  if (!status?.isRepo || !workspaceRoot) return files;
  const repositoryRoot = status.workingTree.rootPath ?? workspaceRoot;
  for (const { path } of status.workingTree.files) {
    const rel = resolveDiffPathForWorkspace({ filePath: path, workspaceRoot, repositoryRoot });
    if (rel !== null) files.add(rel);
  }
  return files;
}

const k = (key: string, mods?: Partial<Omit<KeybindingShortcut, "key">>): KeybindingShortcut => ({
  key,
  metaKey: false,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  modKey: false,
  ...mods,
});
const SHORTCUTS = {
  rename: k("f2"),
  cut: k("x", { modKey: true }),
  copy: k("c", { modKey: true }),
  paste: k("v", { modKey: true }),
  "copy-path": k("c", { modKey: true, altKey: true }),
  "copy-relative-path": k("c", { modKey: true, altKey: true, shiftKey: true }),
} as const;
export type FileTreeShortcutAction = keyof typeof SHORTCUTS | "delete";
const binding = (action: FileTreeShortcutAction, platform: string) =>
  action === "delete"
    ? isMacPlatform(platform)
      ? k("backspace", { modKey: true })
      : k("delete")
    : SHORTCUTS[action];

export const fileTreeShortcutAction = (event: ShortcutEventLike, platform = navigator.platform) =>
  (["delete", "copy-relative-path", "copy-path", "cut", "copy", "paste"] as const).find((action) =>
    matchesKeybindingShortcut(event, binding(action, platform), platform),
  ) ?? null;

export const fileTreeShortcutHint = (
  action: FileTreeShortcutAction,
  platform = navigator.platform,
) => formatShortcutLabel(binding(action, platform), platform);

export const withSeparatorBefore = (items: readonly ContextMenuItem[]) =>
  items.map((item, i) => (i === 0 ? { ...item, separatorBefore: true } : item));

const fileClipboardAtom = Atom.make<{
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly paths: readonly string[];
  readonly mode: "copy" | "cut";
} | null>(null).pipe(Atom.keepAlive);
const isProjectFileActionError = Schema.is(ProjectFileActionError);

export async function copyTextWithToast(text: string, failureTitle: string): Promise<void> {
  try {
    await writeTextToClipboard(text);
  } catch (error) {
    toastManager.add({
      type: "error",
      title: failureTitle,
      description: thrownErrorMessage(error, m) ?? m(msg("An error occurred.")),
    });
  }
}

export function useFileActions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly cwd: string | null;
  readonly onChanged?: () => void;
  /** Lets open file tabs follow an entry that moved, including undo. */
  readonly onMoved?: (fromPath: string, toPath: string) => void;
}) {
  const { environmentId, cwd, onChanged, onMoved } = input;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const fileContextMenu = useFileContextMenu(environmentId);
  const clipboard = useAtomValue(fileClipboardAtom);
  const ready = environmentId !== null && cwd !== null;
  const canWrite =
    useAtomValue(projectEnvironment.createEntry.permissionAtom(environmentId)) && ready;
  const canPaste = ready && clipboard?.environmentId === environmentId && clipboard.cwd === cwd;
  const opts = { reportFailure: false } as const;
  const createEntry = useAtomCommand(projectEnvironment.createEntry, opts);
  const moveEntry = useAtomCommand(projectEnvironment.moveEntry, opts);
  const copyEntry = useAtomCommand(projectEnvironment.copyEntry, opts);
  const trashEntries = useAtomCommand(projectEnvironment.trashEntries, opts);
  const discardChanges = useAtomCommand(projectEnvironment.discardChanges, opts);

  const settle = <A, E>(result: AtomCommandResult<A, E>): A | null => {
    if (result._tag === "Success") return result.value;
    if (!isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`File action failed`,
          description: error instanceof Error ? error.message : gt`An error occurred.`,
        }),
      );
    }
    return null;
  };

  const confirm = async (message: string) => {
    const api = readLocalApi();
    if (!api) return false;
    const res = await settlePromise(() => api.dialogs.confirm(message, { variant: "destructive" }));
    return res._tag === "Success" && res.value;
  };

  const confirmAndRun = async <A, E>(
    rawPaths: readonly string[],
    prompt: (paths: readonly string[]) => string,
    cmd: (arg: {
      environmentId: EnvironmentId;
      input: { cwd: string; relativePaths: string[]; permanent?: boolean };
    }) => Promise<AtomCommandResult<A, E>>,
  ) => {
    if (environmentId === null || cwd === null) return null;
    const paths = topLevelPaths(rawPaths);
    if (paths.length === 0 || !(await confirm(prompt(paths)))) return null;
    const call = (permanent?: true) =>
      cmd({ environmentId, input: { cwd, relativePaths: paths, ...(permanent && { permanent }) } });
    let result = await call();
    const err = result._tag === "Failure" ? squashAtomCommandFailure(result) : null;
    if (isProjectFileActionError(err) && err.failure === "trash_unavailable") {
      if (
        !(await confirm(
          `${gt`Delete permanently?`}\n${gt`The server has no Trash, so these items will be deleted permanently. This can't be undone.`}`,
        ))
      )
        return null;
      result = await call(true);
    }
    return settle(result);
  };

  const done = (title: string) => {
    onChanged?.();
    toastManager.add({ type: "success", title });
  };

  const moveWithUndo = async (moves: ReadonlyArray<{ from: string; to: string }>) => {
    if (environmentId === null || cwd === null) return false;
    const move = async (relativePath: string, newRelativePath: string) => {
      const landed =
        settle(await moveEntry({ environmentId, input: { cwd, relativePath, newRelativePath } }))
          ?.relativePath ?? null;
      if (landed !== null) onMoved?.(relativePath, landed);
      return landed;
    };
    const moved: Array<{ from: string; to: string }> = [];
    for (const { from, to } of moves) {
      const landed = await move(from, to);
      if (landed !== null) moved.push({ from, to: landed });
    }
    const last = moved.at(-1);
    if (!last) return false;
    onChanged?.();
    const id = toastManager.add(
      stackedThreadToast({
        type: "success",
        title: gt`Moved to ${{ name: last.to }}`,
        timeout: 8000,
        actionProps: {
          children: gt({ context: "verb, reverts the last file action" })`Undo`,
          onClick: () => {
            toastManager.close(id);
            void (async () => {
              for (const { from, to } of moved.toReversed()) await move(to, from);
              onChanged?.();
            })();
          },
        },
      }),
    );
    return true;
  };

  const create = async (parent: string, name: string, kind: "file" | "directory") => {
    if (environmentId === null || cwd === null) return null;
    const created = settle(
      await createEntry({
        environmentId,
        input: { cwd, relativePath: joinPath(parent, name), kind },
      }),
    );
    if (!created) return null;
    done(gt`Created ${{ name: created.relativePath }}`);
    return created.relativePath;
  };

  const rename = (path: string, newName: string) =>
    moveWithUndo([{ from: path, to: joinPath(parentPath(path), newName) }]);

  const copyInto = async (paths: readonly string[], directory?: string) => {
    if (environmentId === null || cwd === null) return;
    let last: string | undefined;
    for (const relativePath of paths) {
      const res = await copyEntry({
        environmentId,
        input: {
          cwd,
          relativePath,
          destinationDirectory: directory ?? parentPath(relativePath),
          onConflict: "rename",
        },
      });
      last = settle(res)?.relativePath ?? last;
    }
    if (last !== undefined) done(gt`Copied to ${{ name: last }}`);
  };

  const duplicate = (paths: readonly string[]) => copyInto(topLevelPaths(paths));
  const copyToClipboard = (paths: readonly string[], mode: "copy" | "cut") => {
    if (environmentId !== null && cwd !== null)
      registry.set(fileClipboardAtom, { environmentId, cwd, paths: topLevelPaths(paths), mode });
  };

  const paste = async (directory: string) => {
    const current = registry.get(fileClipboardAtom);
    if (!current || current.environmentId !== environmentId || current.cwd !== cwd) return;
    if (current.mode === "copy") return copyInto(current.paths, directory);
    registry.set(fileClipboardAtom, null);
    await moveWithUndo(
      current.paths
        .filter((path) => parentPath(path) !== directory)
        .map((path) => ({ from: path, to: joinPath(directory, baseName(path)) })),
    );
  };

  const trash = async (rawPaths: readonly string[]) => {
    const trashed = await confirmAndRun(
      rawPaths,
      (p) =>
        `${p.length === 1 ? gt`Delete ${{ name: baseName(p[0]!) }}?` : gt`${plural({ count: p.length }, { one: part`Delete ${{ count: p.length }} item?`, other: part`Delete ${{ count: p.length }} items?` })}`}\n${gt`You can restore deleted items from the server's Trash.`}`,
      trashEntries,
    );
    if (trashed) done(trashed.permanent ? gt`Deleted` : gt`Moved to the server's Trash`);
  };

  const discard = async (rawPaths: readonly string[]) => {
    const discarded = await confirmAndRun(
      rawPaths,
      (p) =>
        `${p.length === 1 ? gt`Discard changes in ${{ name: baseName(p[0]!) }}?` : gt`${plural({ count: p.length }, { one: part`Discard changes in ${{ count: p.length }} file?`, other: part`Discard changes in ${{ count: p.length }} files?` })}`}\n${gt`Tracked files go back to their last commit. Staged or untracked new files move to the server's Trash.`}`,
      discardChanges,
    );
    if (!discarded) return;
    if (discarded.restored + discarded.removed === 0) {
      toastManager.add({ type: "info", title: gt`No changes to discard` });
    } else {
      done(gt`Discarded changes`);
    }
  };

  const copyPaths = async (paths: readonly string[]) => {
    if (paths.length > 0) await copyTextWithToast(paths.join("\n"), gt`Failed to copy path`);
  };

  const copyPathItems = (
    absoluteDisabled: boolean,
    relativeDisabled = absoluteDisabled,
    shortcuts = false,
  ): ContextMenuItem[] => [
    {
      id: "copy-path",
      label: gt`Copy path`,
      ...(shortcuts && { detail: fileTreeShortcutHint("copy-path") }),
      disabled: absoluteDisabled,
      separatorBefore: true,
    },
    {
      id: "copy-relative-path",
      label: gt`Copy relative path`,
      ...(shortcuts && { detail: fileTreeShortcutHint("copy-relative-path") }),
      disabled: relativeDisabled,
    },
  ];

  const discardItem = (disabled: boolean): ContextMenuItem => ({
    id: "discard",
    label: gt`Discard changes`,
    destructive: true,
    disabled,
    separatorBefore: true,
  });

  const showContextMenu = async (menu: {
    fileTarget: FileContextMenuTarget;
    buildItems: (fileMenuItems: readonly ContextMenuItem[]) => ContextMenuItem[];
    position: { readonly x: number; readonly y: number };
    source?: ContextMenuSource;
    absolutePaths: readonly string[];
    relativePaths: readonly string[];
    onAction: (id: string) => Promise<void> | void;
  }) => {
    const api = readLocalApi();
    if (!api) return;
    const fileMenuItems = fileContextMenu.buildItems(menu.fileTarget);
    const clicked = await api.contextMenu.show(
      menu.buildItems(fileMenuItems),
      menu.position,
      menu.source,
    );
    if (clicked === null) return;
    // Open-with submenu ids are absent from the top-level item list.
    if (fileMenuItems.some((item) => item.id === clicked) || clicked.startsWith("editor:")) {
      await fileContextMenu.activate(clicked as FileContextMenuAction, menu.fileTarget);
    } else if (clicked === "copy-path" || clicked === "copy-relative-path") {
      await copyPaths(clicked === "copy-path" ? menu.absolutePaths : menu.relativePaths);
    } else if (clicked === "discard") {
      if (canWrite) await discard(menu.relativePaths);
    } else {
      await menu.onAction(clicked);
    }
  };

  return {
    canWrite,
    canPaste,
    create,
    rename,
    duplicate,
    copyToClipboard,
    paste,
    trash,
    discard,
    copyPaths,
    copyPathItems,
    discardItem,
    showContextMenu,
  };
}
