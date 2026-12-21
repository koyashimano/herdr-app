import { div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { appHome, exec, home, knownAgents, readTextFile, writeTextFile } from "herdr";
import { AGENTS, codexHooksOn, hasJq, inspect, openCodeMajor, remove, setUp } from "../resume.js";

const host = () => ({ exec, readTextFile, writeTextFile, home: home(), assets: `${appHome()}/frame/settings/resume` });

const ABOUT = {
  on: "Set up: conversations resume after a restart.",
  update: "Set up with an older script. Update to get the current one.",
  partial: "Partly set up. Set up again to finish it, or remove it.",
  off: "Not set up.",
};

const PILL = {
  on: ["On", "accent"], update: ["Update available", "warn"], partial: ["Partly set up", "warn"], unknown: ["Unknown", "muted"],
};

export const agentsPage = {
  // Probe when the page opens and after an action. `outcome` (per agent: { error } or { removed })
  // is what the action said; it shows until the next probe.
  refreshAgents(cx, outcome = {}) {
    this.agentsOutcome = outcome;
    const revision = this.agentsRevision = (this.agentsRevision ?? 0) + 1;
    cx.spawn(async (cx) => {
      const h = host();
      const [programs, jq] = await Promise.all([knownAgents().catch(() => null), hasJq(h)]);
      const rows = {};
      await Promise.all(AGENTS.map(async (agent) => {
        const entry = programs?.find(({ key }) => key === agent.program);
        const row = { installed: entry ? entry.installed : null };
        try {
          row.state = await inspect(h, agent.id);
        } catch (e) {
          row.state = "unknown";
          row.error = String(e?.message ?? e);
        }
        if (agent.id === "opencode" && row.installed !== false) {
          const major = await openCodeMajor(h);
          row.old = major !== null && major < 2;
        }
        if (agent.id === "codex" && row.installed !== false) row.hooksOff = !(await codexHooksOn(h));
        rows[agent.id] = row;
      }));
      if (this.agentsRevision !== revision) return;
      this.resume = { jq, rows };
      this.agentsOutcome = outcome;
      cx.notify();
    });
  },

  agentsAction(agent, action, cx) {
    if (this.agentsBusy) return;
    this.agentsBusy = agent.id;
    cx.notify();
    cx.spawn(async (cx) => {
      let outcome = action === "remove" ? { removed: true } : {};
      try {
        await (action === "remove" ? remove : setUp)(host(), agent.id);
      } catch (e) {
        outcome = { error: String(e?.message ?? e) };
      }
      this.agentsBusy = null;
      this.refreshAgents(cx, { [agent.id]: outcome });
      cx.notify();
    });
  },

  agentRow(t, agent, row, jq) {
    const busy = this.agentsBusy === agent.id;
    const needsJq = agent.jq && !jq;
    const missing = row.installed === false;
    const state = row.state;
    const outcome = this.agentsOutcome?.[agent.id] ?? {};
    const notes = [];
    if (state === "unknown") notes.push(`Can't check: ${row.error}`);
    else if (missing && state === "off") notes.push(`${agent.name} isn't installed on this computer.`);
    else if (row.old) notes.push("Needs OpenCode 2 or later.");
    else {
      notes.push(ABOUT[state]);
      if (missing) notes.push(`${agent.name} isn't installed on this computer.`);
    }
    if (agent.id === "codex" && (state === "on" || state === "update")) {
      notes.push("Codex runs new hooks only after you trust them: run /hooks in Codex, or accept its prompt at start. " +
        "Removing them can make Codex ask again about hooks listed after them.");
    }
    if (row.hooksOff) notes.push("Hooks are off in Codex: set hooks = true under [features] in ~/.codex/config.toml.");
    if (needsJq) notes.push("Needs jq.");
    if (outcome.removed && state === "off") {
      notes.push(`Removed. Restart any ${agent.name} that's running: until then a restart may still try to resume it.`);
    }
    const error = outcome.error;

    const canSetUp = !busy && !this.agentsBusy && !needsJq && !row.old && !(missing && state === "off");
    const set = (label) => this.primaryButton(t, `st-agent-${agent.id}-setup`, label,
      canSetUp ? (_e, cx) => this.agentsAction(agent, "setup", cx) : null);
    const drop = this.button(t, `st-agent-${agent.id}-remove`, "Remove",
      !busy && !this.agentsBusy ? (_e, cx) => this.agentsAction(agent, "remove", cx) : null, "danger");
    const controls = h_flex().gap(8).items_center()
      .when(Boolean(PILL[state]), (el) => el.child(this.pill(t, ...PILL[state])))
      .when(busy, (el) => el.child(div().text_size(12).text_color(t.dim).child("Working…")))
      .when(!busy && state === "update", (el) => el.child(set("Update")))
      .when(!busy && (state === "off" || state === "partial") && !(missing && state === "off"), (el) => el.child(set("Set up")))
      // Unknown: some of ours may be there, so Remove stays.
      .when(!busy && state !== "off", (el) => el.child(drop));

    const about = v_flex().gap(2)
      .children(notes.map((note) => div().child(note)))
      .when(Boolean(error), (el) => el.child(this.notice(t, error)));
    return this.row(t, agent.name, about, controls);
  },

  agentsSection(t) {
    const data = this.resume;
    if (!data) return this.group(t, "Resume after a restart", [this.row(t, "Checking your agents…")]);
    const needsJq = !data.jq;
    return v_flex().w_full().gap(14)
      .when(needsJq, (el) => el.child(div().px(12).py(8).rounded(8)
        .border_1().border_color(t.working + "45").bg(t.working + "12")
        .child(div().text_size(12.5).line_height("18px").text_color(t.foreground)
          .child("Claude Code, Codex and Antigravity CLI need jq to resume. Install it (brew install jq on macOS, " +
            "your package manager on Linux), then choose Agents again."))))
      .child(this.group(t, "Resume after a restart",
        AGENTS.map((agent) => this.agentRow(t, agent, data.rows[agent.id] ?? { state: "off" }, data.jq)),
        "Herdr keeps your terminals when your computer or herdr-core restarts. A set-up agent tells herdr-core how to " +
          "resume its conversation, so it comes back where it left off instead of a plain shell. Setting up copies a " +
          "small script or plugin into the agent's own folder and adds a hook to its settings, keeping everything else; " +
          "Remove takes out only those. Applies to agents on this computer. Setup covers agents started after it, " +
          "and launch options such as the model aren't kept."));
  },

  agents(t) {
    return this.agentsSection(t);
  },
};
