# File dialogs a person can answer

Status: plan, no code. 2026-12-22. What is said of the engine was read in the code; the four
programs were looked at by the names in their files. Nothing here was timed.

Every file dialog answers "cancelled" at once. So no program can open or save where a person asks:
PuTTYgen makes a key and cannot save it, Notepad++ has no Save As.

## What there is now

- `GetOpenFileName` and `GetSaveFileName` check the structure's size and answer FALSE
  (`comdlg32/functions.js`). The sizes known are the 32-bit ones, 76 and 88: a 64-bit program's
  `OPENFILENAME` is refused as wrong, which is an error and not a cancel.
- `IFileOpenDialog` and `IFileSaveDialog` keep all a program sets, and `Show` answers
  `ERROR_CANCELLED` (`comdlg32/itemdialog.js`). `SHBrowseForFolder` answers NULL.
- The parts exist: list, tree, combo box, edit and button; a dialog the engine builds from a
  template in guest memory (`comctl32/propsheet.js`); the modal loop; the volume.

## What it would take

1. **One dialog, `common/file-dialog.js`**: a template and a procedure of our own, over the bottle's
   volume. The folder in a combo box, up and new folder, a list with name, size, type and date, the
   file name, the file types, Open or Save, Cancel. It is asked in one form - open, save or folder,
   where to start, the types, the options - and answers paths, the type chosen, read-only.
2. **The rules of the answer, apart from the window**: a name typed is a path, a folder to enter or
   a pattern to filter by; the default extension; must exist, may be made, ask before writing over;
   several files, quoted. Test: a table of names and options from Microsoft's documentation and
   Wine's tests, with no window.
3. **`GetOpenFileName` and `GetSaveFileName` over it**, A and W one with the text's width:
   `OPENFILENAME` declared once at the process's width; `lpstrFile`, `nFileOffset`,
   `nFileExtension` and `nFilterIndex` filled; `FNERR_BUFFERTOOSMALL` with the room it takes.
4. **Hooks and templates**: with `OFN_EXPLORER` the program's template is a child dialog and its hook
   hears `CDN_INITDONE`, `CDN_SELCHANGE`, `CDN_FOLDERCHANGE`, `CDN_FILEOK` and the rest, and sends
   `CDM_*`. The older form, a hook or a template that replaces the whole dialog, comes after.
5. **The item dialogs over it**: `Show`, `GetResult`, `GetResults`, `FOS_PICKFOLDERS`, and
   `IFileDialogEvents` called as the choice moves. The COM tables' declarations stay as they are.
6. **`SHBrowseForFolder`**: the tree of folders alone, with its callback (`BFFM_*`).
7. **A place for the host, only a place**: the same request can be given to the page, which may
   answer with a file of the person's own machine, copied into the volume. No such thing is built.

**The proof**: PuTTYgen saves its private key, and another PuTTY reads it; Notepad++ saves a file
under a new name and opens it again; 7-Zip picks a folder to unpack to.

## This or the menus first

| | [Menus](menus.md) | File dialogs |
| --- | --- | --- |
| Which programs | all four looked at | the same four |
| Without it | toolbars and shortcuts remain | there is no other way |
| What is new | a painter, a popup window, a tracking loop, the keys | rules and one dialog; window, loop and controls exist |
| The risk | the client area and the Alt key of games | little: a call that failed now answers |

The four are Notepad++, 7-Zip's file manager, PuTTY and PuTTYgen, all 64-bit. That says nothing yet
of games, which seldom use either.

File dialogs are the smaller step, and the one with no way round. Step 1 of the menus, a class's
menu loaded, is smaller than both. The order taken: that step, then steps 1 to 3 here, then the
menus, then 4 to 6.

## To watch

- **An unattended run has nobody to answer.** There the dialog stays cancelled, as now, and each call
  says so (a divergence), so that nobody looks for the reason.
- **What was cancelled now waits.** A program that opens a dialog by itself, as an installer asking
  for a disc, will stop for a person where it went on before.
- `ChooseColor`, `ChooseFont` and `PrintDlg` are cancelled the same way, and their structures are
  known at 32 bits only. Not in this plan; the first two could stand on the same ground later.
