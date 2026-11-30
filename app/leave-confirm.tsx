"use client";
import {
  AlertDialog,
  AlertDialogBackdrop,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@ui-sdk/react/alert-dialog";

// What the page tells Sign out while it streams responses: how many runs they work for, and how to
// stop them. Signing out closes the page's streams, so the copy below is true.
export type LeaveGuard = { runs: number; onLeave: () => void };

export const leaveTitle = (runs: number) =>
  runs === 1 ? "Stop the working run?" : `Stop ${runs} working runs?`;

export function LeaveConfirm({
  open,
  runs,
  onStay,
  onLeave,
}: {
  open: boolean;
  runs: number;
  onStay: () => void;
  // Resolves once signing out is done.
  onLeave: () => Promise<unknown>;
}) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onStay();
      }}
    >
      <AlertDialogBackdrop />
      <AlertDialogContent
        render={<dialog data-testid="leave-confirm" />}
        initialFocus='[data-testid="leave-stay"]'
        finalFocus='[data-testid="account-trigger"]'
      >
        <div className="dialog-content">
          <AlertDialogTitle>{leaveTitle(runs)}</AlertDialogTitle>
          <AlertDialogDescription>
            Signing out stops the responses in progress. Run clocks keep running.
          </AlertDialogDescription>
          <div className="dialog-actions">
            <AlertDialogClose action={onLeave} value="confirm" data-testid="leave-anyway">
              Sign out anyway
            </AlertDialogClose>
            <AlertDialogClose className="primary" data-testid="leave-stay">
              Stay
            </AlertDialogClose>
          </div>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}
