// Resume after a restart: what Settings > Agents installs into each agent's own folder so the agent
// reports its resume command to herdr-core (OSC 7577). No UI here: pages/agents.js shows it.
//
// Every function takes `host`: { exec, readTextFile, writeTextFile, home, assets } (the `herdr`
// functions, the home folder and the folder of the shipped files). Agent files are read, merged and
// written back with the read text as `expected`; unrelated keys and hooks are kept, and nothing is
// written when nothing changes (Codex trusts hooks by their place in hooks.json).

export const AGENTS = [
  { id: "claude", program: "claude", name: "Claude Code", jq: true },
  { id: "codex", program: "codex", name: "Codex", jq: true },
  { id: "opencode", program: "opencode", name: "OpenCode", jq: false },
  { id: "agy", program: "antigravity", name: "Antigravity CLI", jq: true },
];

const quote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
const quoteIfNeeded = (text) => (/^[A-Za-z0-9_/.,:@%+=-]+$/.test(text) ? text : quote(text));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

// Where each agent's pieces go. Commands match what people set up by hand before this page.
export function plan(id, home) {
  switch (id) {
    case "claude": {
      const script = `${home}/.claude/hooks/herdr-resume.sh`;
      return {
        files: [{ asset: "claude.sh", path: script, executable: true }],
        config: {
          kind: "groups",
          path: `${home}/.claude/settings.json`,
          events: ["SessionStart", "UserPromptSubmit", "Stop"],
          hook: { type: "command", command: "~/.claude/hooks/herdr-resume.sh", timeout: 5, async: true },
        },
      };
    }
    case "codex": {
      const script = `${home}/.codex/hooks/herdr-resume.sh`;
      return {
        files: [{ asset: "codex.sh", path: script }],
        config: {
          kind: "groups",
          path: `${home}/.codex/hooks.json`,
          events: ["SessionStart", "UserPromptSubmit", "Stop"],
          hook: { type: "command", command: `bash ${quote(script)}`, timeout: 10 },
        },
      };
    }
    case "agy": {
      const script = `${home}/.gemini/config/hooks/herdr-resume.sh`;
      return {
        files: [{ asset: "agy.sh", path: script }],
        config: {
          kind: "named",
          path: `${home}/.gemini/config/hooks.json`,
          name: "herdr-resume",
          events: ["PreInvocation", "Stop"],
          hook: { type: "command", command: `bash ${quoteIfNeeded(script)}`, timeout: 10 },
        },
      };
    }
    case "opencode": {
      // OpenCode 2.x loads every folder in its plugins folder: no config entry.
      const dir = `${home}/.config/opencode/plugins/herdr-resume`;
      return {
        files: [
          { asset: "opencode-package.json.txt", path: `${dir}/package.json` },
          { asset: "opencode-tui.js.txt", path: `${dir}/tui.js` },
        ],
      };
    }
  }
  throw new Error(`unknown agent ${id}`);
}

function short(path, home) {
  return path.startsWith(home + "/") ? "~" + path.slice(home.length) : path;
}

function parse(text, path, home) {
  if (text === null || text.trim() === "") return {};
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new Error(`${short(path, home)} isn't valid JSON. Fix it, then try again.`);
  }
  if (!isObject(doc)) throw new Error(`${short(path, home)} isn't a JSON object.`);
  return doc;
}

const isOurs = (hook, command) => isObject(hook) && hook.type === "command" && hook.command === command;

// How many of our events a config has, out of config.events.
function registered(doc, config) {
  if (config.kind === "named") {
    const set = doc[config.name];
    if (!isObject(set)) return 0;
    return config.events.filter((event) =>
      Array.isArray(set[event]) && set[event].some((hook) => isOurs(hook, config.hook.command))).length;
  }
  const hooks = doc.hooks;
  if (!isObject(hooks)) return 0;
  return config.events.filter((event) => Array.isArray(hooks[event]) && hooks[event].some((group) =>
    isObject(group) && Array.isArray(group.hooks) && group.hooks.some((hook) => isOurs(hook, config.hook.command)))).length;
}

// Claude and Codex: { hooks: { Event: [{ hooks: [hook] }] } }. Adds a group per missing event, at the end.
function addGroups(doc, config, home) {
  if (doc.hooks === undefined) doc.hooks = {};
  if (!isObject(doc.hooks)) throw new Error(`"hooks" in ${short(config.path, home)} isn't an object. Fix it, then try again.`);
  for (const event of config.events) {
    const groups = doc.hooks[event] ?? [];
    if (!Array.isArray(groups)) throw new Error(`"hooks.${event}" in ${short(config.path, home)} isn't a list. Fix it, then try again.`);
    const present = groups.some((group) => isObject(group) && Array.isArray(group.hooks) &&
      group.hooks.some((hook) => isOurs(hook, config.hook.command)));
    if (!present) doc.hooks[event] = [...groups, { hooks: [{ ...config.hook }] }];
  }
}

// Takes out only our hooks; a group or event left empty by that goes too.
function removeGroups(doc, config) {
  if (!isObject(doc.hooks)) return;
  let removed = false;
  for (const [event, groups] of Object.entries(doc.hooks)) {
    if (!Array.isArray(groups)) continue;
    let changed = false;
    const kept = [];
    for (const group of groups) {
      if (!isObject(group) || !Array.isArray(group.hooks)) {
        kept.push(group);
        continue;
      }
      const hooks = group.hooks.filter((hook) => !isOurs(hook, config.hook.command));
      if (hooks.length === group.hooks.length) kept.push(group);
      else {
        changed = true;
        if (hooks.length) kept.push({ ...group, hooks });
      }
    }
    if (!changed) continue;
    removed = true;
    if (kept.length) doc.hooks[event] = kept;
    else delete doc.hooks[event];
  }
  if (removed && Object.keys(doc.hooks).length === 0) delete doc.hooks;
}

// agy: { "<name>": { Event: [hook] } }. Our set is ours alone.
function namedSet(config) {
  return Object.fromEntries(config.events.map((event) => [event, [{ ...config.hook }]]));
}

// The same JSON value, whatever the key order.
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}
const same = (a, b) => JSON.stringify(canonical(a)) === JSON.stringify(canonical(b));

// What setting up and removing do to the agent's settings document.
function addTo(config, home) {
  return config.kind === "groups"
    ? (doc) => addGroups(doc, config, home)
    : (doc) => { if (!same(doc[config.name], namedSet(config))) doc[config.name] = namedSet(config); };
}
function removeFrom(config) {
  return config.kind === "groups" ? (doc) => removeGroups(doc, config) : (doc) => { delete doc[config.name]; };
}

// writeTextFile's own wording is for editors; say what happened here.
function saveError(path, home, error) {
  const message = String(error?.message ?? error);
  const why = /changed (outside Herdr|while saving)/.test(message) ? "It kept changing while Herdr saved it." : message;
  return new Error(`Can't save ${short(path, home)}. ${why} Try again.`);
}

// Writes text unless it's already there; retried when another writer wins.
async function writeFile(host, path, text) {
  for (let attempt = 0; ; attempt++) {
    const current = await host.readTextFile(path);
    if (current === text) return;
    try {
      await host.writeTextFile(path, text, current);
      return;
    } catch (e) {
      if (attempt === 2) throw saveError(path, host.home, e);
    }
  }
}

// Read, edit, write back if changed; retried when another writer wins.
async function editJson(host, path, edit) {
  for (let attempt = 0; ; attempt++) {
    const text = await host.readTextFile(path);
    const doc = parse(text, path, host.home);
    const before = JSON.stringify(doc);
    edit(doc);
    if (JSON.stringify(doc) === before) return false;
    try {
      await host.writeTextFile(path, JSON.stringify(doc, null, 2) + "\n", text);
      return true;
    } catch (e) {
      if (attempt === 2) throw saveError(path, host.home, e);
    }
  }
}

async function asset(host, name) {
  const text = await host.readTextFile(`${host.assets}/${name}`);
  if (text === null) throw new Error(`Herdr's copy of ${name} is missing. Restart Herdr, then try again.`);
  return text;
}

async function isExecutable(host, path) {
  try {
    return (await host.exec("test", ["-x", path])).code === 0;
  } catch {
    return false;
  }
}

function checkHome(home) {
  if (!home || !home.startsWith("/") || home === "/") throw new Error("Can't tell where your home folder is.");
}

// What's there now: "off" (nothing of ours), "partial" (some of it), "on" or "update"
// (all there, but a file differs from this version of Herdr).
export async function inspect(host, id) {
  checkHome(host.home);
  const p = plan(id, host.home);
  let present = 0, total = 0, differs = false;
  for (const file of p.files) {
    total++;
    const [text, shipped] = await Promise.all([host.readTextFile(file.path), asset(host, file.asset)]);
    if (text === null) continue;
    present++;
    if (text !== shipped || (file.executable && !(await isExecutable(host, file.path)))) differs = true;
  }
  if (p.config) {
    total += p.config.events.length;
    const doc = parse(await host.readTextFile(p.config.path), p.config.path, host.home);
    present += registered(doc, p.config);
    if (p.config.kind === "named" && isObject(doc[p.config.name]) && !same(doc[p.config.name], namedSet(p.config))) differs = true;
  }
  if (present === 0) return "off";
  if (present < total) return "partial";
  return differs ? "update" : "on";
}

export async function setUp(host, id) {
  checkHome(host.home);
  const p = plan(id, host.home);
  // A settings file that can't be merged stops the setup before any file lands.
  if (p.config) addTo(p.config, host.home)(parse(await host.readTextFile(p.config.path), p.config.path, host.home));
  for (const file of p.files) await writeFile(host, file.path, await asset(host, file.asset));
  for (const file of p.files.filter((file) => file.executable)) {
    const { code, stderr } = await host.exec("chmod", ["+x", file.path]);
    if (code !== 0) throw new Error(`Can't make ${short(file.path, host.home)} executable. ${stderr.trim()}`);
  }
  if (p.config) await editJson(host, p.config.path, addTo(p.config, host.home));
}

export async function remove(host, id) {
  checkHome(host.home);
  const p = plan(id, host.home);
  if (p.config) await editJson(host, p.config.path, removeFrom(p.config));
  for (const file of p.files) {
    if (!file.path.startsWith(host.home + "/")) continue;
    const { code, stderr } = await host.exec("rm", ["-f", "--", file.path]);
    if (code !== 0) throw new Error(`Can't delete ${short(file.path, host.home)}. ${stderr.trim()}`);
  }
  // Folders only if empty: never take files we didn't put there.
  for (const dir of new Set(p.files.map((file) => file.path.slice(0, file.path.lastIndexOf("/"))))) {
    await host.exec("rmdir", [dir]).catch(() => null);
  }
}

const PROBE = { timeout: 5000 };

// Whether jq (which the hook scripts use) runs.
export async function hasJq(host) {
  try {
    return (await host.exec("jq", ["--version"], PROBE)).code === 0;
  } catch {
    return false;
  }
}

// OpenCode's major version, or null if it can't be told.
export async function openCodeMajor(host) {
  try {
    const { code, stdout } = await host.exec("opencode", ["--version"], PROBE);
    const major = code === 0 ? stdout.match(/(\d+)\.\d+/)?.[1] : null;
    return major ? Number(major) : null;
  } catch {
    return null;
  }
}

// False when Codex has hooks turned off ([features] hooks = false), else true.
export async function codexHooksOn(host) {
  try {
    const { code, stdout } = await host.exec("codex", ["features", "list"], PROBE);
    return !(code === 0 && /^(codex_)?hooks\s+.+?\s+false\s*$/m.test(stdout));
  } catch {
    return true;
  }
}
