import type {
  ContextMenuSource,
  EnvironmentId,
  ScopedThreadRef,
  VcsStatusResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { joinDiffFilePath, resolveDiffPathForWorkspace } from "~/diffFileActions";
import { useRightPanelStore } from "~/rightPanelStore";

import {
  changedFilesForWorkspace,
  hasChangedEntries,
  useFileActions,
  withSeparatorBefore,
} from "../files/useFileActions";

export function useDiffEntryContextMenu(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadRef: ScopedThreadRef | null;
  readonly cwd: string | undefined;
  readonly repositoryRoot: string | undefined;
  readonly gitStatus: Pick<VcsStatusResult, "isRepo" | "workingTree"> | null | undefined;
  readonly repositoryFileTarget: (filePath: string) => {
    readonly path: string;
    readonly threadPath: string | null;
    readonly cwd: string | undefined;
  } | null;
  readonly openFile: (diffPath: string) => void;
}) {
  const gt = useGT();
  const changedFiles = changedFilesForWorkspace(input.gitStatus, input.cwd);
  const fileActions = useFileActions({
    environmentId: input.environmentId,
    cwd: input.cwd ?? null,
  });

  const show = (
    entry: { readonly path: string; readonly kind: "file" | "directory" },
    position: { readonly x: number; readonly y: number },
    source?: ContextMenuSource,
  ) => {
    const repoFile = input.repositoryFileTarget(entry.path);
    const hasRepoCwd = repoFile?.cwd !== undefined;
    const repositoryRoot = hasRepoCwd || repoFile ? undefined : input.repositoryRoot;
    const fileTarget = {
      environmentId: input.environmentId,
      isDirectory: entry.kind === "directory",
      filePath: hasRepoCwd ? repoFile.path : entry.path,
      workspaceRoot: hasRepoCwd ? repoFile.cwd : input.cwd,
      repositoryRoot,
    };
    const workspacePath = hasRepoCwd
      ? repoFile.threadPath
      : resolveDiffPathForWorkspace(fileTarget);
    const absolutePath =
      workspacePath !== null && input.cwd ? joinDiffFilePath(input.cwd, workspacePath) : null;
    const canDiscard =
      fileActions.canWrite &&
      workspacePath !== null &&
      hasChangedEntries([workspacePath], changedFiles);

    void fileActions.showContextMenu({
      fileTarget,
      position,
      ...(source && { source }),
      absolutePaths: absolutePath ? [absolutePath] : [],
      relativePaths: workspacePath ? [workspacePath] : [],
      buildItems: (fileMenuItems) => [
        ...(entry.kind === "file"
          ? [{ id: "open-file", label: gt({ context: "verb, opens a file in T3" })`Open file` }]
          : []),
        {
          id: "reveal-in-files",
          label: gt`Reveal in Files`,
          disabled: workspacePath === null || input.threadRef === null,
        },
        ...withSeparatorBefore(fileMenuItems),
        ...fileActions.copyPathItems(absolutePath === null, workspacePath === null),
        fileActions.discardItem(!canDiscard),
      ],
      onAction: (clicked) => {
        if (clicked === "open-file") input.openFile(entry.path);
        else if (
          clicked === "reveal-in-files" &&
          workspacePath !== null &&
          input.threadRef !== null
        )
          useRightPanelStore.getState().openFile(input.threadRef, workspacePath);
      },
    });
  };

  return { show };
}
