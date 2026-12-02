import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { ProjectFileActionError, type EnvironmentId } from "@t3tools/contracts";
import * as Atom from "effect/reactivity/Atom";
import * as Schema from "effect/Schema";
import { msg, part, plural, useGT } from "gt-react";
import { useContext } from "react";

import { toastManager } from "~/components/ui/toast";
import { stackedThreadToast } from "~/components/ui/toastHelpers";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { projectEnvironment } from "~/state/projects";
import { useAtomCommand } from "~/state/use-atom-command";

import { baseName, joinPath, parentPath, topLevelPaths } from "./fileActions.logic";

interface FileClipboard {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly paths: readonly string[];
  readonly mode: "copy" | "cut";
}

const fileClipboardAtom = Atom.make<FileClipboard | null>(null).pipe(Atom.keepAlive);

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
  /** Runs after any action changed the workspace. */
  readonly onChanged?: () => void;
  /** An entry now lives at a new path, after a rename, a move or its Undo. */
  readonly onMoved?: (fromPath: string, toPath: string) => void;
}) {
  const { environmentId, cwd, onChanged, onMoved } = input;
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const clipboard = useAtomValue(fileClipboardAtom);
  const canWrite =
    useAtomValue(projectEnvironment.createEntry.permissionAtom(environmentId)) &&
    environmentId !== null &&
    cwd !== null;
  const canPaste =
    environmentId !== null &&
    cwd !== null &&
    clipboard?.environmentId === environmentId &&
    clipboard.cwd === cwd;
  const options = { reportFailure: false } as const;
  const createEntry = useAtomCommand(projectEnvironment.createEntry, options);
  const moveEntry = useAtomCommand(projectEnvironment.moveEntry, options);
  const copyEntry = useAtomCommand(projectEnvironment.copyEntry, options);
  const trashEntries = useAtomCommand(projectEnvironment.trashEntries, options);
  const discardChanges = useAtomCommand(projectEnvironment.discardChanges, options);

  if (environmentId === null || cwd === null) {
    const none = async () => {};
    return {
      canWrite,
      canPaste,
      create: async () => null,
      rename: async () => false,
      duplicate: none,
      copyToClipboard: () => {},
      paste: none,
      trash: none,
      discard: none,
    };
  }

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

  const confirmAndRun = async <A, E>(
    rawPaths: readonly string[],
    prompt: (paths: readonly string[]) => readonly [title: string, body: string],
    command: (arg: {
      readonly environmentId: EnvironmentId;
      readonly input: {
        readonly cwd: string;
        readonly relativePaths: ReadonlyArray<string>;
        readonly permanent?: boolean;
      };
    }) => Promise<AtomCommandResult<A, E>>,
  ) => {
    const paths = topLevelPaths(rawPaths);
    if (paths.length === 0 || !(await confirmDestructive(prompt(paths).join("\n")))) return null;
    const call = (permanent?: true) =>
      command({
        environmentId,
        input: { cwd, relativePaths: paths, ...(permanent ? { permanent } : {}) },
      });
    let result = await call();
    if (result._tag === "Failure" && isTrashUnavailable(squashAtomCommandFailure(result))) {
      const permanently = await confirmDestructive(
        [
          gt`Delete permanently?`,
          gt`The server has no Trash, so these items will be deleted permanently. This can't be undone.`,
        ].join("\n"),
      );
      if (!permanently) return null;
      result = await call(true);
    }
    return settle(result);
  };

  const done = (title: string) => {
    onChanged?.();
    toastManager.add({ type: "success", title });
  };

  const move = async (from: string, to: string) => {
    const landed =
      settle(
        await moveEntry({
          environmentId,
          input: { cwd, relativePath: from, newRelativePath: to },
        }),
      )?.relativePath ?? null;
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

  /** Copies each path into `directory`, or next to itself, under a free `name copy` name. */
  const copyInto = async (paths: readonly string[], directory?: string) => {
    let last: string | undefined;
    for (const path of paths) {
      last =
        settle(
          await copyEntry({
            environmentId,
            input: {
              cwd,
              relativePath: path,
              destinationDirectory: directory ?? parentPath(path),
              onConflict: "rename",
            },
          }),
        )?.relativePath ?? last;
    }
    if (last !== undefined) done(gt`Copied to ${{ name: last }}`);
  };

  const duplicate = (paths: readonly string[]) => copyInto(topLevelPaths(paths));

  const copyToClipboard = (paths: readonly string[], mode: "copy" | "cut") =>
    registry.set(fileClipboardAtom, { environmentId, cwd, paths: topLevelPaths(paths), mode });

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
      (paths) => {
        const count = paths.length;
        return [
          count === 1
            ? gt`Delete ${{ name: baseName(paths[0]!) }}?`
            : gt`${plural({ count }, { one: part`Delete ${{ count }} item?`, other: part`Delete ${{ count }} items?` })}`,
          gt`You can restore deleted items from the server's Trash.`,
        ];
      },
      trashEntries,
    );
    if (trashed) done(trashed.permanent ? gt`Deleted` : gt`Moved to the server's Trash`);
  };

  const discard = async (rawPaths: readonly string[]) => {
    const discarded = await confirmAndRun(
      rawPaths,
      (paths) => {
        const count = paths.length;
        return [
          count === 1
            ? gt`Discard changes in ${{ name: baseName(paths[0]!) }}?`
            : gt`${plural({ count }, { one: part`Discard changes in ${{ count }} file?`, other: part`Discard changes in ${{ count }} files?` })}`,
          gt`Tracked files go back to their last commit. Staged or untracked new files move to the server's Trash.`,
        ];
      },
      discardChanges,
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
    canPaste,
    create,
    rename,
    duplicate,
    copyToClipboard,
    paste,
    trash,
    discard,
  };
}
