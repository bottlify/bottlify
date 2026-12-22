# File dialogs a person can answer

Status: steps 1 to 3 are in the code, the rest is a plan. 2026-12-22. The four programs were
looked at by the names in their files; nothing here was timed.

A person opens and saves through `GetOpenFileName` and `GetSaveFileName`. The item dialogs and the
folder browser still answer "cancelled" at once.

## What there is now

- **One dialog over the volume** (`comdlg32/file-dialog.js`): the folder box, up, new folder, the
  list with name, size, type and date, the name, the types, read-only. It is asked in one form and
  answers paths, whichever call asks.
- **The rules of the answer apart from the window** (`comdlg32/file-choice.js`): what a name typed
  means, the extension it gets, what is refused and what is asked first.
- **`OPENFILENAME` in and out** (`comdlg32/open-file-name.js`), A and W, both sizes at both widths.
- `IFileOpenDialog` and `IFileSaveDialog` keep all a program sets, and `Show` answers
  `ERROR_CANCELLED` (`comdlg32/itemdialog.js`). `SHBrowseForFolder` answers NULL.
- PuTTYgen's private key, saved through the dialog, was read by PuTTY 0.81 for Linux and by OpenSSL.

## What it would take

1. **One dialog**, 2. **its rules**, 3. **the two calls over it**: done.
4. **Hooks and templates**: with `OFN_EXPLORER` the program's template is a child dialog and its hook
   hears `CDN_INITDONE`, `CDN_SELCHANGE`, `CDN_FOLDERCHANGE`, `CDN_FILEOK` and the rest, and sends
   `CDM_*`. The older form, a hook or a template that replaces the whole dialog, comes after.
5. **The item dialogs over it**: `Show`, `GetResult`, `GetResults`, `FOS_PICKFOLDERS`, and
   `IFileDialogEvents` called as the choice moves. The COM tables' declarations stay as they are.
6. **`SHBrowseForFolder`**: the tree of folders alone, with its callback (`BFFM_*`).
7. **A place for the host, only a place**: the same request can be given to the page, which may
   answer with a file of the person's own machine, copied into the volume. No such thing is built.

**The proof of the rest**: Notepad++ saves a file under a new name and opens it again; 7-Zip picks
a folder to unpack to.

## Order

The menus ([their plan](menus.md)) come next, then 4 to 6 here.

## To watch

- **A name the ANSI page cannot spell** is chosen whole from the list, but cannot be typed: an edit
  keeps its text in that page.
- **A shortcut chosen is answered itself**, not the file it leads to (`OFN_NODEREFERENCELINKS`
  asks for that; without it Windows follows the link).
- **An older dialog's several files** (no `OFN_EXPLORER`) are written with their long names, spaces
  and all, where Windows writes short ones.
- `ChooseColor`, `ChooseFont` and `PrintDlg` are cancelled the same way, and their structures are
  known at 32 bits only. Not in this plan; the first two could stand on the same ground later.
