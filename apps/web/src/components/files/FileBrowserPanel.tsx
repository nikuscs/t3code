import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { m } from "~/i18n/messages";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
} from "@pierre/trees";
import type {
  ContextMenuItem,
  ContextMenuSource,
  EnvironmentId,
  ProjectEntry,
} from "@t3tools/contracts";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, FilePlusIcon, FolderPlusIcon } from "lucide-react";
import { useAtomMount, useAtomSubscribe } from "@effect/atom-react";
import { type Ref, useEffect, useEffectEvent, useRef, useState } from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { useFileContextMenu, type FileContextMenuAction } from "~/fileContextMenu";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import {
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
import { projectEnvironment } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";
import { vcsEnvironment } from "~/state/vcs";
import {
  baseName,
  entriesWithChanges,
  entryNameProblem,
  fileTreeShortcutAction,
  fileTreeShortcutHint,
  type EntryNameProblem,
  type FileTreeShortcutAction,
  joinPath,
  parentPath,
  workspaceRelativeChangedFiles,
} from "./fileActions.logic";
import { useFileClipboard } from "./fileClipboard";
import { InlineEntryNameField } from "./InlineEntryNameField";
import { type FileActionTarget, useFileActions } from "./useFileActions";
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
  /** A file action renamed or moved an entry, so views of the old path can follow it. */
  onEntryMoved?: (fromPath: string, toPath: string) => void;
}

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

type InlineEdit =
  | { readonly mode: "rename"; readonly path: string; readonly kind: ProjectEntry["kind"] }
  | { readonly mode: "create"; readonly parent: string; readonly kind: ProjectEntry["kind"] };

// The row a new entry's name field covers; a space sorts it first among its siblings.
const PENDING_ENTRY_NAME = " ";

type TreeMenuAction =
  | "new-file"
  | "new-folder"
  | "cut"
  | "copy"
  | "paste"
  | "duplicate"
  | "copy-relative-path"
  | "rename"
  | "delete"
  | "discard";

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
  const fileContextMenu = useFileContextMenu(environmentId);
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
  const containerRef = useRef<HTMLDivElement>(null);
  const [inlineEdit, setInlineEdit] = useState<InlineEdit | null>(null);
  // A path a file action created or moved, selected once the refreshed listing holds it.
  const pendingRevealRef = useRef<string | null>(null);
  const pendingEntry: ProjectEntry | null =
    inlineEdit?.mode === "create"
      ? { path: joinPath(inlineEdit.parent, PENDING_ENTRY_NAME), kind: inlineEdit.kind }
      : null;
  const listedEntries = pendingEntry ? [...directoryEntries, pendingEntry] : directoryEntries;
  const pathSearch = useProjectPathSearch(
    { environmentId, cwd: hostFolder ? null : cwd, query: query.slice(0, 256) },
    200,
    undefined,
    messages,
  );
  const { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths } =
    buildTreeEntries(listedEntries, pathSearch.entries, pathSearch.isPending, query);
  const entryKindsRef = useRef(entryKinds);
  const previousTreePathsRef = useRef<readonly string[] | null>(null);
  const syncingSelectionRef = useRef(false);
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);
  // Tree path of the revealed row. Folders restored or loaded later insert rows above it, so each
  // path update scrolls to it again until the user takes over the scroll position.
  const followedRevealRef = useRef<string | null>(null);

  // Shadow-DOM row rects are unreliable; capture the composed contextmenu event's viewport position.
  const contextMenuPointerRef = useRef<{
    x: number;
    y: number;
    at: number;
    source: ContextMenuSource;
  } | null>(null);
  // Pierre keeps the first options it was given; the menu handler is defined further down.
  const openEntryMenuRef = useRef<
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => void
  >((_item, context) => context.close());

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController(
    hostFolder ? { mentionPath: (path: string) => joinHostPath(cwd, path) } : {},
  );
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => openEntryMenuRef.current(item, context),
      },
    },
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- makes the Pierre tree model re-render row decorations when loading directories change
  useEffect(() => {
    if (loadingDirectoriesRef.current === loadingDirectories) return;
    loadingDirectoriesRef.current = loadingDirectories;
    model.setComposition(model.getComposition());
  }, [loadingDirectories, model]);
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
  const mac = isMacPlatform(navigator.platform);
  const fileActions = useFileActions({
    environmentId,
    cwd,
    onChanged: () => refreshDirectories(),
    onReveal: (path) => {
      // The refresh only re-reads folders on screen; the destination may be collapsed.
      revalidate(parentPath(path));
      void loadFileAncestors(path, load, { signal: new AbortController().signal });
      pendingRevealRef.current = path;
    },
    ...(onEntryMoved ? { onMoved: onEntryMoved } : {}),
  });
  const writable = fileActions.canWrite && !hostFolder;
  const clipboard = useFileClipboard(environmentId, cwd);
  const gitStatus = useEnvironmentQuery(
    hostFolder ? null : vcsEnvironment.status({ environmentId, input: { cwd } }),
  );
  const changedFiles = gitStatus.data?.isRepo
    ? workspaceRelativeChangedFiles(
        gitStatus.data.workingTree.files.map((file) => file.path),
        gitStatus.data.workingTree.rootPath ?? cwd,
        cwd,
      )
    : new Set<string>();

  // Every connected client refreshes its tree when any of them changes this workspace's files.
  const entryChangesAtom = projectEnvironment.entryChanges({ environmentId, input: { cwd } });
  useAtomMount(entryChangesAtom);
  useAtomSubscribe(entryChangesAtom, (result) => {
    if (AsyncResult.isSuccess(result)) refreshDirectories();
  });

  const entryKindOf = (path: string): ProjectEntry["kind"] =>
    entryKindsRef.current.get(path) ?? "file";
  /** The selection when it holds `anchor`, otherwise `anchor` alone, as in VS Code. */
  const actionTargets = (anchor: string | null): FileActionTarget[] => {
    const selected = model
      .getSelectedPaths()
      .map((path) => path.replace(/\/$/, ""))
      .filter((path) => path !== "" && baseName(path) !== PENDING_ENTRY_NAME);
    const paths =
      anchor === null
        ? selected
        : selected.includes(anchor) && selected.length > 1
          ? selected
          : [anchor];
    return paths.map((path) => ({ path, kind: entryKindOf(path) }));
  };
  const folderFor = (anchor: string | null) =>
    anchor === null ? "" : entryKindOf(anchor) === "directory" ? anchor : parentPath(anchor);

  const startCreate = (parent: string, kind: ProjectEntry["kind"]) => {
    if (!writable) return;
    if (model.isSearchOpen() || query.trim()) closeSearch();
    if (parent !== "") {
      void loadFileAncestors(joinPath(parent, PENDING_ENTRY_NAME), load, {
        signal: new AbortController().signal,
      });
      const segments = parent.split("/");
      for (let index = 1; index <= segments.length; index++) {
        const folder = model.getItem(`${segments.slice(0, index).join("/")}/`);
        if (folder && "expand" in folder) folder.expand();
      }
    }
    setInlineEdit({ mode: "create", parent, kind });
  };

  const nameProblemMessage = (problem: EntryNameProblem, name: string) =>
    problem === "empty"
      ? gt`A name is required.`
      : problem === "taken"
        ? gt`${{ name }} already exists here.`
        : gt`${{ name }} isn't a valid name.`;

  const copyText = async (text: string, failureTitle: string) => {
    try {
      await writeTextToClipboard(text);
    } catch (error) {
      toastManager.add({
        type: "error",
        title: failureTitle,
        description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
      });
    }
  };

  const runTreeAction = async (
    action: TreeMenuAction | FileTreeShortcutAction | "copy-path",
    anchor: string | null,
  ) => {
    const targets = actionTargets(anchor);
    const paths = targets.map((target) => target.path);
    const first = targets[0];
    switch (action) {
      case "new-file":
      case "new-folder":
        startCreate(folderFor(anchor), action === "new-file" ? "file" : "directory");
        return;
      case "cut":
      case "copy":
        if (paths.length > 0 && (action === "copy" || writable))
          fileActions.copyToClipboard(paths, action);
        return;
      case "paste":
        if (writable) await fileActions.paste(folderFor(anchor ?? first?.path ?? null));
        return;
      case "duplicate":
        if (writable) await fileActions.duplicate(paths);
        return;
      case "copy-path":
        if (paths.length > 0)
          await copyText(
            paths.map((path) => joinHostPath(cwd, path)).join("\n"),
            gt`Failed to copy path`,
          );
        return;
      case "copy-relative-path":
        if (paths.length > 0) await copyText(paths.join("\n"), gt`Failed to copy path`);
        return;
      case "rename":
        if (writable && first && targets.length === 1)
          setInlineEdit({ mode: "rename", path: first.path, kind: first.kind });
        return;
      case "delete":
        if (writable && targets.length > 0) await fileActions.trash(targets);
        return;
      case "discard":
        if (writable && targets.length > 0) await fileActions.discard(targets);
        return;
    }
  };

  const fileActionMenuItems = (anchor: string | null) => {
    const targets = actionTargets(anchor);
    const hint = (action: FileTreeShortcutAction) => fileTreeShortcutHint(action, mac);
    const hasTargets = targets.length > 0;
    const hasChanges =
      entriesWithChanges(
        targets.map((target) => target.path),
        changedFiles,
      ).length > 0;
    return {
      create: [
        { id: "new-file", label: gt`New File…`, disabled: !writable },
        { id: "new-folder", label: gt`New Folder…`, disabled: !writable },
      ],
      clipboard: [
        {
          id: "cut",
          label: gt({ context: "verb, moves files on paste" })`Cut`,
          detail: hint("cut"),
          disabled: !writable || !hasTargets,
          separatorBefore: true,
        },
        {
          id: "copy",
          label: gt({ context: "verb, copies files to paste elsewhere" })`Copy`,
          detail: hint("copy"),
          disabled: hostFolder || !hasTargets,
        },
        {
          id: "paste",
          label: gt({ context: "verb, pastes copied files" })`Paste`,
          detail: hint("paste"),
          disabled: !writable || clipboard === null,
        },
        {
          id: "duplicate",
          label: gt({ context: "verb, copies a file next to itself" })`Duplicate`,
          disabled: !writable || !hasTargets,
        },
      ],
      paths: [
        {
          id: "copy-path",
          label: gt`Copy path`,
          detail: hint("copy-path"),
          disabled: !hasTargets,
          separatorBefore: true,
        },
        {
          id: "copy-relative-path",
          label: gt`Copy relative path`,
          detail: hint("copy-relative-path"),
          disabled: !hasTargets,
        },
      ],
      edit: [
        {
          id: "rename",
          label: gt`Rename…`,
          detail: hint("rename"),
          disabled: !writable || targets.length !== 1,
          separatorBefore: true,
        },
        {
          id: "delete",
          label: gt({ context: "verb, moves files to the Trash" })`Delete`,
          detail: hint("delete"),
          destructive: true,
          disabled: !writable || !hasTargets,
        },
        {
          id: "discard",
          label: gt`Discard changes`,
          destructive: true,
          disabled: !writable || !hasChanges,
          separatorBefore: true,
        },
      ],
    } satisfies Record<string, ContextMenuItem[]>;
  };
  const treeMenuActionIds: ReadonlySet<string> = new Set<TreeMenuAction | "copy-path">([
    "new-file",
    "new-folder",
    "cut",
    "copy",
    "paste",
    "duplicate",
    "copy-path",
    "copy-relative-path",
    "rename",
    "delete",
    "discard",
  ]);

  const contextMenuPosition = (fallback: { x: number; y: number }) => {
    const pointer = contextMenuPointerRef.current;
    const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
    return {
      pointerIsFresh,
      position: pointerIsFresh ? { x: pointer.x, y: pointer.y } : fallback,
      source: pointerIsFresh ? pointer.source : undefined,
    };
  };

  const reportMenuFailure = (result: AsyncResult.AsyncResult<void, unknown>) => {
    if (AsyncResult.isFailure(result)) throw Cause.squash(result.cause);
  };

  const showBackgroundContextMenu = useStableCallback((x: number, y: number) => {
    const api = readLocalApi();
    if (!api || hostFolder) return;
    const menu = fileActionMenuItems(null);
    const { position, source } = contextMenuPosition({ x, y });
    void settlePromise(async () => {
      const clicked = await api.contextMenu.show(
        [...menu.create, { ...menu.clipboard[2]!, separatorBefore: true }],
        position,
        source,
      );
      if (clicked !== null && treeMenuActionIds.has(clicked))
        await runTreeAction(clicked as TreeMenuAction, null);
    }).then(reportMenuFailure);
  });

  const showEntryContextMenu = useStableCallback(
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
      const api = readLocalApi();
      if (!api) {
        context.close();
        return;
      }
      const relativePath = item.path.replace(/\/$/, "");
      if (baseName(relativePath) === PENDING_ENTRY_NAME) {
        context.close();
        return;
      }
      const mention = serializeComposerFileLink(panelPath(relativePath));
      const anchorRect = context.anchorElement.getBoundingClientRect();
      const { pointerIsFresh, position, source } = contextMenuPosition({
        x: anchorRect.left,
        y: anchorRect.bottom,
      });
      const fileTarget = {
        environmentId,
        filePath: relativePath,
        workspaceRoot: cwd,
        isDirectory: item.kind === "directory",
      };
      const fileMenuItems = fileContextMenu.buildItems(fileTarget);
      const canOpenPreview =
        onOpenFilePreview !== undefined &&
        entryKindsRef.current.get(relativePath) === "file" &&
        isMarkdownPreviewFile(relativePath);
      const menu = fileActionMenuItems(relativePath);
      const openItems: ContextMenuItem[] = [
        ...(canOpenPreview ? [{ id: "open-preview", label: gt`Open preview` }] : []),
        ...fileMenuItems,
        ...(downloadFile && item.kind !== "directory"
          ? [{ id: "download", label: gt({ context: "verb, saves a file" })`Download` }]
          : []),
      ].map((entry, index) => (index === 0 ? { ...entry, separatorBefore: true } : entry));
      // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
      context.close({ restoreFocus: !pointerIsFresh });
      void settlePromise(async () => {
        const clicked = await api.contextMenu.show(
          [
            ...menu.create,
            ...openItems,
            ...menu.clipboard,
            ...menu.paths,
            { id: "copy-mention", label: gt`Copy mention` },
            { id: "add-to-chat", label: gt`Add to chat` },
            ...menu.edit,
          ],
          position,
          source,
        );
        if (clicked === null) return;
        // Open-with submenu ids are absent from the top-level item list.
        const isFileMenuAction =
          fileMenuItems.some((entry) => entry.id === clicked) || clicked.startsWith("editor:");
        if (isFileMenuAction) {
          await fileContextMenu.activate(clicked as FileContextMenuAction, fileTarget);
          return;
        }
        if (treeMenuActionIds.has(clicked)) {
          await runTreeAction(clicked as TreeMenuAction, relativePath);
          return;
        }
        if (clicked === "open-preview") {
          onOpenFilePreview?.(panelPath(relativePath));
          return;
        }
        if (clicked === "download") {
          downloadFile?.(cwd, relativePath);
          return;
        }
        if (clicked === "copy-mention") {
          await copyText(mention, gt`Failed to copy mention`);
          return;
        }
        if (clicked === "add-to-chat") {
          const composer = composerRef?.current;
          if (!composer) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`Open a chat for this project and try again.`,
            });
            return;
          }
          const inserted = composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
          if (!inserted) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`The chat isn't ready to accept input right now.`,
            });
          }
        }
      }).then(reportMenuFailure);
    },
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the Pierre tree model, which keeps its first context-menu callback, the stable menu handler
  useEffect(() => {
    openEntryMenuRef.current = showEntryContextMenu;
  }, [showEntryContextMenu]);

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
    if (previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    const previousTreePaths = previousTreePathsRef.current;
    previousTreePathsRef.current = treePaths;
    if (previousTreePaths === null) {
      model.resetPaths(treePaths);
      return;
    }
    const updates = buildFileTreePathUpdates(previousTreePaths, treePaths);
    if (shouldRebuildFileTree(previousTreePaths, treePaths, updates)) {
      // A reset keeps old search matches, so search closes first and recomputes afterwards.
      const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
      if (activeSearch !== null) model.closeSearch();
      model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] });
      if (activeSearch !== null) model.setSearch(activeSearch);
    } else if (updates.length > 0) {
      model.batch(updates);
    } else {
      return;
    }
    if (followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" });
    }
  }, [ready, entryKinds, model, treePaths]);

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

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- selects an entry a file action created or moved once the refreshed listing puts it in the Pierre tree model
  useEffect(() => {
    const path = pendingRevealRef.current;
    const kind = path === null ? undefined : entryKinds.get(path);
    if (path === null || kind === undefined) return;
    const item = model.getItem(kind === "directory" ? `${path}/` : path);
    if (!item) return;
    pendingRevealRef.current = null;
    for (const selected of model.getSelectedPaths()) model.getItem(selected)?.deselect();
    const segments = path.split("/");
    for (let index = 1; index < segments.length; index++) {
      const ancestor = model.getItem(`${segments.slice(0, index).join("/")}/`);
      if (ancestor && "expand" in ancestor) ancestor.expand();
    }
    item.select();
    model.scrollToPath(item.getPath(), { focus: true, offset: "nearest" });
  }, [entryKinds, model]);

  const inlineEditTreePath =
    inlineEdit === null
      ? null
      : inlineEdit.mode === "create"
        ? treePath({ path: joinPath(inlineEdit.parent, PENDING_ENTRY_NAME), kind: inlineEdit.kind })
        : treePath({ path: inlineEdit.path, kind: inlineEdit.kind });
  const inlineEditListed = inlineEditTreePath !== null && treePaths.includes(inlineEditTreePath);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the Pierre tree to the row an inline name field covers once that row exists
  useEffect(() => {
    if (inlineEditTreePath === null || !inlineEditListed) return;
    model.scrollToPath(inlineEditTreePath, { focus: false, offset: "nearest" });
  }, [inlineEditListed, inlineEditTreePath, model]);

  const inlineEditSiblings = new Set(
    inlineEdit === null
      ? []
      : directoryEntries
          .filter(
            (entry) =>
              parentPath(entry.path) ===
              (inlineEdit.mode === "create" ? inlineEdit.parent : parentPath(inlineEdit.path)),
          )
          .map((entry) => baseName(entry.path)),
  );
  const restoreTreeFocus = (path: string | null) => {
    const focusPath = path ?? model.getFocusedPath();
    if (focusPath) model.scrollToPath(focusPath, { focus: true, offset: "nearest" });
  };

  const handleTreeShortcut = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const fromTree = event.nativeEvent
      .composedPath()
      .some((node) => node instanceof HTMLElement && node.localName === "file-tree-container");
    if (!fromTree || inlineEdit !== null) return false;
    const action = fileTreeShortcutAction(event, mac);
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
      ref={containerRef}
      className="relative flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
      // Capture runs before the tree's shadow-internal row handler opens the menu.
      onContextMenuCapture={(event) => {
        contextMenuPointerRef.current = {
          x: event.clientX,
          y: event.clientY,
          at: event.timeStamp,
          source: contextMenuSourceOf(event),
        };
      }}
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
        {hostFolder ? null : (
          <>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`New file`}
                  disabled={!writable}
                  onClick={() =>
                    startCreate(
                      folderFor(model.getFocusedPath()?.replace(/\/$/, "") ?? null),
                      "file",
                    )
                  }
                />
              }
              label={gt`New file`}
            >
              <FilePlusIcon className="size-3.5" />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost"
                  aria-label={gt`New folder`}
                  disabled={!writable}
                  onClick={() =>
                    startCreate(
                      folderFor(model.getFocusedPath()?.replace(/\/$/, "") ?? null),
                      "directory",
                    )
                  }
                />
              }
              label={gt`New folder`}
            >
              <FolderPlusIcon className="size-3.5" />
            </SharedTooltipTrigger>
          </>
        )}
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
            if (onRow || hostFolder) return;
            event.preventDefault();
            showBackgroundContextMenu(event.clientX, event.clientY);
          }}
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
        />
      )}
      {inlineEdit !== null && inlineEditTreePath !== null ? (
        <InlineEntryNameField
          key={inlineEditTreePath}
          containerRef={containerRef}
          model={model}
          treePath={inlineEditTreePath}
          initialName={inlineEdit.mode === "rename" ? baseName(inlineEdit.path) : ""}
          isDirectory={inlineEdit.kind === "directory"}
          ariaLabel={
            inlineEdit.mode === "rename"
              ? gt`New name for ${{ name: baseName(inlineEdit.path) }}`
              : inlineEdit.kind === "directory"
                ? gt`New folder name`
                : gt`New file name`
          }
          problem={(name) => {
            const problem = entryNameProblem(
              name,
              inlineEditSiblings,
              inlineEdit.mode === "rename" ? baseName(inlineEdit.path) : undefined,
            );
            return problem === null ? null : nameProblemMessage(problem, name);
          }}
          onCancel={() => {
            setInlineEdit(null);
            restoreTreeFocus(inlineEdit.mode === "rename" ? inlineEditTreePath : null);
          }}
          onCommit={async (name) => {
            const landed =
              inlineEdit.mode === "rename"
                ? await fileActions.rename(inlineEdit.path, name)
                : (await fileActions.create(inlineEdit.parent, name, inlineEdit.kind)) !== null;
            if (!landed) return false;
            setInlineEdit(null);
            return true;
          }}
        />
      ) : null}
      {fileActions.dialog}
    </div>
  );
}
