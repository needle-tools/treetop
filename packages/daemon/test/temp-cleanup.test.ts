import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const preload = join(import.meta.dir, "temp-cleanup.ts");
let base = "";
afterEach(() => rm(base, { recursive: true, force: true }));

test("a test run leaves nothing in the temporary folder, also when a test fails", async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "cleanup-")));
  const temp = join(base, "temp");
  await mkdir(temp);
  await mkdir(join(temp, "somebody-elses"));
  const source = (name: string, passes: boolean) => `
    import { expect, test } from "bun:test";
    import { mkdtempSync, writeFileSync } from "node:fs";
    import { tmpdir } from "node:os";
    import { join } from "node:path";
    test("makes a folder", () => {
      const dir = mkdtempSync(join(tmpdir(), "${name}-"));
      writeFileSync(join(dir, "file"), "x");
      console.log("made " + dir);
      expect(${passes}).toBe(true);
    });`;
  await writeFile(join(base, "one.test.ts"), source("one", true));
  await writeFile(join(base, "two.test.ts"), source("two", false));

  const run = Bun.spawn([process.execPath, "test", "--rerun-each=2", "--preload", preload], {
    cwd: base,
    env: { ...process.env, TMPDIR: temp, TEMP: temp, TMP: temp },
    stdout: "pipe",
    stderr: "pipe",
  });
  const said = await new Response(run.stdout).text();
  expect(await run.exited).toBe(1);

  expect(said.match(/^made /gm)?.length).toBe(4);
  expect(await readdir(temp)).toEqual(["somebody-elses"]);
});
