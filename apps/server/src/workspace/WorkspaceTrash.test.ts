import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";

const runLinuxTrash = (
  run: ProcessRunner.ProcessRunner["Service"]["run"],
  paths = ["/workspace/a.txt"],
) =>
  Effect.gen(function* () {
    const trash = yield* WorkspaceTrash.WorkspaceTrash;
    return yield* Effect.flip(trash.trash(paths));
  }).pipe(
    Effect.provide(
      WorkspaceTrash.layer.pipe(
        Layer.provide(Layer.succeed(ProcessRunner.ProcessRunner, { run })),
        Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      ),
    ),
  );

describe("WorkspaceTrash", () => {
  it.effect("treats gio spawn failure as unavailable", () =>
    Effect.gen(function* () {
      const error = yield* runLinuxTrash((input) =>
        Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: input.command,
            argumentCount: input.args.length,
            cwd: input.cwd,
            cause: new Error("ENOENT"),
          }),
        ),
      );
      expect(error).toMatchObject({ _tag: "WorkspaceTrashError", reason: "unavailable" });
    }),
  );

  it.effect("treats gio missing trash directory as unavailable", () =>
    Effect.gen(function* () {
      const error = yield* runLinuxTrash(() =>
        Effect.succeed({
          stdout: "",
          stderr:
            "gio: file:///workspace/a.txt: Unable to find or create trash directory for /workspace/a.txt",
          code: ChildProcessSpawner.ExitCode(1),
          signal: null,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
      );
      expect(error).toMatchObject({ _tag: "WorkspaceTrashError", reason: "unavailable" });
    }),
  );

  it.effect("treats other gio non-zero exits as failed, not unavailable", () =>
    Effect.gen(function* () {
      const error = yield* runLinuxTrash(() =>
        Effect.succeed({
          stdout: "",
          stderr: "gio: file:///workspace/a.txt: Error trashing file: Permission denied",
          code: ChildProcessSpawner.ExitCode(1),
          signal: null,
          timedOut: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          stdoutInvalidUtf8: false,
          stderrInvalidUtf8: false,
        }),
      );
      expect(error).toMatchObject({ _tag: "WorkspaceTrashError", reason: "failed" });
    }),
  );
});
