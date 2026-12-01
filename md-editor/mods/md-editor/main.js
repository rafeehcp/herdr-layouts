// md-editor: a Markdown editor pane with live preview.
// Opened as pane.split {mod: "md-editor", props: {file, on, line?}} (file is absolute, on is the machine,
// null = here): by a terminal Ctrl+click (link.js), a Files panel that calls it, or the command palette's
// "Open Markdown file…" (no props: it asks for a file and remembers it for that pane).
// - Edit | Split | Preview views (Ctrl+Shift+V cycles), outline of headings, format toolbar
// - Ctrl+S saves (refuses when the file changed on disk), ● while unsaved; Ctrl+B / Ctrl+I / Ctrl+K format
// - autosave (toolbar "Auto", on by default, kept in localStorage): saves 1 s after typing stops (2 s remote),
//   never over a conflict; on close it also tries to save a local file
// - the preview is one TextView per top-level block, so it can follow the editor's cursor
// - outside changes reload by themselves when nothing is unsaved; otherwise a bar asks
// - unsaved text left when the pane closes goes to cache/md-editor and is offered back next time
// Limits: images show only as their own paragraph (TextView doesn't load inline ones); files up to 1 MiB (readTextFile).
// Images: Ctrl+V of a clipboard image (paste_other) or copied files, and files dropped on the editor,
// go to an assets/ folder next to the .md and are inserted as ![](assets/…). A paragraph that is only
// an image previews as the picture (copied into cache/md-editor-img: image() loads only under the app home).
import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Editor, EditorState, TextView, ScrollHandle } from "gpui-base";
import * as fs from "fs/promises";
import { panes, focused, readTextFile, watchFolder, theme, settings, window, props, shared, setShared, run, appHome, nextCommand, checking, exec, pickFiles } from "herdr";
import * as ops from "./ops.js";
import { imageSize } from "./image-size.js";

const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|ico|svg|tiff?)$/i;
const IMAGE_LIMIT = ops.IMAGE_LIMIT, IMG_CACHE = "cache/md-editor-img";
const ASSETS = "assets";
let imgCount = 0;

// Copies an image into the app home so image() can load it. A new name each time: the loader caches by path.
async function cacheImage(source, on) {
  const ext = (source.match(/\.([^.\\/]+)$/)?.[1] ?? "png").toLowerCase();
  const dir = `${appHome().replace(/\\/g, "/")}/${IMG_CACHE}`;
  const name = `${Date.now()}-${++imgCount}.${ext}`, dest = `${dir}/${name}`;
  await fs.mkdir(dir, { recursive: true });
  await ops.copyImageTo(source, on, dest);
  const bytes = await fs.readFile(dest);
  if (bytes.length > IMAGE_LIMIT) throw new Error("over 25 MB");
  const size = ext === "svg" ? null : imageSize(bytes, ext);
  return { path: `${IMG_CACHE}/${name}`, width: size?.width ?? null, height: size?.height ?? null };
}

const OPEN = "md-editor.open";        // { "<on>|<file>": { pane } } for reusing an open editor
const VIEWS = ["edit", "split", "preview"];
const VIEW_KEY = "md-editor.view", OUTLINE_KEY = "md-editor.outline", AUTOSAVE_KEY = "md-editor.autosave";
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
};
const keyOf = (file, on) => `${on ?? ""}|${file}`;
const hash = (s) => { let h = 5381; for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };
const dirOf = (p) => p.replace(/[\\/][^\\/]*$/, "");
const slug = (s) => s.toLowerCase().replace(/[`*_~[\]()]/g, "").trim().replace(/[^\p{L}\p{N}\s-]/gu, "").replace(/\s+/g, "-");

// Top-level blocks: paragraphs split at blank lines, never inside a fence, and indented
// continuation lines (list item bodies, indented code) stay with the block above.
function parse(text) {
  const lines = text.split("\n"), blocks = [], headings = [], defs = [];
  let fence = null, cur = null, pos = 0, blank = false;
  const push = () => { if (cur) { cur.end = cur.endPos; blocks.push(cur); cur = null; } };
  // Front matter shows as a yaml code block.
  let i = 0;
  if (lines[0]?.trim() === "---") {
    const close = lines.findIndex((l, k) => k > 0 && (l.trim() === "---" || l.trim() === "..."));
    if (close > 0) {
      const len = lines.slice(0, close + 1).join("\n").length;
      blocks.push({ start: 0, end: len, md: "```yaml\n" + lines.slice(1, close).join("\n") + "\n```" });
      pos = len + 1; i = close + 1;
    }
  }
  for (; i < lines.length; i++) {
    const line = lines[i], start = pos, end = pos + line.length;
    pos = end + 1;
    const fm = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fence) {
      cur.lines.push(line); cur.endPos = end;
      if (fm && fm[1][0] === fence[0] && fm[1].length >= fence.length && !line.trim().slice(fm[1].length).trim()) fence = null;
      continue;
    }
    if (!line.trim()) { blank = true; if (cur) cur.lines.push(line); continue; }
    if (/^\s{0,3}\[[^\]]+\]:\s*\S/.test(line)) defs.push(line);
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    const continues = cur && (!blank || /^(\s{2,}|\t)/.test(line)) && !h;
    if (!continues) { push(); cur = { start, lines: [], endPos: end }; }
    blank = false;
    cur.lines.push(line); cur.endPos = end;
    if (h) { headings.push({ level: h[1].length, text: h[2], start, block: blocks.length, slug: slug(h[2]) }); push(); }
    if (fm) fence = fm[1];
  }
  push();
  const tail = defs.length ? "\n\n" + defs.join("\n") : "";
  for (const b of blocks) {
    if (b.md) continue;
    const body = b.lines.join("\n").replace(/\s+$/, "");
    b.md = body + tail;
    // A paragraph that is only an image (optionally a link around it) previews as the picture.
    const m = body.trim().match(/^(?:\[)?!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)(?:\]\([^)]*\))?$/);
    if (m) b.img = { alt: m[1], src: m[2].replace(/^<|>$/g, "") };
  }
  return { blocks, headings };
}

const icon = (name) => `mods/md-editor/icons/${name}.svg`;

export default class MdEditor extends View {
  init(_props, cx) {
    const p = props() ?? {};
    this.on = p.on ?? null;
    this.view = store.get(VIEW_KEY, "split");
    this.outline = store.get(OUTLINE_KEY, "0") === "1";
    this.autosave = store.get(AUTOSAVE_KEY, "1") === "1";
    this.saveGen = 0;
    this.scroll = ScrollHandle.new();
    this.parsed = { blocks: [], headings: [] };
    this.gen = 0;
    if (checking()) return;
    // Opened without a file (command palette): render() asks for one once it knows its pane.
    if (p.file) this.load(p.file, cx, p.line); else this.needFile = true;
    cx.spawn(async cx => { for (;;) { const c = await nextCommand(); if (c === "focus") this.code?.focus(); else if (c === "paste-image") this.pasteFromClipboard(cx, true); cx.notify(); } });
    // The preview follows the editor's cursor (there's no cursor event: look 4 times a second, only redraw on a block change).
    cx.timer.every(250, cx => this.follow(cx));
    // Only pane.go sends "focus": pane.focus (Alt+arrow mods, space/tab switches, links)
    // selects the pane but leaves the keyboard nowhere. Take it when this pane becomes focused.
    cx.timer.every(120, cx => {
      const on = Boolean(this.pane) && focused()?.pane === this.pane;
      if (on && !this.hadFocus && this.view !== "preview") { this.code?.focus(); cx.notify(); }
      this.hadFocus = on;
    });
    // Remote files can't be watched, and local watches can miss: poll as a fallback for both.
    cx.timer.every(this.on ? 5000 : 3000, cx => { if (window()?.visible !== false) this.checkDisk(cx); });
  }

  // ---------- file ----------

  pick(cx) {
    cx.spawn(async cx => {
      const files = await pickFiles({ prompt: "Open a Markdown file", multiple: false }).catch(() => null);
      if (!files?.length) return;
      const file = files[0].replace(/\\/g, "/");
      if (this.pane) store.set(`md-editor.picked.${this.pane}`, file);
      this.needFile = false; this.on = null;
      this.load(file, cx);
    });
  }

  load(file, cx, line) {
    this.code?.release(); this.code = null;
    this.watch?.cancel(); this.watch = null;
    if (this.file) this.unregister();
    this.file = file; this.name = ops.leaf(file);
    this.original = null; this.dirty = false; this.error = null; this.notice = null; this.conflict = null; this.restore = null; this.confirmLeave = null; this.savedAt = null; this.saveGen++;
    this.parsed = { blocks: [], headings: [] }; this.shownBlock = -1;
    this.images = new Map();
    this.register(); this.setTitle();
    cx.spawn(async cx => {
      try {
        const text = await readTextFile(file, { on: this.on });
        if (this.file !== file) return;
        if (text === null) { this.error = "File not found"; return; }
        if (text.includes("\0")) { this.error = "Not a text file"; return; }
        this.original = text.replace(/\r\n/g, "\n");
        this.crlf = text.includes("\r\n");
        this.makeEditor(this.original, cx);
        if (line) this.goLine(line);
        const saved = await fs.readFile(this.cachePath(), "utf8").catch(() => null);
        if (saved !== null && saved !== this.original && this.file === file) this.restore = saved;
        if (!this.on) this.startWatch(cx);
      } catch (e) { if (this.file === file) this.error = `Cannot open: ${e.message ?? e}`; }
      finally { cx.notify(); }
    });
    cx.notify();
  }

  makeEditor(text, cx) {
    const t = theme();
    this.code = EditorState.new({ language: "md", value: text, soft_wrap: true, folding: false,
      font_family: settings().font_family, font_size: 13,
      syntax: { heading: t.accent, strong: t.ansi3, emphasis: t.ansi6, code: t.ansi2, quote: t.dim, list: t.ansi4, link: t.ansi4,
        keyword: t.ansi5, string: t.ansi2, comment: t.dim, function: t.ansi4, punctuation: t.muted } });
    this.code.on("change", (_e, cx) => this.changed(cx));
    this.code.on("paste_other", (_e, cx) => this.pasteFromClipboard(cx));
    this.reparse(text);
    if (this.view !== "preview") this.code.focus();
  }

  changed(cx) {
    const d = this.code.value() !== this.original;
    if (d !== this.dirty) { this.dirty = d; this.setTitle(); }
    // Re-render the preview once typing pauses.
    const mine = ++this.gen;
    cx.timer.after(150, cx => { if (mine === this.gen && this.code) { this.reparse(this.code.value()); cx.notify(); } });
    this.scheduleSave(cx);
    cx.notify();
  }

  // Autosave: once typing pauses, save quietly. Not while a bar is asking something.
  scheduleSave(cx) {
    if (!this.autosave || !this.dirty) return;
    const mine = ++this.saveGen;
    cx.timer.after(this.on ? 2000 : 1000, cx => {
      if (mine !== this.saveGen || !this.autosave || !this.dirty || this.saving) return;
      if (this.conflict != null || this.restore != null || this.confirmLeave) return;
      this.save(cx, true);
    });
  }

  toggleAutosave(cx) {
    this.autosave = !this.autosave;
    store.set(AUTOSAVE_KEY, this.autosave ? "1" : "0");
    this.say(this.autosave ? "Autosave on" : "Autosave off: Ctrl+S saves", cx);
    if (this.autosave) this.scheduleSave(cx);
  }

  reparse(text) { this.parsed = parse(text); this.shownBlock = -1; }

  cachePath() { return `${appHome().replace(/\\/g, "/")}/cache/md-editor/${hash(keyOf(this.file, this.on))}.md`; }

  async save(cx, auto = false) {
    if (!this.code || this.saving) return;
    if (!this.dirty) { if (!auto) this.say("No changes", cx); return; }
    const text = this.code.value();
    this.saving = true; if (!auto) this.say("Saving…", cx, 0);
    try {
      const out = this.crlf ? text.replace(/\n/g, "\r\n") : text;
      const was = this.crlf ? this.original.replace(/\n/g, "\r\n") : this.original;
      await ops.saveText(this.file, out, was, this.on);
      this.original = text; this.dirty = this.code.value() !== text; this.conflict = null;
      fs.unlink(this.cachePath()).catch(() => {});
      this.setTitle();
      if (auto) this.savedAt = new Date(); else this.say("Saved", cx);
    } catch (e) {
      const msg = String(e?.message ?? e);
      if (/changed on disk/.test(msg)) { this.conflict = await readTextFile(this.file, { on: this.on }).catch(() => null) ?? ""; this.say("The file changed on disk", cx); }
      else this.say(`Not saved: ${msg}`, cx, 8000);
    } finally {
      this.saving = false;
      // Typed more while saving: save that too.
      if (this.dirty && this.conflict == null) this.scheduleSave(cx);
      cx.notify();
    }
  }

  startWatch(cx) {
    const file = this.file, dir = dirOf(file);
    cx.spawn(async cx => {
      try {
        while (this.file === file) {
          this.watch = watchFolder(dir);
          await this.watch;
          if (this.file !== file) return;
          // Any change in the folder: compare the file itself (watch paths can come in another form).
          await this.checkDisk(cx);
        }
      } catch { /* no watch: Save still checks */ }
    });
  }

  async checkDisk(cx) {
    if (!this.code || this.saving || this.original === null) return;
    const file = this.file;
    const raw = await readTextFile(file, { on: this.on }).catch(() => null);
    if (raw === null || this.file !== file || this.saving) return;
    const text = raw.replace(/\r\n/g, "\n");
    if (text === this.original) { if (this.conflict !== null) { this.conflict = null; cx.notify(); } return; }
    if (!this.dirty) {
      const sel = this.code.selected_range();
      this.original = text; this.code.set_value(text); this.dirty = false;
      const n = Math.min(sel.start, text.length);
      this.code.set_selected_range({ start: n, end: n });
      this.reparse(text); this.say("Reloaded (changed on disk)", cx);
    } else if (this.conflict !== text) { this.conflict = text; cx.notify(); }
  }

  reloadFromDisk(cx) {
    const text = this.conflict; this.conflict = null;
    this.original = text; this.code.set_value(text); this.dirty = false; this.reparse(text); this.setTitle(); cx.notify();
  }

  // ---------- pane bookkeeping ----------

  // Herdr doesn't hand a mod pane its own id: take props().pane if given, else the focused
  // md-editor pane that no other editor has claimed (a new split is focused).
  findPane() {
    if (this.pane && panes().some(p => p.pane === this.pane)) return this.pane;
    const mine = props()?.pane;
    if (mine) return (this.pane = mine);
    const claimed = new Set(Object.values(shared(OPEN) ?? {}).map(v => v.pane));
    const free = panes().filter(p => p.mod === "md-editor" && !claimed.has(p.pane));
    const pick = free.find(p => p.focused) ?? (free.length === 1 ? free[0] : null);
    if (pick) { this.pane = pick.pane; this.register(); this.setTitle(); }
    return this.pane;
  }

  register() {
    if (!this.pane || !this.file) return;
    const all = { ...(shared(OPEN) ?? {}) };
    for (const [k, v] of Object.entries(all)) if (v.pane === this.pane || !panes().some(p => p.pane === v.pane)) delete all[k];
    all[keyOf(this.file, this.on)] = { pane: this.pane };
    setShared(OPEN, all);
  }

  unregister() {
    const all = { ...(shared(OPEN) ?? {}) }, k = keyOf(this.file, this.on);
    if (all[k]?.pane && all[k].pane === this.pane) { delete all[k]; setShared(OPEN, all); }
  }

  setTitle() {
    if (!this.pane) return;
    if (!this.name) { if (this.title !== "Markdown") { this.title = "Markdown"; run("pane.rename", { pane: this.pane, name: "Markdown" }); } return; }
    const name = (this.dirty ? "● " : "") + this.name;
    if (name !== this.title) { this.title = name; run("pane.rename", { pane: this.pane, name }); }
  }

  async close() {
    if (this.code && this.dirty) {
      const dir = `${appHome().replace(/\\/g, "/")}/cache/md-editor`;
      const text = this.code.value();
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      await fs.writeFile(this.cachePath(), text).catch(() => {});
      // Autosave: also try to write the file itself (local only: close has 250 ms). The cache copy stays if it fails.
      if (this.autosave && !this.on && !this.saving && this.conflict == null && this.original !== null) {
        try {
          const out = this.crlf ? text.replace(/\n/g, "\r\n") : text;
          const was = this.crlf ? this.original.replace(/\n/g, "\r\n") : this.original;
          await ops.saveText(this.file, out, was, null);
          await fs.unlink(this.cachePath()).catch(() => {});
        } catch {}
      }
    }
    this.watch?.cancel();
    this.unregister();
  }

  // ---------- editing ----------

  say(text, cx, ms = 3000) {
    this.notice = text;
    const mine = this.noticeId = (this.noticeId ?? 0) + 1;
    if (ms) cx.timer.after(ms, cx => { if (this.noticeId === mine) { this.notice = null; cx.notify(); } });
    cx.notify();
  }

  // Wraps the selection in left/right, or removes them if it's already wrapped.
  wrap(left, right, placeholder, cx) {
    const c = this.code; if (!c) return;
    const v = c.value(), { start, end } = c.selected_range(), sel = v.slice(start, end);
    if (sel.startsWith(left) && sel.endsWith(right) && sel.length >= left.length + right.length) {
      c.replace(sel.slice(left.length, sel.length - right.length));
      c.set_selected_range({ start, end: end - left.length - right.length });
    } else if (v.slice(start - left.length, start) === left && v.slice(end, end + right.length) === right) {
      c.set_selected_range({ start: start - left.length, end: end + right.length });
      c.replace(sel);
      c.set_selected_range({ start: start - left.length, end: end - left.length });
    } else {
      const inner = sel || placeholder;
      c.replace(left + inner + right);
      c.set_selected_range({ start: start + left.length, end: start + left.length + inner.length });
    }
    this.after(cx);
  }

  // Applies fn(line, index) to every selected line (whole lines).
  lines(fn, cx) {
    const c = this.code; if (!c) return;
    const v = c.value(); let { start, end } = c.selected_range();
    if (end > start && v[end - 1] === "\n") end--;
    const ls = v.lastIndexOf("\n", start - 1) + 1;
    let le = v.indexOf("\n", end); if (le < 0) le = v.length;
    const src = v.slice(ls, le).split("\n"), out = fn(src).join("\n");
    c.set_selected_range({ start: ls, end: le });
    c.replace(out);
    c.set_selected_range(src.length === 1 && start === end ? { start: ls + out.length, end: ls + out.length } : { start: ls, end: ls + out.length });
    this.after(cx);
  }

  prefix(re, make, cx) {
    this.lines(ls => {
      const body = ls.filter(l => l.trim());
      const all = body.length && body.every(l => re.test(l));
      let n = 0;
      return ls.map(l => !l.trim() && ls.length > 1 ? l : all ? l.replace(re, "") : make(l.replace(/^\s*(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+[.)]\s+)/, ""), n++));
    }, cx);
  }

  heading(level, cx) {
    const mark = "#".repeat(level) + " ";
    this.lines(ls => ls.map(l => {
      const m = l.match(/^\s{0,3}(#{1,6})\s+/);
      if (m && m[1].length === level) return l.slice(m[0].length);
      return mark + (m ? l.slice(m[0].length) : l);
    }), cx);
  }

  insert(text, selectFrom, selectLen, cx) {
    const c = this.code; if (!c) return;
    const v = c.value(), { start } = c.selected_range();
    const lead = start > 0 && v[start - 1] !== "\n" ? "\n\n" : start > 1 && v[start - 2] !== "\n" ? "\n" : "";
    c.replace(lead + text);
    const at = start + lead.length + (selectFrom ?? text.length);
    c.set_selected_range({ start: at, end: at + (selectLen ?? 0) });
    this.after(cx);
  }

  link(cx) {
    const c = this.code; if (!c) return;
    const { start, end } = c.selected_range(), sel = c.value().slice(start, end);
    if (/^(https?:\/\/|mailto:|www\.)\S+$/.test(sel)) {
      c.replace(`[text](${sel})`); c.set_selected_range({ start: start + 1, end: start + 5 });
    } else {
      const label = sel || "text";
      c.replace(`[${label}](url)`);
      const u = start + label.length + 3;
      c.set_selected_range(sel ? { start: u, end: u + 3 } : { start: start + 1, end: start + 1 + label.length });
    }
    this.after(cx);
  }

  codeBlock(cx) {
    const c = this.code; if (!c) return;
    const { start, end } = c.selected_range(), sel = c.value().slice(start, end);
    if (sel.includes("\n") || sel) { this.lines(ls => ["```", ...ls, "```"], cx); return; }
    this.insert("```\n\n```\n", 4, 0, cx);
  }

  // ---------- images ----------

  // The clipboard had no text: save its image (or copied files) into assets/ and link them.
  pasteFromClipboard(cx, pickIfEmpty = false) {
    if (this.busyImages) return;
    const stamp = new Date(), pad = (n) => String(n).padStart(2, "0");
    const base = `image-${stamp.getFullYear()}${pad(stamp.getMonth() + 1)}${pad(stamp.getDate())}-${pad(stamp.getHours())}${pad(stamp.getMinutes())}${pad(stamp.getSeconds())}`;
    // A local file goes straight into its assets/; a remote one goes through the cache, then copyInto (scp).
    const saveDir = this.on ? `${appHome().replace(/\\/g, "/")}/cache/md-editor-paste` : `${dirOf(this.file)}/${ASSETS}`;
    this.busyImages = true; this.say("Pasting…", cx, 0);
    cx.spawn(async cx => {
      try {
        const { images: pasted, files } = await ops.readClipboard(saveDir, base);
        if (pasted.length) {
          if (this.on) await this.addFiles(pasted, cx, true);
          else this.insertLinks(pasted.map(p => ({ name: ops.leaf(p), image: true })), cx);
          this.say("Image pasted", cx);
        } else if (files.length) await this.addFiles(files, cx);
        else if (pickIfEmpty && !this.on) {
          const picked = await pickFiles({ prompt: "Insert images or files", multiple: true }).catch(() => null);
          if (picked?.length) await this.addFiles(picked, cx); else this.say("", cx, 1);
        } else this.say("Nothing to paste (no text, image or files on the clipboard)", cx);
      } catch (e) { this.say(`Paste failed: ${e.message ?? e}`, cx, 8000); }
      finally { this.busyImages = false; cx.notify(); }
    });
  }

  // Local files (pasted or dropped) are copied into assets/ next to the .md (keep-both on a name clash).
  async addFiles(paths, cx, removeAfter = false) {
    const dest = `${dirOf(this.file)}/${ASSETS}`;
    this.say(`Copying ${paths.length} file${paths.length === 1 ? "" : "s"}…`, cx, 0);
    try {
      await ops.mkdirp(dest, this.on);
      const { copied, skipped } = await ops.copyInto(paths, dest, this.on);
      this.insertLinks(copied.map(name => ({ name, image: IMAGE_EXT.test(name) })), cx);
      this.say(copied.length ? `Added ${copied.length === 1 ? copied[0] : copied.length + " files"} to ${ASSETS}/${skipped.length ? ` · skipped ${skipped.length}` : ""}` : `Nothing added${skipped.length ? `: ${skipped[0]}` : ""}`, cx, 6000);
    } catch (e) { this.say(`Couldn't add: ${e.message ?? e}`, cx, 8000); }
    finally { if (removeAfter) for (const p of paths) fs.unlink(p.replace(/\\/g, "/")).catch(() => {}); }
  }

  insertLinks(items, cx) {
    if (!this.code || !items.length) return;
    const enc = (n) => `${ASSETS}/${n}`.replace(/ /g, "%20").replace(/\(/g, "%28").replace(/\)/g, "%29");
    const md = items.map(({ name, image }) => image ? `![${name.replace(/\.[^.]+$/, "")}](${enc(name)})` : `[${name}](${enc(name)})`).join("\n\n");
    // On its own paragraph, so the preview shows the picture.
    const v = this.code.value(), { start, end } = this.code.selected_range();
    const before = start === 0 ? "" : v[start - 1] !== "\n" ? "\n\n" : start > 1 && v[start - 2] !== "\n" ? "\n" : "";
    const after = v[end] === undefined ? "\n" : v[end] !== "\n" ? "\n\n" : v[end + 1] !== "\n" ? "\n" : "";
    this.code.replace(before + md + after);
    this.code.focus();
    cx.notify();
  }

  imagePath(src) {
    if (/^(https?:|data:)/i.test(src)) return null;
    let p = src.replace(/^file:\/\/\/?/i, "");
    try { p = decodeURI(p); } catch {}
    return /^([A-Za-z]:[\\/]|\/)/.test(p) ? p : `${dirOf(this.file)}/${p.replace(/^\.\//, "")}`;
  }

  // The cached copy of a preview image; starts loading it the first time.
  picture(src, cx) {
    const path = this.imagePath(src);
    if (!path) return { error: "web images aren't shown here" };
    let entry = this.images.get(path);
    if (!entry) {
      entry = { loading: true };
      this.images.set(path, entry);
      const file = this.file;
      cx.spawn(async cx => {
        try { entry.pic = await cacheImage(path, this.on); }
        catch (e) { entry.error = String(e?.message ?? e); }
        finally { entry.loading = false; if (this.file === file) cx.notify(); }
      });
    }
    return entry;
  }

  after(cx) { if (this.view === "preview") this.setView("split"); this.code?.focus(); cx.notify(); }

  format(action, cx) {
    switch (action) {
      case "h1": return this.heading(1, cx);
      case "h2": return this.heading(2, cx);
      case "h3": return this.heading(3, cx);
      case "bold": return this.wrap("**", "**", "bold", cx);
      case "italic": return this.wrap("*", "*", "italic", cx);
      case "strike": return this.wrap("~~", "~~", "text", cx);
      case "code": return this.wrap("`", "`", "code", cx);
      case "codeblock": return this.codeBlock(cx);
      case "link": return this.link(cx);
      case "quote": return this.prefix(/^\s{0,3}>\s?/, l => "> " + l, cx);
      case "ul": return this.prefix(/^\s*[-*+]\s+(?!\[[ xX]\])/, l => "- " + l, cx);
      case "ol": return this.prefix(/^\s*\d+[.)]\s+/, (l, i) => `${i + 1}. ` + l, cx);
      case "task": return this.prefix(/^\s*[-*+]\s+\[[ xX]\]\s+/, l => "- [ ] " + l, cx);
      case "table": return this.insert("| Column | Column |\n| ------ | ------ |\n| Cell   | Cell   |\n", 2, 6, cx);
      case "hr": return this.insert("---\n\n", null, 0, cx);
    }
  }

  goLine(line) {
    if (!this.code) return;
    const v = this.code.value(); let at = 0;
    for (let i = 1; i < line && at >= 0; i++) { at = v.indexOf("\n", at); if (at >= 0) at++; }
    if (at < 0) at = v.length;
    this.code.set_selected_range({ start: at, end: at });
    this.shownBlock = -1;
  }

  goTo(offset, block, cx) {
    if (this.code) { this.code.set_selected_range({ start: offset, end: offset }); if (this.view !== "preview") this.code.focus(); }
    if (block >= 0) { this.scroll.scroll_to_item(block); this.shownBlock = block; }
    cx.notify();
  }

  blockAt(offset) {
    const b = this.parsed.blocks; let lo = 0, hi = b.length - 1, best = 0;
    while (lo <= hi) { const m = (lo + hi) >> 1; if (b[m].start <= offset) { best = m; lo = m + 1; } else hi = m - 1; }
    return best;
  }

  follow(cx) {
    if (!this.code || window()?.visible === false) return;
    // Redraw only when the cursor moved (status line, outline highlight) or the preview must scroll.
    const at = this.code.selected_range().start;
    if (at === this.lastAt && !(this.view === "split" && this.shownBlock === -1)) return;
    this.lastAt = at;
    if (this.view === "split" && this.parsed.blocks.length) {
      const i = this.blockAt(at);
      if (i !== this.shownBlock) { this.shownBlock = i; this.scroll.scroll_to_item(i); }
    }
    cx.notify();
  }

  setView(v) { this.view = v; store.set(VIEW_KEY, v); this.shownBlock = -1; if (v !== "preview") this.code?.focus(); }

  openLink(url, cx) {
    if (/^(https?:|mailto:)/i.test(url)) { ops.openDefault(url); return; }
    if (url.startsWith("#")) {
      const h = this.parsed.headings.find(h => h.slug === decodeURIComponent(url.slice(1)).toLowerCase());
      if (h) this.goTo(h.start, h.block, cx);
      return;
    }
    let path = decodeURIComponent(url.replace(/^file:\/\/\/?/i, "").split("#")[0]);
    if (!path) return;
    if (!/^([A-Za-z]:[\\/]|\/)/.test(path)) path = `${dirOf(this.file)}/${path.replace(/^\.\//, "")}`;
    if (/\.(md|markdown|mdx)$/i.test(path)) {
      if (this.dirty) { this.confirmLeave = path; cx.notify(); return; }
      this.load(path, cx);
    } else if (!this.on) ops.openDefault(path);
    else this.say("Can't open remote non-Markdown files here", cx);
  }

  // ---------- view ----------

  render(cx) {
    const t = theme();
    if (!checking()) this.findPane();
    const root = v_flex().id("md-root").size_full().min_h(0).bg(t.background).text_color(t.foreground).text_size(13)
      .on_size_change((s, cx) => { const w = s.width / (settings().zoom || 1); if (Math.abs((this.width ?? 0) - w) > 4) { this.width = w; cx.notify(); } })
      .on_key_down((e, cx) => this.key(e, cx));
    if (this.needFile && !this.file) {
      // A pane opened without props keeps none: remember the picked file per pane for restarts.
      const remembered = this.pane ? store.get(`md-editor.picked.${this.pane}`, null) : null;
      if (remembered) { this.needFile = false; this.load(remembered, cx); }
      else if (this.pane && !this.asked) { this.asked = true; this.pick(cx); }
      return root.items_center().justify_center().gap(10)
        .child(div().text_color(t.dim).child("Open a Markdown file to edit"))
        .child(h_flex().id("md-pick").h(28).px(12).items_center().rounded(6).cursor_pointer().bg(t.solid).text_color(t.solid_foreground)
          .hover(s => s.opacity(0.88)).on_click((_e, cx) => this.pick(cx)).child("Choose file…"));
    }
    if (this.error) return root.child(div().p(16).text_color(t.dim).child(this.error));
    return root
      .child(this.toolbar(t))
      .when(this.restore !== null && this.restore !== undefined, el => el.child(this.bar(t, "Unsaved changes from last time were kept.", [
        ["Restore", true, cx => { this.code.set_value(this.restore); this.restore = null; this.changed(cx); fs.unlink(this.cachePath()).catch(() => {}); }],
        ["Discard", false, cx => { this.restore = null; fs.unlink(this.cachePath()).catch(() => {}); cx.notify(); }]])))
      .when(this.conflict !== null && this.conflict !== undefined, el => el.child(this.bar(t, "This file changed on disk, and you have unsaved changes.", [
        ["Reload from disk", true, cx => this.reloadFromDisk(cx)],
        ["Keep mine", false, cx => { this.original = this.conflict; this.conflict = null; this.dirty = this.code.value() !== this.original; this.setTitle(); this.scheduleSave(cx); cx.notify(); }]])))
      .when(Boolean(this.confirmLeave), el => el.child(this.bar(t, `Unsaved changes in ${this.name}. Open ${ops.leaf(this.confirmLeave ?? "")} anyway?`, [
        ["Save and open", true, cx => { const p = this.confirmLeave; this.confirmLeave = null; cx.spawn(async cx => { await this.save(cx); if (!this.dirty) this.load(p, cx); }); }],
        ["Discard and open", false, cx => { const p = this.confirmLeave; this.confirmLeave = null; this.dirty = false; this.load(p, cx); }],
        ["Cancel", false, cx => { this.confirmLeave = null; cx.notify(); }]])))
      .child(this.body(t, cx))
      .child(this.status(t));
  }

  key(e, cx) {
    const k = e.keystroke;
    const map = { "ctrl-b": "bold", "ctrl-i": "italic", "ctrl-k": "link", "ctrl-shift-x": "strike", "ctrl-e": "code",
      "ctrl-1": "h1", "ctrl-2": "h2", "ctrl-3": "h3" };
    if (k === "ctrl-s" || k === "cmd-s") this.save(cx);
    else if (k === "ctrl-shift-v") { this.setView(VIEWS[(VIEWS.indexOf(this.view) + 1) % VIEWS.length]); cx.notify(); }
    else if (k === "ctrl-shift-o") { this.outline = !this.outline; store.set(OUTLINE_KEY, this.outline ? "1" : "0"); cx.notify(); }
    else if (map[k] && this.view !== "preview") this.format(map[k], cx);
    else return;
    cx.stop_propagation();
  }

  tool(t, id, label, tip, onClick, active = false) {
    const glyph = label.startsWith("@") ? svg(icon(label.slice(1))).size(14) : label;
    return h_flex().id(`tb-${id}`).h(24).min_w(24).px(5).items_center().justify_center().rounded(5).flex_none().cursor_pointer()
      .text_size(12).text_color(active ? t.foreground : t.muted).when(active, el => el.bg(t.selected))
      .hover(s => s.bg(t.hover).text_color(t.foreground)).tooltip(tip)
      .on_click((_e, cx) => onClick(cx)).child(glyph);
  }

  toolbar(t) {
    const sep = () => div().w(1).h(16).mx(3).bg(t.border).flex_none();
    const f = (id, label, tip) => this.tool(t, id, label, tip, cx => this.format(id, cx));
    const narrow = (this.width ?? 900) < 640, editing = this.view !== "preview";
    // Format buttons clip first, so Auto and Save on the right always show.
    const left = h_flex().flex_1().min_w(0).gap(1).items_center().overflow_hidden()
      .child(this.tool(t, "outline", "@outline", "Outline (Ctrl+Shift+O)", cx => { this.outline = !this.outline; store.set(OUTLINE_KEY, this.outline ? "1" : "0"); cx.notify(); }, this.outline))
      .child(sep())
      .child(h_flex().flex_none().p(2).gap(1).rounded(6).bg(t.surface)
        .children(VIEWS.map(v => this.tool(t, `view-${v}`, v === "edit" ? "Edit" : v === "split" ? "Split" : "Preview", "Ctrl+Shift+V cycles", cx => { this.setView(v); cx.notify(); }, this.view === v))))
      .when(editing, el => el.child(sep())
        .child(f("h1", "H1", "Heading 1 (Ctrl+1)")).child(f("h2", "H2", "Heading 2 (Ctrl+2)")).child(f("h3", "H3", "Heading 3 (Ctrl+3)"))
        .child(sep())
        .child(f("bold", "@bold", "Bold (Ctrl+B)")).child(f("italic", "@italic", "Italic (Ctrl+I)")).child(f("strike", "@strike", "Strikethrough (Ctrl+Shift+X)"))
        .child(f("code", "@code", "Inline code (Ctrl+E)"))
        .when(!narrow, el => el.child(f("codeblock", "@codeblock", "Code block")))
        .child(f("link", "@link", "Link (Ctrl+K)"))
        .child(this.tool(t, "image", "@image", this.on ? "Paste image from clipboard (Ctrl+V)" : "Paste image from clipboard (Ctrl+V), or pick files", cx => this.pasteFromClipboard(cx, true)))
        .child(sep())
        .child(f("ul", "@ul", "Bullet list")).child(f("ol", "@ol", "Numbered list")).child(f("task", "@task", "Task list"))
        .when(!narrow, el => el.child(f("quote", "@quote", "Quote")).child(f("table", "@table", "Table")).child(f("hr", "@hr", "Horizontal rule"))));
    return h_flex().id("md-toolbar").h(34).flex_none().px(6).gap(1).items_center().bg(t.chrome).border_b(1).border_color(t.border).overflow_hidden()
      .child(left)
      .when(!this.on, el => el.child(this.tool(t, "external", "@external", "Open in the default app", () => ops.openDefault(this.file))))
      .child(h_flex().id("tb-autosave").h(24).px(7).ml(4).gap(5).items_center().rounded(6).flex_none().cursor_pointer().text_size(12)
        .text_color(this.autosave ? t.foreground : t.muted).when(this.autosave, el => el.bg(t.selected))
        .hover(s => s.bg(t.hover).text_color(t.foreground))
        .tooltip(this.autosave ? "Autosave is on: saves 1 s after you stop typing. Click to turn off" : "Autosave is off. Click to save as you type")
        .on_click((_e, cx) => this.toggleAutosave(cx))
        .child(div().w(7).h(7).rounded(4).bg(this.autosave ? (this.dirty || this.saving ? t.working : t.done) : t.dim))
        .child("Auto"))
      .child(h_flex().id("tb-save").h(24).px(10).ml(4).items_center().rounded(6).flex_none().cursor_pointer().text_size(12)
        .border_1().border_color(this.dirty ? t.solid : t.input).bg(this.dirty ? t.solid : t.raised).text_color(this.dirty ? t.solid_foreground : t.muted)
        .hover(s => s.opacity(0.88)).tooltip("Save (Ctrl+S)").on_click((_e, cx) => this.save(cx)).child(this.saving ? "Saving…" : "Save"));
  }

  bar(t, text, actions) {
    return h_flex().flex_none().px(12).py(6).gap(8).items_center().bg(t.raised).border_b(1).border_color(t.border).text_size(12)
      .child(div().flex_1().min_w(0).child(text))
      .children(actions.map(([label, primary, fn], i) => h_flex().id(`bar-${label}`).h(22).px(8).items_center().rounded(5).cursor_pointer()
        .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.background).text_color(primary ? t.solid_foreground : t.foreground)
        .hover(s => s.opacity(0.88)).on_click((_e, cx) => fn(cx)).child(label)));
  }

  body(t, cx) {
    if (!this.code) return div().flex_1().p(16).text_color(t.dim).child("Loading…");
    const stacked = this.view === "split" && (this.width ?? 900) < 560;
    // Plain flex rows (h_flex centers its children vertically, which collapses the editor).
    const area = div().flex().when(stacked, el => el.flex_col()).flex_1().min_h(0).min_w(0);
    const editor = div().flex_1().min_w(0).min_h(0).flex().flex_col().child(Editor.new(this.code).flex_1().min_h(0));
    const divider = stacked ? div().h(1).flex_none().bg(t.border) : div().w(1).flex_none().bg(t.border);
    return div().id("md-body").flex().flex_1().min_h(0)
      .on_drop((e, cx) => { if (e.paths?.length && !this.busyImages) { this.busyImages = true; cx.spawn(async cx => { try { await this.addFiles(e.paths, cx); } finally { this.busyImages = false; cx.notify(); } }); } })
      .when(this.outline, el => el.child(this.outlinePanel(t)))
      .child(area
        .when(this.view !== "preview", el => el.child(editor))
        .when(this.view === "split", el => el.child(divider))
        .when(this.view !== "edit", el => el.child(this.preview(t, cx))));
  }

  imageBlock(t, img, i, cx) {
    const e = this.picture(img.src, cx);
    if (!e.pic) return div().py(6).text_size(12).text_color(t.dim).child(e.loading ? "Loading image…" : `🖼 ${img.alt || img.src} (${e.error})`);
    const { path, width, height } = e.pic;
    const room = Math.max(60, (this.previewWidth ?? 600) - 44);
    const img_ = image(path);
    if (!width || !height) return v_flex().items_start().child(img_.w(Math.min(room, 480)).h(Math.min(room, 480) * 0.6));
    const scale = Math.min(1, room / width);
    return v_flex().items_start().gap(4)
      .child(img_.w(Math.max(1, width * scale)).h(Math.max(1, height * scale)).flex_none())
      .when(Boolean(img.alt), el => el.child(div().text_size(11).text_color(t.dim).child(img.alt)));
  }

  preview(t, cx) {
    const blocks = this.parsed.blocks;
    const wide = this.view === "preview" ? 820 : 9999;
    return div().id("md-preview")
      .on_size_change((s, cx) => { const w = Math.min(wide, s.width / (settings().zoom || 1)); if (Math.abs((this.previewWidth ?? 0) - w) > 4) { this.previewWidth = w; cx.notify(); } }).flex_1().min_w(0).min_h(0).overflow_y_scrollbar().track_scroll(this.scroll).bg(t.background)
      .children(blocks.length ? blocks.map((b, i) => div().id(`blk-${i}`).w_full().max_w(wide).px(22).py(5).when(i === 0, el => el.pt(16)).when(i === blocks.length - 1, el => el.pb(40))
        .on_mouse_down("left", (_e, cx) => { if (this.code && this.view === "split") { this.code.set_selected_range({ start: b.start, end: b.start }); this.shownBlock = i; } })
        .child(b.img ? this.imageBlock(t, b.img, i, cx) : TextView.markdown(`md-${i}`, b.md).selectable(true).on_link_click((url, cx) => this.openLink(url, cx))))
        : [div().p(22).text_color(t.dim).child("Nothing to preview yet")]);
  }

  outlinePanel(t) {
    const hs = this.parsed.headings, here = this.code ? this.code.selected_range().start : 0;
    let current = -1; for (let i = 0; i < hs.length; i++) if (hs[i].start <= here) current = i;
    return v_flex().id("md-outline").w(200).flex_none().min_h(0).overflow_y_scrollbar().bg(t.chrome).border_r(1).border_color(t.border).py(6)
      .child(div().px(12).pb(4).text_size(11).font_semibold().text_color(t.dim).child("OUTLINE"))
      .children(hs.length ? hs.map((h, i) => div().id(`ol-${i}`).pl(10 + (h.level - 1) * 12).pr(8).py(3).text_size(12).truncate().cursor_pointer()
        .text_color(i === current ? t.foreground : t.muted).when(i === current, el => el.bg(t.selected)).when(h.level === 1, el => el.font_semibold())
        .hover(s => s.bg(t.hover)).on_click((_e, cx) => this.goTo(h.start, h.block, cx)).child(h.text.replace(/[*_`]/g, "") || "(empty)"))
        : [div().px(12).py(4).text_size(12).text_color(t.dim).child("No headings")]);
  }

  status(t) {
    let info = "";
    if (this.code) {
      const v = this.code.value(), at = this.code.selected_range().start;
      const line = v.slice(0, at).split("\n").length, col = at - v.lastIndexOf("\n", at - 1);
      const words = (v.match(/\S+/g) ?? []).length;
      info = `Ln ${line}, Col ${col}  ·  ${words.toLocaleString()} words  ·  ${v.length.toLocaleString()} chars  ·  ${Math.max(1, Math.round(words / 230))} min read`;
    }
    return h_flex().h(22).flex_none().px(10).gap(10).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11).text_color(t.dim)
      .child(div().flex_1().min_w(0).truncate().text_color(this.notice ? t.foreground : t.dim).child(this.notice ?? ((this.on ? `${this.on}:` : "") + this.file)))
      .child(div().flex_none().child(info))
      .when(this.autosave && Boolean(this.savedAt), el => el.child(div().flex_none()
        .child(this.dirty ? "Unsaved" : `Saved ${String(this.savedAt.getHours()).padStart(2, "0")}:${String(this.savedAt.getMinutes()).padStart(2, "0")}`)))
      .child(div().flex_none().child(this.crlf ? "CRLF" : "LF"));
  }
}
