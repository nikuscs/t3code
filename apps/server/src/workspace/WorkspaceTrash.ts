// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFSP from "node:fs/promises";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

export class WorkspaceTrashUnavailableError extends Schema.TaggedError<WorkspaceTrashUnavailableError>()(
  "WorkspaceTrashUnavailableError",
  {
    platform: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `No working Trash is available on ${this.platform}.`;
  }
}

export class WorkspaceTrashFailedError extends Schema.TaggedError<WorkspaceTrashFailedError>()(
  "WorkspaceTrashFailedError",
  {
    platform: Schema.String,
    pathCount: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Moving ${this.pathCount} entries to the Trash failed.`;
  }
}

export class WorkspaceTrash extends Context.Service<
  WorkspaceTrash,
  {
    /** Moves entries (never their symlink targets) to the OS Trash; unavailable fails before any move. */
    readonly trash: (
      absolutePaths: ReadonlyArray<string>,
    ) => Effect.Effect<void, WorkspaceTrashUnavailableError | WorkspaceTrashFailedError>;
  }
>()("t3/workspace/WorkspaceTrash") {}

const MACOS_TRASH_COMMAND = "/usr/bin/trash";

const WINDOWS_RECYCLE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "Add-Type -AssemblyName Microsoft.VisualBasic",
  "[Console]::InputEncoding = [Text.Encoding]::UTF8",
  "foreach ($p in [Console]::In.ReadToEnd().Split([char]0)) {",
  "  if ((Get-Item -LiteralPath $p -Force).PSIsContainer) {",
  "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  "  } else {",
  "    [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin')",
  "  }",
  "}",
].join("\n");

const lstatOrNull = (target: string) =>
  NodeFSP.lstat(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return null;
    throw error;
  });

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const homeDirectory = yield* HostProcess.HomeDirectory;

  const unavailable = (cause?: unknown) => new WorkspaceTrashUnavailableError({ platform, cause });
  const failed = (absolutePaths: ReadonlyArray<string>, cause: unknown) =>
    new WorkspaceTrashFailedError({ platform, pathCount: absolutePaths.length, cause });

  const runOrFail = Effect.fnUntraced(function* (
    absolutePaths: ReadonlyArray<string>,
    input: ProcessRunner.ProcessRunInput,
    onNonZero: (cause: unknown) => WorkspaceTrashUnavailableError | WorkspaceTrashFailedError,
  ) {
    const output = yield* processRunner.run(input).pipe(
      Effect.catchTags({
        ProcessSpawnError: (cause) => Effect.fail(unavailable(cause)),
      }),
      Effect.mapError((cause) =>
        cause._tag === "WorkspaceTrashUnavailableError" ? cause : failed(absolutePaths, cause),
      ),
    );
    if (output.code !== 0) {
      return yield* onNonZero({ code: output.code, stderr: output.stderr });
    }
  });

  // macOS before 15 has no trash command; the Finder's per-user folder takes the entries instead.
  const moveIntoUserTrash = Effect.fnUntraced(function* (absolutePaths: ReadonlyArray<string>) {
    const trashFolder = path.join(homeDirectory, ".Trash");
    const folder = yield* Effect.tryPromise({
      try: () => lstatOrNull(trashFolder),
      catch: unavailable,
    });
    if (!folder?.isDirectory()) return yield* unavailable();
    yield* Effect.tryPromise({
      try: async () => {
        for (const source of absolutePaths) {
          const extension = path.extname(source);
          const stem = path.basename(source, extension);
          for (let attempt = 1; ; attempt++) {
            const name = attempt === 1 ? `${stem}${extension}` : `${stem} ${attempt}${extension}`;
            const destination = path.join(trashFolder, name);
            if ((await lstatOrNull(destination)) !== null) continue;
            await NodeFSP.rename(source, destination);
            break;
          }
        }
      },
      catch: (cause) =>
        (cause as NodeJS.ErrnoException).code === "EXDEV"
          ? unavailable(cause)
          : failed(absolutePaths, cause),
    });
  });

  const trash: WorkspaceTrash["Service"]["trash"] = Effect.fn("WorkspaceTrash.trash")(
    function* (absolutePaths) {
      if (absolutePaths.length === 0) return;
      switch (platform) {
        case "darwin": {
          const hasCommand = yield* Effect.promise(() =>
            NodeFSP.access(MACOS_TRASH_COMMAND).then(
              () => true,
              () => false,
            ),
          );
          if (!hasCommand) return yield* moveIntoUserTrash(absolutePaths);
          return yield* runOrFail(
            absolutePaths,
            { command: MACOS_TRASH_COMMAND, args: ["-s", ...absolutePaths] },
            (cause) => failed(absolutePaths, cause),
          );
        }
        case "win32":
          return yield* runOrFail(
            absolutePaths,
            {
              command: "powershell.exe",
              args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_RECYCLE_SCRIPT],
              stdin: absolutePaths.join("\0"),
            },
            (cause) => failed(absolutePaths, cause),
          );
        default:
          // gio fails when the volume has no trash folder, which is the unavailable case.
          return yield* runOrFail(
            absolutePaths,
            { command: "gio", args: ["trash", "--", ...absolutePaths] },
            unavailable,
          );
      }
    },
  );

  return WorkspaceTrash.of({ trash });
});

export const layer = Layer.effect(WorkspaceTrash, make);
