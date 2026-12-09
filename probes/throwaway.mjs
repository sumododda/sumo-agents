// What a probe leaves behind: nothing. Each live probe runs in a throwaway home of its own; when it ends — well or not —
// the home is removed.
import { rmSync } from 'node:fs';

/** Removes the folder made for a probe's run, the home in it with everything it holds. A folder already gone is no failure. */
export function leaveNothing(root) {
  rmSync(root, { recursive: true, force: true });
}
