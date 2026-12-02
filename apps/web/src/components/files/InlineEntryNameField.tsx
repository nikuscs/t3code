import type { FileTree } from "@pierre/trees";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";

import { entryNameSelectionEnd } from "./fileActions.logic";

interface FieldBox {
  readonly top: number;
  readonly left: number;
  readonly width: number;
  readonly height: number;
  readonly font: string;
}

function findRowContent(container: HTMLElement, treePath: string): HTMLElement | null {
  const host = container.querySelector("file-tree-container");
  const row = host?.shadowRoot?.querySelector<HTMLElement>(
    `[data-item-path="${CSS.escape(treePath)}"]`,
  );
  return row?.querySelector<HTMLElement>('[data-item-section="content"]') ?? null;
}

/**
 * The tree draws rows in its shadow root and has no validating rename field, so this one floats
 * over the row's name: it follows the row while the tree scrolls and stays above the virtualizer.
 */
export function InlineEntryNameField(props: {
  readonly containerRef: RefObject<HTMLElement | null>;
  readonly model: FileTree;
  readonly treePath: string;
  readonly initialName: string;
  readonly isDirectory: boolean;
  readonly ariaLabel: string;
  readonly problem: (name: string) => string | null;
  /** Resolves true once the name is applied, false to keep editing. */
  readonly onCommit: (name: string) => Promise<boolean>;
  readonly onCancel: () => void;
}) {
  const { containerRef, model, treePath } = props;
  const [name, setName] = useState(props.initialName);
  const [box, setBox] = useState<FieldBox | null>(null);
  const [attempted, setAttempted] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const committingRef = useRef(false);
  const problem = props.problem(name);
  // A new entry starts empty; "name required" waits until the user tries to submit it.
  const showProblem = problem !== null && (attempted || name !== props.initialName);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the row in the Pierre tree's shadow DOM as it scrolls, re-renders and resizes
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const content = findRowContent(container, treePath);
        if (!content) {
          setBox(null);
          return;
        }
        const containerRect = container.getBoundingClientRect();
        const rect = content.getBoundingClientRect();
        const rowRect = content.parentElement?.getBoundingClientRect() ?? rect;
        setBox({
          top: rect.top - containerRect.top + (rect.height - rowRect.height) / 2,
          left: rect.left - containerRect.left - 3,
          width: Math.max(80, rowRect.right - rect.left - 2),
          height: rowRect.height,
          font: getComputedStyle(content).font,
        });
      });
    };
    measure();
    const shadowRoot = container.querySelector("file-tree-container")?.shadowRoot;
    shadowRoot?.addEventListener("scroll", measure, { capture: true, passive: true });
    const unsubscribe = model.subscribe(measure);
    const stopObserving = observeResize(container, measure);
    return () => {
      cancelAnimationFrame(frame);
      shadowRoot?.removeEventListener("scroll", measure, { capture: true });
      unsubscribe();
      stopObserving();
    };
  }, [containerRef, model, treePath]);

  const placed = box !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the field and selects the name stem once it first lands on its row
  useLayoutEffect(() => {
    if (!placed) return;
    const input = inputRef.current;
    if (!input || document.activeElement === input) return;
    input.focus({ preventScroll: true });
    input.setSelectionRange(0, entryNameSelectionEnd(input.value, props.isDirectory));
  }, [placed, props.isDirectory]);

  const commit = async () => {
    if (committingRef.current) return;
    if (name === props.initialName && props.initialName !== "") {
      props.onCancel();
      return;
    }
    setAttempted(true);
    if (problem !== null) return;
    committingRef.current = true;
    const done = await props.onCommit(name);
    committingRef.current = false;
    if (!done) inputRef.current?.focus({ preventScroll: true });
  };

  return (
    <div
      className={cn("absolute z-20", !box && "pointer-events-none opacity-0")}
      style={box ? { top: box.top, left: box.left, width: box.width } : { top: 0, left: 0 }}
      data-inline-entry-name-field
    >
      <input
        ref={inputRef}
        aria-label={props.ariaLabel}
        aria-invalid={showProblem}
        value={name}
        spellCheck={false}
        autoComplete="off"
        className={cn(
          "w-full rounded-sm border bg-background px-0.75 text-foreground outline-none",
          showProblem ? "border-destructive" : "border-ring",
        )}
        style={box ? { height: box.height, font: box.font } : undefined}
        onChange={(event) => setName(event.target.value)}
        onKeyDown={(event) => {
          event.stopPropagation();
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === "Enter") {
            event.preventDefault();
            void commit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            props.onCancel();
          }
        }}
        onBlur={() => {
          if (!committingRef.current) props.onCancel();
        }}
      />
      {showProblem ? (
        <div
          role="alert"
          className="mt-px rounded-sm border border-destructive bg-popover px-1.5 py-1 text-destructive text-xs shadow-sm"
        >
          {problem}
        </div>
      ) : null}
    </div>
  );
}
