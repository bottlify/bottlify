# Menus a person can use

Status: a person can use menus by the mouse, and by the keys once one is open; what is left is a
plan. 2026-12-22. Nothing here was timed.

## What there is now

- **The menu objects are whole**: made, loaded, changed, asked about (`user32/objects.js`).
- **A window made without a menu has its class's**, and a dialog its template's (`classMenu` in
  `user32/windows.js`, decision A306). Notepad++ 8.7.1 and 7-Zip's file manager name theirs so.
- **The bar is laid out and drawn from one layout** (`user32/menu-bar.js`): its rows, a break, the
  right-hand items; text with its letter underlined, a bitmap, highlighted, grayed. The frame's
  height, the hit test, `GetMenuItemRect` and `GetMenuBarInfo` answer from it. An owner-drawn item
  of a bar is drawn as its text.
- **A popup is a window** of the class `#32768`, laid out and painted by `user32/menu-popup.js`:
  shortcuts, check marks, bitmaps, separators, columns, the program's own items.
- **One loop follows a menu** (`user32/menu-track.js`), for a press on the bar and for
  `TrackPopupMenu`: the mouse, the arrows, Enter, Escape and the underlined letters; the owner is
  told of each step, the message filter hooks hear the input.

## What it would take

1. **The keys that open one**: F10, Alt let go and Alt with a letter (`SC_KEYMENU`).
2. **What hangs on it**: the system menu by Alt+Space and by the caption, and the buttons of a
   maximized MDI child in its frame's bar.
3. **The rest of the look**: a menu taller than the screen scrolls on Windows, here it goes on in
   another column; a submenu opens at once, where Windows waits a moment; `HBMMENU_*` pictures;
   the area `TrackPopupMenuEx` is told to keep clear of; `MENUINFO`'s brush and height.

## To watch

- **A window with a class menu has a smaller client area**, as on Windows. A game that names one
  and was drawn 19 pixels taller has changed; the journal says once a class that a menu was loaded.
- **Alt opens the menu**, as on Windows, of a window that has one and leaves `WM_SYSKEYDOWN` and
  `SC_KEYMENU` to `DefWindowProc`. What Alt does in a window without a menu, and in one with no
  frame, as a full-screen game's, is an entry in `decisions.md` before the keys land.
- **An unattended run has nobody to choose.** There a menu is dismissed at once, and says
  so; else a test program that opens one waits for ever.

## What Wine's tests say of the next step

`node tools/run/wine-tests.mjs user32:menu user32:msg` (build 8233e7e4, 2026-12-22). `user32:menu`
stops in `test_menu_input`, which presses Alt and F10 and waits: its table `menu_tests` is the list
of what opens and closes a menu. What it and the sequences of `msg.c` (`WmAltPressRelease`,
`WmVkF10Seq`, `wm_popup_menu_1` to `_3`, `wm_single_menu_item`) ask, and is not done:

- `DefWindowProc` remembers Alt or F10 going down, forgets it at another key, and when it comes up
  sends `WM_SYSCOMMAND` with `SC_KEYMENU`; `WM_SYSCHAR` sends it with the letter. Shift and F10 is
  `WM_CONTEXTMENU`.
- A letter that no item of the bar has asks `WM_MENUCHAR` and ends the menu. A letter of a disabled
  item ends it too, a click on one does not. `MF_DISABLED` alone is not looked at yet, only
  `MF_GRAYED`.
- The item chosen has `MF_HILITE`, and `GetMenuBarInfo` says that the bar is followed, which item
  has the focus, and the window of its popup.
- The capture goes before the popups close and `WM_CAPTURECHANGED` is sent, where ours is posted. An
  empty popup hears `WM_UNINITMENUPOPUP` after `WM_EXITMENULOOP`.
- A bar whose menu was rebuilt with the same items has no layout until it is asked for: ours finds
  the old one by its inputs (`objects.js`, `sameInputs`).

`user32:msg` ends early: `GetScrollRange` of `SB_CTL` sends no `SBM_GETRANGE`, and the test reads a
record that is not there (`msg.c:5074`). Behind it are the sequences above. It also says that a
timer looked at with `PM_NOREMOVE` stays in the queue in its place (`msg.c`, "PeekMessage3").
