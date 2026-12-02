import { useContextMenuPointer } from "../../contextMenuSource";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
  FileTreeRenameEvent,
} from "@pierre/trees";
import type { ContextMenuItem, EnvironmentId, ProjectEntry } from "@t3tools/contracts";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { T, useGT, useMessages } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, FilePlusIcon, FolderPlusIcon } from "lucide-react";
import { type Ref, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import {
  PIERRE_TREE_ITEM_HEIGHT,
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";

import { joinHostPath } from "./filePath";
import { isMarkdownPreviewFile } from "./filePreviewMode";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  onlyChildren,
  readExpandedDirectories,
  setAllDirectoriesExpanded,
  writeExpandedDirectories,
} from "./fileTreeExpansion";
import { buildFileTreePathUpdates, shouldRebuildFileTree } from "./fileTreePathReconciliation";
import { loadFileAncestors } from "./loadFileAncestors";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useFileDownload } from "./useFileDownload";
import { useProjectPathSearch } from "~/state/queries";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import {
  baseName,
  changedFilesForWorkspace,
  copyTextWithToast,
  fileTreeShortcutAction,
  fileTreeShortcutHint,
  hasChangedEntries,
  joinPath,
  parentPath,
  useFileActions,
  withSeparatorBefore,
  type FileTreeShortcutAction,
} from "./useFileActions";
import { isMacPlatform } from "~/lib/utils";
import { type PreviewAction, subscribePreviewAction } from "../preview/previewActionBus";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

interface FileBrowserPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  selectedPath: string | null;
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string) => void;
  onOpenFilePreview?: (relativePath: string) => void;
  /** Host-folder entries use absolute paths. Avoid full traversal: disable expand-all and search only
   * loaded folders. */
  hostFolder?: boolean;
  onRefreshSelectedFile?: () => void;
  workspaceMutationId: string | null;
  answersPanelFind?: boolean;
  onEntryMoved?: (fromPath: string, toPath: string) => void;
}

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function RefreshFilesButton(props: { isPending: boolean; onRefresh: () => void }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Refresh workspace files`}
          onClick={props.onRefresh}
        />
      }
      label={props.isPending ? gt`Refreshing…` : gt`Refresh files`}
    >
      <RefreshIcon refreshing={props.isPending} />
    </SharedTooltipTrigger>
  );
}

function FileSearchField({
  ref,
  ...props
}: {
  ariaLabel: string;
  name: string;
  onClose: () => void;
  onValueChange: (value: string) => void;
  ref: Ref<HTMLInputElement>;
  value: string;
}) {
  const gt = useGT();
  return (
    <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        ref={ref}
        type="text"
        role="searchbox"
        name={props.name}
        size="sm"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder={gt`Search files`}
        data-workspace-focus-default
        spellCheck={false}
        onChange={(event) => props.onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          if (props.value || event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            if (props.value) props.onClose();
            return;
          }
          props.onClose();
          event.currentTarget.blur();
        }}
      />
    </InputGroup>
  );
}

function buildTreeEntries(
  directoryEntries: readonly ProjectEntry[],
  searchEntries: readonly ProjectEntry[],
  searchPending: boolean,
  query: string,
) {
  const result = new Map(directoryEntries.map((entry) => [entry.path, entry]));
  if (query.trim() && !searchPending) {
    for (const entry of searchEntries) {
      if (!result.has(entry.path)) result.set(entry.path, entry);
      const segments = entry.path.split("/");
      for (let index = 1; index < segments.length; index++) {
        const path = segments.slice(0, index).join("/");
        if (!result.has(path)) result.set(path, { path, kind: "directory" });
      }
    }
  }
  const entries = [...result.values()];
  const entryKinds: ReadonlyMap<string, ProjectEntry["kind"]> = new Map(
    entries.map((entry) => [entry.path, entry.kind] as const),
  );
  const treePaths = entries.map(treePath);
  const directories = entries.filter((entry) => entry.kind === "directory");
  const directoryPaths = directories.map(treePath);
  // Expanding a folder lists it, and an ignored one such as `node_modules` can hold tens of
  // thousands, so expand all skips ignored folders. They still open by hand.
  const expandableDirectoryPaths = directories.filter((entry) => !entry.ignored).map(treePath);
  return { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths };
}

// A symlink to its own parent lists itself as an only child without end.
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onOpenFilePreview,
  onRefreshSelectedFile,
  workspaceMutationId,
  hostFolder = false,
  answersPanelFind = false,
  onEntryMoved,
}: FileBrowserPanelProps) {
  const panelPath = (relativePath: string) =>
    hostFolder ? joinHostPath(cwd, relativePath) : relativePath;
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const composerRef = useComposerHandleContext();
  const downloadFile = useFileDownload(environmentId);
  const {
    entries: directoryEntries,
    load,
    refresh,
    revalidate,
    ready,
    error,
    isPending,
    loadingDirectories,
  } = useDirectoryEntries(environmentId, cwd);
  const [query, setQuery] = useState("");
  const [expandAll, setExpandAll] = useState(false);
  const [reconcileTick, setReconcileTick] = useState(0);
  const lastReconcileTickRef = useRef(0);
  const pathSearch = useProjectPathSearch(
    { environmentId, cwd: hostFolder ? null : cwd, query: query.slice(0, 256) },
    200,
    undefined,
    messages,
  );
  const { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths } =
    buildTreeEntries(directoryEntries, pathSearch.entries, pathSearch.isPending, query);
  const entryKindsRef = useRef(entryKinds);
  const previousTreePathsRef = useRef<readonly string[] | null>(null);
  const syncingSelectionRef = useRef(false);
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);
  // Tree path of the revealed row. Folders restored or loaded later insert rows above it, so each
  // path update scrolls to it again until the user takes over the scroll position.
  const followedRevealRef = useRef<string | null>(null);
  const pendingCreateRef = useRef<{
    readonly placeholder: string;
    readonly kind: ProjectEntry["kind"];
  } | null>(null);
  const contextMenuPointer = useContextMenuPointer();

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController(
    hostFolder ? { mentionPath: (path: string) => joinHostPath(cwd, path) } : {},
  );

  const gitStatus = useEnvironmentQuery(
    hostFolder ? null : vcsEnvironment.status({ environmentId, input: { cwd } }),
  );
  const changedFiles = changedFilesForWorkspace(gitStatus.data, cwd);

  const fileActions = useFileActions({
    environmentId,
    cwd,
    onChanged: refresh,
    ...(onEntryMoved ? { onMoved: onEntryMoved } : {}),
  });
  const writable = fileActions.canWrite && !hostFolder;

  const handleRename = useStableCallback((event: FileTreeRenameEvent) => {
    const pending = pendingCreateRef.current;
    const promise =
      pending !== null && pending.placeholder === event.sourcePath
        ? ((pendingCreateRef.current = null),
          fileActions
            .create(
              parentPath(event.destinationPath),
              baseName(event.destinationPath),
              pending.kind,
            )
            .then((created) => created !== null))
        : fileActions.rename(event.sourcePath, baseName(event.destinationPath));
    void promise.then((ok) => {
      if (!ok) setReconcileTick((tick) => tick + 1);
    });
  });

  const { model } = useFileTree({
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    itemHeight: PIERRE_TREE_ITEM_HEIGHT,
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    labels: {
      renameItem: (name) => gt`New name for ${{ name }}`,
    },
    onSelectionChange: (selectedPaths) => {
      // Update drag selection even for reveals so subsequent drags cannot use stale paths.
      dragMention.handleSelectionChange(selectedPaths);
      if (syncingSelectionRef.current) return;
      if (dragMention.isDragInProgress()) {
        return;
      }
      const selectedPath = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (selectedPath && entryKindsRef.current.get(selectedPath) === "file") {
        treeSelectionPathRef.current = selectedPath;
        onOpenFile(panelPath(selectedPath));
      }
    },
    paths: [],
    renaming: {
      canRename: useStableCallback(() => writable),
      onRename: handleRename,
      onError: useStableCallback((description: string) => {
        toastManager.add({ type: "error", title: gt`Invalid name`, description });
      }),
    },
    renderRowDecoration: ({ item, row }) => {
      const path = item.path.replace(/\/$/, "");
      const open = row.kind === "directory" && row.isExpanded;
      // Pierre calls this for the rows it renders, which is the only sign of what is on screen.
      revalidateDirectory(open ? path : path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      return open && loadingDirectoriesRef.current.has(path)
        ? { icon: "t3-tree-icon-loading", title: gt`Loading…` }
        : null;
    },
    search: false,
    onSearchChange: (value) => setQuery(value ?? ""),
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });

  const entryKindOf = (path: string): ProjectEntry["kind"] =>
    entryKindsRef.current.get(path) ?? "file";
  /** The selection when it holds `anchor`, otherwise `anchor` alone, as in VS Code. */
  const actionPaths = (anchor: string | null): string[] => {
    const selected = model
      .getSelectedPaths()
      .map((path) => path.replace(/\/$/, ""))
      .filter((path) => path !== "" && path !== pendingCreateRef.current?.placeholder);
    return anchor === null
      ? selected
      : selected.includes(anchor) && selected.length > 1
        ? selected
        : [anchor];
  };
  const folderFor = (anchor: string | null) =>
    anchor === null ? "" : entryKindOf(anchor) === "directory" ? anchor : parentPath(anchor);

  const startCreate = (parent: string, kind: ProjectEntry["kind"]) => {
    if (!writable) return;
    if (model.isSearchOpen() || query.trim()) {
      setQuery("");
      model.closeSearch();
    }
    if (parent !== "") void load(parent);
    const placeholder = joinPath(parent, " ");
    const placeholderTreePath = kind === "directory" ? `${placeholder}/` : placeholder;
    pendingCreateRef.current = { placeholder, kind };
    if (model.getItem(placeholderTreePath) === null) model.add(placeholderTreePath);
    model.startRenaming(placeholderTreePath, { removeIfCanceled: true });
  };

  const runTreeAction = async (action: string, anchor: string | null) => {
    const paths = actionPaths(anchor);
    const first = paths[0];
    const handlers: Record<string, () => unknown> = {
      "new-file": () => startCreate(folderFor(anchor), "file"),
      "new-folder": () => startCreate(folderFor(anchor), "directory"),
      cut: () => paths.length > 0 && writable && fileActions.copyToClipboard(paths, "cut"),
      copy: () => paths.length > 0 && fileActions.copyToClipboard(paths, "copy"),
      paste: () => writable && fileActions.paste(folderFor(anchor ?? first ?? null)),
      duplicate: () => writable && fileActions.duplicate(paths),
      "copy-path": () => fileActions.copyPaths(paths.map((p) => joinHostPath(cwd, p))),
      "copy-relative-path": () => fileActions.copyPaths(paths),
      rename: () =>
        writable &&
        first !== undefined &&
        paths.length === 1 &&
        model.startRenaming(entryKindOf(first) === "directory" ? `${first}/` : first),
      delete: () => writable && fileActions.trash(paths),
      discard: () => writable && fileActions.discard(paths),
    };
    const handler = handlers[action];
    if (!handler) return false;
    await handler();
    return true;
  };

  const createMenuItems = (): ContextMenuItem[] => [
    { id: "new-file", label: gt`New File…`, disabled: !writable },
    { id: "new-folder", label: gt`New Folder…`, disabled: !writable },
  ];

  const shortcutItem = (
    id: FileTreeShortcutAction,
    label: string,
    disabled: boolean,
    extra?: Partial<ContextMenuItem>,
  ): ContextMenuItem => ({ id, label, detail: fileTreeShortcutHint(id), disabled, ...extra });

  const pasteMenuItem = (separatorBefore = false) =>
    shortcutItem(
      "paste",
      gt({ context: "verb, pastes copied files" })`Paste`,
      !writable || !fileActions.canPaste,
      separatorBefore ? { separatorBefore: true } : undefined,
    );

  const showEntryContextMenu = useStableCallback(
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
      const relativePath = item.path.replace(/\/$/, "");
      if (relativePath === pendingCreateRef.current?.placeholder) {
        context.close();
        return;
      }
      const anchorRect = context.anchorElement.getBoundingClientRect();
      const { pointerIsFresh, position, source } = contextMenuPointer.resolve({
        x: anchorRect.left,
        y: anchorRect.bottom,
      });
      // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
      context.close({ restoreFocus: !pointerIsFresh });
      const targets = actionPaths(relativePath);
      const hasTargets = targets.length > 0;
      const canOpenPreview =
        onOpenFilePreview !== undefined &&
        entryKindsRef.current.get(relativePath) === "file" &&
        isMarkdownPreviewFile(relativePath);
      void fileActions.showContextMenu({
        fileTarget: {
          environmentId,
          filePath: relativePath,
          workspaceRoot: cwd,
          isDirectory: item.kind === "directory",
        },
        position,
        ...(source && { source }),
        absolutePaths: targets.map((path) => joinHostPath(cwd, path)),
        relativePaths: targets,
        buildItems: (fileMenuItems) => [
          ...createMenuItems(),
          ...withSeparatorBefore([
            ...(canOpenPreview ? [{ id: "open-preview", label: gt`Open preview` }] : []),
            ...fileMenuItems,
            ...(downloadFile && item.kind !== "directory"
              ? [{ id: "download", label: gt({ context: "verb, saves a file" })`Download` }]
              : []),
          ]),
          shortcutItem(
            "cut",
            gt({ context: "verb, moves files on paste" })`Cut`,
            !writable || !hasTargets,
            { separatorBefore: true },
          ),
          shortcutItem(
            "copy",
            gt({ context: "verb, copies files to paste elsewhere" })`Copy`,
            hostFolder || !hasTargets,
          ),
          pasteMenuItem(),
          {
            id: "duplicate",
            label: gt({ context: "verb, copies a file next to itself" })`Duplicate`,
            disabled: !writable || !hasTargets,
          },
          ...fileActions.copyPathItems(!hasTargets, !hasTargets, true),
          { id: "copy-mention", label: gt`Copy mention` },
          { id: "add-to-chat", label: gt`Add to chat` },
          shortcutItem("rename", gt`Rename…`, !writable || targets.length !== 1, {
            separatorBefore: true,
          }),
          shortcutItem(
            "delete",
            gt({ context: "verb, moves files to the Trash" })`Delete`,
            !writable || !hasTargets,
            { destructive: true },
          ),
          fileActions.discardItem(!writable || !hasChangedEntries(targets, changedFiles)),
        ],
        onAction: async (clicked) => {
          if (await runTreeAction(clicked, relativePath)) return;
          if (clicked === "open-preview") onOpenFilePreview?.(panelPath(relativePath));
          else if (clicked === "download") downloadFile?.(cwd, relativePath);
          else if (clicked === "copy-mention") {
            await copyTextWithToast(
              serializeComposerFileLink(panelPath(relativePath)),
              gt`Failed to copy mention`,
            );
          } else if (clicked === "add-to-chat") {
            const mention = serializeComposerFileLink(panelPath(relativePath));
            const composer = composerRef?.current;
            if (!composer?.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true })) {
              toastManager.add({
                type: "error",
                title: gt`Unable to add to chat`,
                description: composer
                  ? gt`The chat isn't ready to accept input right now.`
                  : gt`Open a chat for this project and try again.`,
              });
            }
          }
        },
      });
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wires context menu and refreshes row decorations on the imperative Pierre tree model
  useEffect(() => {
    loadingDirectoriesRef.current = loadingDirectories;
    model.setComposition({
      contextMenu: {
        triggerMode: "right-click",
        onOpen: showEntryContextMenu,
      },
    });
  }, [loadingDirectories, model, showEntryContextMenu]);
  const search = useFileTreeSearch(model);
  // Pierre restores the unfiltered tree when a search has no matches.
  const hasNoSearchMatches = search.value.trim().length > 0 && search.matchingPaths.length === 0;
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, expandableDirectoryPaths),
  );
  const toggleAllDirectories = () => {
    const expanded = !(expandAll || allDirectoriesExpanded);
    setExpandAll(expanded);
    setAllDirectoriesExpanded(
      model,
      expanded ? expandableDirectoryPaths : directoryPaths,
      expanded,
    );
  };
  const closeSearch = () => {
    setQuery("");
    search.close();
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  };
  const onPanelAction = useEffectEvent((action: PreviewAction) => {
    // Hidden panel tabs stay mounted; only the visible Files tab answers.
    if (action === "find" && searchInputRef.current?.getClientRects().length) focusSearch();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the panel find command, which fires while focus is anywhere in the right panel
  useEffect(() => {
    if (!answersPanelFind) return;
    return subscribePreviewAction(onPanelAction);
  }, [answersPanelFind]);
  const expandedPathsRef = useRef(new Set<string>());
  const expansionRoot = `${environmentId}:${cwd}`;
  // Folders expanded when the panel last unmounted; each reopens once lazy loading lists it.
  const [pendingExpandedPaths] = useState(() => new Set(readExpandedDirectories(expansionRoot)));
  // Folders just opened and not listed yet, with how many only-child folders may open below each.
  // Pierre merges such a chain into one row that takes its open state from the last folder.
  const openingPathsRef = useRef(new Map<string, number>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the Pierre tree model to load directories as they are expanded
  useEffect(() => {
    const currentPaths = new Set(directoryPaths);
    for (const path of expandedPathsRef.current) {
      if (!currentPaths.has(path)) expandedPathsRef.current.delete(path);
    }
    for (const path of openingPathsRef.current.keys()) {
      if (!currentPaths.has(path)) openingPathsRef.current.delete(path);
    }
    let childrenByParent: ReadonlyMap<string, ProjectEntry | null> | null = null;
    const openOnlyChild = (path: string) => {
      const remaining = openingPathsRef.current.get(path);
      if (remaining === undefined) return;
      if (childrenByParent === null) childrenByParent = onlyChildren(directoryEntries);
      const child = childrenByParent.get(path.replace(/\/$/, ""));
      if (child === undefined) return;
      // Like expand all, leave an ignored folder such as `node_modules` to open by hand.
      const opensChild =
        child?.kind === "directory" &&
        (!child.ignored ||
          directoryEntries.some((entry) => entry.ignored && treePath(entry) === path));
      if (!opensChild || remaining === 0) {
        openingPathsRef.current.delete(path);
        return;
      }
      const childItem = model.getItem(treePath(child));
      // The listing reaches the tree after this effect, which notifies again.
      if (!childItem || !("expand" in childItem)) return;
      openingPathsRef.current.delete(path);
      if (childItem.isExpanded()) return;
      openingPathsRef.current.set(treePath(child), remaining - 1);
      childItem.expand();
    };
    // Restoring calls item.expand(), which notifies subscribers synchronously.
    const loadExpanded = coalesceReentrantCalls(() => {
      if (model.isSearchOpen()) return;
      let changed = false;
      for (const path of directoryPaths) {
        const item = model.getItem(path);
        const restored = item?.isDirectory() && pendingExpandedPaths.delete(path);
        if (restored && item && "expand" in item) item.expand();
        if (item?.isDirectory() && "isExpanded" in item && item.isExpanded()) {
          if (!expandedPathsRef.current.has(path)) {
            expandedPathsRef.current.add(path);
            changed = true;
            if (!restored && !openingPathsRef.current.has(path)) {
              openingPathsRef.current.set(path, MAX_FOLDERS_OPENED_WITH_PARENT);
            }
            void load(path.replace(/\/$/, ""));
          }
          openOnlyChild(path);
        } else {
          if (item?.isDirectory() && expandedPathsRef.current.has(path)) setExpandAll(false);
          openingPathsRef.current.delete(path);
          if (expandedPathsRef.current.delete(path)) changed = true;
        }
      }
      if (changed) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...pendingExpandedPaths,
        ]);
      }
    });
    loadExpanded();
    return model.subscribe(loadExpanded);
  }, [directoryEntries, directoryPaths, expansionRoot, load, model, pendingExpandedPaths]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes ignored-file status into the imperative Pierre tree model
  useEffect(() => {
    model.setGitStatus(
      entries
        .filter((entry) => entry.ignored)
        .map((entry) => ({
          path: treePath(entry),
          status: "ignored",
        })),
    );
  }, [entries, model]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected file's ancestor directories and aborts on cleanup
  useEffect(() => {
    if (!selectedPath) return;
    const controller = new AbortController();
    void loadFileAncestors(selectedPath, load, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [load, selectedPath]);
  const stopFollowingReveal = () => {
    followedRevealRef.current = null;
  };
  const handleSearchValueChange = (value: string) => {
    setQuery(value);
    if (value.trim().length === 0) {
      search.close();
      return;
    }
    search.setValue(value);
  };
  const refreshDirectories = () => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
  };
  const handleRefresh = () => {
    refreshDirectories();
    if (query.trim()) pathSearch.refresh();
    onRefreshSelectedFile?.();
  };

  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: () => {
      refreshDirectories();
      if (query.trim()) pathSearch.refresh();
    },
    resourceKey: `files:${environmentId}:${cwd}`,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies tree path changes to the imperative Pierre tree model as a reset or batch update
  useEffect(() => {
    if (!ready) return;
    const forceReset = lastReconcileTickRef.current !== reconcileTick;
    lastReconcileTickRef.current = reconcileTick;
    if (!forceReset && previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    const previousTreePaths = previousTreePathsRef.current;
    previousTreePathsRef.current = treePaths;
    if (previousTreePaths === null) {
      model.resetPaths(treePaths);
      return;
    }
    const updates = buildFileTreePathUpdates(previousTreePaths, treePaths);
    if (forceReset || shouldRebuildFileTree(previousTreePaths, treePaths, updates)) {
      // A reset keeps old search matches, so search closes first and recomputes afterwards.
      const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
      if (activeSearch !== null) model.closeSearch();
      model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] });
      if (activeSearch !== null) model.setSearch(activeSearch);
    } else if (updates.length > 0) {
      const applied = updates.filter((op) =>
        op.type === "add"
          ? model.getItem(op.path) === null
          : op.type === "remove"
            ? model.getItem(op.path) !== null
            : true,
      );
      if (applied.length > 0) model.batch(applied);
    } else {
      return;
    }
    if (followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" });
    }
  }, [ready, entryKinds, model, reconcileTick, treePaths]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands every directory in the Pierre tree model while expand-all is on and no search is active
  useEffect(() => {
    if (expandAll && !query.trim())
      setAllDirectoriesExpanded(model, expandableDirectoryPaths, true);
  }, [expandableDirectoryPaths, expandAll, model, query]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals an externally selected path in the Pierre tree model by expanding, selecting and scrolling
  useEffect(() => {
    if (!selectedPath) {
      handledRevealRef.current = null;
      followedRevealRef.current = null;
      return;
    }
    const selectedKind = entryKinds.get(selectedPath);
    if (selectedKind === undefined) {
      handledRevealRef.current = null;
      return;
    }
    const revealRequest = { path: selectedPath, revealId: selectedPathRevealId };
    const handledReveal = handledRevealRef.current;
    // Refresh rebuilds treePaths; replaying handled reveals would close search and steal focus.
    if (
      handledReveal?.path === revealRequest.path &&
      handledReveal.revealId === revealRequest.revealId
    ) {
      return;
    }
    const selectedTreePath = selectedKind === "directory" ? `${selectedPath}/` : selectedPath;
    const selectedItem = model.getItem(selectedTreePath);
    if (!selectedItem) return;

    // Reveal only external selections; tree selections are visible and re-revealing would close search.
    const selectedInTree = model
      .getSelectedPaths()
      .some((path) => path.replace(/\/$/, "") === selectedPath);
    if (selectedInTree && treeSelectionPathRef.current === selectedPath) {
      treeSelectionPathRef.current = null;
      handledRevealRef.current = revealRequest;
      followedRevealRef.current = null;
      return;
    }
    treeSelectionPathRef.current = null;
    handledRevealRef.current = revealRequest;

    syncingSelectionRef.current = true;
    setQuery("");
    model.closeSearch();
    for (const path of model.getSelectedPaths()) {
      model.getItem(path)?.deselect();
    }

    // Directory paths include trailing slashes; ancestor lookups must match.
    const segments = selectedPath.split("/");
    let ancestorPath = "";
    for (const segment of segments.slice(0, -1)) {
      ancestorPath = ancestorPath ? `${ancestorPath}/${segment}` : segment;
      const item = model.getItem(`${ancestorPath}/`) ?? model.getItem(ancestorPath);
      if (item && "expand" in item) item.expand();
    }

    if ("expand" in selectedItem) selectedItem.expand();
    selectedItem.select();
    model.scrollToPath(selectedTreePath, {
      focus: true,
      offset: "center",
    });
    followedRevealRef.current = selectedTreePath;
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
  }, [entryKinds, model, selectedPath, selectedPathRevealId]);

  const handleTreeShortcut = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const path = event.nativeEvent.composedPath();
    if (path[0] instanceof HTMLInputElement) return false;
    const fromTree = path.some(
      (node) => node instanceof HTMLElement && node.localName === "file-tree-container",
    );
    if (!fromTree) return false;
    const action = fileTreeShortcutAction(event);
    if (action === null) return false;
    // Pierre's own row handlers never see these keys, so the tree keeps its focus and selection.
    event.preventDefault();
    event.stopPropagation();
    const focused = model.getFocusedPath()?.replace(/\/$/, "") ?? null;
    void runTreeAction(action, focused);
    return true;
  };

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
      data-panel-find-responder={answersPanelFind ? "" : undefined}
      // Capture runs before the tree's shadow-internal row handler opens the menu.
      onContextMenuCapture={(event) => contextMenuPointer.capture(event)}
      // Capture dragstart before the tree selects the row so selection sees the drag flag.
      onDragStartCapture={(event) => dragMention.handleDragStart(event.nativeEvent)}
      onDragEnd={() => dragMention.handleDragEnd((path) => model.getItem(path)?.deselect())}
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      onKeyDown={(event) => {
        stopFollowingReveal();
        if (handleTreeShortcut(event)) return;
        const isModPressed = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
        if (!isModPressed || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f")
          return;
        event.preventDefault();
        focusSearch();
      }}
    >
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <RefreshFilesButton isPending={isPending} onRefresh={handleRefresh} />
        {hostFolder
          ? null
          : (
              [
                { kind: "file", label: gt`New file`, Icon: FilePlusIcon },
                { kind: "directory", label: gt`New folder`, Icon: FolderPlusIcon },
              ] as const
            ).map(({ kind, label, Icon }) => (
              <SharedTooltipTrigger
                key={kind}
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={label}
                    disabled={!writable}
                    onClick={() =>
                      startCreate(
                        folderFor(model.getFocusedPath()?.replace(/\/$/, "") ?? null),
                        kind,
                      )
                    }
                  />
                }
                label={label}
              >
                <Icon className="size-3.5" />
              </SharedTooltipTrigger>
            ))}
        <FileSearchField
          ref={searchInputRef}
          name="project-files-search"
          ariaLabel={gt`Search ${{ projectName }} files`}
          value={search.value}
          onValueChange={handleSearchValueChange}
          onClose={closeSearch}
        />
        {directoryPaths.length > 0 && !hostFolder ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={
                  expandAll || allDirectoriesExpanded
                    ? gt`Collapse all folders`
                    : gt`Expand all folders`
                }
                onClick={toggleAllDirectories}
              />
            }
            label={
              expandAll || allDirectoriesExpanded
                ? gt`Collapse all folders`
                : gt`Expand all folders`
            }
          >
            {allDirectoriesExpanded ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {error || pathSearch.error ? (
        <button
          type="button"
          onClick={handleRefresh}
          className="p-4 text-left text-xs leading-relaxed text-destructive"
        >
          {gt`${{ error: error ?? pathSearch.error }} Click to retry.`}
        </button>
      ) : null}
      {query.trim() && pathSearch.truncated && !pathSearch.isPending ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          <T>More matches available. Refine your search.</T>
        </div>
      ) : null}
      {(!ready || pathSearch.isPending) && (
        <div
          role="status"
          className={
            entries.length > 0 && !hasNoSearchMatches
              ? "sr-only"
              : "px-3 py-1 text-xs text-muted-foreground"
          }
        >
          <T>Loading files…</T>
        </div>
      )}
      {hasNoSearchMatches ? (
        ready && !isPending && !pathSearch.isPending && !error && !pathSearch.error ? (
          <div role="status" className="px-3 py-4 text-xs text-muted-foreground">
            <T>No matching files.</T>
          </div>
        ) : null
      ) : (
        <FileTree
          model={model}
          aria-label={gt`${{ projectName }} files`}
          className="min-h-0 flex-1 overflow-hidden"
          onClickCapture={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.altKey ||
              dragMention.isDragInProgress()
            ) {
              return;
            }
            // Pierre emits no change for its sole selected row; read before the click to avoid double opens.
            const selected = model.getSelectedPaths();
            const path = selected.length === 1 ? selected[0] : undefined;
            if (!path || entryKindsRef.current.get(path) !== "file") return;
            const clickedSelectedRow = event.nativeEvent
              .composedPath()
              .some(
                (node) =>
                  node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
              );
            if (!clickedSelectedRow) return;
            treeSelectionPathRef.current = path;
            onOpenFile(panelPath(path));
          }}
          onContextMenu={(event) => {
            const onRow = event.nativeEvent
              .composedPath()
              .some((node) => node instanceof HTMLElement && node.hasAttribute("data-item-path"));
            const api = onRow || hostFolder ? undefined : readLocalApi();
            if (!api) return;
            event.preventDefault();
            const { position, source } = contextMenuPointer.resolve({
              x: event.clientX,
              y: event.clientY,
            });
            void api.contextMenu
              .show([...createMenuItems(), pasteMenuItem(true)], position, source)
              .then((clicked) => (clicked !== null ? runTreeAction(clicked, null) : undefined));
          }}
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
        />
      )}
    </div>
  );
}
