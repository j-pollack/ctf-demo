"use client";
import React from "react";
import { useFormStatus } from "react-dom";

export type ButtonProps = React.ComponentPropsWithoutRef<"button"> & {
  // A request is running: the button shows the spinner from `button[aria-busy="true"]` in the
  // stylesheet, ignores presses and shows `busyLabel` in place of its label.
  busy?: boolean;
  busyLabel?: React.ReactNode;
  // Ignore presses while busy with `aria-disabled` instead of `disabled`, so focus stays on the
  // button and a screen reader keeps reading it.
  keepFocus?: boolean;
};

// The app's one button. It keeps the native default `type`, so inside a form it submits.
export function Button({
  busy = false,
  busyLabel,
  keepFocus = false,
  disabled,
  "aria-disabled": ariaDisabled,
  onClick,
  children,
  ...rest
}: ButtonProps) {
  const ignoring = busy && keepFocus;
  return (
    <button
      {...rest}
      disabled={ignoring ? disabled : disabled || busy}
      aria-disabled={ignoring || ariaDisabled || undefined}
      aria-busy={busy || undefined}
      onClick={(event) => (ignoring ? event.preventDefault() : onClick?.(event))}
    >
      {busy && busyLabel !== undefined ? busyLabel : children}
    </button>
  );
}

// A submit button that is busy while its form's action runs.
export function SubmitButton(props: Omit<ButtonProps, "busy">) {
  const { pending } = useFormStatus();
  return <Button {...props} busy={pending} />;
}
