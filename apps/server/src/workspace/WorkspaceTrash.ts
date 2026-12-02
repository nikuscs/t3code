import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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

const isGioTrashUnavailable = (stderr: string) =>
  /unable to find or create trash dir|trash.*not supported|operation not supported/i.test(stderr);

const make = Effect.gen(function* () {
  const processRunner = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;

  const trash: WorkspaceTrash["Service"]["trash"] = Effect.fn("WorkspaceTrash.trash")(
    function* (absolutePaths) {
      if (absolutePaths.length === 0) return;
      const input: ProcessRunner.ProcessRunInput =
        platform === "darwin"
          ? { command: "/usr/bin/trash", args: ["-s", ...absolutePaths] }
          : platform === "win32"
            ? {
                command: "powershell.exe",
                args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_RECYCLE_SCRIPT],
                stdin: absolutePaths.join("\0"),
              }
            : { command: "gio", args: ["trash", "--", ...absolutePaths] };
      const output = yield* processRunner
        .run(input)
        .pipe(
          Effect.mapError((cause) =>
            cause._tag === "ProcessSpawnError"
              ? new WorkspaceTrashUnavailableError({ platform, cause })
              : new WorkspaceTrashFailedError({ platform, pathCount: absolutePaths.length, cause }),
          ),
        );
      if (output.code !== 0) {
        const cause = { code: output.code, stderr: output.stderr };
        return yield* platform !== "darwin" &&
        platform !== "win32" &&
        isGioTrashUnavailable(output.stderr)
          ? new WorkspaceTrashUnavailableError({ platform, cause })
          : new WorkspaceTrashFailedError({ platform, pathCount: absolutePaths.length, cause });
      }
    },
  );

  return WorkspaceTrash.of({ trash });
});

export const layer = Layer.effect(WorkspaceTrash, make);
