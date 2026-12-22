# Menus a person can use

Status: plan, no code. 2026-12-22. What is said of the engine was read in the code or seen in a
trace; nothing here was timed.

A window's menu bar is room in the menu's colour, and a popup menu is dismissed before it is shown.
No program with a menu looks or works right without them, at either width.

## What there is now

- **The menu objects are whole**: made, loaded, changed, asked about (`user32/objects.js`).
- **A class's menu is never loaded.** `RegisterClass` keeps `lpszMenuName`, and `CreateWindowEx`
  with no `hMenu` does not load it. Notepad++ 8.7.1 and 7-Zip's file manager both name theirs so:
  `GetMenu` answers 0, and each call that changes the menu fails, with no word in the journal. A
  dialog template's menu is skipped too.
- **The bar has a layout, not a picture.** `layOutBar` gives one row of rectangles, which
  `GetMenuItemRect`, `GetMenuBarInfo` and `MenuItemFromPoint` answer from; the frame takes 19
  pixels whatever the width, where Windows wraps a bar into rows. `paintFrame` fills that room.
- **Nothing opens a menu.** `WM_NCHITTEST` answers `HTMENU`, but `WM_NCLBUTTONDOWN` there does
  nothing, F10 and Alt send no `SC_KEYMENU`, and `TrackPopupMenu` answers 0 at once.

## What it would take

1. **The class's and the template's menu, loaded** where a window is made without one, as
   `LoadMenu` loads it, and destroyed with the window. Test: a program of each width whose class
   names a menu finds its items by `GetMenu`.
2. **One layout for a bar and a popup**: the items' rectangles from text, tab-separated shortcut,
   check mark, bitmap and separator, a bar wrapped at the window's width. The frame's height comes
   from it, so the client area, the hit test and `GetMenuBarInfo` cannot disagree. `layOutBar` goes.
3. **One painter over it**, in the menu's font and colours: normal, highlighted, grayed, default;
   the letter after `&` underlined; an owner-drawn item sent as `WM_MEASUREITEM` and `WM_DRAWITEM`
   through `owner-draw.js`. `WM_NCPAINT`, `DrawMenuBar` and `HiliteMenuItem` draw the bar with it.
   Test: reference pictures, and each drawn item lies in the rectangle `GetMenuItemRect` answers.
4. **A popup is a window** of the class `#32768`, made as a combo box's list is
   (`controlHost.popup`): topmost, never active, inside the screen. `MN_GETHMENU` names its menu.
5. **One loop that tracks**, on the caller's thread, built as the dialogs' modal loop is. The
   messages, in Windows' order: `WM_ENTERMENULOOP`, `WM_INITMENU`, `WM_INITMENUPOPUP`,
   `WM_MENUSELECT`, `WM_UNINITMENUPOPUP`, `WM_EXITMENULOOP`, then `WM_COMMAND`, `WM_SYSCOMMAND` or
   `WM_MENUCOMMAND`. A `WH_MSGFILTER` hook hears each input message. A press outside, a lost
   capture and `EndMenu` end it. Test: the sequences of Wine's menu tests, by message.
6. **Three ways in, all to that loop**: a press on `HTMENU` (`SC_MOUSEMENU`); F10, Alt let go and
   Alt with a letter (`SC_KEYMENU`, `WM_MENUCHAR` for a letter no item has); `TrackPopupMenu`, whose
   alignment, `TPM_RETURNCMD` and `TPM_NONOTIFY` are its own.
7. **What hangs on it**: the system menu by Alt+Space and by the caption, and the buttons of a
   maximized MDI child in its frame's bar.

## Order

1 alone first, small and useful by itself: a program's own menu calls stop failing. Then 2 and 3
together: a bar that is seen. Then 4 and 5 with the mouse, then the keys, then `TrackPopupMenu`,
then 7. Against file dialogs it is weighed in [their plan](file-dialogs.md).
Each step lands with its test at both widths, and is looked at in Notepad++ and 7-Zip.

## To watch

- **A window with a class menu gets a smaller client area** once 1 lands, as on Windows. A game
  that names one and was drawn 19 pixels taller will change; the journal says once a class that a
  menu was loaded for it.
- **Alt opens the menu**, as on Windows, of a window that has one and leaves `WM_SYSKEYDOWN` and
  `SC_KEYMENU` to `DefWindowProc`. What Alt does in a window without a menu, and in one with no
  frame, as a full-screen game's, is an entry in `decisions.md` before the keys land.
- **An unattended run has nobody to choose.** There a menu stays dismissed at once, as now, and says
  so; else a test program that opens one waits for ever.
- `user32/windows.js` and `objects.js` are large already: the layout, the painter and the loop go
  into a file of their own, handed the window manager as `dialogs.js` is.
