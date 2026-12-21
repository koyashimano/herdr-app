import { test, expect, beforeEach, afterAll } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
// @ts-ignore: a plain JS frame module
import { inspect, setUp, remove, plan, codexHooksOn } from "../defaults/frame/settings/resume.js";

// What Settings > Agents writes into each agent's folder, against a temporary home with the real
// semantics of the herdr file functions (compare-and-set, null creates, symlinks followed,
// permissions kept) and real chmod/rm/rmdir.

const assets = path.join(import.meta.dir, "../defaults/frame/settings/resume");
const top = fs.mkdtempSync(path.join(os.tmpdir(), "herdr-resume-"));
// A quote and a space in the home folder: commands must stay one shell word.
const home = path.join(top, "home it's");
afterAll(() => fs.rmSync(top, { recursive: true, force: true }));

let writes = 0;
let beforeWrite: ((p: string) => void) | null = null;

async function readTextFile(p: string): Promise<string | null> {
  try {
    if (!fs.statSync(p).isFile()) throw new Error("Not a regular file");
  } catch (e: any) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
  return fs.readFileSync(p, "utf8");
}

async function writeTextFile(p: string, text: string, expected: string | null) {
  writes++;
  if (beforeWrite && p.endsWith(".json")) {
    const run = beforeWrite;
    beforeWrite = null;
    run(p);
  }
  if ((await readTextFile(p)) !== expected) {
    throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here.");
  }
  fs.mkdirSync(path.dirname(p), { recursive: true });
  if (expected === null) {
    fs.writeFileSync(p, text, { flag: "wx" });
    return null;
  }
  const target = fs.realpathSync(p);
  const temp = `${target}.herdr-app-write`;
  fs.writeFileSync(temp, text, { flag: "wx" });
  fs.chmodSync(temp, fs.statSync(target).mode & 0o7777);
  fs.renameSync(temp, target);
  return null;
}

async function exec(command: string, args: string[] = []) {
  const r = spawnSync(command, args, { encoding: "utf8", cwd: top });
  if (r.error) throw r.error;
  return { code: r.status ?? -1, stdout: r.stdout, stderr: r.stderr };
}

const host = { exec, readTextFile, writeTextFile, home, assets };
const ids = ["claude", "codex", "opencode", "agy"];
const claudeSettings = `${home}/.claude/settings.json`;
const codexHooks = `${home}/.codex/hooks.json`;
const agyHooks = `${home}/.gemini/config/hooks.json`;
const json = (value: unknown) => JSON.stringify(value, null, 2) + "\n";
const read = (p: string) => fs.readFileSync(p, "utf8");

// Every file under home with its text, symlinks as links.
function snapshot() {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) out[p] = "-> " + fs.readlinkSync(p);
      else if (entry.isDirectory()) {
        out[p + "/"] = "";
        walk(p);
      } else out[p] = read(p);
    }
  };
  walk(home);
  return out;
}

const seededClaude = json({
  model: "opus",
  hooks: {
    PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "~/.claude/hooks/guard.sh" }] }],
    Stop: [{ hooks: [{ type: "command", command: "afplay Pop.aiff" }] }],
  },
});
const seededCodex = json({
  hooks: { SessionStart: [{ hooks: [{ command: "bash other.sh", timeout: 10, type: "command" }] }] },
});
const seededAgy = json({ "other-set": { Stop: [{ type: "command", command: "echo done", timeout: 5 }] } });

beforeEach(() => {
  fs.rmSync(top, { recursive: true, force: true });
  fs.mkdirSync(`${top}/dotfiles`, { recursive: true });
  fs.writeFileSync(`${top}/dotfiles/claude.json`, seededClaude);
  fs.mkdirSync(`${home}/.claude`, { recursive: true });
  fs.symlinkSync(`${top}/dotfiles/claude.json`, claudeSettings);
  fs.mkdirSync(`${home}/.codex`, { recursive: true });
  fs.writeFileSync(codexHooks, seededCodex);
  fs.mkdirSync(`${home}/.gemini/config`, { recursive: true });
  fs.writeFileSync(agyHooks, seededAgy);
  fs.mkdirSync(`${home}/.config/opencode/plugins/other`, { recursive: true });
  writes = 0;
  beforeWrite = null;
});

test("setting up merges next to unrelated hooks, through a symlink, then changes nothing", async () => {
  for (const id of ids) expect(await inspect(host, id)).toBe("off");
  for (const id of ids) await setUp(host, id);
  for (const id of ids) expect(await inspect(host, id)).toBe("on");

  expect(fs.lstatSync(claudeSettings).isSymbolicLink()).toBe(true);
  const claude = JSON.parse(read(claudeSettings));
  const ours = { type: "command", command: "~/.claude/hooks/herdr-resume.sh", timeout: 5, async: true };
  expect(claude.model).toBe("opus");
  expect(claude.hooks.PreToolUse).toEqual(JSON.parse(seededClaude).hooks.PreToolUse);
  expect(claude.hooks.Stop).toEqual([...JSON.parse(seededClaude).hooks.Stop, { hooks: [ours] }]);
  expect(claude.hooks.SessionStart).toEqual([{ hooks: [ours] }]);
  expect(claude.hooks.UserPromptSubmit).toEqual([{ hooks: [ours] }]);
  expect(fs.statSync(`${home}/.claude/hooks/herdr-resume.sh`).mode & 0o111).not.toBe(0);
  expect(read(`${home}/.claude/hooks/herdr-resume.sh`)).toBe(read(`${assets}/claude.sh`));

  const codex = JSON.parse(read(codexHooks));
  const command = `bash '${home.replace("'", `'\\''`)}/.codex/hooks/herdr-resume.sh'`;
  expect(codex.hooks.SessionStart[0]).toEqual(JSON.parse(seededCodex).hooks.SessionStart[0]);
  expect(codex.hooks.SessionStart[1]).toEqual({ hooks: [{ type: "command", command, timeout: 10 }] });
  expect(spawnSync("sh", ["-c", `set -- ${command}; printf %s "$2"`], { encoding: "utf8" }).stdout)
    .toBe(`${home}/.codex/hooks/herdr-resume.sh`);

  const agy = JSON.parse(read(agyHooks));
  expect(agy["other-set"]).toEqual(JSON.parse(seededAgy)["other-set"]);
  expect(Object.keys(agy["herdr-resume"])).toEqual(["PreInvocation", "Stop"]);

  expect(read(`${home}/.config/opencode/plugins/herdr-resume/tui.js`)).toBe(read(`${assets}/opencode-tui.js.txt`));
  expect(read(`${home}/.config/opencode/plugins/herdr-resume/package.json`)).toBe(read(`${assets}/opencode-package.json.txt`));

  const before = snapshot();
  writes = 0;
  for (const id of ids) await setUp(host, id);
  expect(writes).toBe(0);
  expect(snapshot()).toEqual(before);
});

test("removing restores every file byte for byte and leaves others' folders", async () => {
  const before = snapshot();
  for (const id of ids) await setUp(host, id);
  for (const id of ids) await remove(host, id);
  for (const id of ids) await remove(host, id);
  for (const id of ids) expect(await inspect(host, id)).toBe("off");
  expect(snapshot()).toEqual(before);
  expect(read(`${top}/dotfiles/claude.json`)).toBe(seededClaude);
});

test("a hand-made setup converges without duplicates or rewrites", async () => {
  const p = plan("codex", home);
  const own = { hooks: [{ command: p.config.hook.command, timeout: 10, type: "command" }] };
  const handmade = json({ hooks: { SessionStart: [own], UserPromptSubmit: [own], Stop: [own] } });
  fs.writeFileSync(codexHooks, handmade);
  fs.mkdirSync(`${home}/.codex/hooks`);
  fs.writeFileSync(`${home}/.codex/hooks/herdr-resume.sh`, "# an older script\n");
  expect(await inspect(host, "codex")).toBe("update");
  await setUp(host, "codex");
  expect(read(codexHooks)).toBe(handmade);
  expect(await inspect(host, "codex")).toBe("on");

  // agy: the same hooks in another key order are not a difference.
  const command = plan("agy", home).config.hook.command;
  const hook = { timeout: 10, command, type: "command" };
  const reordered = json({ "herdr-resume": { Stop: [hook], PreInvocation: [hook] } });
  fs.writeFileSync(agyHooks, reordered);
  await setUp(host, "agy");
  expect(read(agyHooks)).toBe(reordered);
  expect(await inspect(host, "agy")).toBe("on");
});

test("a partial setup is reported and repaired", async () => {
  await setUp(host, "claude");
  const settings = JSON.parse(read(claudeSettings));
  delete settings.hooks.UserPromptSubmit;
  fs.writeFileSync(claudeSettings, json(settings));
  fs.chmodSync(`${home}/.claude/hooks/herdr-resume.sh`, 0o644);
  expect(await inspect(host, "claude")).toBe("partial");
  await setUp(host, "claude");
  expect(await inspect(host, "claude")).toBe("on");
});

test("another writer between read and write is kept, and the merge is retried", async () => {
  beforeWrite = (p) => {
    const doc = JSON.parse(read(p));
    doc.raced = true;
    fs.writeFileSync(p, json(doc));
  };
  await setUp(host, "claude");
  const doc = JSON.parse(read(claudeSettings));
  expect(doc.raced).toBe(true);
  expect(doc.hooks.SessionStart).toHaveLength(1);
  expect(await inspect(host, "claude")).toBe("on");
});

test("settings that can't be merged stop the setup before any file is written", async () => {
  for (const [text, message] of [
    ["{ bad", "~/.codex/hooks.json isn't valid JSON"],
    ["[]", "~/.codex/hooks.json isn't a JSON object"],
    [json({ hooks: [] }), `"hooks" in ~/.codex/hooks.json isn't an object`],
    [json({ hooks: { Stop: { notalist: 1 } } }), `"hooks.Stop" in ~/.codex/hooks.json isn't a list`],
  ]) {
    fs.writeFileSync(codexHooks, text);
    await expect(setUp(host, "codex")).rejects.toThrow(message);
    expect(fs.existsSync(`${home}/.codex/hooks`)).toBe(false);
    expect(read(codexHooks)).toBe(text);
  }
  fs.writeFileSync(codexHooks, "{ bad");
  await expect(inspect(host, "codex")).rejects.toThrow("~/.codex/hooks.json isn't valid JSON");
});

test("a file that keeps changing gives a message for this page", async () => {
  let n = 0;
  const busy = { ...host, writeTextFile: async () => { n++; throw new Error("The file changed outside Herdr. Reload before saving; your draft is still here."); } };
  const error = await setUp(busy, "opencode").catch((e: Error) => e);
  expect(n).toBe(3);
  expect(String(error)).toContain("Can't save ~/.config/opencode/plugins/herdr-resume/package.json. It kept changing");
  expect(String(error)).not.toContain("draft");
});

test("codex hooks count as off only when codex says so", async () => {
  const answer = (stdout: string) => ({ ...host, exec: async () => ({ code: 0, stdout, stderr: "" }) });
  expect(await codexHooksOn(answer("hooks                stable    true\n"))).toBe(true);
  expect(await codexHooksOn(answer("hooks                stable    false\n"))).toBe(false);
  expect(await codexHooksOn(answer("codex_hooks          under development  false\n"))).toBe(false);
  expect(await codexHooksOn(answer("plugin_hooks         removed   false\n"))).toBe(true);
  expect(await codexHooksOn({ ...host, exec: async () => { throw new Error("not installed"); } })).toBe(true);
});
