import { FileTree } from "@pierre/trees";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { DiffFileTree, type DiffFileTreeEntry } from "./DiffFileTree";

const FOLDERS = 300;

it("expands every folder without asking the tree about all folders for each one", async () => {
  // Two levels, so flattening empty folders cannot merge them into one.
  const entries: DiffFileTreeEntry[] = Array.from({ length: FOLDERS }, (_, index) => [
    { path: `package-${index}/a.ts`, status: "modified" as const },
    { path: `package-${index}/lib/b.ts`, status: "modified" as const },
  ]).flat();
  using getItem = vi.spyOn(FileTree.prototype, "getItem");
  await using _screen = await render(
    <div className="flex h-[600px] flex-col">
      <DiffFileTree entries={entries} onSelectFile={() => {}} ariaLabel="Changed files" />
    </div>,
  );
  const collapseAll = page.getByRole("button", { name: "Collapse all folders" });
  await expect.element(collapseAll).toBeVisible();
  await userEvent.click(collapseAll);
  const expandAll = page.getByRole("button", { name: "Expand all folders" });
  await expect.element(expandAll).toBeVisible();
  getItem.mockClear();
  await userEvent.click(expandAll);
  await expect.element(page.getByRole("button", { name: "Collapse all folders" })).toBeVisible();
  // Each of the expansions used to look up the folders again from the first one, so the lookups
  // grew with the square of the folder count (hundreds of thousands at 600 folders).
  expect(getItem.mock.calls.length).toBeLessThan(FOLDERS * 2 * 20);
});

it("draws compact rows with folder glyphs and no indent guides", async () => {
  await using _screen = await render(
    <div className="flex h-[400px] flex-col">
      <DiffFileTree
        entries={[
          { path: "src/lib/a.ts", status: "modified", additions: 3, deletions: 1 },
          { path: "src/b.ts", status: "added", additions: 5, deletions: 0 },
        ]}
        onSelectFile={() => {}}
        ariaLabel="Changed files"
      />
    </div>,
  );
  const row = (path: string) =>
    document
      .querySelector("file-tree-container")
      ?.shadowRoot?.querySelector<HTMLElement>(`button[data-item-path="${path}"]`) ?? null;
  await expect.poll(() => row("src/lib/a.ts")).not.toBeNull();
  const section = (path: string, name: string) =>
    row(path)!.querySelector<HTMLElement>(`[data-item-section="${name}"]`)!;
  const left = (path: string, name: string) => section(path, name).getBoundingClientRect().left;
  const folderGlyph = (path: string) =>
    getComputedStyle(section(path, "icon"), "::after").getPropertyValue("mask-image");
  const statusSquare = (path: string) =>
    getComputedStyle(section(path, "git").querySelector("span")!, "::before").getPropertyValue(
      "mask-image",
    );

  expect(row("src/")!.getBoundingClientRect().height).toBe(22);
  expect(row("src/lib/a.ts")!.getBoundingClientRect().height).toBe(22);
  expect(left("src/lib/", "icon") - left("src/", "icon")).toBe(12);
  expect(left("src/lib/a.ts", "icon") - left("src/lib/", "icon")).toBe(12);
  expect(section("src/", "icon").getBoundingClientRect().width).toBe(30);
  expect(left("src/", "content") - section("src/", "icon").getBoundingClientRect().right).toBe(4);
  for (const guide of row("src/lib/a.ts")!.querySelectorAll('[data-item-section="spacing-item"]')) {
    expect(getComputedStyle(guide).borderLeftWidth).toBe("0px");
  }
  expect(getComputedStyle(section("src/b.ts", "icon"), "::after").content).toBe("none");
  expect(section("src/", "decoration").textContent).toBe("+8 -1");
  expect(section("src/lib/a.ts", "decoration").textContent).toBe("+3 -1");
  expect(statusSquare("src/lib/a.ts")).toContain("data:image/svg+xml");
  expect(statusSquare("src/b.ts")).not.toBe(statusSquare("src/lib/a.ts"));
  expect(getComputedStyle(section("src/", "git")).visibility).toBe("hidden");

  const openGlyph = folderGlyph("src/lib/");
  expect(openGlyph).toContain("data:image/svg+xml");
  await userEvent.click(page.getByRole("button", { name: "Collapse all folders" }));
  await expect.poll(() => row("src/")?.getAttribute("aria-expanded")).toBe("false");
  expect(folderGlyph("src/")).toContain("data:image/svg+xml");
  expect(folderGlyph("src/")).not.toBe(openGlyph);
});
