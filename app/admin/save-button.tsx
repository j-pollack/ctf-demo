"use client";
import { SubmitButton } from "@/app/button";

// The submit button of an admin form. It says so while the form's action is running, and it
// cannot be pressed a second time until the action returns.
export function SaveButton() {
  return (
    <SubmitButton type="submit" busyLabel="Saving…" data-testid="admin-save">
      Save
    </SubmitButton>
  );
}
