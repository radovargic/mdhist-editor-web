# MDhist – Markdown editor with history

A Markdown editor that records the complete editing history.

- Markdown syntax highlighting, line numbers, caret position.
- Every revision is stored; any earlier version can be viewed, copied or restored.
- *Base diff* view shows changes against a chosen base revision while you type (additions coloured, deletions struck through).
- Versions can be named; history is navigable with the keyboard (↑↓, Enter = rename, Space = set as base).
- The current text is a plain `.md` file; the text with its full history is a `.mdhist` file (JSON) next to it.
- Quarto documents work the same way: `name.qmd` + `name.qmdhist` (same JSON format). The highlighting understands the Quarto/Pandoc additions: YAML header, math `$…$` / `$$…$$`, attributes `{#fig-x width=50%}`, cross-references and citations `@fig-x`, `::: {.callout-note}` blocks, executable cells ` ```{python} ` with `#|` options, shortcodes `{{< … >}}` and `<!-- comments -->`.

## Web version

Live: https://radovargic.github.io/mdhist-editor-web/

No build step, no dependencies – just open `index.html`.
Files are opened with *Open…* or by dropping them on the window and saved by downloading (*Save .md*, *Save .mdhist*).
Work in progress is autosaved in the browser's local storage.

## macOS app (`macos/`)

The same editor in a native window (Swift + WKWebView), working with files directly on disk:

- Double-click a `.md` / `.qmd` / `.mdhist` / `.qmdhist` file in Finder (or *Open With → MDhist*), drop it on the window or on the Dock icon.
- A document is the pair `name.md` + `name.mdhist` (or `name.qmd` + `name.qmdhist`) in the same folder.
  **⌘S saves both**; *Save As…* (⇧⌘S) saves a new pair.
- When a `.md` is opened, its `.mdhist` is loaded and checked:
  - `.md` changed by another program after the last save → the change is added to the history as a new revision;
  - `.md` older than the history (e.g. an old export) → the newer text from the history is shown and Save updates the `.md`;
  - unreadable `.mdhist` → a new history starts; the old file is kept as `.mdhist.bak` on save.
- Changes of the `.md` made by other programs while MDhist is open are detected when the window is activated again.
- Closing or quitting with unsaved changes asks Save / Don't Save / Cancel. CRLF line endings are kept.

A ready-made DMG (macOS 12 or newer, Apple Silicon and Intel) is in [Releases](../../releases/latest); `macos/build_dmg.sh` builds it.

Build and install to `~/Applications/MDhist.app` (needs the Xcode command line tools):

```bash
macos/build.sh
```

To make MDhist the default app for Markdown (or Quarto): Finder → select a `.md` (or `.qmd`) file → ⌘I → *Open with: MDhist* → *Change All…*.

## Install and offline use

The web version is a PWA. In Chrome on Android, open the menu ⋮ → **Add to Home screen** → **Install**. After the first visit it also works without a connection.
Files available offline are listed in `sw.js`; add any new app file there.
