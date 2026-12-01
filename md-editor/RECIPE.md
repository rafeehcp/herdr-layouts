# Markdown editor

A Markdown editor pane for Herdr. The source is on the left and a live preview is on the right, and the preview follows your cursor. It has a format toolbar, an outline of headings, Ctrl+S saving, and image paste: Ctrl+V a screenshot and it lands in `assets/` next to the file. It opens beside your terminals like any pane, for local files and for files on your other machines.

![Markdown editor](preview.png)

## What you see

- **Pane header:** the file name, with `● ` in front while there are unsaved changes (set with `pane.rename`).
- **Toolbar** (34px, theme `chrome`, bottom border):
  - An outline toggle.
  - An **Edit | Split | Preview** switch.
  - H1, H2, H3.
  - Bold, italic, strikethrough, inline code, code block, link, image.
  - Bullet list, numbered list, task list, quote, table, horizontal rule.
  - On the right: Open in default app (local files only), an **Auto** toggle for autosave, and **Save**, which turns `solid` while there are unsaved changes.
  - Below 640px wide, the code block, quote, table and rule buttons hide.
- **Editor:** Herdr's `Editor` with `language: "md"`, line numbers, soft wrap, font size 13, and syntax colors taken from the theme.
- **Preview:** each top-level block is its own `TextView.markdown`, with 22px side padding.
  - In Preview view the text is at most 820px wide.
  - An image that is the only thing in its paragraph shows as the picture, scaled down to fit, with its alt text as a caption. Inline images aren't drawn.
- **Outline** (200px, optional): every heading, indented by level. The one at the cursor is highlighted.
- **Status line** (22px): the file path (or the last notice), then `Ln, Col · words · chars · min read`, and `LF` or `CRLF`.
- **Bars under the toolbar**, when needed:
  - Restore unsaved text from last time.
  - The file changed on disk while you have unsaved edits: Reload or Keep mine.
  - Open a linked file while unsaved: Save and open, Discard and open, or Cancel.

## How it behaves

- **Keys:**

  | Keys | Action |
  |---|---|
  | Ctrl+S | Save |
  | Ctrl+B / Ctrl+I | Bold / italic |
  | Ctrl+K | Link |
  | Ctrl+E | Inline code |
  | Ctrl+Shift+X | Strikethrough |
  | Ctrl+1 / Ctrl+2 / Ctrl+3 | Heading level |
  | Ctrl+Shift+V | Cycle Edit, Split and Preview |
  | Ctrl+Shift+O | Show or hide the outline |
  | Ctrl+V | Paste text as usual; with an image or copied files on the clipboard, add them to `assets/` |

- **Format buttons toggle.** Each one wraps the selection or the selected lines, or removes the format if it is already there. Each is one undo step.
- **Images:**
  - **Paste:** when the clipboard has no text, a clipboard image is saved as `assets/image-YYYYMMDD-HHMMSS.png` next to the .md file and inserted as `![…](assets/…)` in its own paragraph.
  - **Copied files** (Explorer or Finder) are copied into `assets/`. A name clash keeps both, as `name (2).ext`.
  - **Dropping files** onto the editor does the same.
  - **The image button** pastes from the clipboard, or opens a file picker when the clipboard is empty.
- **Saving:** Save refuses if the file changed on disk since it was opened, and shows the conflict bar instead.
  - **Autosave** (on by default, kept per machine in localStorage): saves 1 s after typing stops (2 s for remote files), never over a conflict. When the pane closes it also tries to save a local file.
  - **Keyboard focus:** the editor takes the keyboard whenever its pane becomes the focused one, by `pane.go`, `pane.focus`, a space or tab switch, or a link, so you can type without clicking. Herdr itself only hands the keyboard over on `pane.go`.
  - Outside changes reload quietly when nothing is unsaved.
  - Unsaved text in a closed pane is kept in `cache/md-editor/` and offered back.
- **Links in the preview:**
  - `http`, `https` and `mailto` open in the browser.
  - `#heading` scrolls to that heading.
  - A relative `.md` link opens that file in the same pane.
  - Other local files open in the default app.
- **Cursor sync:** clicking a preview block moves the editor cursor there. Clicking an outline entry jumps to that heading.
- **Ways to open it:**
  - Ctrl+click a `.md`, `.markdown` or `.mdx` path in a terminal. This needs the layout's `link_handlers`.
  - Command palette → **Open Markdown file…**, which asks for a file.
  - A Files panel that calls it (see Built from).
- **Reuse:** opening a file that already has an editor pane focuses that pane.
- **Agent statuses:** not used; it's a file pane.

## Built from

- **`mods/md-editor/`:**
  - `main.js`: the view.
  - `ops.js`: file and clipboard work for Windows, macOS and Linux.
  - `link.js`: the terminal link handler.
  - `image-size.js`: reads PNG, GIF, BMP, WebP and JPEG sizes.
  - `icons/*.svg`: 16px stroke icons drawn with `svg()`.
- **`mod.json`:**
  - `place: "none"` and `focusable: true`.
  - `link_handlers: [{kind: "file", pattern: "(?i)\\.(md|markdown|mdx)$"}]`.
  - A `palette` entry that runs `pane.split {direction: "right", mod: "md-editor"}`.
- **Props:** `{file, on, line?}`. `file` is an absolute path, `on` is the machine name (null for this computer), and `line` is 1-based.
- **herdr functions:**
  - Files: `readTextFile` (also remote), `writeTextFile`, `watchFolder`, plus a 3 s poll (5 s for remote files).
  - Programs: `exec` (also with `on`), `hc` (`machine ls --json`, for the ssh alias used by scp).
  - Pickers and panes: `pickFiles`, `panes`, `run` (`pane.split`, `pane.focus`, `pane.rename`).
  - State: `shared` and `setShared` (`md-editor.open` maps `"<on>|<file>"` to a pane, for reuse), `localStorage` (view, outline, and the file picked for each pane).
  - Commands: `nextCommand` handles `focus` and `paste-image`, so `herdr-app do md-editor.paste-image` works.
- **gpui:** `Editor`/`EditorState` (`change` and `paste_other` events, `selected_range`, `replace`), `TextView.markdown` (`on_link_click`, `selectable`), `ScrollHandle.scroll_to_item`, `image()`.
- **Clipboard:**
  - Windows: PowerShell `-STA` with `System.Windows.Forms.Clipboard`.
  - macOS: `osascript`, reading the clipboard `«class PNGf»` or `«class furl»`.
  - Linux: `wl-paste`, else `xclip`, for `image/png` or `text/uri-list`.
- **Remote machines:** files are read through herdr-core, written with `sh` in pieces, and images are sent with `scp` (or base64 pieces when there is no ssh alias).

### Optional: open .md files from the Files panel

The shipped `files` mod can't be changed, so clone it (`mod.clone {name: "files", as: "my-files"}`) and point your layout's Files block at the clone. Then, where the clone handles a click on a file row, send Markdown files to the editor:

```js
const MARKDOWN = /\.(md|markdown|mdx)$/i;
function openMarkdown(file, on) {
  const open = shared("md-editor.open")?.[`${on ?? ""}|${file}`];
  if (open?.pane && panes().some(p => p.pane === open.pane)) return run("pane.focus", { pane: open.pane });
  run("pane.split", { direction: "right", mod: "md-editor", props: { file, on: on ?? null } });
}
// in the row's on_click:  MARKDOWN.test(name) ? openMarkdown(absolutePath, machine) : <the usual preview>
```

## Watch out

- **Don't use `h_flex()` for the editor/preview row.** It centers its children vertically, and the editor collapses to one line. Use `div().flex()`.
- **Herdr doesn't tell a mod pane its own id.** The mod takes `props().pane` if present, else the focused md-editor pane no other editor has claimed in `md-editor.open`. It needs this for `pane.rename` and reuse.
- **`paste_other` carries no data.** The clipboard is read by an external program. On Windows that takes about 1 s (PowerShell startup).
- **Mod `fs.writeFile` writes text only.** Binary images are copied by programs (`cmd copy`, `cp`, `certutil`, `base64 -d`), and `image()` only loads files under the app home. So preview images are copied into `cache/md-editor-img/`, with a new name each time, because the image loader caches by path.
- **`watchFolder` events didn't always match the file's path form**, so any change in the folder makes it compare the file. A poll backs it up.
- **On a personal layout, add `"link_handlers": ["md-editor"]` to the root** if Herdr hasn't added it. Shipped layouts must be cloned first.
- **Copy `mod.json` before `main.js`.** Herdr may dock a new mod folder it sees without a `mod.json`; remove that block from the layout if it does.
- **Limits:**
  - Files up to 1 MiB.
  - Images up to 25 MB.
  - The clipboard on macOS needs no extra tools. On Linux it needs `wl-clipboard` or `xclip`.
  - Remote machines need `sh` and `base64`.

## Done when

- `herdr-app check ~/.config/herdr-app/mods/md-editor` passes.
- Command palette → Open Markdown file… → pick a .md file: a right split shows the editor and the rendered preview.
- Typing updates the preview within about 150 ms, and moving the cursor scrolls the preview to that block.
- Ctrl+B on a selected word gives `**word**`; pressing it again removes it.
- Ctrl+S saves, and the `● ` leaves the pane name.
- Editing the file in another program reloads it; with unsaved edits the conflict bar shows instead.
- Copy a screenshot, then press Ctrl+V in the editor: `assets/image-….png` appears next to the file, `![…](assets/…)` is inserted, and the preview shows the picture.
- Ctrl+click `notes.md` in a terminal (on a layout with the link handler): the editor opens it.
