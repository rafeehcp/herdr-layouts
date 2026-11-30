// File and clipboard work for md-editor, on Windows, macOS and Linux.
// `on` is a machine name (a remote file, reached through herdr-core) or null (this computer).
// Remote machines are assumed to have sh; local Windows uses cmd/PowerShell, local macOS/Linux sh.
import * as fs from "fs/promises";
import { exec, hc, readTextFile, writeTextFile, appHome, window } from "herdr";

const TEXT_CHUNK = 8000, B64_CHUNK = 24000;
export const IMAGE_LIMIT = 25 * 1024 * 1024;

export const platform = () => window()?.platform ?? "windows";
const isWin = (on) => !on && platform() === "windows";
export const leaf = (path) => path.replace(/[\\/]+$/, "").split(/[\\/]/).pop();
export const native = (path, on) => (isWin(on) ? path.replace(/\//g, "\\") : path);
const home = () => appHome().replace(/\\/g, "/");
// PowerShell single-quoted literal (curly quotes count as quotes there too).
const psq = (s) => "'" + String(s).replace(/['‘’‚‛]/g, "$&$&") + "'";
const firstLine = (s) => (s ?? "").split(/\r?\n/).map(l => l.trim()).find(l => l && !/^(At line|\+|CategoryInfo|FullyQualifiedErrorId)/.test(l)) ?? "";

async function sh(script, args, on, timeout = 120000) {
  const r = await exec("sh", ["-c", script, "md-editor", ...args], { on, timeout });
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || `failed${on ? ` on ${on}` : ""}`);
  return r.stdout;
}
async function ps(script, args = [], timeout = 60000) {
  // -Command joins its arguments into one script, so the arguments go in as quoted literals.
  const r = await exec("powershell", ["-NoProfile", "-NonInteractive", "-STA", "-Command",
    "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); $ErrorActionPreference = 'Stop'; & { " + script + " } " + args.map(psq).join(" ")], { timeout });
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || "PowerShell failed");
  return r.stdout;
}

// Writes text only if the file still holds `original` (else throws "changed on disk").
export async function saveText(path, text, original, on) {
  if (!on) {
    try { await writeTextFile(path, text, original); return; }
    catch (e) {
      const now = await readTextFile(path).catch(() => null);
      if (now !== original) throw new Error("The file changed on disk since you opened it");
      // writeTextFile can't reach this path: write a copy under the app home, then copy it over.
      const dir = `${home()}/cache/md-editor-save`, tmp = `${dir}/${Date.now()}.txt`;
      await fs.mkdir(dir, { recursive: true }).catch(() => {});
      await fs.writeFile(tmp, text, "utf8");
      try {
        if (isWin(on)) {
          const r = await exec("cmd", ["/d", "/c", "copy", "/y", native(tmp), native(path)]);
          if (r.code !== 0) throw new Error(firstLine(r.stdout + r.stderr) || String(e?.message ?? e));
        } else await sh('cat "$1" > "$2"', [tmp, path], null);
      } finally { fs.unlink(tmp).catch(() => {}); }
      return;
    }
  }
  const now = await readTextFile(path, { on });
  if (now !== original) throw new Error("The file changed on disk since you opened it");
  const tmp = `${path}.md-editor-${Date.now()}`;
  await sh(': > "$1"', [tmp], on);
  for (let i = 0; i < text.length; i += TEXT_CHUNK) await sh('printf %s "$2" >> "$1"', [tmp, text.slice(i, i + TEXT_CHUNK)], on);
  await sh('cat "$1" > "$2"; c=$?; rm -f "$1"; exit $c', [tmp, path], on); // cat keeps owner and mode
}

// Opens a local file or URL with the system's default app.
export function openDefault(target) {
  const p = platform();
  // explorer.exe returns 1 even when it worked.
  if (p === "windows") return exec("explorer.exe", [/^[a-z]+:\/\//i.test(target) ? target : native(target)], { timeout: 10000 }).catch(() => null);
  return exec(p === "macos" ? "open" : "xdg-open", [target], { timeout: 10000 }).catch(() => null);
}

export async function mkdirp(dir, on) {
  if (isWin(on)) await ps("param($d) [void][IO.Directory]::CreateDirectory($d)", [native(dir)]);
  else await sh('mkdir -p -- "$1"', [dir], on);
}

// Prints a free path in $1 for name $2: "name (2).ext" when taken.
const FREE_SH = 'free(){ d=$1; n=$2; if [ ! -e "$d/$n" ] && [ ! -L "$d/$n" ]; then printf %s "$d/$n"; return; fi; case "$n" in ?*.*) b=${n%.*}; e=".${n##*.}";; *) b=$n; e=;; esac; i=2; while [ -e "$d/$b ($i)$e" ]; do i=$((i+1)); done; printf %s "$d/$b ($i)$e"; };';
const FREE_PS = "function Free($dir,$name,$isDir){ $t=Join-Path $dir $name; if(-not (Test-Path -LiteralPath $t)){ return $t }; if($isDir){ $b=$name; $e='' } else { $b=[IO.Path]::GetFileNameWithoutExtension($name); $e=[IO.Path]::GetExtension($name) }; $n=2; do { $t=Join-Path $dir ($b+' ('+$n+')'+$e); $n++ } while(Test-Path -LiteralPath $t); return $t };";

// The ssh alias herdr-core reaches a machine by (null for machines reached another way).
async function sshTarget(on) {
  const r = await hc(["machine", "ls", "--json"]).catch(() => null);
  const m = r?.code === 0 ? JSON.parse(r.stdout || "{}").machines?.find(m => m.name === on) : null;
  return m && !m.via ? m.target || m.host : null;
}

// Copies local files into `dest` (on this computer or machine `on`), keeping both on a name clash.
// Returns { copied: [names], skipped: [reasons] }.
export async function copyInto(paths, dest, on) {
  const copied = [], skipped = [];
  if (!on) {
    for (const src of paths) {
      try {
        const name = isWin(on)
          ? (await ps(`param($s,$d) ${FREE_PS} $s=$s.TrimEnd('\\','/'); $t=Free $d (Split-Path -Leaf $s) (Test-Path -LiteralPath $s -PathType Container); Copy-Item -LiteralPath $s -Destination $t -Recurse -Force; Split-Path -Leaf $t`, [native(src), native(dest)], 600000)).trim()
          : await sh(`${FREE_SH} s=\${1%/}; t=$(free "$2" "\${s##*/}") && cp -R -- "$s" "$t" && printf %s "\${t##*/}"`, [src, dest], null, 600000);
        copied.push(name);
      } catch (e) { skipped.push(`${leaf(src)} (${e.message ?? e})`); }
    }
    return { copied, skipped };
  }
  const target = await sshTarget(on);
  for (const src of paths) {
    try {
      // Into a hidden folder there first, then moved to a free name.
      const stage = `${dest}/.md-editor-drop-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      await sh('mkdir -- "$1"', [stage], on);
      try {
        if (target) {
          const args = ["-r", "-q", "-B", src.replace(/[\\/]+$/, ""), `${target}:${stage}/`];
          const scp = platform() === "windows" ? "C:\\Windows\\System32\\OpenSSH\\scp.exe" : "scp";
          let r = await exec(scp, args, { timeout: 600000 }).catch(() => null);
          if (!r) r = await exec("scp", args, { timeout: 600000 });
          if (r.code !== 0) throw new Error(firstLine(r.stderr) || "scp failed");
        } else {
          // No ssh alias: send one file as base64 pieces.
          const b64 = await localBase64(src);
          const tmp = `${stage}/.b64`;
          for (let i = 0; i < b64.length; i += B64_CHUNK) await sh('printf %s "$2" >> "$1"', [tmp, b64.slice(i, i + B64_CHUNK)], on);
          await sh('base64 -d < "$1" > "$2" && rm -f "$1"', [tmp, `${stage}/${leaf(src)}`], on);
        }
        copied.push(await sh(`${FREE_SH} t=$(free "$2" "$3") && mv -- "$1/$3" "$t" && printf %s "\${t##*/}"`, [stage, dest, leaf(src)], on));
      } finally { await sh('rm -rf -- "$1"', [stage], on).catch(() => {}); }
    } catch (e) { skipped.push(`${leaf(src)} (${e.message ?? e})`); }
  }
  return { copied, skipped };
}

async function localBase64(src) {
  if (platform() === "windows") return (await ps("param($s) if((Get-Item -LiteralPath $s).Length -gt " + IMAGE_LIMIT + "){ throw 'over 25 MB' }; [Convert]::ToBase64String([IO.File]::ReadAllBytes($s))", [native(src)], 120000)).trim();
  return (await sh(`n=$(wc -c < "$1") || exit 3; [ "$n" -le ${IMAGE_LIMIT} ] || { echo "over 25 MB" >&2; exit 4; }; base64 < "$1" | tr -d '\\n'`, [src], null)).trim();
}

// Copies an image (local, or on machine `on`) to `dest` under the app home, for image().
// Mods' fs.writeFile can only write text, so programs write the bytes.
export async function copyImageTo(source, on, dest) {
  if (!on) {
    if (isWin(on)) {
      const r = await exec("cmd", ["/d", "/c", "copy", "/y", native(source), native(dest)]).catch(() => null);
      if (r?.code !== 0) throw new Error("not found");
    } else await sh('cp -- "$1" "$2"', [source, dest], null).catch(() => { throw new Error("not found"); });
    return;
  }
  const r = await exec("sh", ["-c", 'n=$(wc -c < "$1") || exit 3; [ "$n" -le "$2" ] || exit 4; base64 < "$1" | tr -d "\n"', "md-editor", source, String(IMAGE_LIMIT)], { on });
  if (r.code === 4) throw new Error("over 25 MB");
  if (r.code !== 0) throw new Error(firstLine(r.stderr) || "not found");
  const text = `${dest}.b64`;
  await fs.writeFile(text, r.stdout);
  try {
    if (platform() === "windows") {
      const d = await exec("certutil", ["-f", "-decode", native(text), native(dest)]);
      if (d.code !== 0) throw new Error("can't decode it");
    } else await sh('base64 -d < "$1" > "$2" 2>/dev/null || base64 -D -i "$1" -o "$2"', [text, dest], null);
  } finally { fs.unlink(text).catch(() => {}); }
}

// Reads the local clipboard when it holds no text: an image is saved as <dir>/<base>.png (a free name),
// copied files are listed. Returns { images: [paths], files: [paths] }.
export async function readClipboard(dir, base) {
  const p = platform();
  const lines = (out) => out.split(/\r?\n/).filter(Boolean);
  if (p === "windows") {
    const out = await ps("param($d,$b) Add-Type -AssemblyName System.Windows.Forms,System.Drawing; " +
      "if([Windows.Forms.Clipboard]::ContainsImage()){ [void][IO.Directory]::CreateDirectory($d); $p=Join-Path $d ($b+'.png'); $n=2; while(Test-Path -LiteralPath $p){ $p=Join-Path $d ($b+'-'+$n+'.png'); $n++ }; " +
      "[Windows.Forms.Clipboard]::GetImage().Save($p,[Drawing.Imaging.ImageFormat]::Png); 'I|'+$p } " +
      "elseif([Windows.Forms.Clipboard]::ContainsFileDropList()){ foreach($f in [Windows.Forms.Clipboard]::GetFileDropList()){ 'F|'+$f } }", [native(dir), base], 30000);
    const l = lines(out);
    return { images: l.filter(x => x.startsWith("I|")).map(x => x.slice(2)), files: l.filter(x => x.startsWith("F|")).map(x => x.slice(2)) };
  }
  const free = `mkdir -p -- "$1" || exit 1; t="$1/$2.png"; i=2; while [ -e "$t" ]; do t="$1/$2-$i.png"; i=$((i+1)); done;`;
  if (p === "macos") {
    // PNG data first (screenshots, copied pictures), then copied Finder files.
    const img = await sh(`${free} osascript -e 'on run a' -e 'set f to open for access (POSIX file (item 1 of a)) with write permission' -e 'write (the clipboard as «class PNGf») to f' -e 'close access f' -e 'end run' "$t" >/dev/null 2>&1 && [ -s "$t" ] && printf %s "$t" || { rm -f "$t"; true; }`, [dir, base], null).catch(() => "");
    if (img) return { images: [img], files: [] };
    const f = await sh(`osascript -e 'POSIX path of (the clipboard as «class furl»)' 2>/dev/null || true`, [], null).catch(() => "");
    return { images: [], files: lines(f) };
  }
  // Linux: Wayland's wl-paste, else X11's xclip.
  const img = await sh(`${free} if command -v wl-paste >/dev/null && wl-paste --list-types 2>/dev/null | grep -qx image/png; then wl-paste --type image/png > "$t"; ` +
    `elif command -v xclip >/dev/null && xclip -selection clipboard -t TARGETS -o 2>/dev/null | grep -qx image/png; then xclip -selection clipboard -t image/png -o > "$t"; else exit 0; fi; [ -s "$t" ] && printf %s "$t"`, [dir, base], null).catch(() => "");
  if (img) return { images: [img], files: [] };
  const uris = await sh(`if command -v wl-paste >/dev/null; then wl-paste --type text/uri-list 2>/dev/null; elif command -v xclip >/dev/null; then xclip -selection clipboard -t text/uri-list -o 2>/dev/null; fi; true`, [], null).catch(() => "");
  return { images: [], files: lines(uris).filter(u => u.startsWith("file://")).map(u => decodeURIComponent(u.slice(7))) };
}
