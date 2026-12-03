// @effect-diagnostics nodeBuiltinImport:off - needs O_NONBLOCK/O_NOFOLLOW flags, JS realpath fallback, and fs.cp/open(wx).
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import type {
  FilesystemEntryMetadata,
  FilesystemGetMetadataInput,
  FilesystemGetMetadataResult,
  GitCommandError,
  ProjectCopyEntryInput,
  ProjectCreateEntryInput,
  ProjectDiscardChangesInput,
  ProjectDiscardChangesResult,
  ProjectFileActionResult,
  ProjectMoveEntryInput,
  ProjectReadFileInput,
  ProjectReadFileResult,
  ProjectTrashEntriesInput,
  ProjectTrashEntriesResult,
  ProjectWriteFileInput,
  ProjectWriteFileResult,
} from "@t3tools/contracts";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isNetworkPath } from "@t3tools/shared/path";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Schema from "effect/Schema";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";
import { fileHeaderMimeType } from "./fileHeaderMimeType.ts";
import { toHostDrivePath } from "./hostDrivePath.ts";

const PROJECT_READ_FILE_MAX_BYTES = 1024 * 1024;

// NTFS reaches .git through trailing dots/spaces, stream suffixes and GIT~1; compare uppercased names.
const isGitMetadataName = (segment: string) => {
  const name = (segment.split(":")[0] ?? "").replace(/[. ]+$/, "").toUpperCase();
  return name === ".GIT" || name === "GIT~1";
};

// Windows' native realpath fails with UNKNOWN on some FUSE drives (rclone over WinFsp)
// whose files open fine; Node's JS realpath walks the path with lstat and resolves them.
const realpathWithFallback = (target: string) =>
  NodeFSP.realpath(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") throw error;
    return new Promise<string>((resolve, reject) =>
      NodeFS.realpath(target, (cause, resolved) => (cause ? reject(cause) : resolve(resolved))),
    );
  });

export class WorkspaceFileSystemOperationError extends Schema.TaggedError<WorkspaceFileSystemOperationError>()(
  "WorkspaceFileSystemOperationError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
    operationPath: Schema.String,
    operation: Schema.Literals([
      "realpath-workspace-root",
      "realpath-target",
      "open",
      "stat",
      "read",
      "close",
      "make-directory",
      "write-file",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Workspace file operation '${this.operation}' failed at '${this.operationPath}' for resolved path '${this.resolvedPath}' (requested as '${this.relativePath}' in '${this.workspaceRoot}').`;
  }
}

export class WorkspaceFilePathEscapeError extends Schema.TaggedError<WorkspaceFilePathEscapeError>()(
  "WorkspaceFilePathEscapeError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedWorkspaceRoot: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' resolves outside workspace root '${this.workspaceRoot}': ${this.resolvedPath}`;
  }
}

export class WorkspacePathNotFileError extends Schema.TaggedError<WorkspacePathNotFileError>()(
  "WorkspacePathNotFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace path '${this.relativePath}' in '${this.workspaceRoot}' is not a file: ${this.resolvedPath}`;
  }
}

export class WorkspaceBinaryFileError extends Schema.TaggedError<WorkspaceBinaryFileError>()(
  "WorkspaceBinaryFileError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.String,
    resolvedPath: Schema.String,
  },
) {
  override get message(): string {
    return `Workspace file '${this.relativePath}' in '${this.workspaceRoot}' is binary and cannot be previewed as text.`;
  }
}

export class WorkspaceEntryError extends Schema.TaggedError<WorkspaceEntryError>()(
  "WorkspaceEntryError",
  {
    workspaceRoot: Schema.String,
    relativePath: Schema.optional(Schema.String),
    reason: Schema.Literals([
      "target_exists",
      "not_found",
      "invalid_path",
      "into_itself",
      "operation_failed",
    ]),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Workspace entry '${this.relativePath ?? this.workspaceRoot}' failed (${this.reason}).`;
  }
}

export const WorkspaceFileSystemError = Schema.Union([
  WorkspaceFileSystemOperationError,
  WorkspaceFilePathEscapeError,
  WorkspacePathNotFileError,
  WorkspaceBinaryFileError,
]);
export type WorkspaceFileSystemError = typeof WorkspaceFileSystemError.Type;

export type WorkspaceFileActionError =
  | WorkspaceEntryError
  | WorkspaceFileSystemOperationError
  | WorkspaceFilePathEscapeError
  | WorkspacePaths.WorkspacePathOutsideRootError
  | KnownWorkspaces.UnknownWorkspaceError
  | WorkspaceTrash.WorkspaceTrashError
  | GitVcsDriver.GitNotARepositoryError
  | GitCommandError;

export class WorkspaceFileSystem extends Context.Service<
  WorkspaceFileSystem,
  {
    readonly getMetadata: (
      input: FilesystemGetMetadataInput,
    ) => Effect.Effect<FilesystemGetMetadataResult>;

    readonly readFile: (
      input: ProjectReadFileInput,
    ) => Effect.Effect<
      ProjectReadFileResult,
      WorkspaceFileSystemError | WorkspacePaths.WorkspacePathOutsideRootError
    >;
    /** Writes inside a known workspace only. */
    readonly writeFile: (
      input: ProjectWriteFileInput,
    ) => Effect.Effect<
      ProjectWriteFileResult,
      | WorkspaceFileSystemError
      | WorkspacePaths.WorkspacePathOutsideRootError
      | KnownWorkspaces.UnknownWorkspaceError
    >;
    readonly createEntry: (
      input: ProjectCreateEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, WorkspaceFileActionError>;
    readonly moveEntry: (
      input: ProjectMoveEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, WorkspaceFileActionError>;
    readonly copyEntry: (
      input: ProjectCopyEntryInput,
    ) => Effect.Effect<ProjectFileActionResult, WorkspaceFileActionError>;
    readonly trashEntries: (
      input: ProjectTrashEntriesInput,
    ) => Effect.Effect<ProjectTrashEntriesResult, WorkspaceFileActionError>;
    readonly discardChanges: (
      input: ProjectDiscardChangesInput,
    ) => Effect.Effect<ProjectDiscardChangesResult, WorkspaceFileActionError>;
  }
>()("t3/workspace/WorkspaceFileSystem") {}

const lstatOrNull = (target: string) =>
  NodeFSP.lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

const UTF8_BOM = "\uFEFF";

async function startsWithUtf8Bom(filePath: string): Promise<boolean> {
  const handle = await NodeFSP.open(
    filePath,
    // O_NONBLOCK keeps a FIFO with no writer from hanging the save.
    NodeFS.constants.O_RDONLY |
      (NodeFS.constants.O_NOFOLLOW ?? 0) |
      (NodeFS.constants.O_NONBLOCK ?? 0),
  ).catch(() => null);
  if (!handle) return false;
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(3), 0, 3, 0);
    return bytesRead === 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf;
  } catch {
    return false;
  } finally {
    await handle.close();
  }
}

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const workspaceTrash = yield* WorkspaceTrash.WorkspaceTrash;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

  const toHostPath = (requestedPath: string) =>
    toHostDrivePath(requestedPath).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );

  const metadataForPath = Effect.fnUntraced(function* (requestedPath: string) {
    const expandedPath = expandHomePath(
      yield* toHostPath(requestedPath),
      yield* HostProcess.HomeDirectory,
    );
    // Chips ask as soon as an agent's message renders, and touching a network
    // path makes Windows sign in to its host with the user's NTLM credentials.
    if (!path.isAbsolute(expandedPath) || isNetworkPath(expandedPath)) return null;
    const stat = yield* fileSystem.stat(expandedPath).pipe(Effect.option);
    // Server state files answer like missing paths, as readFile refuses them.
    if (stat._tag === "None" || (yield* isServerInternalPath(expandedPath))) return null;
    if (stat.value.type === "Directory") return { kind: "directory" } as const;
    if (stat.value.type !== "File") return { kind: "other" } as const;
    let mimeType: string | undefined;
    if (path.extname(expandedPath) === "" && stat.value.size > 0) {
      mimeType = yield* Effect.tryPromise({
        try: async () => {
          const handle = await NodeFSP.open(
            expandedPath,
            NodeFS.constants.O_RDONLY | NodeFS.constants.O_NONBLOCK,
          );
          try {
            if (!(await handle.stat()).isFile()) return undefined;
            const buffer = Buffer.alloc(512);
            const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
            return fileHeaderMimeType(buffer.subarray(0, bytesRead));
          } finally {
            await handle.close();
          }
        },
        catch: () => undefined,
      }).pipe(Effect.orElseSucceed(() => undefined));
    }
    return {
      kind: "file",
      byteLength: Number(stat.value.size),
      ...(mimeType === undefined ? {} : { mimeType }),
    } satisfies FilesystemEntryMetadata;
  });

  const getMetadata: WorkspaceFileSystem["Service"]["getMetadata"] = Effect.fn(
    "WorkspaceFileSystem.getMetadata",
  )(function* (input) {
    const paths = [...new Set(input.paths)];
    const entries = yield* Effect.forEach(paths, metadataForPath, { concurrency: 8 });
    const byPath = new Map(paths.map((value, index) => [value, entries[index] ?? null]));
    return { entries: input.paths.map((value) => byPath.get(value) ?? null) };
  });

  /** Both paths must already be real paths. */
  const isInsideRealRoot = (realWorkspaceRoot: string, realPath: string) => {
    const relative = path.relative(realWorkspaceRoot, realPath);
    return !(
      relative.startsWith(`..${path.sep}`) ||
      relative === ".." ||
      path.isAbsolute(relative)
    );
  };

  // Reject Git folders, including renamed bare repos whose config/hooks can execute; paths must be normalized.
  // Stop at linked worktrees' .git files since worktrees can sit inside bare repos.
  const isInGitFolder = async (absolutePath: string) => {
    if (absolutePath.split(path.sep).some(isGitMetadataName)) return true;
    for (let folder = path.dirname(absolutePath); ; folder = path.dirname(folder)) {
      const [head, commondir, objects, refs, dotGit] = await Promise.all(
        ["HEAD", "commondir", "objects", "refs", ".git"].map((name) =>
          NodeFSP.lstat(path.join(folder, name)).catch((error: NodeJS.ErrnoException) => {
            // Any other failure leaves the folder unknown, so the write is refused.
            if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
            throw error;
          }),
        ),
      );
      // Git recognizes HEAD with commondir or objects/refs as a repository.
      if (head && (commondir || (objects && refs))) return true;
      if (dotGit?.isFile() || path.dirname(folder) === folder) return false;
    }
  };

  /**
   * `filesystem:read` covers the whole OS account, so a workspace-relative path
   * may follow a link out of the root, and an absolute or `~/` path reads a host
   * file in place. A network path must stay inside the root, since Windows signs
   * in to its host with the user's NTLM credentials.
   */
  const resolveReadTarget = Effect.fn("WorkspaceFileSystem.resolveReadTarget")(function* (
    input: ProjectReadFileInput,
  ) {
    const requestedPath = input.relativePath;
    const hostPath =
      requestedPath.startsWith("~/") || requestedPath.startsWith("~\\")
        ? expandHomePath(requestedPath, yield* HostProcess.HomeDirectory)
        : yield* toHostPath(requestedPath);
    if (
      isNetworkPath(hostPath) &&
      !KnownWorkspaces.isWithinRoot(path, path.resolve(hostPath), path.resolve(input.cwd))
    ) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }
    if (path.isAbsolute(hostPath)) {
      // Native realpath hands Windows a `\\?\` path as written, `..` included,
      // so a network path must be the resolved one the check above approved.
      // Others keep POSIX `link/..` semantics, which resolving first would change.
      const absolutePath = isNetworkPath(hostPath) ? path.resolve(hostPath) : hostPath;
      const realTargetPath = yield* Effect.tryPromise({
        try: () => realpathWithFallback(absolutePath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: absolutePath,
            operationPath: absolutePath,
            operation: "realpath-target",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      );
      return { relativePath: requestedPath, realTargetPath, outsideRoot: false };
    }

    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });

    const realWorkspaceRoot = yield* Effect.tryPromise({
      try: () => realpathWithFallback(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    }).pipe(
      // Storage cleanup removes idle worktrees but keeps their path, so nothing below them exists.
      Effect.catchIf(
        (error) =>
          input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
        () => Effect.succeed(null),
      ),
    );
    if (realWorkspaceRoot === null) {
      return { relativePath: target.relativePath, realTargetPath: null, outsideRoot: false };
    }
    const resolved = yield* Effect.tryPromise({
      try: async () => {
        let candidate = target.absolutePath;
        for (;;) {
          try {
            return {
              realTargetPath: path.join(
                await realpathWithFallback(candidate),
                path.relative(candidate, target.absolutePath),
              ),
              exists: candidate === target.absolutePath,
            };
          } catch (error) {
            if (!input.allowMissing || (error as NodeJS.ErrnoException).code !== "ENOENT") {
              throw error;
            }
            // Like writes, missing reads must check the nearest existing ancestor.
            // An existing entry that cannot resolve is a dangling link, not absence.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              (cause: NodeJS.ErrnoException) => {
                if (cause.code !== "ENOENT") throw cause;
                return false;
              },
            );
            if (exists || path.dirname(candidate) === candidate) throw error;
            candidate = path.dirname(candidate);
          }
        }
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // A link out of the workspace reads like an absolute path would; writes still refuse it.
    const outsideRoot = !isInsideRealRoot(realWorkspaceRoot, resolved.realTargetPath);
    if (outsideRoot && isNetworkPath(resolved.realTargetPath)) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: resolved.realTargetPath,
      });
    }
    return {
      relativePath: target.relativePath,
      realTargetPath: resolved.exists ? resolved.realTargetPath : null,
      outsideRoot,
    };
  });

  const readFile: WorkspaceFileSystem["Service"]["readFile"] = Effect.fn(
    "WorkspaceFileSystem.readFile",
  )(function* (input) {
    const target = yield* resolveReadTarget(input);
    const absentResult = {
      relativePath: target.relativePath,
      contents: "",
      byteLength: 0,
      truncated: false,
      exists: false,
    };
    const realTargetPath = target.realTargetPath;
    if (realTargetPath === null) return absentResult;
    if (yield* isServerInternalPath(realTargetPath)) {
      return yield* new WorkspacePaths.WorkspacePathOutsideRootError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
      });
    }

    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        // Non-blocking opens prevent FIFO hangs before stat rejects them; Windows lacks the flag.
        try: () =>
          NodeFSP.open(
            realTargetPath,
            NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
          ),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: realTargetPath,
            operation: "open",
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) =>
            input.allowMissing === true && (error.cause as NodeJS.ErrnoException).code === "ENOENT",
          () => Effect.succeed(null),
        ),
      ),
      (handle) =>
        Effect.gen(function* () {
          if (handle === null) return absentResult;
          const stat = yield* Effect.tryPromise({
            try: () => handle.stat(),
            catch: (cause) =>
              new WorkspaceFileSystemOperationError({
                workspaceRoot: input.cwd,
                relativePath: input.relativePath,
                resolvedPath: realTargetPath,
                operationPath: realTargetPath,
                operation: "stat",
                cause,
              }),
          });
          if (!stat.isFile()) {
            return yield* new WorkspacePathNotFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          }

          const bytesToRead = Math.min(stat.size, PROJECT_READ_FILE_MAX_BYTES);
          const buffer = Buffer.alloc(bytesToRead);
          let offset = 0;
          while (offset < bytesToRead) {
            const { bytesRead } = yield* Effect.tryPromise({
              try: () => handle.read(buffer, offset, bytesToRead - offset, offset),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "read",
                  cause,
                }),
            });
            if (bytesRead <= 0) break;
            offset += bytesRead;
          }
          const fileBytes = buffer.subarray(0, offset);
          const truncated = stat.size > PROJECT_READ_FILE_MAX_BYTES;
          const binaryFileError = () =>
            new WorkspaceBinaryFileError({
              workspaceRoot: input.cwd,
              relativePath: input.relativePath,
              resolvedPath: realTargetPath,
            });
          if (fileBytes.includes(0)) return yield* binaryFileError();
          // Fatal decoding rejects invalid UTF-8, since U+FFFD contents would corrupt the file on save.
          // Streaming decode drops a character the byte limit split, instead of rejecting it.
          const contents = yield* Effect.try({
            try: () =>
              new TextDecoder("utf-8", { fatal: true }).decode(fileBytes, { stream: truncated }),
            catch: binaryFileError,
          });
          return {
            relativePath: target.relativePath,
            contents,
            byteLength: stat.size,
            truncated,
            ...(target.outsideRoot ? { readOnly: true } : {}),
          };
        }),
      (handle) =>
        handle === null
          ? Effect.void
          : Effect.tryPromise({
              try: () => handle.close(),
              catch: (cause) =>
                new WorkspaceFileSystemOperationError({
                  workspaceRoot: input.cwd,
                  relativePath: input.relativePath,
                  resolvedPath: realTargetPath,
                  operationPath: realTargetPath,
                  operation: "close",
                  cause,
                }),
            }),
    );
  });

  // Resolve existing ancestors and reject dangling links so creation cannot follow symlinks outside root.
  const resolveWriteTarget = Effect.fn("WorkspaceFileSystem.resolveWriteTarget")(function* (
    input: { readonly cwd: string; readonly relativePath: string },
    entry = false,
  ) {
    const target = yield* workspacePaths.resolveRelativePathWithinRoot({
      workspaceRoot: input.cwd,
      relativePath: input.relativePath,
    });
    const realWorkspaceRoot = yield* Effect.tryPromise({
      // Resolve `..` in cwd the way the relative path was resolved, before following links.
      try: () => NodeFSP.realpath(path.resolve(input.cwd)),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: input.cwd,
          operation: "realpath-workspace-root",
          cause,
        }),
    });

    // Split the host path, not the display relativePath: on POSIX `\` is a file name character.
    const segments = path.relative(input.cwd, target.absolutePath).split(path.sep);
    const realTargetPath = yield* Effect.tryPromise({
      try: async () => {
        for (let depth = entry ? segments.length - 1 : segments.length; depth > 0; depth--) {
          const candidate = path.join(realWorkspaceRoot, ...segments.slice(0, depth));
          try {
            return path.join(await NodeFSP.realpath(candidate), ...segments.slice(depth));
          } catch (error) {
            // Only a missing entry is skipped; one that exists but cannot resolve is a dangling link.
            const exists = await NodeFSP.lstat(candidate).then(
              () => true,
              () => false,
            );
            if ((error as NodeJS.ErrnoException).code !== "ENOENT" || exists) throw error;
          }
        }
        return path.join(realWorkspaceRoot, ...segments);
      },
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: target.absolutePath,
          operationPath: target.absolutePath,
          operation: "realpath-target",
          cause,
        }),
    });
    // The path as named is checked too: a `.git/config` symlink resolves away the `.git`.
    const namedTargetPath = path.join(realWorkspaceRoot, ...segments);
    const inGitFolder = Effect.fn("WorkspaceFileSystem.inGitFolder")((checkedPath: string) =>
      Effect.tryPromise({
        try: () => isInGitFolder(checkedPath),
        catch: (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: checkedPath,
            operation: "stat",
            cause,
          }),
      }),
    );
    if (
      !isInsideRealRoot(realWorkspaceRoot, realTargetPath) ||
      (yield* inGitFolder(realTargetPath)) ||
      (yield* inGitFolder(namedTargetPath))
    ) {
      return yield* new WorkspaceFilePathEscapeError({
        workspaceRoot: input.cwd,
        relativePath: input.relativePath,
        resolvedWorkspaceRoot: realWorkspaceRoot,
        resolvedPath: realTargetPath,
      });
    }
    return { relativePath: target.relativePath, realTargetPath, realWorkspaceRoot };
  });

  const writeFile: WorkspaceFileSystem["Service"]["writeFile"] = Effect.fn(
    "WorkspaceFileSystem.writeFile",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveWriteTarget(input);
    const realTargetPath = target.realTargetPath;
    const replacesFile = yield* fileSystem
      .exists(realTargetPath)
      .pipe(Effect.orElseSucceed(() => false));
    // readFile decodes the BOM away, so an editor save would otherwise drop it from the file.
    const keepsBom =
      replacesFile &&
      !input.contents.startsWith(UTF8_BOM) &&
      (yield* Effect.promise(() => startsWithUtf8Bom(realTargetPath)));
    const contents = keepsBom ? UTF8_BOM + input.contents : input.contents;

    yield* fileSystem.makeDirectory(path.dirname(realTargetPath), { recursive: true }).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceFileSystemOperationError({
            workspaceRoot: input.cwd,
            relativePath: input.relativePath,
            resolvedPath: realTargetPath,
            operationPath: path.dirname(realTargetPath),
            operation: "make-directory",
            cause,
          }),
      ),
    );
    yield* Effect.tryPromise({
      // A symlink swapped in after the check is not followed. Windows lacks O_NOFOLLOW.
      try: () =>
        NodeFSP.writeFile(realTargetPath, contents, {
          flag:
            NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_TRUNC |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        }),
      catch: (cause) =>
        new WorkspaceFileSystemOperationError({
          workspaceRoot: input.cwd,
          relativePath: input.relativePath,
          resolvedPath: realTargetPath,
          operationPath: realTargetPath,
          operation: "write-file",
          cause,
        }),
    });
    // Editor autosave overwrites existing files, which leaves the indexed paths unchanged, and
    // fff's watcher applies the new contents on its own. A forced rescan re-walks the whole
    // workspace, and the save would wait for it.
    if (!replacesFile) {
      yield* workspaceEntries.refresh(input.cwd);
    }
    return { relativePath: target.relativePath };
  });

  const separators = platform === "win32" ? /[\\/]/ : /\//;
  const isStrictlyInside = (parent: string, child: string) =>
    child !== parent && KnownWorkspaces.isWithinRoot(path, child, parent);

  const entryError = (
    workspaceRoot: string,
    reason: WorkspaceEntryError["reason"],
    relativePath?: string,
    cause?: unknown,
  ) =>
    new WorkspaceEntryError({
      workspaceRoot,
      reason,
      ...(relativePath === undefined ? {} : { relativePath }),
      ...(cause === undefined ? {} : { cause }),
    });

  const entryIo = <A>(cwd: string, relativePath: string | undefined, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) => {
        const code = (cause as NodeJS.ErrnoException | undefined)?.code;
        const reason =
          code === "ENOENT"
            ? "not_found"
            : code === "EEXIST" || code === "ENOTEMPTY" || code === "ERR_FS_CP_EEXIST"
              ? "target_exists"
              : "operation_failed";
        return entryError(cwd, reason, relativePath, cause);
      },
    });

  const resolveEntry = Effect.fn("WorkspaceFileSystem.resolveEntry")(function* (
    cwd: string,
    relativePath: string,
    options: { readonly newName?: boolean; readonly followLeaf?: boolean } = {},
  ) {
    if (relativePath.includes("\0")) return yield* entryError(cwd, "invalid_path", relativePath);
    const resolved = yield* resolveWriteTarget({ cwd, relativePath }, !options.followLeaf);
    const segments = relativePath.split(separators);
    if (
      segments.some((s) => s === "" || s === ".") ||
      (options.newName && (segments.at(-1) ?? "").includes("\\"))
    ) {
      return yield* entryError(cwd, "invalid_path", relativePath);
    }
    return resolved;
  });

  const createEntry: WorkspaceFileSystem["Service"]["createEntry"] = Effect.fn(
    "WorkspaceFileSystem.createEntry",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const target = yield* resolveEntry(input.cwd, input.relativePath, { newName: true });
    yield* entryIo(input.cwd, target.relativePath, async () => {
      await NodeFSP.mkdir(path.dirname(target.realTargetPath), { recursive: true });
      if (input.kind === "directory") await NodeFSP.mkdir(target.realTargetPath);
      else await (await NodeFSP.open(target.realTargetPath, "wx")).close();
    });
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath };
  });

  const moveEntry: WorkspaceFileSystem["Service"]["moveEntry"] = Effect.fn(
    "WorkspaceFileSystem.moveEntry",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const source = yield* resolveEntry(input.cwd, input.relativePath);
    const target = yield* resolveEntry(input.cwd, input.newRelativePath, { newName: true });
    if (source.relativePath === target.relativePath) return { relativePath: target.relativePath };

    const sourceStat = yield* entryIo(input.cwd, source.relativePath, () =>
      NodeFSP.lstat(source.realTargetPath, { bigint: true }),
    );
    if (
      sourceStat.isDirectory() &&
      isStrictlyInside(source.realTargetPath, target.realTargetPath)
    ) {
      return yield* entryError(input.cwd, "into_itself", source.relativePath);
    }
    const targetStat = yield* entryIo(input.cwd, target.relativePath, () =>
      lstatOrNull(target.realTargetPath),
    );
    if (
      targetStat !== null &&
      !(
        sourceStat.dev === targetStat.dev &&
        sourceStat.ino === targetStat.ino &&
        path.dirname(source.realTargetPath) === path.dirname(target.realTargetPath)
      )
    ) {
      return yield* entryError(input.cwd, "target_exists", target.relativePath);
    }

    yield* entryIo(input.cwd, target.relativePath, async () => {
      await NodeFSP.mkdir(path.dirname(target.realTargetPath), { recursive: true });
      await NodeFSP.rename(source.realTargetPath, target.realTargetPath);
    });
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: target.relativePath };
  });

  const copyEntry: WorkspaceFileSystem["Service"]["copyEntry"] = Effect.fn(
    "WorkspaceFileSystem.copyEntry",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const source = yield* resolveEntry(input.cwd, input.relativePath);
    const dest =
      input.destinationDirectory === ""
        ? { relativePath: "", realTargetPath: source.realWorkspaceRoot }
        : yield* resolveEntry(input.cwd, input.destinationDirectory, { followLeaf: true });

    const sourceStat = yield* entryIo(input.cwd, source.relativePath, () =>
      NodeFSP.lstat(source.realTargetPath),
    );
    const destStat = yield* fileSystem
      .stat(dest.realTargetPath)
      .pipe(Effect.orElseSucceed(() => null));
    if (destStat?.type !== "Directory") {
      return yield* entryError(input.cwd, "not_found", dest.relativePath);
    }
    if (
      sourceStat.isDirectory() &&
      KnownWorkspaces.isWithinRoot(path, dest.realTargetPath, source.realTargetPath)
    ) {
      return yield* entryError(input.cwd, "into_itself", source.relativePath);
    }

    const name = path.basename(source.realTargetPath);
    if (
      input.onConflict === "fail" &&
      path.join(dest.realTargetPath, name) === source.realTargetPath
    ) {
      return yield* entryError(input.cwd, "target_exists", source.relativePath);
    }
    const copiedName = yield* entryIo(input.cwd, source.relativePath, async () => {
      let candidate = name;
      if (input.onConflict === "rename") {
        const dot = sourceStat.isDirectory() ? -1 : name.lastIndexOf(".");
        const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
        for (let i = 0; ; i++) {
          const next = i === 0 ? name : `${stem} copy${i === 1 ? "" : ` ${i}`}${ext}`;
          if ((await lstatOrNull(path.join(dest.realTargetPath, next))) === null) {
            candidate = next;
            break;
          }
        }
      }
      await NodeFSP.cp(source.realTargetPath, path.join(dest.realTargetPath, candidate), {
        recursive: true,
        force: false,
        errorOnExist: true,
        verbatimSymlinks: true,
      });
      return candidate;
    });

    const relativePath = dest.relativePath ? `${dest.relativePath}/${copiedName}` : copiedName;
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath };
  });

  const removeEntries = (
    cwd: string,
    absolutePaths: ReadonlyArray<string>,
    permanent?: boolean,
  ): Effect.Effect<void, WorkspaceEntryError | WorkspaceTrash.WorkspaceTrashError> =>
    permanent
      ? entryIo(cwd, undefined, async () => {
          await Promise.all(
            absolutePaths.map((p) => NodeFSP.rm(p, { recursive: true, force: true })),
          );
        })
      : workspaceTrash.trash(absolutePaths);

  const trashEntries: WorkspaceFileSystem["Service"]["trashEntries"] = Effect.fn(
    "WorkspaceFileSystem.trashEntries",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const entries = yield* Effect.forEach(input.relativePaths, (p) => resolveEntry(input.cwd, p));
    const existing = yield* entryIo(input.cwd, undefined, async () => {
      const stats = await Promise.all(entries.map((e) => lstatOrNull(e.realTargetPath)));
      return entries.filter((_, i) => stats[i] !== null).map((e) => e.realTargetPath);
    });
    const absolutePaths = [
      ...new Set(existing.filter((p) => !existing.some((other) => isStrictlyInside(other, p)))),
    ];
    const permanent = input.permanent === true;
    if (absolutePaths.length === 0) return { permanent };
    yield* removeEntries(input.cwd, absolutePaths, permanent);
    yield* workspaceEntries.refresh(input.cwd);
    return { permanent };
  });

  const discardChanges: WorkspaceFileSystem["Service"]["discardChanges"] = Effect.fn(
    "WorkspaceFileSystem.discardChanges",
  )(function* (input) {
    yield* knownWorkspaces.assertContains(input.cwd);
    const entries = yield* Effect.forEach(input.relativePaths, (p) => resolveEntry(input.cwd, p));
    const result = yield* git.discardChanges({
      cwd: entries[0]?.realWorkspaceRoot ?? path.resolve(input.cwd),
      relativePaths: entries.map((e) => e.relativePath),
      removePaths: (absolutePaths) => removeEntries(input.cwd, absolutePaths, input.permanent),
    });
    yield* workspaceEntries.refresh(input.cwd);
    return result;
  });

  return WorkspaceFileSystem.of({
    getMetadata,
    readFile,
    writeFile,
    createEntry,
    moveEntry,
    copyEntry,
    trashEntries,
    discardChanges,
  });
});

export const layer = Layer.effect(WorkspaceFileSystem, make);
