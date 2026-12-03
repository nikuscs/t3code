import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { buildDiffFileTreeUpdates, diffFileTreeEntries } from "./diffFileTree.logic";

function file(
  type: FileDiffMetadata["type"],
  name: string,
  prevName = name,
  additionLines = 0,
  deletionLines = 0,
): FileDiffMetadata {
  return {
    type,
    name,
    prevName,
    hunks: [{ additionLines, deletionLines }],
  } as unknown as FileDiffMetadata;
}

describe("diffFileTreeEntries", () => {
  it("folds a file-to-symlink type change into one modified entry", () => {
    expect(
      diffFileTreeEntries([
        file("change", "CLAUDE.md"),
        file("deleted", "AGENTS.md"),
        file("new", "AGENTS.md"),
        file("new", "docs/new.md"),
      ]),
    ).toEqual([
      { path: "CLAUDE.md", status: "modified", additions: 0, deletions: 0 },
      { path: "AGENTS.md", status: "modified", additions: 0, deletions: 0 },
      { path: "docs/new.md", status: "added", additions: 0, deletions: 0 },
    ]);
  });

  it("counts lines from hunks unless the listing already knows them", () => {
    expect(
      diffFileTreeEntries(
        [file("change", "a.ts", "a.ts", 3, 1), file("new", "b.ts")],
        new Map([["b.ts", { additions: 9, deletions: 0 }]]),
      ),
    ).toEqual([
      { path: "a.ts", status: "modified", additions: 3, deletions: 1 },
      { path: "b.ts", status: "added", additions: 9, deletions: 0 },
    ]);
  });
});

describe("buildDiffFileTreeUpdates", () => {
  it("adds a new file's directories before the file", () => {
    expect(buildDiffFileTreeUpdates(["README.md"], ["README.md", "src/lib/a.ts"])).toEqual([
      { type: "add", path: "src/" },
      { type: "add", path: "src/lib/" },
      { type: "add", path: "src/lib/a.ts" },
    ]);
  });

  it("removes files before their now-empty directories, deepest first", () => {
    expect(buildDiffFileTreeUpdates(["src/lib/a.ts", "src/b.ts"], ["src/b.ts"])).toEqual([
      { type: "remove", path: "src/lib/a.ts" },
      { type: "remove", path: "src/lib/", recursive: true },
    ]);
  });
});
