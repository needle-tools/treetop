import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  addedLines,
  findPrivate,
  parseNames,
} from "../../../scripts/check-private";

// Put together here, so that this file passes the check itself.
const home = (name: string, root = "/Users/") => root + name + "/git/app";
const address = (...parts: number[]) => parts.join(".");
const script = join(import.meta.dir, "../../../scripts/check-private.ts");
const rules = (text: string, names: string[] = []) =>
  findPrivate(text, names).map((hit) => hit.rule);

describe("findPrivate", () => {
  test("finds home folders of real people on every system", () => {
    expect(rules(`cd ${home("somebody")}`)).toEqual(["home folder"]);
    expect(rules(home("somebody", "/home/"))).toEqual(["home folder"]);
    expect(rules("C:" + "\\\\Users\\\\" + "somebody\\\\git")).toEqual([
      "home folder",
    ]);
    expect(rules("projects/-Users-" + "somebody-git-app")).toEqual([
      "home folder",
    ]);
  });

  test("lets made-up home folders and placeholders pass", () => {
    for (const name of ["me", "test", "jordan", "runner"])
      expect(rules(home(name))).toEqual([]);
    expect(rules("/Users/$USER/git /Users/<name>/git /Users/${name}")).toEqual(
      [],
    );
  });

  test("finds addresses of the private network, but not the ones for examples", () => {
    expect(rules(`ssh root@${address(100, 101, 7, 9)}`)).toEqual([
      "Tailscale address",
    ]);
    expect(rules(address(100, 64, 100, 46))).toEqual([]);
    expect(rules(address(100, 20, 1, 1))).toEqual([]);
    expect(rules(`v${address(1, 100, 101, 7, 9)}`)).toEqual([]);
    expect(rules("http://nuc.tail1234" + ".ts.net/")).toEqual([
      "Tailscale name",
    ]);
  });

  test("finds shared drives that name an account", () => {
    expect(
      rules("CloudStorage/GoogleDrive-" + "a.person@company.io/x"),
    ).toEqual(["cloud drive account"]);
    expect(rules("CloudStorage/GoogleDrive-build@example.test/x")).toEqual([]);
  });

  test("finds listed names as whole words in any case", () => {
    const names = ["acmecare", "big client"];
    expect(rules("ACMECARE_IMAGE=1 /acmecare/sign-in", names)).toEqual([
      "private name",
      "private name",
    ]);
    expect(rules("for the Big Client", names)).toEqual(["private name"]);
    expect(rules("acmecareful", names)).toEqual([]);
  });
});

test("names are read one per line, without comments", () => {
  expect(parseNames("# clients\nAcmeCare\n\n  big client  \n")).toEqual([
    "AcmeCare",
    "big client",
  ]);
});

test("only added lines count, each with its place", () => {
  const diff = [
    "diff --git a/a.ts b/a.ts",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -3,2 +3,2 @@",
    "-old",
    "--- looks like a header",
    "+new",
    "+++ also new",
    "@@ -9 +12 @@",
    "+last",
  ].join("\n");
  expect(addedLines(diff)).toEqual([
    { file: "a.ts", line: 3, text: "new" },
    { file: "a.ts", line: 4, text: "++ also new" },
    { file: "a.ts", line: 12, text: "last" },
  ]);
});

describe("in a repository", () => {
  let dir = "";
  const run = async (cmd: string[], env: Record<string, string> = {}) => {
    const p = Bun.spawn(cmd, {
      cwd: dir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, CI: "", PRIVATE_NAMES: "", ...env },
    });
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    return { code: await p.exited, text: out + err };
  };
  const git = (...args: string[]) =>
    run([
      "git",
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ]);
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "private-data-"));
    await git("init", "-q");
    await Bun.write(join(dir, "old.txt"), home("somebody") + "\n");
    await git("add", ".");
    await git("commit", "-qm", "old");
    await Bun.write(join(dir, ".git/private-names"), "acmecare\n");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("a commit is stopped for what it adds, not for what was there", async () => {
    await Bun.write(join(dir, "old.txt"), home("somebody") + "\nfine\n");
    await git("add", ".");
    expect((await run(["bun", script, "--staged"])).code).toBe(0);
    await Bun.write(join(dir, "ä new.txt"), "hello acmecare\n");
    await git("add", ".");
    const stopped = await run(["bun", script, "--staged"]);
    expect(stopped.code).toBe(1);
    expect(stopped.text).toContain("ä new.txt:1");
    expect(stopped.text).toContain("acmecare");
  });

  test("a private name in a file's name or a message is found too", async () => {
    await Bun.write(join(dir, "acmecare.txt"), "");
    await git("add", ".");
    expect((await run(["bun", script, "--staged"])).code).toBe(1);
    await Bun.write(join(dir, "msg"), "Fix acmecare login\n");
    expect((await run(["bun", script, "--message", "msg"])).code).toBe(1);
    await Bun.write(join(dir, "msg"), "Fix login\n# On branch acmecare\n");
    expect((await run(["bun", script, "--message", "msg"])).code).toBe(0);
  });

  test("every commit of a range is checked, and public logs don't repeat it", async () => {
    await Bun.write(join(dir, "b.txt"), "secretclient\n");
    await git("add", ".");
    await git("commit", "-qm", "add");
    await git("rm", "-q", "b.txt");
    await git("commit", "-qm", "remove");
    const env = { CI: "true", PRIVATE_NAMES: "secretclient" };
    const found = await run(["bun", script, "--range", "HEAD~2..HEAD"], env);
    expect(found.code).toBe(1);
    expect(found.text).toContain("b.txt:1");
    expect(found.text).not.toContain("secretclient");
    expect(
      (await run(["bun", script, "--range", "HEAD~1..HEAD"], env)).code,
    ).toBe(0);
    expect(
      (await run(["bun", script, "--range", "nothing..HEAD"], env)).code,
    ).toBe(2);
  });
});
