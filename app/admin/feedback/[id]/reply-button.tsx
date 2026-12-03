"use client";
import { SubmitButton } from "@/app/button";

// aria-disabled keeps the button focusable; presses are ignored while the reply is sending.
export function ReplyButton() {
  return (
    <SubmitButton
      className="primary"
      keepFocus
      busyLabel="Sending…"
      data-testid="feedback-thread-send"
    >
      Send reply
    </SubmitButton>
  );
}
