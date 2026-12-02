// @effect-diagnostics nodeBuiltinImport:off - fixtures build repositories, links and case probes synchronously.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import type { ProjectFileActionError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileActions from "./WorkspaceFileActions.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceTrash from "./WorkspaceTrash.ts";

const UNKNOWN_WORKSPACE_MARKER = "unknown-workspace";
const TRASH_BIN = "trash-bin";
const NO_TRASH_MARKER = "no-trash";

const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_MARKER)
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
        return yield* new WorkspaceTrash.WorkspaceTrashUnavailableError({ platform: "test" });
      }
      absolutePaths.forEach((absolutePath, index) =>
        NodeFS.renameSync(
          absolutePath,
          NodePath.join(base, TRASH_BIN, `${index}-${NodePath.basename(absolutePath)}`),
        ),
      );
    }),
});

const layerWorkspaceEntries = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const layerTest = WorkspaceFileActions.layer.pipe(
  Layer.provide(
    WorkspaceFileSystem.layer.pipe(
      Layer.provide(layerKnownWorkspacesTest),
      Layer.provide(WorkspacePaths.layer),
      Layer.provide(layerWorkspaceEntries),
    ),
  ),
  Layer.provide(layerWorkspaceEntries),
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(layerTrashTest),
  Layer.provide(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-workspace-actions-test-" }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real temp folder holding the workspace `ws`, a fake `trash-bin` and room for outside paths. */
const makeFixture = (options: { readonly trash?: boolean } = {}) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const base = NodeFS.realpathSync(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3code-file-actions-" }),
    );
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
    return { base, ws, write, read, exists, list, trashed };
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

const failureOf = <A, R>(effect: Effect.Effect<A, ProjectFileActionError, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.failure),
  );

const isCaseInsensitive = (folder: string) => {
  const probe = NodePath.join(folder, "CaseProbe");
  NodeFS.writeFileSync(probe, "");
  const insensitive = NodeFS.existsSync(NodePath.join(folder, "caseprobe"));
  NodeFS.rmSync(probe);
  return insensitive;
};

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileActions", (it) => {
  describe("containment", () => {
    it.effect("refuses paths that leave the root, name Git metadata or the root itself", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, base, exists } = yield* makeFixture();
        const create = (relativePath: string) =>
          failureOf(actions.createEntry({ cwd: ws, relativePath, kind: "file" }));
        expect(yield* create("../escape.txt")).toBe("outside_root");
        expect(yield* create("a/../../escape.txt")).toBe("outside_root");
        expect(yield* create(NodePath.join(base, "abs.txt"))).toBe("outside_root");
        expect(yield* create(".git/hooks/pre-commit")).toBe("outside_root");
        expect(yield* create("a//b.txt")).toBe("invalid_path");
        expect(yield* create("a/./b.txt")).toBe("invalid_path");
        expect(yield* create("nul\0.txt")).toBe("invalid_path");
        expect(yield* create("back\\slash.txt")).toBe(
          (yield* HostProcess.Platform) === "win32" ? "outside_root" : "invalid_path",
        );
        expect(
          yield* failureOf(
            actions.createEntry({
              cwd: NodePath.join(base, UNKNOWN_WORKSPACE_MARKER),
              relativePath: "a.txt",
              kind: "file",
            }),
          ),
        ).toBe("outside_root");
        expect(
          yield* failureOf(
            actions.trashEntries({ cwd: ws, relativePaths: ["."], permanent: true }),
          ),
        ).toBe("invalid_path");
        expect(NodeFS.existsSync(NodePath.join(base, "escape.txt"))).toBe(false);
        expect(exists(".git")).toBe(false);
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses a symlinked folder that escapes the root and moves links as links",
      () =>
        Effect.gen(function* () {
          const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
          const { ws, base, write, read } = yield* makeFixture();
          const outside = NodePath.join(base, "outside");
          NodeFS.mkdirSync(outside);
          NodeFS.writeFileSync(NodePath.join(outside, "secret.txt"), "secret");
          NodeFS.symlinkSync(outside, NodePath.join(ws, "link"));
          write("a.txt");

          expect(
            yield* failureOf(
              actions.createEntry({ cwd: ws, relativePath: "link/new.txt", kind: "file" }),
            ),
          ).toBe("outside_root");
          expect(
            yield* failureOf(
              actions.moveEntry({ cwd: ws, relativePath: "a.txt", newRelativePath: "link/a.txt" }),
            ),
          ).toBe("outside_root");
          expect(
            yield* failureOf(
              actions.copyEntry({
                cwd: ws,
                relativePath: "a.txt",
                destinationDirectory: "link",
                onConflict: "fail",
              }),
            ),
          ).toBe("outside_root");

          yield* actions.moveEntry({ cwd: ws, relativePath: "link", newRelativePath: "renamed" });
          expect(NodeFS.lstatSync(NodePath.join(ws, "renamed")).isSymbolicLink()).toBe(true);
          const copy = yield* actions.copyEntry({
            cwd: ws,
            relativePath: "renamed",
            destinationDirectory: "",
            onConflict: "rename",
          });
          expect(copy.relativePath).toBe("renamed copy");
          expect(NodeFS.lstatSync(NodePath.join(ws, "renamed copy")).isSymbolicLink()).toBe(true);
          yield* actions.trashEntries({ cwd: ws, relativePaths: ["renamed"], permanent: true });
          expect(NodeFS.readFileSync(NodePath.join(outside, "secret.txt"), "utf8")).toBe("secret");
          expect(read("a.txt")).toBe("a.txt");
        }),
    );
  });

  describe("createEntry", () => {
    it.effect("creates files and folders with missing parents but never replaces one", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, exists } = yield* makeFixture();
        const file = yield* actions.createEntry({
          cwd: ws,
          relativePath: "src/deep/new.ts",
          kind: "file",
        });
        expect(file.relativePath).toBe("src/deep/new.ts");
        expect(read("src/deep/new.ts")).toBe("");
        yield* actions.createEntry({ cwd: ws, relativePath: "docs/guides", kind: "directory" });
        expect(NodeFS.statSync(NodePath.join(ws, "docs/guides")).isDirectory()).toBe(true);

        write("taken.txt", "keep");
        expect(
          yield* failureOf(
            actions.createEntry({ cwd: ws, relativePath: "taken.txt", kind: "file" }),
          ),
        ).toBe("target_exists");
        expect(
          yield* failureOf(
            actions.createEntry({ cwd: ws, relativePath: "taken.txt", kind: "directory" }),
          ),
        ).toBe("target_exists");
        expect(
          yield* failureOf(
            actions.createEntry({ cwd: ws, relativePath: "docs/guides", kind: "file" }),
          ),
        ).toBe("target_exists");
        expect(read("taken.txt")).toBe("keep");
        expect(exists("docs/guides")).toBe(true);
      }),
    );
  });

  describe("moveEntry", () => {
    it.effect("renames and moves files and folders across folders", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, exists } = yield* makeFixture();
        write("a.txt", "a");
        write("folder/inner.txt", "inner");

        expect(
          yield* actions.moveEntry({ cwd: ws, relativePath: "a.txt", newRelativePath: "b.txt" }),
        ).toEqual({ relativePath: "b.txt" });
        yield* actions.moveEntry({
          cwd: ws,
          relativePath: "b.txt",
          newRelativePath: "folder/b.txt",
        });
        yield* actions.moveEntry({
          cwd: ws,
          relativePath: "folder",
          newRelativePath: "nested/moved",
        });
        expect(read("nested/moved/b.txt")).toBe("a");
        expect(read("nested/moved/inner.txt")).toBe("inner");
        expect(exists("a.txt") || exists("b.txt") || exists("folder")).toBe(false);
        expect(
          yield* actions.moveEntry({
            cwd: ws,
            relativePath: "nested/moved/b.txt",
            newRelativePath: "nested/moved/b.txt",
          }),
        ).toEqual({ relativePath: "nested/moved/b.txt" });
        expect(read("nested/moved/b.txt")).toBe("a");
      }),
    );

    it.effect("never replaces an existing file or folder", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, list } = yield* makeFixture();
        write("a.txt", "a");
        write("b.txt", "b");
        write("dir/x.txt", "x");
        NodeFS.mkdirSync(NodePath.join(ws, "empty"));
        const move = (relativePath: string, newRelativePath: string) =>
          failureOf(actions.moveEntry({ cwd: ws, relativePath, newRelativePath }));

        expect(yield* move("a.txt", "b.txt")).toBe("target_exists");
        expect(yield* move("a.txt", "dir")).toBe("target_exists");
        expect(yield* move("dir", "b.txt")).toBe("target_exists");
        // rename(2) would silently replace an empty folder on Linux.
        expect(yield* move("dir", "empty")).toBe("target_exists");
        expect(yield* move("missing.txt", "c.txt")).toBe("not_found");
        expect(yield* move("dir", "dir/sub/dir")).toBe("into_itself");
        expect([read("a.txt"), read("b.txt"), read("dir/x.txt")]).toEqual(["a", "b", "x"]);
        expect(list()).toEqual(["a.txt", "b.txt", "dir", "empty"]);
        expect(list("empty")).toEqual([]);
      }),
    );

    it.effect("renames a file and a folder by case only", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, list } = yield* makeFixture();
        write("readme.md", "docs");
        write("lib/index.ts", "index");
        yield* actions.moveEntry({
          cwd: ws,
          relativePath: "readme.md",
          newRelativePath: "README.md",
        });
        yield* actions.moveEntry({ cwd: ws, relativePath: "lib", newRelativePath: "Lib" });
        expect(list()).toEqual(["Lib", "README.md"]);
        expect(read("README.md")).toBe("docs");
        expect(read("Lib/index.ts")).toBe("index");
        if (isCaseInsensitive(ws)) {
          write("other.md", "other");
          expect(
            yield* failureOf(
              actions.moveEntry({
                cwd: ws,
                relativePath: "other.md",
                newRelativePath: "readme.md",
              }),
            ),
          ).toBe("target_exists");
        }
      }),
    );
  });

  describe("copyEntry", () => {
    it.effect("picks the first free copy name and copies folders with their links", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read } = yield* makeFixture();
        write("a.ts", "a");
        write(".env", "env");
        write("a.test.ts", "test");
        write("dir/inner.txt", "inner");
        if (symlinksSupported) NodeFS.symlinkSync("inner.txt", NodePath.join(ws, "dir/link"));
        const copy = (relativePath: string, destinationDirectory = "") =>
          actions
            .copyEntry({ cwd: ws, relativePath, destinationDirectory, onConflict: "rename" })
            .pipe(Effect.map((result) => result.relativePath));

        expect(yield* copy("a.ts")).toBe("a copy.ts");
        expect(yield* copy("a.ts")).toBe("a copy 2.ts");
        expect(yield* copy(".env")).toBe(".env copy");
        expect(yield* copy("a.test.ts")).toBe("a.test copy.ts");
        expect(yield* copy("dir")).toBe("dir copy");
        expect(yield* copy("dir")).toBe("dir copy 2");
        expect(yield* copy("a.ts", "dir")).toBe("dir/a.ts");
        expect(read("a copy 2.ts")).toBe("a");
        expect(read("dir copy/inner.txt")).toBe("inner");
        if (symlinksSupported) {
          expect(NodeFS.readlinkSync(NodePath.join(ws, "dir copy/link"))).toBe("inner.txt");
        }
      }),
    );

    it.effect("refuses a taken name with fail and a folder copied into itself", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, list } = yield* makeFixture();
        write("a.ts", "source");
        write("dir/a.ts", "keep");
        write("dir/sub/x.txt");
        const copy = (relativePath: string, destinationDirectory: string) =>
          failureOf(
            actions.copyEntry({ cwd: ws, relativePath, destinationDirectory, onConflict: "fail" }),
          );
        expect(yield* copy("a.ts", "dir")).toBe("target_exists");
        expect(yield* copy("a.ts", "")).toBe("target_exists");
        expect(yield* copy("dir", "dir")).toBe("into_itself");
        expect(yield* copy("dir", "dir/sub")).toBe("into_itself");
        expect(yield* copy("missing.ts", "")).toBe("not_found");
        expect(yield* copy("a.ts", "nowhere")).toBe("not_found");
        expect(read("dir/a.ts")).toBe("keep");
        expect(list("dir")).toEqual(["a.ts", "sub"]);
      }),
    );
  });

  describe("trashEntries", () => {
    it.effect("moves entries to the Trash once, skipping missing and nested ones", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, list, trashed } = yield* makeFixture();
        write("a.txt");
        write("dir/inner.txt");
        write("keep.txt");
        const result = yield* actions.trashEntries({
          cwd: ws,
          relativePaths: ["a.txt", "dir/inner.txt", "dir", "missing.txt"],
        });
        expect(result).toEqual({ permanent: false });
        expect(list()).toEqual(["keep.txt"]);
        expect(trashed()).toEqual(["0-a.txt", "1-dir"]);
      }),
    );

    it.effect("deletes nothing without a Trash, and only permanently when asked", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, list } = yield* makeFixture({ trash: false });
        write("a.txt");
        write("dir/inner.txt");
        expect(
          yield* failureOf(actions.trashEntries({ cwd: ws, relativePaths: ["a.txt", "dir"] })),
        ).toBe("trash_unavailable");
        expect(list()).toEqual(["a.txt", "dir"]);
        expect(
          yield* actions.trashEntries({
            cwd: ws,
            relativePaths: ["a.txt", "dir"],
            permanent: true,
          }),
        ).toEqual({ permanent: true });
        expect(list()).toEqual([]);
      }),
    );
  });

  describe("discardChanges", () => {
    const makeRepository = (options?: { readonly trash?: boolean }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture(options);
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

    it.effect("restores tracked files to HEAD and trashes new ones", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, exists, trashed } = yield* makeRepository();
        write("tracked.txt", "edited");
        NodeFS.rmSync(NodePath.join(ws, "deleted.txt"));
        write("staged.txt", "staged");
        git(ws, "add", "staged.txt");
        write("untracked.txt", "new");
        write("src/changed.ts", "edited");
        write("src/new/one.ts", "one");
        write("src/debug.log", "ignored");
        git(ws, "add", "src/changed.ts");
        write("src/changed.ts", "edited twice");
        write("other.txt", "untouched");

        const relativePaths = ["tracked.txt", "deleted.txt", "staged.txt", "untracked.txt", "src"];
        const preview = yield* actions.discardChanges({ cwd: ws, relativePaths, dryRun: true });
        expect(preview).toEqual({ restored: 3, removed: 3 });
        expect(read("tracked.txt")).toBe("edited");
        expect(exists("untracked.txt")).toBe(true);
        expect(git(ws, "diff", "--cached", "--name-only").trim().split("\n")).toEqual([
          "src/changed.ts",
          "staged.txt",
        ]);

        expect(yield* actions.discardChanges({ cwd: ws, relativePaths })).toEqual(preview);
        expect(read("tracked.txt")).toBe("original");
        expect(read("deleted.txt")).toBe("deleted");
        expect(read("src/changed.ts")).toBe("changed");
        expect(read("src/kept.ts")).toBe("kept");
        expect(read("src/debug.log")).toBe("ignored");
        expect(exists("staged.txt") || exists("untracked.txt") || exists("src/new")).toBe(false);
        expect(trashed()).toEqual(["0-one.ts", "1-untracked.txt"]);
        expect(git(ws, "status", "--porcelain")).toBe("?? other.txt\n");
      }),
    );

    it.effect("works from a repository subfolder and without a commit", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read, exists } = yield* makeRepository({ trash: false });
        write("src/changed.ts", "edited");
        write("src/fresh.ts", "fresh");
        write("tracked.txt", "edited");
        const cwd = NodePath.join(ws, "src");
        expect(
          yield* actions.discardChanges({ cwd, relativePaths: ["changed.ts", "fresh.ts"] }),
        ).toEqual({ restored: 1, removed: 1 });
        expect(read("src/changed.ts")).toBe("changed");
        expect(exists("src/fresh.ts")).toBe(false);
        expect(read("tracked.txt")).toBe("edited");

        const unborn = NodePath.join(ws, "unborn");
        NodeFS.mkdirSync(unborn);
        git(unborn, "init", "-q");
        NodeFS.writeFileSync(NodePath.join(unborn, "added.txt"), "added");
        git(unborn, "add", "added.txt");
        expect(
          yield* actions.discardChanges({ cwd: unborn, relativePaths: ["added.txt"] }),
        ).toEqual({ restored: 0, removed: 1 });
        expect(NodeFS.readdirSync(unborn)).toEqual([".git"]);
        expect(git(unborn, "ls-files")).toBe("");
      }),
    );

    it.effect("fails outside a repository", () =>
      Effect.gen(function* () {
        const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
        const { ws, write, read } = yield* makeFixture();
        write("a.txt", "a");
        expect(
          yield* failureOf(actions.discardChanges({ cwd: ws, relativePaths: ["a.txt"] })),
        ).toBe("not_a_repository");
        expect(read("a.txt")).toBe("a");
      }),
    );
  });

  it.effect("announces changed paths to subscribers of the same workspace", () =>
    Effect.gen(function* () {
      const actions = yield* WorkspaceFileActions.WorkspaceFileActions;
      const { ws, write } = yield* makeFixture();
      const other = yield* makeFixture();
      write("a.txt");
      const events = yield* actions
        .changes(ws)
        .pipe(Stream.take(2), Stream.runCollect, Effect.forkChild({ startImmediately: true }));
      yield* actions.createEntry({ cwd: other.ws, relativePath: "elsewhere.txt", kind: "file" });
      yield* actions.moveEntry({ cwd: ws, relativePath: "a.txt", newRelativePath: "b.txt" });
      yield* actions.createEntry({ cwd: ws, relativePath: "c.txt", kind: "file" });
      expect(yield* Fiber.join(events)).toEqual([
        { relativePaths: ["a.txt", "b.txt"] },
        { relativePaths: ["c.txt"] },
      ]);
    }),
  );
});
