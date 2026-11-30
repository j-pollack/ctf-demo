type Failure = Record<string, unknown>;

// A model call that was aborted, as a closed page or a stop does, and nothing else of its kind: a
// refused or failed call is not an abort.
const isAbortedInference = (failure: Failure) =>
  failure.event === "inference.failed" && failure.errorName === "AbortError";

// The failures that count, when the journey allows the abort of a model call.
export const withoutAllowed = (failures: Failure[], abortedInference: boolean) =>
  abortedInference ? failures.filter((failure) => !isAbortedInference(failure)) : failures;
