// SSH Manager: a small list of SSH hosts. Click a host to open it in a new tab.
// Saved hosts live in ~/.config/herdr-ssh/hosts.json; hosts from ~/.ssh/config are listed read-only
// (only their group is stored, in hosts.json). Hosts are shown in collapsible groups.
// Everything follows a machine: by default the shown space's. Its hosts.json and ssh config are read
// there, reachability is checked from there, and sessions open in a space on that machine, so they
// show up on every Herdr window connected to it (open it from another device inside a space of this machine).
// Passwords are never stored: ssh asks for them in the terminal (use keys or ssh-agent for none).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, home, exec, readTextFile, checking, notify, spaces, machines } from "herdr";

const FIELDS = [
  { key: "name", label: "Name", placeholder: "web-prod" },
  { key: "group", label: "Group (optional)", placeholder: "Office, Lab, VPS…" },
  { key: "host", label: "Host / IP", placeholder: "192.168.1.10 or example.com" },
  { key: "port", label: "Port", placeholder: "22" },
  { key: "user", label: "User", placeholder: "root" },
  { key: "key", label: "Identity file (optional)", placeholder: "~/.ssh/id_ed25519" },
  { key: "options", label: "Extra ssh options (optional)", placeholder: "-J bastion -L 8080:localhost:80" },
];

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

export default class SshManager extends View {
  init(_props, cx) {
    this.machine = spaces().find((sp) => sp.active)?.machine ?? null; // null: this computer
    this.homeDir = null;    // home folder on this.machine
    this.path = null;
    this.hosts = [];        // saved hosts
    this.configHosts = [];  // from ~/.ssh/config
    this.raw = null;        // file text as last read/written (for safe writes)
    this.status = {};       // id -> "up" | "down" | "checking" | "unknown"
    this.filter = "";
    this.sel = 0;
    this.mode = "list";     // "list" | "form"
    this.editing = null;    // id of the host being edited, null for a new one
    this.form = [];         // InputStates for FIELDS
    this.formFocus = 0;
    this.confirmDelete = null;
    this.error = "";
    this.loaded = false;
    this.configGroups = {}; // ssh-config alias -> group
    this.collapsed = [];    // folded group names
    this.formFields = FIELDS;
    this.editingConfig = null; // ssh-config alias whose group is being edited

    this.handle = cx.focus_handle();
    this.search = InputState.new({ placeholder: "Search hosts…" });
    this.search.on("change", (_e, cx) => { this.filter = this.search.value(); this.sel = 0; cx.notify(); });
    this.search.on("submit", (_e, cx) => { const h = this.visible()[this.sel]; if (h) this.connect(h, "tab"); });
    this.search.focus();
    cx.timer.after(400, () => { if (this.mode === "list") this.search.focus(); });

    this.reload(cx);
  }

  // ---------- data ----------
  on() { return this.machine ? { on: this.machine } : {}; }

  machineLabel(m = this.machine) { return m ?? "this computer"; }

  setMachine(m, cx) {
    if (m === this.machine) return;
    this.machine = m;
    this.homeDir = null;
    this.hosts = []; this.configHosts = []; this.configGroups = {}; this.collapsed = [];
    this.status = {}; this.raw = null; this.loaded = false; this.error = ""; this.sel = 0;
    cx.notify();
    this.reload(cx);
  }

  reload(cx) {
    cx.spawn(async (cx) => {
      const machine = this.machine;
      if (!this.homeDir) {
        try {
          this.homeDir = machine
            ? (await exec("sh", ["-c", 'printf %s "$HOME"'], { on: machine, timeout: 10000 })).stdout.trim()
            : home();
        } catch (e) {
          if (machine !== this.machine) return;
          this.error = `Cannot reach ${machine}: ${e}`;
          this.loaded = true;
          cx.notify();
          return;
        }
      }
      if (machine !== this.machine) return;
      this.path = `${this.homeDir}/.config/herdr-ssh/hosts.json`;
      try {
        this.raw = await readTextFile(this.path, this.on());
        const data = this.raw ? JSON.parse(this.raw) : { hosts: [] };
        this.hosts = Array.isArray(data.hosts) ? data.hosts : [];
        this.configGroups = data.configGroups && typeof data.configGroups === "object" ? data.configGroups : {};
        this.collapsed = Array.isArray(data.collapsed) ? data.collapsed : [];
      } catch (e) {
        this.error = `Cannot read ${this.path}: ${e}`;
      }
      try {
        this.configHosts = parseSshConfig(await readTextFile(`${this.homeDir}/.ssh/config`, this.on()));
      } catch (_) { this.configHosts = []; }
      this.loaded = true;
      cx.notify();
      this.probeAll(cx);
    });
  }

  async save(cx) {
    const text = JSON.stringify({ hosts: this.hosts, configGroups: this.configGroups, collapsed: this.collapsed }, null, 2) + "\n";
    try {
      if (checking() || !this.path) return;
      // Atomic write via a temp file; exec is not limited to the app folder.
      const r = await exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1.tmp" && chmod 600 "$1.tmp" && mv "$1.tmp" "$1"', "save", this.path, text], this.on());
      if (r.code !== 0) throw new Error(r.stderr.trim() || `exit ${r.code}`);
      this.raw = text;
      this.error = "";
    } catch (e) {
      this.error = `Save failed: ${e}`;
      this.reload(cx);
    }
    cx.notify();
  }

  all() {
    return [
      ...this.hosts.map((h) => ({ ...h, source: "saved" })),
      ...this.configHosts.map((h) => ({ ...h, group: this.configGroups[h.name] ?? "" })),
    ];
  }

  groupNames() {
    return [...new Set(this.all().map((h) => (h.group ?? "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  }

  // Filtered hosts in groups: named groups A-Z, then ungrouped. Folding is ignored while searching.
  groups() {
    const f = this.filter.trim().toLowerCase();
    const list = f ? this.all().filter((h) => [h.name, h.host, h.user, h.group].some((v) => (v ?? "").toLowerCase().includes(f))) : this.all();
    const map = new Map();
    for (const h of list) {
      const g = (h.group ?? "").trim();
      if (!map.has(g)) map.set(g, []);
      map.get(g).push(h);
    }
    const names = [...map.keys()].sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
    return names.map((name) => ({ name, label: name || "Ungrouped", hosts: map.get(name), collapsed: !f && this.collapsed.includes(name) }));
  }

  visible() {
    return this.groups().flatMap((g) => (g.collapsed ? [] : g.hosts));
  }

  toggleGroup(name, cx) {
    this.collapsed = this.collapsed.includes(name) ? this.collapsed.filter((n) => n !== name) : [...this.collapsed, name];
    cx.notify();
    cx.spawn(async (cx) => this.save(cx));
  }

  // ---------- reachability ----------
  probeAll(cx) {
    if (checking()) return;
    for (const h of this.all()) this.probe(h, cx);
  }

  probe(h, cx) {
    if (h.viaProxy) { this.status[h.id] = "unknown"; cx.notify(); return; }
    this.status[h.id] = "checking";
    cx.notify();
    cx.spawn(async (cx) => {
      let ok = false;
      try {
        const r = await exec("timeout", ["3", "bash", "-c", 'exec 3<>"/dev/tcp/$1/$2"', "probe", h.host, String(h.port || 22)], { timeout: 5000, ...this.on() });
        ok = r.code === 0;
      } catch (_) { ok = false; }
      this.status[h.id] = ok ? "up" : "down";
      cx.notify();
    });
  }

  // ---------- connect ----------
  sshArgs(h) {
    if (h.source === "config") return ["ssh", h.name];
    const args = ["ssh"];
    if (h.port && String(h.port) !== "22") args.push("-p", String(h.port));
    if (h.key) args.push("-i", h.key.replace(/^~(?=\/|$)/, this.homeDir ?? "~"));
    if (h.options) args.push(...h.options.trim().split(/\s+/).filter(Boolean));
    args.push(h.user ? `${h.user}@${h.host}` : h.host);
    return args;
  }

  connect(h, where) {
    const cmd = this.sshArgs(h).map(q).join(" ");
    // Keep the pane open when ssh itself fails (exit 255) so the error can be read.
    const script = `echo ${q("→ " + cmd.replace(/'/g, ""))}; ${cmd}; ec=$?; ` +
      `if [ $ec -eq 255 ]; then printf '\\n[ssh failed, exit %s] Press Enter to close… ' $ec; read -r _; fi`;
    const argv = ["sh", "-c", script];
    // Open on this.machine: in the shown space if it is there, else its first space, else a new space.
    const all = spaces();
    const shown = all.find((sp) => sp.active);
    const space = shown && (shown.machine ?? null) === this.machine ? shown : all.find((sp) => (sp.machine ?? null) === this.machine);
    if (where === "split" && space === shown) run("terminal.open", { argv, place: "right", name: h.name });
    else if (space) run("tab.new", { name: h.name, argv, space: space.id });
    else run("space.new", { name: "ssh", machine: this.machine ?? "", argv });
    const ov = props()?.overlay;
    if (ov) closeOverlay(ov);
  }

  // ---------- form ----------
  openForm(h, cx) {
    this.releaseForm();
    const configOnly = h?.source === "config";
    this.editing = configOnly ? null : (h?.id ?? null);
    this.editingConfig = configOnly ? h.name : null;
    this.formFields = configOnly ? FIELDS.filter((f) => f.key === "group") : FIELDS;
    this.error = "";
    this.form = this.formFields.map((f, i) => {
      const s = InputState.new({ placeholder: f.placeholder, value: h ? String(h[f.key] ?? "") : (f.key === "port" ? "22" : "") });
      s.on("focus", (_e, cx) => { this.formFocus = i; cx.notify(); });
      s.on("submit", (_e, cx) => this.submitForm(cx));
      return s;
    });
    this.mode = "form";
    this.formFocus = 0;
    this.form[0].focus();
    cx.notify();
  }

  releaseForm() {
    for (const s of this.form) s.release();
    this.form = [];
  }

  closeForm(cx) {
    this.releaseForm();
    this.mode = "list";
    this.editing = null;
    this.editingConfig = null;
    this.search.focus();
    cx.notify();
  }

  submitForm(cx) {
    const v = Object.fromEntries(this.formFields.map((f, i) => [f.key, this.form[i].value().trim()]));
    if (this.editingConfig) {
      const alias = this.editingConfig;
      const next = { ...this.configGroups };
      if (v.group) next[alias] = v.group; else delete next[alias];
      this.configGroups = next;
      this.closeForm(cx);
      cx.spawn(async (cx) => this.save(cx));
      return;
    }
    if (!v.host) { this.error = "Host is required."; cx.notify(); return; }
    if (v.port && !/^\d{1,5}$/.test(v.port)) { this.error = "Port must be a number."; cx.notify(); return; }
    const entry = { ...v, name: v.name || v.host, port: v.port || "22" };
    if (this.editing) {
      this.hosts = this.hosts.map((h) => (h.id === this.editing ? { ...h, ...entry } : h));
      entry.id = this.editing;
    } else {
      entry.id = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      this.hosts = [...this.hosts, entry];
    }
    const saved = { ...entry, source: "saved" };
    this.closeForm(cx);
    cx.spawn(async (cx) => { await this.save(cx); this.probe(saved, cx); });
  }

  remove(h, cx) {
    if (this.confirmDelete !== h.id) { this.confirmDelete = h.id; cx.notify(); return; }
    this.confirmDelete = null;
    this.hosts = this.hosts.filter((x) => x.id !== h.id);
    cx.spawn(async (cx) => { await this.save(cx); notify({ title: `Removed ${h.name}`, level: "info", timeout: 2500 }); });
  }

  // ---------- keys ----------
  key(e, cx) {
    if (this.mode === "form") {
      if (e.key === "escape") { this.closeForm(cx); cx.stop_propagation(); }
      else if (e.key === "tab") {
        const n = this.form.length;
        this.formFocus = (this.formFocus + (e.modifiers?.shift ? n - 1 : 1)) % n;
        this.form[this.formFocus].focus();
        cx.stop_propagation(); cx.notify();
      }
      return;
    }
    const list = this.visible();
    if (e.key === "down") { this.sel = Math.min(list.length - 1, this.sel + 1); cx.stop_propagation(); cx.notify(); }
    else if (e.key === "up") { this.sel = Math.max(0, this.sel - 1); cx.stop_propagation(); cx.notify(); }
    else if (e.key === "escape" && props()?.overlay) { closeOverlay(props().overlay); cx.stop_propagation(); }
  }

  // ---------- view ----------
  button(id, text, primary, action) {
    const t = theme();
    return h_flex().id(id).h(30).px(12).items_center().rounded(7)
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.88))
      .on_click((e, cx) => { cx.stop_propagation(); action(e, cx); })
      .child(text);
  }

  chip(id, text, color, action) {
    const t = theme();
    return div().id(id).px(7).py(2).rounded(5).text_size(11).text_color(color ?? t.muted).cursor_pointer()
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_click((e, cx) => { cx.stop_propagation(); action(e, cx); })
      .child(text);
  }

  row(h, i) {
    const t = theme();
    const st = this.status[h.id];
    const dot = st === "up" ? t.ansi2 : st === "down" ? t.ansi1 : st === "checking" ? t.ansi3 : t.dim;
    const target = `${h.user ? h.user + "@" : ""}${h.host}${h.port && String(h.port) !== "22" ? ":" + h.port : ""}`;
    const sel = i === this.sel;
    return h_flex().id(`row-${h.id}`).px(10).py(7).gap(10).items_center().rounded(8).cursor_pointer()
      .bg(sel ? t.selected : t.popover).hover((s) => s.bg(sel ? t.selected : t.hover))
      .on_click(() => this.connect(h, "tab"))
      .child(div().w(8).h(8).rounded(4).bg(dot).flex_none())
      .child(v_flex().flex_1().min_w(0)
        .child(div().text_size(13).font_medium().truncate().text_color(t.foreground).child(h.name))
        .child(div().text_size(11.5).truncate().text_color(t.dim).child(target)))
      .when(h.source === "config", (el) => el.child(div().px(6).py(1).rounded(4).border_1().border_color(t.border).text_size(10.5).text_color(t.dim).child("ssh config")))
      .when((spaces().find((sp) => sp.active)?.machine ?? null) === this.machine, (el) => el.child(this.chip(`split-${h.id}`, "Split", null, () => this.connect(h, "split"))))
      .when(h.source === "config", (el) => el.child(this.chip(`grp-edit-${h.id}`, "Group", null, (_e, cx) => this.openForm(h, cx))))
      .when(h.source === "saved", (el) => el
        .child(this.chip(`edit-${h.id}`, "Edit", null, (_e, cx) => this.openForm(h, cx)))
        .child(this.chip(`del-${h.id}`, this.confirmDelete === h.id ? "Confirm?" : "Delete", this.confirmDelete === h.id ? t.ansi1 : null, (_e, cx) => this.remove(h, cx))));
  }

  groupHeader(g) {
    const t = theme();
    const up = g.hosts.filter((h) => this.status[h.id] === "up").length;
    return h_flex().id(`grp-${g.name}`).px(6).pt(8).pb(3).gap(6).items_center().cursor_pointer().rounded(6)
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => this.toggleGroup(g.name, cx))
      .child(div().w(12).text_size(10).text_color(t.dim).child(g.collapsed ? "▸" : "▾"))
      .child(div().text_size(11.5).font_semibold().text_color(g.name ? t.muted : t.dim).child(g.label.toUpperCase()))
      .child(div().text_size(11).text_color(t.dim).child(`${g.hosts.length}`))
      .child(div().flex_1())
      .child(div().text_size(10.5).text_color(up ? t.ansi2 : t.dim).child(`${up}/${g.hosts.length} online`));
  }

  renderGroups() {
    const groups = this.groups();
    const showHeaders = groups.length > 1 || (groups[0]?.name ?? "") !== "";
    const items = [];
    let i = 0;
    for (const g of groups) {
      if (showHeaders) items.push(this.groupHeader(g));
      if (g.collapsed) continue;
      for (const h of g.hosts) items.push(this.row(h, i++));
    }
    return items;
  }

  renderList() {
    const t = theme();
    const list = this.visible();
    const anyMatch = this.groups().length > 0;
    if (this.sel >= list.length) this.sel = Math.max(0, list.length - 1);
    return v_flex().flex_1().min_h(0).gap(10)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().h(32).px(10).flex().items_center().rounded(8).border_1().border_color(t.input).bg(t.background)
          .child(Input.new(this.search).w_full().text_size(12.5).text_color(t.foreground)))
        .child(this.button("ssh-refresh", "↻", false, (_e, cx) => this.reload(cx)))
        .child(this.button("ssh-add", "+ Add host", true, (_e, cx) => this.openForm(null, cx))))
      .child(!anyMatch
        ? v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim).text_size(12.5)
            .child(!this.loaded ? "Loading…" : this.all().length ? "No host matches." : "No hosts yet.")
            .when(this.loaded && !this.all().length, (el) => el.child(div().text_size(11.5).child("Add one, or define hosts in ~/.ssh/config.")))
        : v_flex().id("ssh-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar().children(this.renderGroups()))
      .child(div().text_size(11).text_color(t.dim).child("Enter/click: connect in new tab · ↑↓ select · Split: open beside current pane"));
  }

  renderForm() {
    const t = theme();
    return v_flex().flex_1().min_h(0).gap(2)
      .child(div().text_size(13).font_semibold().pb(4).child(this.editingConfig ? `Group for ${this.editingConfig} (from ~/.ssh/config)` : this.editing ? "Edit host" : "New host"))
      .child(v_flex().id("ssh-form").flex_1().min_h(0).overflow_y_scrollbar().children(this.formFields.map((f, i) =>
        v_flex()
          .child(div().pt(10).pb(5).text_size(11.5).text_color(t.dim).child(f.label))
          .child(Input.new(this.form[i]).h(34).px(10).rounded(8).border_1()
            .border_color(this.formFocus === i ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground))
          .when(f.key === "group" && this.groupNames().length > 0, (el) => el.child(h_flex().pt(6).gap(4).flex_wrap()
            .children(this.groupNames().map((name) => this.chip(`grp-pick-${name}`, name, null, (_e, cx) => {
              this.form[i].set_value(name); this.form[i].focus(); cx.notify();
            })))
            .child(this.chip("grp-pick-none", "× none", null, (_e, cx) => { this.form[i].set_value(""); this.form[i].focus(); cx.notify(); })))))))
      .child(div().pt(8).text_size(11).text_color(t.dim).child("Password? Leave it out: ssh will ask in the terminal. Tab moves between fields, Esc goes back."))
      .child(h_flex().pt(12).gap(8).justify_end()
        .child(this.button("ssh-cancel", "Cancel", false, (_e, cx) => this.closeForm(cx)))
        .child(this.button("ssh-save", "Save", true, (_e, cx) => this.submitForm(cx))));
  }

  render() {
    const t = theme();
    const overlay = props()?.overlay;
    return v_flex().id("ssh-root").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).p(16).gap(12).bg(t.popover).text_color(t.foreground)
      .child(h_flex().items_center().gap(8)
        .child(div().text_size(15).font_semibold().child("SSH Manager"))
        .child(div().flex_1().text_size(11.5).text_color(t.dim).truncate().child(`on ${this.machineLabel()}`))
        .when(machines().length > 1, (el) => el.child(h_flex().gap(2).children(machines().map((m) => {
          const cur = (m.name ?? null) === this.machine;
          return div().id(`m-${m.name ?? "local"}`).px(7).py(2).rounded(5).text_size(11).cursor_pointer()
            .bg(cur ? t.selected : t.popover).text_color(cur ? t.foreground : m.layout === "unavailable" ? t.dim : t.muted)
            .hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => this.setMachine(m.name ?? null, cx))
            .child(m.name ?? "local");
        }))))
        .child(div().text_size(11).text_color(t.dim).child(overlay ? "Esc" : `${this.all().length} hosts`)))
      .when(Boolean(this.error), (el) => el.child(div().px(10).py(6).rounded(6).bg(t.raised).text_size(11.5).text_color(t.ansi1).child(this.error)))
      .child(this.mode === "form" ? this.renderForm() : this.renderList());
  }

  close() {
    this.releaseForm();
  }
}

// Concrete `Host` entries of an ssh config (wildcards and negations skipped; Include not followed).
function parseSshConfig(text) {
  if (!text) return [];
  const out = [];
  let cur = [];
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^(\S+)\s*=?\s*(.*)$/);
    if (!m || m[1].startsWith("#")) continue;
    const k = m[1].toLowerCase();
    const v = m[2].replace(/^"(.*)"$/, "$1");
    if (k === "host") {
      cur = v.split(/\s+/).filter((a) => a && !/[*?!]/.test(a))
        .map((a) => ({ id: `cfg:${a}`, name: a, host: a, port: "22", user: "", source: "config" }));
      out.push(...cur);
    } else if (k === "match") {
      cur = [];
    } else {
      for (const h of cur) {
        if (k === "hostname") h.host = v;
        else if (k === "port") h.port = v;
        else if (k === "user") h.user = v;
        else if (k === "proxyjump" || k === "proxycommand") h.viaProxy = true;
      }
    }
  }
  return out;
}
