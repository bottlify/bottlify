# File dialogs a person can answer

Status: hooks, templates and the folder browser are a plan, the rest is in the code. 2026-12-22. The four programs were
looked at by the names in their files; nothing here was timed.

A person opens and saves through `GetOpenFileName`, `GetSaveFileName` and the item dialogs. The
folder browser still answers "cancelled" at once.

## What there is now

- **One dialog over the volume** (`comdlg32/file-dialog.js`): the folder box, up, new folder, the
  list with name, size, type and date, the name, the types, read-only. It is asked in one form and
  answers paths, whichever call asks.
- **The rules of the answer apart from the window** (`comdlg32/file-choice.js`): what a name typed
  means, the extension it gets, what is refused and what is asked first.
- **`OPENFILENAME` in and out** (`comdlg32/open-file-name.js`), A and W, both sizes at both widths.
- **The item dialogs over it** (`comdlg32/item-dialog.js`, their tables in `itemdialog.js`): the
  folder, the results as shell items, picking a folder, `IFileDialogEvents` as the choice moves.
- `SHBrowseForFolder` answers NULL.
- PuTTYgen's private key, saved through the dialog, was read by PuTTY 0.81 for Linux and by OpenSSL. Notepad++ 8.7.1
  saved a text through Save As, and the file has it byte for byte.

## What it would take

1. **One dialog**, 2. **its rules**, 3. **the two calls over it**: done.
4. **Hooks and templates**: with `OFN_EXPLORER` the program's template is a child dialog and its hook
   hears `CDN_INITDONE`, `CDN_SELCHANGE`, `CDN_FOLDERCHANGE`, `CDN_FILEOK` and the rest, and sends
   `CDM_*`. The older form, a hook or a template that replaces the whole dialog, comes after.
5. **What the item dialogs leave out**: the controls a program adds (`IFileDialogCustomize`) are
   kept and not shown, its places are not listed, and `OnFolderChanging` cannot refuse a folder.
6. **`SHBrowseForFolder`**: the tree of folders alone, with its callback (`BFFM_*`).
7. **A place for the host, only a place**: the same request can be given to the page, which may
   answer with a file of the person's own machine, copied into the volume. No such thing is built.

**The proof of the rest**: 7-Zip picks a folder to unpack to.

## To watch

- **A name the ANSI page cannot spell** is chosen whole from the list, but cannot be typed: an edit
  keeps its text in that page.
- **A shortcut chosen is answered itself**, not the file it leads to (`OFN_NODEREFERENCELINKS`
  asks for that; without it Windows follows the link).
- **An older dialog's several files** (no `OFN_EXPLORER`) are written with their long names, spaces
  and all, where Windows writes short ones.
- `ChooseColor`, `ChooseFont` and `PrintDlg` are cancelled the same way, and their structures are
  known at 32 bits only. Not in this plan; the first two could stand on the same ground later.
