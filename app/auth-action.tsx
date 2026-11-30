"use client";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AccountMenu } from "@/app/account-menu";
import { authClient } from "@/lib/auth-client";
import { signInPath, signOutDestination } from "@/app/sign-in-path";
import { LeaveConfirm, type LeaveGuard } from "@/app/leave-confirm";

// Only a member's header needs the router, so a signed-out header renders outside Next's router too.
function SignedIn({
  current,
  onSignedOut,
  leaveGuard,
}: {
  current?: string | null;
  onSignedOut: () => void;
  leaveGuard?: LeaveGuard;
}) {
  const [error, setError] = useState("");
  const [asking, setAsking] = useState(false);
  const pathname = usePathname();
  const router = useRouter();
  // The question belongs to the streams it asks about: when they are gone, so is it, and it must
  // not return with the next one.
  const guarded = !!leaveGuard;
  useEffect(() => {
    if (!guarded) setAsking(false);
  }, [guarded]);
  // Never rejects, so the menu closes either way; a failure shows beside it.
  async function signOut() {
    setError("");
    try {
      const result = await authClient.signOut();
      if (result.error) throw new Error(result.error.message ?? "Could not sign out. Try again.");
      const destination = signOutDestination(pathname);
      if (destination) return router.replace(destination);
      onSignedOut();
      // Server-rendered parts of the page were rendered for the signed-in account.
      router.refresh();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sign out. Try again.");
    }
  }
  // While the page streams responses, Sign out asks first and then closes them.
  async function leave() {
    leaveGuard?.onLeave();
    await signOut();
  }
  return (
    <>
      <AccountMenu
        current={current}
        onSignOut={leaveGuard ? async () => setAsking(true) : signOut}
      />
      {error && <span role="alert">{error}</span>}
      {leaveGuard && (
        <LeaveConfirm
          open={asking}
          runs={leaveGuard.runs}
          onStay={() => setAsking(false)}
          onLeave={leave}
        />
      )}
    </>
  );
}

export default function AuthAction({
  current,
  onSignIn,
  leaveGuard,
}: {
  current?: string | null;
  onSignIn?: () => void;
  leaveGuard?: LeaveGuard;
}) {
  const { data, isPending } = authClient.useSession();
  const signedIn = !!data && !data.user.isAnonymous;
  // The menu's trigger goes away on sign-out, so focus moves to the Sign in control that replaces it.
  const focusSignIn = useRef(false);
  const signInControl = useRef<HTMLButtonElement & HTMLAnchorElement>(null);
  useEffect(() => {
    if (signedIn || isPending || !focusSignIn.current) return;
    focusSignIn.current = false;
    signInControl.current?.focus();
  }, [signedIn, isPending]);
  if (isPending)
    return (
      <button disabled aria-busy="true">
        Loading…
      </button>
    );
  return signedIn ? (
    <SignedIn
      current={current}
      onSignedOut={() => (focusSignIn.current = true)}
      leaveGuard={leaveGuard}
    />
  ) : onSignIn ? (
    <button ref={signInControl} onClick={onSignIn}>
      Sign in
    </button>
  ) : (
    <a ref={signInControl} className="landing-signin" href={signInPath("/play")}>
      Sign in
    </a>
  );
}
