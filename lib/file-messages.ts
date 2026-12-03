// The two 409 sentences the file routes send for a run that cannot be acted on. The server throws
// them and the page tells them apart from a 409 that means a file changed or a path exists, so
// both import them from here. This module imports nothing, so the client bundle stays free of
// server code.
export const RUN_ENDED_TEXT = "This run has ended.";
export const FILES_UNAVAILABLE_TEXT = "This run’s files can’t be opened now.";
