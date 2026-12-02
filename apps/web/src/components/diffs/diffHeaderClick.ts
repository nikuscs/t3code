export function getDiffHeaderClickAction(event: MouseEvent) {
  const path = event.composedPath();
  // Controls own their actions; handling the chevron here too would toggle twice.
  for (const node of path) {
    if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) return null;
  }
  const filePath = getDiffHeaderFilePath(path);
  if (filePath) return { type: "open" as const, filePath };

  const header = path.find(
    (node): node is HTMLElement =>
      node instanceof HTMLElement && node.hasAttribute("data-diffs-header"),
  );
  const fileKey = header ? getDiffHeaderFileKey(header) : null;
  return fileKey ? { type: "toggle" as const, fileKey } : null;
}

export function getDiffHeaderFileKey(header: HTMLElement) {
  const root = header.getRootNode();
  // Pierre renders the prefix through a slot; its React controls live on the shadow host.
  return root instanceof ShadowRoot
    ? (root.host.querySelector("[data-diff-file-key]")?.getAttribute("data-diff-file-key") ?? null)
    : null;
}

export function getDiffHeaderFilePath(path: ReadonlyArray<EventTarget>) {
  for (const node of path) {
    if (!(node instanceof HTMLElement)) continue;
    const filePath =
      node.getAttribute("data-diff-file-path") ??
      (node.hasAttribute("data-title") ? node.textContent : null);
    if (filePath) return filePath;
  }
  return null;
}
