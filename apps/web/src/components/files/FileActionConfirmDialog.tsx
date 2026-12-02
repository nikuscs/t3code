import { part, plural, T, useGT } from "gt-react";
import { type ReactNode, useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";

export interface FileActionConfirmation {
  readonly title: string;
  readonly description: ReactNode;
  /** Workspace-relative paths the action touches; long lists are cut short. */
  readonly paths: readonly string[];
  readonly confirmLabel: string;
}

const LISTED_PATHS = 6;

/**
 * Destructive file actions confirm in an alert whose focus starts on Cancel, so a stray Space
 * cannot destroy work; Enter still confirms, as in VS Code's delete prompt.
 */
export function useFileActionConfirmation() {
  const gt = useGT();
  const [request, setRequest] = useState<FileActionConfirmation | null>(null);
  const resolveRef = useRef<((confirmed: boolean) => void) | null>(null);

  const settle = (confirmed: boolean) => {
    resolveRef.current?.(confirmed);
    resolveRef.current = null;
    setRequest(null);
  };

  const confirm = (next: FileActionConfirmation) =>
    new Promise<boolean>((resolve) => {
      resolveRef.current?.(false);
      resolveRef.current = resolve;
      setRequest(next);
    });

  const hiddenCount = request ? Math.max(0, request.paths.length - LISTED_PATHS) : 0;
  const dialog = (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
    >
      {request ? (
        <AlertDialogPopup
          data-file-action-confirmation
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
            event.preventDefault();
            settle(true);
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{request.title}</AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              <p>{request.description}</p>
              {request.paths.length > 1 ? (
                <ul className="mt-3 space-y-0.5 font-mono text-xs text-foreground/80">
                  {request.paths.slice(0, LISTED_PATHS).map((path) => (
                    <li key={path} className="truncate">
                      {path}
                    </li>
                  ))}
                  {hiddenCount > 0 ? (
                    <li className="font-sans text-muted-foreground">
                      {gt`${plural(
                        { count: hiddenCount },
                        {
                          one: part`and ${{ count: hiddenCount }} more`,
                          other: part`and ${{ count: hiddenCount }} more`,
                        },
                      )}`}
                    </li>
                  ) : null}
                </ul>
              ) : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" onClick={() => settle(true)}>
              {request.confirmLabel}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      ) : null}
    </AlertDialog>
  );

  return { dialog, confirm };
}
