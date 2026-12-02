import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { part, plural, useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentScope } from "~/state/session";
import { useAtomCommand } from "~/state/use-atom-command";

import { useFileActionConfirmation } from "./FileActionConfirmDialog";
import { readFileClipboard, setFileClipboard } from "./fileClipboard";
import { baseName, joinPath, parentPath, topLevelPaths } from "./fileActions.logic";

export interface FileActionTarget {
  readonly path: string;
  readonly kind: "file" | "directory";
}

const isTrashUnavailable = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "failure" in error &&
  error.failure === "trash_unavailable";

/**
 * File and folder mutations shared by the Files tree and the Diff list. Destructive ones confirm
 * first; renames and moves offer Undo.
 */
export function useFileActions(input: {
  readonly environmentId: EnvironmentId | null;
  /** Null while the view has no workspace; every action is then a no-op. */
  readonly cwd: string | null;
  /** Selects and reveals a path the action created or moved, once the tree lists it. */
  readonly onReveal?: (path: string) => void;
  /** Runs after any action changed the workspace. */
  readonly onChanged?: () => void;
  /** An entry now lives at a new path, after a rename, a move or its Undo. */
  readonly onMoved?: (fromPath: string, toPath: string) => void;
}) {
  const { environmentId, cwd, onReveal, onChanged, onMoved } = input;
  const gt = useGT();
  const { dialog, confirm } = useFileActionConfirmation();
  const canWrite =
    useEnvironmentScope(environmentId, AuthFilesystemWriteScope) &&
    environmentId !== null &&
    cwd !== null;
  const options = { reportFailure: false } as const;
  const createEntry = useAtomCommand(projectEnvironment.createEntry, options);
  const moveEntry = useAtomCommand(projectEnvironment.moveEntry, options);
  const copyEntry = useAtomCommand(projectEnvironment.copyEntry, options);
  const trashEntries = useAtomCommand(projectEnvironment.trashEntries, options);
  const discardChanges = useAtomCommand(projectEnvironment.discardChanges, options);

  /** The success value, or null after reporting the server's reason in a toast. */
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

  const done = (title: string, revealPath?: string) => {
    onChanged?.();
    if (revealPath !== undefined) onReveal?.(revealPath);
    toastManager.add({ type: "success", title });
  };

  if (environmentId === null || cwd === null) {
    const none = async () => {};
    return {
      dialog,
      canWrite,
      create: async () => null,
      rename: async () => false,
      duplicate: none,
      copyToClipboard: () => {},
      paste: none,
      trash: none,
      discard: none,
    };
  }

  const move = async (from: string, to: string) => {
    const result = await moveEntry({
      environmentId,
      input: { cwd, relativePath: from, newRelativePath: to },
    });
    const landed = settle(result)?.relativePath ?? null;
    if (landed !== null) onMoved?.(from, landed);
    return landed;
  };

  /** Moves every pair, then offers one Undo that moves them all back. */
  const moveWithUndo = async (moves: ReadonlyArray<{ from: string; to: string }>) => {
    const moved: Array<{ from: string; to: string }> = [];
    for (const { from, to } of moves) {
      const landed = await move(from, to);
      if (landed !== null) moved.push({ from, to: landed });
    }
    const last = moved.at(-1);
    if (!last) return false;
    onChanged?.();
    onReveal?.(last.to);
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
              onReveal?.(moved[0]!.from);
            })();
          },
        },
      }),
    );
    return true;
  };

  const create = async (parent: string, name: string, kind: "file" | "directory") => {
    const result = await createEntry({
      environmentId,
      input: { cwd, relativePath: joinPath(parent, name), kind },
    });
    const created = settle(result);
    if (!created) return null;
    done(gt`Created ${{ name: created.relativePath }}`, created.relativePath);
    return created.relativePath;
  };

  const rename = (path: string, newName: string) =>
    moveWithUndo([{ from: path, to: joinPath(parentPath(path), newName) }]);

  /** Copies each path into `directory`, or next to itself, under a free `name copy` name. */
  const copyInto = async (paths: readonly string[], directory?: string) => {
    let last: string | undefined;
    for (const path of paths) {
      const result = await copyEntry({
        environmentId,
        input: {
          cwd,
          relativePath: path,
          destinationDirectory: directory ?? parentPath(path),
          onConflict: "rename",
        },
      });
      last = settle(result)?.relativePath ?? last;
    }
    if (last !== undefined) done(gt`Copied to ${{ name: last }}`, last);
  };

  const duplicate = (paths: readonly string[]) => copyInto(topLevelPaths(paths));

  const copyToClipboard = (paths: readonly string[], mode: "copy" | "cut") =>
    setFileClipboard({ environmentId, cwd, paths: topLevelPaths(paths), mode });

  const paste = async (directory: string) => {
    const clipboard = readFileClipboard();
    if (!clipboard || clipboard.environmentId !== environmentId || clipboard.cwd !== cwd) return;
    if (clipboard.mode === "copy") return copyInto(clipboard.paths, directory);
    setFileClipboard(null);
    await moveWithUndo(
      clipboard.paths
        .filter((path) => parentPath(path) !== directory)
        .map((path) => ({ from: path, to: joinPath(directory, baseName(path)) })),
    );
  };

  const confirmationTitle = (verb: "delete" | "discard", paths: readonly string[]) => {
    const name = baseName(paths[0]!);
    const count = paths.length;
    if (verb === "delete")
      return count === 1
        ? gt`Delete ${{ name }}?`
        : gt`${plural({ count }, { one: part`Delete ${{ count }} item?`, other: part`Delete ${{ count }} items?` })}`;
    return count === 1
      ? gt`Discard changes in ${{ name }}?`
      : gt`${plural({ count }, { one: part`Discard changes in ${{ count }} item?`, other: part`Discard changes in ${{ count }} items?` })}`;
  };

  const trash = async (targets: readonly FileActionTarget[]) => {
    const paths = topLevelPaths(targets.map((target) => target.path));
    if (paths.length === 0) return;
    const confirmed = await confirm({
      title: confirmationTitle("delete", paths),
      description: gt`You can restore deleted items from the Trash.`,
      paths,
      confirmLabel: gt`Move to Trash`,
    });
    if (!confirmed) return;
    let result = await trashEntries({ environmentId, input: { cwd, relativePaths: paths } });
    if (result._tag === "Failure" && isTrashUnavailable(squashAtomCommandFailure(result))) {
      const permanently = await confirm({
        title: gt`Delete permanently?`,
        description: gt`This computer has no Trash, so these items will be deleted permanently. This can't be undone.`,
        paths,
        confirmLabel: gt`Delete permanently`,
      });
      if (!permanently) return;
      result = await trashEntries({
        environmentId,
        input: { cwd, relativePaths: paths, permanent: true },
      });
    }
    const trashed = settle(result);
    if (trashed) done(trashed.permanent ? gt`Deleted` : gt`Moved to the Trash`);
  };

  const discard = async (targets: readonly FileActionTarget[]) => {
    const paths = topLevelPaths(targets.map((target) => target.path));
    if (paths.length === 0) return;
    const preview = settle(
      await discardChanges({ environmentId, input: { cwd, relativePaths: paths, dryRun: true } }),
    );
    if (!preview) return;
    const { restored, removed } = preview;
    if (restored + removed === 0) {
      toastManager.add({ type: "info", title: gt`No changes to discard` });
      return;
    }
    const confirmed = await confirm({
      title: confirmationTitle("discard", paths),
      description: (
        <>
          {restored > 0
            ? gt`${plural(
                { count: restored },
                {
                  one: part`${{ count: restored }} changed file goes back to its last commit.`,
                  other: part`${{ count: restored }} changed files go back to their last commit.`,
                },
              )}`
            : null}{" "}
          {removed > 0
            ? gt`${plural(
                { count: removed },
                {
                  one: part`${{ count: removed }} untracked file moves to the Trash.`,
                  other: part`${{ count: removed }} untracked files move to the Trash.`,
                },
              )}`
            : null}
        </>
      ),
      paths,
      confirmLabel: gt`Discard changes`,
    });
    if (!confirmed) return;
    if (settle(await discardChanges({ environmentId, input: { cwd, relativePaths: paths } })))
      done(gt`Discarded changes`);
  };

  return {
    dialog,
    canWrite,
    create,
    rename,
    duplicate,
    copyToClipboard,
    paste,
    trash,
    discard,
  };
}
