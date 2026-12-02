import type { CSSProperties, PointerEvent } from "react";

export const PIERRE_TREE_ITEM_HEIGHT = 22;

const lucideMask = (path: string, square = false) =>
  `url("data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'>${square ? "<rect width='18' height='18' x='3' y='3' rx='2'/>" : ""}<path d='${path}'/></svg>`,
  )}")`;

// Lucide Folder/FolderOpen and Square Plus/Minus/Dot/ArrowRight icons (ISC license).
// Pierre draws only a chevron for folders; sticky ancestors omit aria-expanded, so only "false" is closed.
export const PIERRE_TREE_UNSAFE_CSS = `
  :host {
    --trees-item-row-gap-override: 4px;
    --trees-level-gap-override: 12px;
    --trees-bg-override: transparent;
    --trees-selected-bg-override: color-mix(in srgb, currentColor 12%, transparent);
    --trees-hover-bg-override: color-mix(in srgb, currentColor 7%, transparent);
    --trees-border-color-override: color-mix(in srgb, currentColor 14%, transparent);
    --trees-font-family-override: var(--font-sans);
    --trees-font-size-override: 0.75rem;
  }
  [data-truncate-content='visible'] { overflow: hidden; text-overflow: ellipsis; }
  [data-truncate-marker] { display: none; }
  [data-item-section='spacing'] { padding-left: 0; margin-right: calc(var(--trees-item-row-gap) * -1); }
  [data-item-section='spacing-item'] { width: var(--trees-level-gap); margin: 0; border: 0; }
  [data-item-type='folder'] > [data-item-section='icon'] { width: auto; gap: 2px; }
  [data-item-type='folder'] > [data-item-section='icon']::after,
  [data-item-git-status] > [data-item-section='git'] > span::before {
    content: ''; flex-shrink: 0; width: 12px; height: 12px; mask: center / contain no-repeat;
  }
  [data-item-type='folder'] > [data-item-section='icon']::after { background-color: currentColor; mask-image: ${lucideMask("m6 14 1.5-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.54 6a2 2 0 0 1-1.95 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2")}; }
  [data-item-type='folder'][aria-expanded='false'] > [data-item-section='icon']::after { mask-image: ${lucideMask("M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z")}; }
  svg[data-icon-name='file-tree-icon-chevron'] { opacity: 0.7; }
  [data-item-git-status] > [data-item-section='git'] > span { font-size: 0; }
  [data-item-git-status] > [data-item-section='git'] > span::before { background-color: var(--trees-fg-muted); }
  :is([data-item-git-status='added'], [data-item-git-status='untracked']) > [data-item-section='git'] > span::before { mask-image: ${lucideMask("M8 12h8M12 8v8", true)}; }
  [data-item-git-status='deleted'] > [data-item-section='git'] > span::before { mask-image: ${lucideMask("M8 12h8", true)}; }
  [data-item-git-status='modified'] > [data-item-section='git'] > span::before { mask-image: ${lucideMask("M12 12h.01", true)}; }
  [data-item-git-status='renamed'] > [data-item-section='git'] > span::before { mask-image: ${lucideMask("M8 12h8m-4-4 4 4-4 4", true)}; }
  button[data-type='item'], button[data-type='item']::before { border-radius: var(--radius-md); }
  svg[data-icon-name='t3-tree-icon-loading'] { opacity: 0.6; }
  @media (prefers-reduced-motion: no-preference) {
    svg[data-icon-name='t3-tree-icon-loading'] { animation: t3-tree-spin 1s linear infinite; }
  }
  @keyframes t3-tree-spin { to { transform: rotate(360deg); } }
`;

export function pierreTreeStyle(colorScheme: "light" | "dark"): CSSProperties {
  return {
    colorScheme,
    ["--trees-fg-override" as string]: "var(--contrast-foreground)",
    ["--trees-fg-muted-override" as string]: "var(--contrast-muted-foreground)",
    ["--trees-status-ignored-override" as string]: "var(--contrast-muted-foreground)",
  };
}

// Clipped labels are unreadable and the tree cannot scroll sideways, so a clipped row gets its full name as a native tooltip.
export function titleClippedPierreTreeRow(event: PointerEvent<HTMLElement>) {
  const row = event.nativeEvent
    .composedPath()
    .find(
      (node): node is HTMLElement =>
        node instanceof HTMLElement && node.matches("button[data-type='item']"),
    );
  if (!row) return;
  const label = row.getAttribute("aria-label");
  const clipped = Array.from(
    row.querySelectorAll<HTMLElement>("[data-truncate-content='visible']"),
  ).some((element) => element.scrollWidth > element.clientWidth);
  if (label && clipped) row.title = label;
  else row.removeAttribute("title");
}
