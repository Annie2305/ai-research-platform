"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";

interface Props {
  /** How many of the run's simulations are still active (`unknown` if they couldn't be listed); open while set. */
  active: number | "unknown" | null;
  /** The user's choice; `null` (Escape, outside click, Close) leaves the run going. */
  onChoose: (stopSimulations: boolean | null) => void;
  /** Where focus goes when it closes (the Cancel button, or the composer if that is gone). */
  onClosed: (event: Event) => void;
}

/**
 * D-06 (decided 2026-11-18; ticket 22): cancelling a run that has active simulations asks whether to stop them too.
 * The default, and the focused choice, keeps them running; they can still be cancelled on their own later.
 */
export function StopSimulationsDialog({ active, onChoose, onClosed }: Props) {
  const one = active === 1;
  return (
    <Dialog open={active !== null} onOpenChange={(open) => { if (!open) onChoose(null); }}>
      <DialogContent onCloseAutoFocus={onClosed}>
        <DialogHeader>
          <DialogTitle>Stop the simulations too?</DialogTitle>
          <DialogDescription>
            {active === "unknown"
              ? "This run may have started simulations that are still running (they couldn't be checked)."
              : one ? "This run started a simulation that is still running." : `This run started ${active} simulations that are still running.`}{" "}
            Cancelling the run keeps {one ? "it" : "them"} running unless you stop {one ? "it" : "them"} too. You can still cancel {one ? "it" : "each one"} on its own later.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onChoose(true)}>
            Stop simulations too
          </Button>
          <Button type="button" autoFocus onClick={() => onChoose(false)}>
            Keep simulations running
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
