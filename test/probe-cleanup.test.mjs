// A probe's throwaway home is left as it was found: its folder gone — whether the run went well or not — and nothing
// else touched.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { leaveNothing } from '../probes/throwaway.mjs';

test("a probe's throwaway home goes with everything in it, and going twice is no failure", () => {
  const root = mkdtempSync(join(tmpdir(), 'sumo-agents-probe-cleanup-'));
  const beside = mkdtempSync(join(tmpdir(), 'sumo-agents-other-home-'));
  mkdirSync(join(root, 'home', 'logs'), { recursive: true });
  writeFileSync(join(root, 'home', 'memory.db'), 'x');
  leaveNothing(root);
  assert.equal(existsSync(root), false, 'the throwaway home is gone');
  assert.equal(existsSync(beside), true, 'a folder beside it is not its to remove');
  leaveNothing(root);
  leaveNothing(beside);
});
