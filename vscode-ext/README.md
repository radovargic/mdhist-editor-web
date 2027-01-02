# MDhist – Markdown editor with history

A custom editor for Markdown files that records the complete editing history.

## Usage

- Right-click a `.md` file → **Open with MDhist**, or use the history icon in the editor title bar, or *Open With… → MDhist (Markdown with history)*.
- The text is saved to the `.md` file as usual (⌘S, auto save).
- The history is saved next to it as `<name>.mdhist` (JSON) every time the file is saved.
- Changes made outside MDhist (another editor, Claude Code, git, Undo in VS Code) are recorded as new revisions.

## Features

- Markdown syntax highlighting, line numbers, caret position.
- **History bar**: every revision with its number and size; click or ↑↓ to view any earlier version (View mode), Enter to name it, Space or double-click to set it as base.
- **Base diff**: additions coloured, deletions struck through, against the chosen base revision, live while typing. Struck-through text can be copied.
- **Mode View / R/W**: double-click the text of an older version to restore it as a new revision.
- ⌘⇧M toggles Clean / Base diff, ⌘⇧H shows / hides the history bar, Esc switches between editor and history.
