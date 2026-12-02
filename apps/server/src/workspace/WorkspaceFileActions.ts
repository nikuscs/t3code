// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  ProjectFileActionError,
  type ProjectCopyEntryInput,
  type ProjectCreateEntryInput,
  type ProjectDiscardChangesInput,
  type ProjectDiscardChangesResult,
  type ProjectEntryChangesEvent,
  type ProjectFileActionFailure,
  type ProjectFileActionResult,
  type ProjectMoveEntryInput,
  type ProjectTrashEntriesInput,
  type ProjectTrashEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";

export class WorkspaceFileActions extends Context.Service<
  WorkspaceFileActions,
  {
    readonly createEntry: (
      input: ProjectCreateEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, ProjectFileActionError>;
    /** Renames or moves a file, folder or link; never replaces an existing entry. */
    readonly moveEntry: (
      input: ProjectMoveEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, ProjectFileActionError>;
    readonly copyEntry: (
      input: ProjectCopyEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, ProjectFileActionError>;
    /** Fails with `trash_unavailable` before touching anything when the OS has no working Trash. */
    readonly trashEntries: (
      input: ProjectTrashEntriesInput,
    ) => Effect.Effect<ProjectTrashEntriesResult, ProjectFileActionError>;
    /** Restores tracked files to HEAD and moves untracked ones to the Trash. */
    readonly discardChanges: (
      input: ProjectDiscardChangesInput,
    ) => Effect.Effect<ProjectDiscardChangesResult, ProjectFileActionError>;
    readonly changes: (cwd: string) => Stream.Stream<ProjectEntryChangesEvent>;
  }
>()("t3/workspace/WorkspaceFileActions") {}

/** Thrown inside the filesystem promises below to pick a failure other than the errno's. */
class ActionAbort {
  readonly failure: ProjectFileActionFailure;
  constructor(failure: ProjectFileActionFailure) {
    this.failure = failure;
  }
}

const failureOf = (cause: unknown): ProjectFileActionFailure => {
  if (cause instanceof ActionAbort) return cause.failure;
  switch ((cause as NodeJS.ErrnoException | undefined)?.code) {
    case "ENOENT":
      return "not_found";
    case "EEXIST":
    case "ENOTEMPTY":
      return "target_exists";
    default:
      return "operation_failed";
  }
};

const lstatOrNull = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

const isSameEntry = async (left: string, right: string) => {
  const [a, b] = await Promise.all([lstatOrNull(left), lstatOrNull(right)]).catch(() => [
    null,
    null,
  ]);
  return a !== null && b !== null && a.dev === b.dev && a.ino === b.ino;
};

/** `name copy.ext`, `name copy 2.ext`, …; folders and dotfiles like `.env` keep no extension. */
const copyNameCandidate = (name: string, isDirectory: boolean, attempt: number) => {
  if (attempt === 0) return name;
  const dot = isDirectory ? -1 : name.lastIndexOf(".");
  const [stem, extension] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  return `${stem} copy${attempt === 1 ? "" : ` ${attempt}`}${extension}`;
};

const MAX_COPY_NAME_ATTEMPTS = 10_000;

interface GitStatusEntry {
  readonly index: string;
  readonly path: string;
}

const parsePorcelainStatus = (stdout: string): ReadonlyArray<GitStatusEntry> =>
  stdout
    .split("\0")
    .filter((record) => record.length > 3)
    .map((record) => ({ index: record[0] ?? " ", path: record.slice(3) }));

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
  const workspaceTrash = yield* WorkspaceTrash.WorkspaceTrash;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const mutationLock = yield* Semaphore.make(1);
  const changesPubSub = yield* PubSub.unbounded<{
    readonly cwd: string;
    readonly relativePaths: ReadonlyArray<string>;
  }>();

  const actionError = (
    cwd: string,
    relativePath: string | undefined,
    failure: ProjectFileActionFailure,
    cause?: unknown,
  ) =>
    new ProjectFileActionError({
      cwd,
      failure,
      ...(relativePath === undefined ? {} : { relativePath }),
      ...(cause === undefined ? {} : { cause }),
    });

  const io = <A>(cwd: string, relativePath: string | undefined, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        actionError(
          cwd,
          relativePath,
          failureOf(cause),
          cause instanceof ActionAbort ? undefined : cause,
        ),
    });

  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };

  const assertWorkspace = Effect.fn("WorkspaceFileActions.assertWorkspace")(function* (
    cwd: string,
  ) {
    yield* knownWorkspaces
      .assertContains(cwd)
      .pipe(Effect.mapError((cause) => actionError(cwd, undefined, "outside_root", cause)));
    return yield* io(cwd, undefined, () => NodeFSP.realpath(path.resolve(cwd)));
  });

  /**
   * Validates a workspace-relative path and resolves it under the real root. By default the leaf
   * stays as named, so a symlink entry is the link, never its target.
   */
  const resolveEntry = Effect.fn("WorkspaceFileActions.resolveEntry")(function* (
    cwd: string,
    relativePath: string,
    options: { readonly newName?: boolean; readonly followLeaf?: boolean } = {},
  ) {
    const segments = relativePath.split(separators);
    if (path.isAbsolute(relativePath) || segments.includes("..")) {
      return yield* actionError(cwd, relativePath, "outside_root");
    }
    if (
      relativePath.includes("\0") ||
      segments.some((segment) => segment === "" || segment === ".") ||
      (options.newName === true && (segments.at(-1) ?? "").includes("\\"))
    ) {
      return yield* actionError(cwd, relativePath, "invalid_path");
    }
    const resolved = yield* workspaceFileSystem
      .resolveWritablePath({ cwd, relativePath, entry: options.followLeaf !== true })
      .pipe(
        Effect.mapError((cause) =>
          actionError(
            cwd,
            relativePath,
            cause._tag === "WorkspaceFileSystemOperationError"
              ? failureOf(cause.cause)
              : "outside_root",
            cause,
          ),
        ),
      );
    return { relativePath: resolved.relativePath, absolutePath: resolved.realTargetPath };
  });

  const publish = Effect.fn("WorkspaceFileActions.publish")(function* (
    cwd: string,
    relativePaths: ReadonlyArray<string>,
  ) {
    yield* PubSub.publish(changesPubSub, { cwd: path.resolve(cwd), relativePaths });
    yield* workspaceEntries.refresh(cwd);
  });

  const createEntry: WorkspaceFileActions["Service"]["createEntry"] = Effect.fn(
    "WorkspaceFileActions.createEntry",
  )(function* (input) {
    yield* assertWorkspace(input.cwd);
    const target = yield* resolveEntry(input.cwd, input.relativePath, { newName: true });
    yield* io(input.cwd, target.relativePath, async () => {
      await NodeFSP.mkdir(path.dirname(target.absolutePath), { recursive: true });
      if (input.kind === "directory") {
        await NodeFSP.mkdir(target.absolutePath);
      } else {
        await (await NodeFSP.open(target.absolutePath, "wx")).close();
      }
    });
    yield* publish(input.cwd, [target.relativePath]);
    return { relativePath: target.relativePath };
  }, mutationLock.withPermits(1));

  // A conflict that is the source's own inode is a case-only rename on a case-insensitive volume,
  // unless the directory lists both names, which makes them a hard-link pair.
  const renameOntoSameEntry = async (source: string, target: string) => {
    if (path.dirname(source) !== path.dirname(target)) throw new ActionAbort("target_exists");
    const names = await NodeFSP.readdir(path.dirname(source));
    if (names.includes(path.basename(source)) && names.includes(path.basename(target))) {
      throw new ActionAbort("target_exists");
    }
    await NodeFSP.rename(source, target);
  };

  // Without hard links an empty O_EXCL file claims the target, so the rename only replaces it.
  const claimThenRename = async (source: string, target: string) => {
    let claim: NodeFSP.FileHandle;
    try {
      claim = await NodeFSP.open(target, "wx");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (await isSameEntry(source, target)) return renameOntoSameEntry(source, target);
      throw new ActionAbort("target_exists");
    }
    const claimStat = await claim.stat({ bigint: true });
    await claim.close();
    try {
      await NodeFSP.rename(source, target);
    } catch (error) {
      const current = await lstatOrNull(target).catch(() => null);
      if (current?.ino === claimStat.ino && current.size === 0n) {
        await NodeFSP.unlink(target).catch(() => undefined);
      }
      throw error;
    }
  };

  // rename(2) replaces an existing target; link(2) fails atomically instead, so a move never clobbers.
  const moveFile = async (source: string, target: string, isSymbolicLink: boolean) => {
    // link(2) follows a symlink source on macOS, which would duplicate the referent.
    if (isSymbolicLink) return claimThenRename(source, target);
    try {
      await NodeFSP.link(source, target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EEXIST") {
        if (await isSameEntry(source, target)) return renameOntoSameEntry(source, target);
        throw new ActionAbort("target_exists");
      }
      if (code === "ENOENT") throw error;
      return claimThenRename(source, target);
    }
    // A writer that replaced the source after the link keeps its newer file under the old name.
    if (!(await isSameEntry(source, target))) return;
    try {
      await NodeFSP.unlink(source);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      await NodeFSP.unlink(target).catch(() => undefined);
      throw error;
    }
  };

  const moveDirectory = async (source: string, target: string) => {
    if ((await lstatOrNull(target)) !== null) {
      if (await isSameEntry(source, target)) return renameOntoSameEntry(source, target);
      throw new ActionAbort("target_exists");
    }
    await NodeFSP.rename(source, target);
  };

  const moveEntry: WorkspaceFileActions["Service"]["moveEntry"] = Effect.fn(
    "WorkspaceFileActions.moveEntry",
  )(function* (input) {
    yield* assertWorkspace(input.cwd);
    const source = yield* resolveEntry(input.cwd, input.relativePath);
    const target = yield* resolveEntry(input.cwd, input.newRelativePath, { newName: true });
    if (source.relativePath === target.relativePath) return { relativePath: target.relativePath };
    yield* Effect.uninterruptible(
      io(input.cwd, source.relativePath, async () => {
        const sourceStat = await NodeFSP.lstat(source.absolutePath);
        if (sourceStat.isDirectory() && isInside(source.absolutePath, target.absolutePath)) {
          throw new ActionAbort("into_itself");
        }
        await NodeFSP.mkdir(path.dirname(target.absolutePath), { recursive: true });
        if (sourceStat.isDirectory()) {
          await moveDirectory(source.absolutePath, target.absolutePath);
        } else {
          await moveFile(source.absolutePath, target.absolutePath, sourceStat.isSymbolicLink());
        }
      }).pipe(
        Effect.mapError((error) =>
          error.failure === "target_exists"
            ? actionError(input.cwd, target.relativePath, "target_exists")
            : error,
        ),
      ),
    );
    yield* publish(input.cwd, [source.relativePath, target.relativePath]);
    return { relativePath: target.relativePath };
  }, mutationLock.withPermits(1));

  // Each claim is atomic (COPYFILE_EXCL, symlink, mkdir), so concurrent copies never overwrite.
  const claimCopy = async (source: string, kind: "file" | "link" | "directory", target: string) => {
    if (kind === "file") {
      return NodeFSP.copyFile(source, target, NodeFS.constants.COPYFILE_EXCL);
    }
    if (kind === "link") return NodeFSP.symlink(await NodeFSP.readlink(source), target);
    await NodeFSP.mkdir(target);
    try {
      for (const name of await NodeFSP.readdir(source)) {
        await NodeFSP.cp(path.join(source, name), path.join(target, name), {
          recursive: true,
          force: false,
          errorOnExist: true,
          verbatimSymlinks: true,
        });
      }
    } catch (error) {
      await NodeFSP.rm(target, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
  };

  const copyEntry: WorkspaceFileActions["Service"]["copyEntry"] = Effect.fn(
    "WorkspaceFileActions.copyEntry",
  )(function* (input) {
    const realRoot = yield* assertWorkspace(input.cwd);
    const source = yield* resolveEntry(input.cwd, input.relativePath);
    const destination =
      input.destinationDirectory === ""
        ? { relativePath: "", absolutePath: realRoot }
        : yield* resolveEntry(input.cwd, input.destinationDirectory, { followLeaf: true });
    const name = path.basename(source.absolutePath);
    const copiedName = yield* io(input.cwd, source.relativePath, async () => {
      const sourceStat = await NodeFSP.lstat(source.absolutePath);
      const destinationStat = await NodeFSP.stat(destination.absolutePath).catch(() => null);
      if (!destinationStat?.isDirectory()) throw new ActionAbort("not_found");
      const kind = sourceStat.isDirectory()
        ? "directory"
        : sourceStat.isSymbolicLink()
          ? "link"
          : "file";
      if (
        kind === "directory" &&
        (destination.absolutePath === source.absolutePath ||
          isInside(source.absolutePath, destination.absolutePath))
      ) {
        throw new ActionAbort("into_itself");
      }
      const attempts = input.onConflict === "rename" ? MAX_COPY_NAME_ATTEMPTS : 1;
      for (let attempt = 0; attempt < attempts; attempt++) {
        const candidate = copyNameCandidate(name, kind === "directory", attempt);
        try {
          await claimCopy(
            source.absolutePath,
            kind,
            path.join(destination.absolutePath, candidate),
          );
          return candidate;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
      throw new ActionAbort("target_exists");
    });
    const relativePath =
      destination.relativePath === "" ? copiedName : `${destination.relativePath}/${copiedName}`;
    yield* publish(input.cwd, [relativePath]);
    return { relativePath };
  }, mutationLock.withPermits(1));

  const trashError = (cwd: string) => ({
    WorkspaceTrashUnavailableError: (cause: WorkspaceTrash.WorkspaceTrashUnavailableError) =>
      Effect.fail(actionError(cwd, undefined, "trash_unavailable", cause)),
    WorkspaceTrashFailedError: (cause: WorkspaceTrash.WorkspaceTrashFailedError) =>
      Effect.fail(actionError(cwd, undefined, "operation_failed", cause)),
  });

  const removePermanently = (cwd: string, absolutePaths: ReadonlyArray<string>) =>
    io(cwd, undefined, () =>
      Promise.all(
        absolutePaths.map((absolutePath) =>
          NodeFSP.rm(absolutePath, { recursive: true, force: true }),
        ),
      ),
    );

  const trashEntries: WorkspaceFileActions["Service"]["trashEntries"] = Effect.fn(
    "WorkspaceFileActions.trashEntries",
  )(function* (input) {
    yield* assertWorkspace(input.cwd);
    const entries = yield* Effect.forEach(input.relativePaths, (relativePath) =>
      resolveEntry(input.cwd, relativePath),
    );
    const existing = yield* io(input.cwd, undefined, async () => {
      const stats = await Promise.all(entries.map((entry) => lstatOrNull(entry.absolutePath)));
      return entries.filter((_, index) => stats[index] !== null);
    });
    // An entry inside another selected folder leaves with it.
    const roots = existing.filter(
      (entry) => !existing.some((other) => isInside(other.absolutePath, entry.absolutePath)),
    );
    const absolutePaths = [...new Set(roots.map((entry) => entry.absolutePath))];
    const permanent = input.permanent === true;
    if (absolutePaths.length === 0) return { permanent };
    if (permanent) {
      yield* removePermanently(input.cwd, absolutePaths);
    } else {
      yield* workspaceTrash.trash(absolutePaths).pipe(Effect.catchTags(trashError(input.cwd)));
    }
    yield* publish(
      input.cwd,
      roots.map((entry) => entry.relativePath),
    );
    return { permanent };
  }, mutationLock.withPermits(1));

  const discardChanges: WorkspaceFileActions["Service"]["discardChanges"] = Effect.fn(
    "WorkspaceFileActions.discardChanges",
  )(function* (input) {
    const realRoot = yield* assertWorkspace(input.cwd);
    const entries = yield* Effect.forEach(input.relativePaths, (relativePath) =>
      resolveEntry(input.cwd, relativePath),
    );
    const runGit = (operation: string, args: ReadonlyArray<string>, stdin?: string) =>
      git
        .execute({
          operation: `WorkspaceFileActions.discardChanges.${operation}`,
          cwd: realRoot,
          args,
          ...(stdin === undefined ? {} : { stdin }),
        })
        .pipe(
          Effect.mapError((cause) => actionError(input.cwd, undefined, "operation_failed", cause)),
        );

    const repository = yield* git
      .execute({
        operation: "WorkspaceFileActions.discardChanges.prefix",
        cwd: realRoot,
        args: ["rev-parse", "--show-prefix"],
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((cause) => actionError(input.cwd, undefined, "operation_failed", cause)),
      );
    if (repository.exitCode !== 0) {
      return yield* actionError(input.cwd, undefined, "not_a_repository");
    }
    const prefix = repository.stdout.replace(/\r?\n$/, "");
    const pathspec = (topRelativePath: string) => `:(top,literal)${topRelativePath}`;
    const status = yield* runGit("status", [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--no-renames",
      "--",
      ...entries.map((entry) => pathspec(`${prefix}${entry.relativePath}`)),
    ]);
    const changes = parsePorcelainStatus(status.stdout);
    const indexed = changes.filter((change) => change.index !== "?");
    const untracked = changes.filter((change) => change.index === "?");
    const stagedNew = indexed.filter((change) => change.index === "A").length;
    const result = { restored: indexed.length - stagedNew, removed: stagedNew + untracked.length };
    if (input.dryRun === true || changes.length === 0) return result;

    if (indexed.length > 0) {
      const head = yield* git
        .execute({
          operation: "WorkspaceFileActions.discardChanges.head",
          cwd: realRoot,
          args: ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.mapError((cause) => actionError(input.cwd, undefined, "operation_failed", cause)),
        );
      const indexedSpecs = indexed.map((change) => pathspec(change.path)).join("\0");
      if (head.exitCode === 0) {
        // Restoring index and worktree from HEAD also drops staged additions from both.
        yield* runGit(
          "restore",
          [
            "restore",
            "--source=HEAD",
            "--staged",
            "--worktree",
            "--pathspec-from-file=-",
            "--pathspec-file-nul",
          ],
          indexedSpecs,
        );
      } else {
        yield* runGit(
          "unstage",
          ["rm", "--cached", "--force", "--quiet", "--pathspec-from-file=-", "--pathspec-file-nul"],
          indexedSpecs,
        );
        untracked.push(...indexed);
      }
    }

    const removable = yield* io(input.cwd, undefined, async () => {
      const paths = untracked.map((change) =>
        path.join(realRoot, ...change.path.slice(prefix.length).split("/")),
      );
      const stats = await Promise.all(paths.map(lstatOrNull));
      return paths.filter((_, index) => stats[index] !== null);
    });
    if (removable.length > 0) {
      yield* workspaceTrash.trash(removable).pipe(
        Effect.catchTags({
          WorkspaceTrashUnavailableError: () => removePermanently(input.cwd, removable),
          WorkspaceTrashFailedError: (cause) =>
            Effect.fail(actionError(input.cwd, undefined, "operation_failed", cause)),
        }),
      );
      // Folders the selection emptied go too, like `git clean -d`, but never above a selected path.
      yield* Effect.promise(async () => {
        for (const entry of entries) {
          const folders = new Set(
            removable
              .map((removed) => path.dirname(removed))
              .filter(
                (folder) => folder === entry.absolutePath || isInside(entry.absolutePath, folder),
              ),
          );
          for (const folder of [...folders].toSorted((a, b) => b.length - a.length)) {
            for (
              let current = folder;
              current === entry.absolutePath || isInside(entry.absolutePath, current);
              current = path.dirname(current)
            ) {
              if (
                !(await NodeFSP.rmdir(current).then(
                  () => true,
                  () => false,
                ))
              )
                break;
            }
          }
        }
      });
    }
    yield* publish(
      input.cwd,
      entries.map((entry) => entry.relativePath),
    );
    return result;
  }, mutationLock.withPermits(1));

  const changes: WorkspaceFileActions["Service"]["changes"] = (cwd) => {
    const key = path.resolve(cwd);
    return Stream.fromPubSub(changesPubSub).pipe(
      Stream.filter((event) => event.cwd === key),
      Stream.map((event) => ({ relativePaths: event.relativePaths })),
    );
  };

  return WorkspaceFileActions.of({
    createEntry,
    moveEntry,
    copyEntry,
    trashEntries,
    discardChanges,
    changes,
  });
});

export const layer = Layer.effect(WorkspaceFileActions, make);
