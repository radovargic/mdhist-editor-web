# MDhist – Markdown editor with history

A static, browser-only Markdown editor that records the complete editing history.

- Markdown syntax highlighting, line numbers, caret position.
- Every revision is stored; any earlier version can be viewed, copied or restored.
- *Base diff* view shows changes against a chosen base revision while you type (additions coloured, deletions struck through).
- Versions can be named; history is navigable with the keyboard (↑↓, Enter = rename, Space = set as base).
- Saves the current text as `.md` and the text with its full history as `.mdhist` (JSON).
- Work in progress is autosaved in the browser's local storage.

Live: https://radovargic.github.io/mdhist-editor-web/

No build step, no dependencies – just open `index.html`.
