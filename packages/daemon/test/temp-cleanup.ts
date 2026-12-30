import { afterAll, beforeEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Loaded before all tests (bunfig.toml): everything they put into the temporary folder goes into one folder of its own,
// which is removed after the last test. Its name is short because paths of sockets can't be long.
const parent = tmpdir();
let dir: string | undefined;
function prepare() {
  if (dir) return;
  dir = mkdtempSync(join(parent, "tt-"));
  for (const name of ["TMPDIR", "TEMP", "TMP"]) process.env[name] = dir;
}
prepare();
// Bun invokes afterAll after each repetition of the final file with --rerun-each.
beforeEach(prepare);
afterAll(() => {
  if (!dir) return;
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  dir = undefined;
});
