import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { ProjectFileActionError, type EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT } from "gt-react";

import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import { readFileClipboard, setFileClipboard } from "./fileClipboard";
import { baseName, joinPath, parentPath, topLevelPaths } from "./fileActions.logic";

export interface FileActionTarget {
  readonly path: string;
  readonly kind: "file" | "directory";
}

const isProjectFileActionError = Schema.is(ProjectFileActionError);
const isTrashUnavailable = (error: unknown) =>
  isProjectFileActionError(error) && error.failure === "trash_unavailable";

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
  const canWrite =
    useAtomValue(projectEnvironment.createEntry.permissionAtom(environmentId)) &&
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

  const confirmDestructive = async (message: string) => {
    const api = readLocalApi();
    if (!api) return false;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(message, { variant: "destructive" }),
    );
    return confirmed._tag === "Success" && confirmed.value;
  };

  const runWithTrashFallback = async <A, E>(
    run: (permanent?: true) => Promise<AtomCommandResult<A, E>>,
  ) => {
    let result = await run();
    if (result._tag === "Failure" && isTrashUnavailable(squashAtomCommandFailure(result))) {
      const permanently = await confirmDestructive(
        [
          gt`Delete permanently?`,
          gt`The server has no Trash, so these items will be deleted permanently. This can't be undone.`,
        ].join("\n"),
      );
      if (!permanently) return null;
      result = await run(true);
    }
    return settle(result);
  };

  const done = (title: string, revealPath?: string) => {
    onChanged?.();
    if (revealPath !== undefined) onReveal?.(revealPath);
    toastManager.add({ type: "success", title });
  };

  if (environmentId === null || cwd === null) {
    const none = async () => {};
    return {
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

  const trash = async (targets: readonly FileActionTarget[]) => {
    const paths = topLevelPaths(targets.map((target) => target.path));
    if (paths.length === 0) return;
    const count = paths.length;
    const title =
      count === 1
        ? gt`Delete ${{ name: baseName(paths[0]!) }}?`
        : gt`${plural({ count }, { one: part`Delete ${{ count }} item?`, other: part`Delete ${{ count }} items?` })}`;
    const confirmed = await confirmDestructive(
      [title, gt`You can restore deleted items from the server's Trash.`].join("\n"),
    );
    if (!confirmed) return;
    const trashed = await runWithTrashFallback((permanent) =>
      trashEntries({
        environmentId,
        input: { cwd, relativePaths: paths, ...(permanent ? { permanent } : {}) },
      }),
    );
    if (trashed) done(trashed.permanent ? gt`Deleted` : gt`Moved to the server's Trash`);
  };

  const discard = async (targets: readonly FileActionTarget[]) => {
    const paths = topLevelPaths(targets.map((target) => target.path));
    if (paths.length === 0) return;
    const count = paths.length;
    const title =
      count === 1
        ? gt`Discard changes in ${{ name: baseName(paths[0]!) }}?`
        : gt`${plural({ count }, { one: part`Discard changes in ${{ count }} file?`, other: part`Discard changes in ${{ count }} files?` })}`;
    const confirmed = await confirmDestructive(
      [
        title,
        gt`Tracked files go back to their last commit. Staged or untracked new files move to the server's Trash.`,
      ].join("\n"),
    );
    if (!confirmed) return;
    const discarded = await runWithTrashFallback((permanent) =>
      discardChanges({
        environmentId,
        input: { cwd, relativePaths: paths, ...(permanent ? { permanent } : {}) },
      }),
    );
    if (discarded) {
      if (discarded.restored + discarded.removed === 0) {
        toastManager.add({ type: "info", title: gt`No changes to discard` });
      } else {
        done(gt`Discarded changes`);
      }
    }
  };

  return {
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
