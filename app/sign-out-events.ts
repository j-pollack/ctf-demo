// A page that is about to sign out tells the rest of the page first, so what it keeps reading for
// the account, such as a run's stream, stops before the session cookie goes and a read answers 401.
export const SIGNING_OUT = "ctf:signing-out";
// The sign-out did not happen: the page goes on as before.
export const SIGN_OUT_FAILED = "ctf:sign-out-failed";
