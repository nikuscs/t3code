import type { EnvironmentId } from "@t3tools/contracts";
import { useSyncExternalStore } from "react";

export interface FileClipboard {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly paths: readonly string[];
  readonly mode: "copy" | "cut";
}

let clipboard: FileClipboard | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function readFileClipboard(): FileClipboard | null {
  return clipboard;
}

export function setFileClipboard(next: FileClipboard | null): void {
  clipboard = next;
  for (const listener of listeners) listener();
}

/** The clipboard only pastes within the workspace it was copied from. */
export function useFileClipboard(environmentId: EnvironmentId, cwd: string): FileClipboard | null {
  const current = useSyncExternalStore(subscribe, readFileClipboard, readFileClipboard);
  return current?.environmentId === environmentId && current.cwd === cwd ? current : null;
}
