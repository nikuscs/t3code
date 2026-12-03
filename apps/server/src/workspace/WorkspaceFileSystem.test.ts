// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and reads spy on native realpath.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as NodePathLayer from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { makeFakeWslHost } from "../testUtils/fakeWsl.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return { ...actual, realpath: vi.fn(actual.realpath), open: vi.fn(actual.open) };
});

const injectShortReads = Effect.fn("injectShortReads")(function* (target: string) {
  const native = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
  const open = vi.mocked(NodeFSP.open).mockImplementation(async (path, flags, mode) => {
    const handle = await native.open(path, flags, mode);
    if (path === target) {
      const read = handle.read.bind(handle);
      Object.defineProperty(handle, "read", {
        value: (buffer: Uint8Array, offset: number, length: number, position: number) =>
          read(buffer, offset, Math.min(length, 2), position),
      });
    }
    return handle;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
});

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const TRASH_BIN = "trash-bin";
const NO_TRASH_MARKER = "no-trash";

const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const findFixtureBase = (absolutePath: string) => {
  for (let folder = NodePath.dirname(absolutePath); ; folder = NodePath.dirname(folder)) {
    if (NodeFS.existsSync(NodePath.join(folder, TRASH_BIN))) return folder;
    if (NodePath.dirname(folder) === folder) throw new Error("No fixture base");
  }
};

// Moves entries into the fixture's own trash-bin, or reports no Trash when the fixture says so.
const layerTrashTest = Layer.succeed(WorkspaceTrash.WorkspaceTrash, {
  trash: (absolutePaths) =>
    Effect.gen(function* () {
      const base = findFixtureBase(absolutePaths[0] ?? "");
      if (NodeFS.existsSync(NodePath.join(base, NO_TRASH_MARKER))) {
        return yield* new WorkspaceTrash.WorkspaceTrashError({
          reason: "unavailable",
          platform: "test",
        });
      }
      absolutePaths.forEach((absolutePath, index) =>
        NodeFS.renameSync(
          absolutePath,
          NodePath.join(base, TRASH_BIN, `${index}-${NodePath.basename(absolutePath)}`),
        ),
      );
    }),
});

const layerGit = GitVcsDriver.layer.pipe(Layer.provide(VcsProcess.layer));

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provide(layerTrashTest),
  Layer.provide(layerGit),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(layerTrashTest),
  Layer.provideMerge(layerGit),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeWslHost = Effect.gen(function* () {
  const { mountRoot, underWsl } = yield* makeFakeWslHost;
  const service = yield* underWsl(
    WorkspaceFileSystem.make.pipe(Effect.provide(layerKnownWorkspacesTest)),
  );
  return { mountRoot, service, underWsl };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const nodeScript =
          "#!/opt/python-tools/bin/node --conditions=python\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-node", nodeScript);
        const envNodeScript =
          "#!/usr/bin/env -S LABEL='python script' node --conditions=python\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-node", envNodeScript);
        const envSplitStringScript = "#!/usr/bin/env --split-string=node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-split-string", envSplitStringScript);
        const envUnsetScript = "#!/usr/bin/env -u FOO node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-unset", envUnsetScript);
        const envGroupedUnsetScript =
          "#!/usr/bin/env -S -iu PYTHONPATH node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-grouped-unset", envGroupedUnsetScript);
        const envArgv0Script = "#!/usr/bin/env -a myapp node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-argv0", envArgv0Script);
        const envLongArgv0Script = "#!/usr/bin/env --argv0 myapp node\nconsole.log('hello')\n";
        yield* writeTextFile(cwd, "run-env-long-argv0", envLongArgv0Script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        const archive = path.join(cwd, "archive");
        const emptyZip = new Uint8Array(22);
        emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
        yield* fs.writeFile(archive, emptyZip);
        expect(
          (yield* service.getMetadata({
            paths: [
              path.join(cwd, "run"),
              path.join(cwd, "run-node"),
              path.join(cwd, "run-env-node"),
              path.join(cwd, "run-env-split-string"),
              path.join(cwd, "run-env-unset"),
              path.join(cwd, "run-env-grouped-unset"),
              path.join(cwd, "run-env-argv0"),
              path.join(cwd, "run-env-long-argv0"),
              image,
              archive,
            ],
          })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: nodeScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envNodeScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envSplitStringScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envUnsetScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envGroupedUnsetScript.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envArgv0Script.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: envLongArgv0Script.length, mimeType: "text/javascript" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
          { kind: "file", byteLength: 22, mimeType: "application/zip" },
        ]);
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reports a Windows drive path under WSL as the file it maps to",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          const { entries } = yield* underWsl(
            service.getMetadata({
              paths: [
                "C:\\Users\\me\\Documents\\notes.md",
                "C:/Users/me/Documents/notes.md",
                "C:/Users/me/Documents/notes\u0000.md",
              ],
            }),
          );

          expect(entries).toEqual([
            { kind: "file", byteLength: 8 },
            { kind: "file", byteLength: 8 },
            null,
          ]);
        }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reports an optional file as absent when the workspace root was removed", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = path.join(yield* makeTempDir, "removed-worktree");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(result).toEqual({
          relativePath: "t3.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "t3.json" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ operation: "realpath-workspace-root" });
      }),
    );

    it.effect("finishes short reads before decoding UTF-8 text", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const contents = "A café 🐈\n";
        yield* writeTextFile(cwd, "short.txt", contents);
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        expect(yield* files.readFile({ cwd, relativePath: "short.txt" })).toEqual({
          relativePath: "short.txt",
          contents,
          byteLength: Buffer.byteLength(contents),
          truncated: false,
        });
      }),
    );

    it.effect("rejects binary bytes delivered after an initial short read", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "short.txt", "ab\0cd");
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        const error = yield* files.readFile({ cwd, relativePath: "short.txt" }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
      }),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect("reads files whose native realpath fails, as on rclone WinFsp drives", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");
        yield* writeTextFile(outsideDir, "report.md", "# Report\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValue(
            Object.assign(new Error("UNKNOWN: unknown error, realpath"), { code: "UNKNOWN" }),
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => realpath.mockImplementation(native.realpath)),
        );

        const relative = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        const absolute = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: path.join(outsideDir, "report.md"),
        });

        expect(relative.contents).toBe("# Notes\n");
        expect(absolute.contents).toBe("# Report\n");
        expect(realpath).toHaveBeenCalled();
      }),
    );

    it.effect.each(["~/.claude/CLAUDE.md", "~\\.claude/CLAUDE.md"])(
      "reads %s from the server home outside the workspace",
      (relativePath) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const home = yield* makeTempDir;
          yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
          yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

          const result = yield* workspaceFileSystem
            .readFile({ cwd, relativePath })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(result).toEqual({
            relativePath,
            contents: "# Notes\n",
            byteLength: 8,
            truncated: false,
          });
        }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Windows drive path under WSL from where wslpath mounts it",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          for (const relativePath of [
            "C:\\Users\\me\\Documents\\notes.md",
            "C:/Users/me/Documents/notes.md",
          ]) {
            const result = yield* underWsl(service.readFile({ cwd, relativePath }));
            expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
          }
        }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePathLayer.layerWin32)),
        );
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(Effect.exit);

        expect(realpath.mock.calls.map(([target]) => target)).toEqual([
          "\\\\?\\UNC\\nas.test\\share\\project\\a.md",
        ]);
      }),
    );

    // Resolving `..` before realpath would read beside the link instead of its target.
    // Windows collapses `..` before the filesystem sees a path, so it has no such reads.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "reads `..` after a link from the link's target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir;
          yield* writeTextFile(root, "target/parent.md", "beside the target\n");
          yield* writeTextFile(root, "parent.md", "beside the link\n");
          yield* fs.makeDirectory(path.join(root, "target", "child"));
          yield* fs.symlink(path.join(root, "target", "child"), path.join(root, "link"));

          const result = yield* workspaceFileSystem.readFile({
            cwd: root,
            relativePath: `${root}/link/../parent.md`,
          });

          expect(result.contents).toBe("beside the target\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/missing/t3.json",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name without leaking their contents", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
      }).pipe(
        Effect.provide(
          Layer.fresh(WorkspaceFileSystem.layer).pipe(
            Layer.provide(layerKnownWorkspacesTest),
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({
                refresh: () => Effect.die("An overwrite rescanned the workspace."),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe("docs/README.md");
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    // On Windows `\` is a separator, so the name cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a file name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "a\\b.md", "old\n");

          yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a\\b.md", contents: "new\n" });

          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "a\\b.md" })).contents,
          ).toBe("new\n");
          expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a\\b.md"]);
        }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses writes through a git config that links to a file outside git's folders",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "shared/config", "[core]\n");
          yield* fileSystem.makeDirectory(path.join(cwd, ".git"));
          yield* fileSystem.symlink("../shared/config", path.join(cwd, ".git/config"));

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: ".git/config", contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readFileString(path.join(cwd, "shared/config"))).toBe(
            "[core]\n",
          );
        }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });

  describe("file actions", () => {
    const makeActionFixture = (options: { readonly trash?: boolean } = {}) =>
      Effect.gen(function* () {
        const base = NodeFS.realpathSync(yield* makeTempDir);
        const ws = NodePath.join(base, "ws");
        NodeFS.mkdirSync(ws);
        NodeFS.mkdirSync(NodePath.join(base, TRASH_BIN));
        if (options.trash === false) NodeFS.writeFileSync(NodePath.join(base, NO_TRASH_MARKER), "");
        const write = (relativePath: string, contents = relativePath) => {
          NodeFS.mkdirSync(NodePath.dirname(NodePath.join(ws, relativePath)), { recursive: true });
          NodeFS.writeFileSync(NodePath.join(ws, relativePath), contents);
        };
        const read = (relativePath: string) =>
          NodeFS.readFileSync(NodePath.join(ws, relativePath), "utf8");
        const exists = (relativePath: string) => NodeFS.existsSync(NodePath.join(ws, relativePath));
        const list = (relativePath = "") =>
          NodeFS.readdirSync(NodePath.join(ws, relativePath)).toSorted();
        const trashed = () => NodeFS.readdirSync(NodePath.join(base, TRASH_BIN)).toSorted();
        const readTrashed = (name: string) =>
          NodeFS.readFileSync(NodePath.join(base, TRASH_BIN, name), "utf8");
        return { base, ws, write, read, exists, list, trashed, readTrashed };
      });

    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } },
      );

    const tagOf = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.flip,
        Effect.map((error) =>
          "reason" in error && typeof error.reason === "string"
            ? `${error._tag}:${error.reason}`
            : error._tag,
        ),
      );

    const isCaseInsensitive = (folder: string) => {
      const probe = NodePath.join(folder, "CaseProbe");
      NodeFS.writeFileSync(probe, "");
      const insensitive = NodeFS.existsSync(NodePath.join(folder, "caseprobe"));
      NodeFS.rmSync(probe);
      return insensitive;
    };

    it.effect("refuses paths that escape the root, touch Git metadata, or are invalid", () =>
      Effect.gen(function* () {
        const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const { ws, base, exists } = yield* makeActionFixture();
        const create = (relativePath: string) =>
          tagOf(fs.createEntry({ cwd: ws, relativePath, kind: "file" }));

        expect(yield* create("../escape.txt")).toBe("WorkspacePathOutsideRootError");
        expect(yield* create("a/../../escape.txt")).toBe("WorkspacePathOutsideRootError");
        expect(yield* create(NodePath.join(base, "abs.txt"))).toBe("WorkspacePathOutsideRootError");
        expect(yield* create(".git/hooks/pre-commit")).toBe("WorkspaceFilePathEscapeError");
        expect(yield* create("a//b.txt")).toBe("WorkspaceEntryError:invalid_path");
        expect(yield* create("a/./b.txt")).toBe("WorkspaceEntryError:invalid_path");
        expect(yield* create("nul\0.txt")).toBe("WorkspaceEntryError:invalid_path");
        if ((yield* HostProcess.Platform) !== "win32") {
          expect(yield* create("back\\slash.txt")).toBe("WorkspaceEntryError:invalid_path");
        }
        expect(
          yield* tagOf(
            fs.createEntry({
              cwd: NodePath.join(base, `${UNKNOWN_WORKSPACE_PREFIX}entry`),
              relativePath: "a.txt",
              kind: "file",
            }),
          ),
        ).toBe("UnknownWorkspaceError");
        expect(
          yield* tagOf(fs.trashEntries({ cwd: ws, relativePaths: ["."], permanent: true })),
        ).toBe("WorkspacePathOutsideRootError");
        expect(NodeFS.existsSync(NodePath.join(base, "escape.txt"))).toBe(false);
        expect(exists(".git")).toBe(false);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses symlink escapes and moves, copies, and trashes symlinks as links",
      () =>
        Effect.gen(function* () {
          const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const { ws, base, write, read } = yield* makeActionFixture();
          const outside = NodePath.join(base, "outside");
          NodeFS.mkdirSync(outside);
          NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "secret");
          NodeFS.symlinkSync(outside, NodePath.join(ws, "link"));
          write("a.txt");

          expect(
            yield* tagOf(fs.createEntry({ cwd: ws, relativePath: "link/new.txt", kind: "file" })),
          ).toBe("WorkspaceFilePathEscapeError");
          expect(
            yield* tagOf(
              fs.moveEntry({ cwd: ws, relativePath: "a.txt", newRelativePath: "link/a.txt" }),
            ),
          ).toBe("WorkspaceFilePathEscapeError");
          expect(
            yield* tagOf(
              fs.copyEntry({
                cwd: ws,
                relativePath: "a.txt",
                destinationDirectory: "link",
                onConflict: "fail",
              }),
            ),
          ).toBe("WorkspaceFilePathEscapeError");

          yield* fs.moveEntry({ cwd: ws, relativePath: "link", newRelativePath: "renamed" });
          expect(NodeFS.lstatSync(NodePath.join(ws, "renamed")).isSymbolicLink()).toBe(true);
          const copy = yield* fs.copyEntry({
            cwd: ws,
            relativePath: "renamed",
            destinationDirectory: "",
            onConflict: "rename",
          });
          expect(copy.relativePath).toBe("renamed copy");
          expect(NodeFS.lstatSync(NodePath.join(ws, "renamed copy")).isSymbolicLink()).toBe(true);
          yield* fs.trashEntries({ cwd: ws, relativePaths: ["renamed"], permanent: true });
          expect(NodeFS.readFileSync(NodePath.join(outside, "secret.txt"), "utf8")).toBe("secret");
          expect(read("a.txt")).toBe("a.txt");
        }),
    );

    it.effect("creates, moves, and copies entries without clobbering existing targets", () =>
      Effect.gen(function* () {
        const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const { ws, write, read, exists, list } = yield* makeActionFixture();

        expect(
          yield* fs.createEntry({ cwd: ws, relativePath: "src/deep/new.ts", kind: "file" }),
        ).toEqual({ relativePath: "src/deep/new.ts" });
        yield* fs.createEntry({ cwd: ws, relativePath: "docs/guides", kind: "directory" });
        expect(read("src/deep/new.ts")).toBe("");
        expect(
          yield* tagOf(fs.createEntry({ cwd: ws, relativePath: "src/deep/new.ts", kind: "file" })),
        ).toBe("WorkspaceEntryError:target_exists");
        expect(
          yield* tagOf(fs.createEntry({ cwd: ws, relativePath: "docs/guides", kind: "file" })),
        ).toBe("WorkspaceEntryError:target_exists");

        write("a.txt", "a");
        write("b.txt", "b");
        write("dir/x.txt", "x");
        NodeFS.mkdirSync(NodePath.join(ws, "empty"));
        expect(
          yield* fs.moveEntry({ cwd: ws, relativePath: "a.txt", newRelativePath: "moved.txt" }),
        ).toEqual({ relativePath: "moved.txt" });
        expect(
          yield* tagOf(
            fs.moveEntry({ cwd: ws, relativePath: "moved.txt", newRelativePath: "b.txt" }),
          ),
        ).toBe("WorkspaceEntryError:target_exists");
        expect(
          yield* tagOf(fs.moveEntry({ cwd: ws, relativePath: "dir", newRelativePath: "empty" })),
        ).toBe("WorkspaceEntryError:target_exists");
        expect(
          yield* tagOf(
            fs.moveEntry({ cwd: ws, relativePath: "dir", newRelativePath: "dir/sub/dir" }),
          ),
        ).toBe("WorkspaceEntryError:into_itself");
        expect(
          yield* tagOf(
            fs.moveEntry({ cwd: ws, relativePath: "missing.txt", newRelativePath: "c.txt" }),
          ),
        ).toBe("WorkspaceEntryError:not_found");

        // Case-only rename works on case-insensitive volumes while conflicts still fail.
        yield* fs.moveEntry({ cwd: ws, relativePath: "moved.txt", newRelativePath: "MOVED.txt" });
        expect(read("MOVED.txt")).toBe("a");
        expect(exists("MOVED.txt")).toBe(true);
        if (isCaseInsensitive(ws)) {
          expect(
            yield* tagOf(
              fs.moveEntry({ cwd: ws, relativePath: "b.txt", newRelativePath: "moved.txt" }),
            ),
          ).toBe("WorkspaceEntryError:target_exists");
        }

        // Copy picks the first free copy name on rename and fails on conflict when requested.
        write(".env", "env");
        expect(
          yield* fs.copyEntry({
            cwd: ws,
            relativePath: "b.txt",
            destinationDirectory: "",
            onConflict: "rename",
          }),
        ).toEqual({ relativePath: "b copy.txt" });
        expect(
          yield* fs.copyEntry({
            cwd: ws,
            relativePath: "b.txt",
            destinationDirectory: "",
            onConflict: "rename",
          }),
        ).toEqual({ relativePath: "b copy 2.txt" });
        expect(
          yield* fs.copyEntry({
            cwd: ws,
            relativePath: ".env",
            destinationDirectory: "",
            onConflict: "rename",
          }),
        ).toEqual({ relativePath: ".env copy" });
        expect(
          yield* tagOf(
            fs.copyEntry({
              cwd: ws,
              relativePath: "b.txt",
              destinationDirectory: "",
              onConflict: "fail",
            }),
          ),
        ).toBe("WorkspaceEntryError:target_exists");
        expect(
          yield* tagOf(
            fs.copyEntry({
              cwd: ws,
              relativePath: "dir",
              destinationDirectory: "dir",
              onConflict: "fail",
            }),
          ),
        ).toBe("WorkspaceEntryError:into_itself");
        expect(list("empty")).toEqual([]);
      }),
    );

    it.effect("trashes entries once and refuses permanent delete without confirmation", () =>
      Effect.gen(function* () {
        const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const { ws, write, list, trashed } = yield* makeActionFixture();
        write("a.txt");
        write("dir/inner.txt");
        write("keep.txt");
        expect(
          yield* fs.trashEntries({
            cwd: ws,
            relativePaths: ["a.txt", "dir/inner.txt", "dir", "missing.txt"],
          }),
        ).toEqual({ permanent: false });
        expect(list()).toEqual(["keep.txt"]);
        expect(trashed()).toEqual(["0-a.txt", "1-dir"]);

        const noTrash = yield* makeActionFixture({ trash: false });
        noTrash.write("a.txt");
        expect(yield* tagOf(fs.trashEntries({ cwd: noTrash.ws, relativePaths: ["a.txt"] }))).toBe(
          "WorkspaceTrashError:unavailable",
        );
        expect(noTrash.list()).toEqual(["a.txt"]);
        expect(
          yield* fs.trashEntries({ cwd: noTrash.ws, relativePaths: ["a.txt"], permanent: true }),
        ).toEqual({ permanent: true });
        expect(noTrash.list()).toEqual([]);
      }),
    );

    const makeRepository = (options?: { readonly trash?: boolean }) =>
      Effect.gen(function* () {
        const fixture = yield* makeActionFixture(options);
        git(fixture.ws, "init", "-q");
        fixture.write("tracked.txt", "original");
        fixture.write("deleted.txt", "deleted");
        fixture.write("src/kept.ts", "kept");
        fixture.write("src/changed.ts", "changed");
        fixture.write(".gitignore", "*.log\n");
        git(fixture.ws, "add", ".");
        git(fixture.ws, "commit", "-qm", "init");
        return fixture;
      });

    it.effect(
      "discardChanges restores tracked files and trashes staged-new (including AM edits) and untracked files",
      () =>
        Effect.gen(function* () {
          const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const { ws, write, read, exists, trashed, readTrashed } = yield* makeRepository();
          write("tracked.txt", "edited");
          NodeFS.rmSync(NodePath.join(ws, "deleted.txt"));
          write("staged.txt", "staged");
          git(ws, "add", "staged.txt");
          // Stage a new file then edit it further (AM) — its unstaged edits must survive in Trash.
          write("staged.txt", "staged plus unstaged edit");
          write("untracked.txt", "new");
          write("src/changed.ts", "edited");
          write("src/new/one.ts", "one");
          write("src/debug.log", "ignored");
          git(ws, "add", "src/changed.ts");
          write("src/changed.ts", "edited twice");
          write("other.txt", "untouched");

          const relativePaths = [
            "tracked.txt",
            "deleted.txt",
            "staged.txt",
            "untracked.txt",
            "src",
          ];
          expect(yield* fs.discardChanges({ cwd: ws, relativePaths })).toEqual({
            restored: 3,
            removed: 3,
          });
          expect(read("tracked.txt")).toBe("original");
          expect(read("deleted.txt")).toBe("deleted");
          expect(read("src/changed.ts")).toBe("changed");
          expect(read("src/kept.ts")).toBe("kept");
          expect(read("src/debug.log")).toBe("ignored");
          expect(exists("staged.txt") || exists("untracked.txt") || exists("src/new")).toBe(false);
          expect(trashed()).toEqual(["0-staged.txt", "1-one.ts", "2-untracked.txt"]);
          expect(readTrashed("0-staged.txt")).toBe("staged plus unstaged edit");
          expect(git(ws, "status", "--porcelain")).toBe("?? other.txt\n");
        }),
    );

    it.effect(
      "discardChanges returns WorkspaceTrashError(unavailable) without silent delete, and deletes permanently only when confirmed",
      () =>
        Effect.gen(function* () {
          const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const { ws, write, read, exists } = yield* makeRepository({ trash: false });
          write("tracked.txt", "edited");
          write("staged-new.txt", "precious");
          git(ws, "add", "staged-new.txt");
          write("untracked.txt", "draft");

          expect(
            yield* tagOf(
              fs.discardChanges({
                cwd: ws,
                relativePaths: ["tracked.txt", "staged-new.txt", "untracked.txt"],
              }),
            ),
          ).toBe("WorkspaceTrashError:unavailable");
          // Nothing was restored or deleted before confirmation.
          expect(read("tracked.txt")).toBe("edited");
          expect(read("staged-new.txt")).toBe("precious");
          expect(read("untracked.txt")).toBe("draft");

          expect(
            yield* fs.discardChanges({
              cwd: ws,
              relativePaths: ["tracked.txt", "staged-new.txt", "untracked.txt"],
              permanent: true,
            }),
          ).toEqual({ restored: 1, removed: 2 });
          expect(read("tracked.txt")).toBe("original");
          expect(exists("staged-new.txt") || exists("untracked.txt")).toBe(false);
        }),
    );

    it.effect(
      "discardChanges works from a subfolder, on an unborn repo, and fails outside a repo",
      () =>
        Effect.gen(function* () {
          const fs = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const { ws, write, read, exists } = yield* makeRepository();
          write("src/changed.ts", "edited");
          write("src/fresh.ts", "fresh");
          write("tracked.txt", "edited");
          const cwd = NodePath.join(ws, "src");
          expect(
            yield* fs.discardChanges({ cwd, relativePaths: ["changed.ts", "fresh.ts"] }),
          ).toEqual({ restored: 1, removed: 1 });
          expect(read("src/changed.ts")).toBe("changed");
          expect(exists("src/fresh.ts")).toBe(false);
          expect(read("tracked.txt")).toBe("edited");

          const unborn = NodePath.join(ws, "unborn");
          NodeFS.mkdirSync(unborn);
          git(unborn, "init", "-q");
          NodeFS.writeFileSync(NodePath.join(unborn, "added.txt"), "added");
          git(unborn, "add", "added.txt");
          expect(yield* fs.discardChanges({ cwd: unborn, relativePaths: ["added.txt"] })).toEqual({
            restored: 0,
            removed: 1,
          });
          expect(NodeFS.readdirSync(unborn)).toEqual([".git"]);
          expect(git(unborn, "ls-files")).toBe("");

          const plain = yield* makeActionFixture();
          plain.write("a.txt", "a");
          expect(yield* tagOf(fs.discardChanges({ cwd: plain.ws, relativePaths: ["a.txt"] }))).toBe(
            "GitNotARepositoryError",
          );
          expect(plain.read("a.txt")).toBe("a");
        }),
    );
  });
});
