// Ctrl+click a .md path in a terminal: open it in a Markdown editor pane to the right.
import { run, shared, panes } from "herdr";

export function handleLink({ link, source }) {
  if (link.kind !== "file") return "pass";
  let path = link.path;
  const on = source.machine ?? null;
  if (!path && on && link.raw) {
    // Remote paths arrive unresolved: strip a :line suffix and resolve against the terminal's folder.
    const raw = link.raw.replace(/^file:\/\//, "").replace(/(:\d+){1,2}$/, "");
    path = raw.startsWith("/") || raw.startsWith("~") ? raw : source.cwd ? `${source.cwd.replace(/\/+$/, "")}/${raw.replace(/^\.\//, "")}` : null;
  }
  if (!path) return "pass";
  const open = shared("md-editor.open")?.[`${on ?? ""}|${path}`];
  if (open?.pane && panes().some(p => p.pane === open.pane)) { run("pane.focus", { pane: open.pane }); return "handled"; }
  run("pane.split", { direction: "right", ...(source.pane ? { pane: source.pane } : {}), mod: "md-editor",
    props: { file: path, on, ...(link.line ? { line: link.line } : {}) } });
  return "handled";
}
