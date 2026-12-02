import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import type {
  ContextMenuItem,
  ContextMenuSource,
  EnvironmentId,
  ScopedThreadRef,
} from "@t3tools/contracts";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { useGT } from "gt-react";

import { joinDiffFilePath } from "~/diffFileActions";
import {
  type FileContextMenuAction,
  type FileContextMenuTarget,
  useFileContextMenu,
} from "~/fileContextMenu";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { toastManager } from "~/components/ui/toast";

import { entriesWithChanges } from "../files/fileActions.logic";
import { useFileActions } from "../files/useFileActions";

export interface DiffEntry {
  /** As the diff names it: repository-relative, or absolute for some tool-call diffs. */
  readonly path: string;
  readonly kind: "file" | "directory";
}

/**
 * The Changes list's row menu: open or reveal the file, copy its path, and discard its working
 * tree changes. Discard works on paths inside the thread's folder, where the server can write.
 */
export function useDiffEntryContextMenu(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly cwd: string | undefined;
  /** Workspace-relative files with uncommitted changes. */
  readonly changedFiles: ReadonlySet<string>;
  /** Maps a diff path into the thread's folder, or null when it lies elsewhere. */
  readonly workspacePath: (entry: DiffEntry) => string | null;
  /** The editor and file-manager target for a diff path. */
  readonly fileTarget: (entry: DiffEntry) => FileContextMenuTarget;
  readonly openFile: (diffPath: string) => void;
}) {
  const gt = useGT();
  const fileContextMenu = useFileContextMenu(input.environmentId);
  const fileActions = useFileActions({
    environmentId: input.environmentId,
    cwd: input.cwd ?? null,
  });

  const show = (
    entry: DiffEntry,
    position: { readonly x: number; readonly y: number },
    source?: ContextMenuSource,
  ) => {
    const api = readLocalApi();
    if (!api) return;
    const workspacePath = input.workspacePath(entry);
    const fileTarget = input.fileTarget({ ...entry });
    const fileMenuItems = fileContextMenu.buildItems({
      ...fileTarget,
      isDirectory: entry.kind === "directory",
    });
    const hasChanges =
      workspacePath !== null && entriesWithChanges([workspacePath], input.changedFiles).length > 0;
    const absolutePath =
      workspacePath !== null && input.cwd ? joinDiffFilePath(input.cwd, workspacePath) : null;
    const items: ContextMenuItem[] = [
      ...(entry.kind === "file"
        ? [{ id: "open-file", label: gt({ context: "verb, opens a file in T3" })`Open file` }]
        : []),
      {
        id: "reveal-in-files",
        label: gt`Reveal in Files`,
        disabled: workspacePath === null || input.threadRef === null,
      },
      ...fileMenuItems.map((item, index) =>
        index === 0 ? { ...item, separatorBefore: true } : item,
      ),
      {
        id: "copy-path",
        label: gt`Copy path`,
        disabled: absolutePath === null,
        separatorBefore: true,
      },
      {
        id: "copy-relative-path",
        label: gt`Copy relative path`,
        disabled: workspacePath === null,
      },
      {
        id: "discard",
        label: gt`Discard changes`,
        destructive: true,
        disabled: !fileActions.canWrite || !hasChanges,
        separatorBefore: true,
      },
    ];
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(items, position, source);
      if (clicked === null) return;
      if (fileMenuItems.some((item) => item.id === clicked) || clicked.startsWith("editor:")) {
        await fileContextMenu.activate(clicked as FileContextMenuAction, {
          ...fileTarget,
          isDirectory: entry.kind === "directory",
        });
        return;
      }
      switch (clicked) {
        case "open-file":
          input.openFile(entry.path);
          return;
        case "reveal-in-files":
          if (workspacePath !== null && input.threadRef !== null)
            useRightPanelStore.getState().openFile(input.threadRef, workspacePath);
          return;
        case "copy-path":
        case "copy-relative-path": {
          const text = clicked === "copy-path" ? absolutePath : workspacePath;
          if (text === null) return;
          try {
            await writeTextToClipboard(text);
          } catch (error) {
            toastManager.add({
              type: "error",
              title: gt`Failed to copy path`,
              description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
            });
          }
          return;
        }
        case "discard":
          if (workspacePath !== null)
            await fileActions.discard([{ path: workspacePath, kind: entry.kind }]);
          return;
      }
    }).then((result) => {
      if (AsyncResult.isFailure(result)) throw Cause.squash(result.cause);
    });
  };

  return { dialog: fileActions.dialog, show };
}
