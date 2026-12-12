// SSH Manager: a small list of SSH hosts. Click a host to open it in a new tab.
// Saved hosts live in ~/.config/herdr-ssh/hosts.json; hosts from ~/.ssh/config are listed read-only.
// Passwords are never stored: ssh asks for them in the terminal (use keys or ssh-agent for none).
import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input } from "gpui-base";
import { run, props, closeOverlay, theme, home, exec, readTextFile, checking, notify } from "herdr";

const FIELDS = [
  { key: "name", label: "Name", placeholder: "web-prod" },
  { key: "host", label: "Host / IP", placeholder: "192.168.1.10 or example.com" },
  { key: "port", label: "Port", placeholder: "22" },
  { key: "user", label: "User", placeholder: "root" },
  { key: "key", label: "Identity file (optional)", placeholder: "~/.ssh/id_ed25519" },
  { key: "options", label: "Extra ssh options (optional)", placeholder: "-J bastion -L 8080:localhost:80" },
];

const q = (s) => "'" + String(s).replace(/'/g, "'\\''") + "'";

export default class SshManager extends View {
  init(_props, cx) {
    this.path = `${home()}/.config/herdr-ssh/hosts.json`;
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

    this.handle = cx.focus_handle();
    this.search = InputState.new({ placeholder: "Search hosts…" });
    this.search.on("change", (_e, cx) => { this.filter = this.search.value(); this.sel = 0; cx.notify(); });
    this.search.on("submit", (_e, cx) => { const h = this.visible()[this.sel]; if (h) this.connect(h, "tab"); });
    this.search.focus();
    cx.timer.after(400, () => { if (this.mode === "list") this.search.focus(); });

    this.reload(cx);
  }

  // ---------- data ----------
  reload(cx) {
    cx.spawn(async (cx) => {
      try {
        this.raw = await readTextFile(this.path);
        const data = this.raw ? JSON.parse(this.raw) : { hosts: [] };
        this.hosts = Array.isArray(data.hosts) ? data.hosts : [];
      } catch (e) {
        this.error = `Cannot read ${this.path}: ${e}`;
      }
      try {
        this.configHosts = parseSshConfig(await readTextFile(`${home()}/.ssh/config`));
      } catch (_) { this.configHosts = []; }
      cx.notify();
      this.probeAll(cx);
    });
  }

  async save(cx) {
    const text = JSON.stringify({ hosts: this.hosts }, null, 2) + "\n";
    try {
      if (checking()) return;
      // Atomic write via a temp file; exec is not limited to the app folder.
      const r = await exec("sh", ["-c", 'mkdir -p "$(dirname "$1")" && printf %s "$2" > "$1.tmp" && chmod 600 "$1.tmp" && mv "$1.tmp" "$1"', "save", this.path, text]);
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
    return [...this.hosts.map((h) => ({ ...h, source: "saved" })), ...this.configHosts];
  }

  visible() {
    const f = this.filter.trim().toLowerCase();
    const list = this.all();
    if (!f) return list;
    return list.filter((h) => [h.name, h.host, h.user].some((v) => (v ?? "").toLowerCase().includes(f)));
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
        const r = await exec("timeout", ["3", "bash", "-c", 'exec 3<>"/dev/tcp/$1/$2"', "probe", h.host, String(h.port || 22)], { timeout: 5000 });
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
    if (h.key) args.push("-i", h.key.replace(/^~(?=\/|$)/, home()));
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
    if (where === "split") run("terminal.open", { argv, place: "right", name: h.name, folder: home() });
    else run("tab.new", { name: h.name, argv, folder: home() });
    const ov = props()?.overlay;
    if (ov) closeOverlay(ov);
  }

  // ---------- form ----------
  openForm(h, cx) {
    this.releaseForm();
    this.editing = h?.id ?? null;
    this.error = "";
    this.form = FIELDS.map((f, i) => {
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
    this.search.focus();
    cx.notify();
  }

  submitForm(cx) {
    const v = Object.fromEntries(FIELDS.map((f, i) => [f.key, this.form[i].value().trim()]));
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
      .child(this.chip(`split-${h.id}`, "Split", null, () => this.connect(h, "split")))
      .when(h.source === "saved", (el) => el
        .child(this.chip(`edit-${h.id}`, "Edit", null, (_e, cx) => this.openForm(h, cx)))
        .child(this.chip(`del-${h.id}`, this.confirmDelete === h.id ? "Confirm?" : "Delete", this.confirmDelete === h.id ? t.ansi1 : null, (_e, cx) => this.remove(h, cx))));
  }

  renderList() {
    const t = theme();
    const list = this.visible();
    if (this.sel >= list.length) this.sel = Math.max(0, list.length - 1);
    return v_flex().flex_1().min_h(0).gap(10)
      .child(h_flex().gap(8).items_center()
        .child(div().flex_1().h(32).px(10).flex().items_center().rounded(8).border_1().border_color(t.input).bg(t.background)
          .child(Input.new(this.search).w_full().text_size(12.5).text_color(t.foreground)))
        .child(this.button("ssh-refresh", "↻", false, (_e, cx) => this.reload(cx)))
        .child(this.button("ssh-add", "+ Add host", true, (_e, cx) => this.openForm(null, cx))))
      .child(list.length === 0
        ? v_flex().flex_1().items_center().justify_center().gap(6).text_color(t.dim).text_size(12.5)
            .child(this.all().length ? "No host matches." : "No hosts yet.")
            .when(!this.all().length, (el) => el.child(div().text_size(11.5).child("Add one, or define hosts in ~/.ssh/config.")))
        : v_flex().id("ssh-list").flex_1().min_h(0).gap(2).overflow_y_scrollbar().children(list.map((h, i) => this.row(h, i))))
      .child(div().text_size(11).text_color(t.dim).child("Enter/click: connect in new tab · ↑↓ select · Split: open beside current pane"));
  }

  renderForm() {
    const t = theme();
    return v_flex().flex_1().min_h(0).gap(2)
      .child(div().text_size(13).font_semibold().pb(4).child(this.editing ? "Edit host" : "New host"))
      .child(v_flex().id("ssh-form").flex_1().min_h(0).overflow_y_scrollbar().children(FIELDS.map((f, i) =>
        v_flex()
          .child(div().pt(10).pb(5).text_size(11.5).text_color(t.dim).child(f.label))
          .child(Input.new(this.form[i]).h(34).px(10).rounded(8).border_1()
            .border_color(this.formFocus === i ? t.accent : t.input).bg(t.background).text_size(12.5).text_color(t.foreground)))))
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
      .child(h_flex().items_center()
        .child(div().flex_1().text_size(15).font_semibold().child("SSH Manager"))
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
