// Where each session's transcript was scrolled to when its pane went away, for a reader who was
// not at the end. A reader at the end keeps following the output, so nothing is kept for them.
export const AT_END_PX = 2;

export type ScrollMemory = Map<string, number>;

export function rememberScroll(
  memory: ScrollMemory,
  id: string,
  position: { top: number; max: number },
) {
  if (position.max - position.top <= AT_END_PX) memory.delete(id);
  else memory.set(id, position.top);
}

// One memory for the page: a session's id is unique, so no two panes share an entry.
export const scrollMemory: ScrollMemory = new Map();
