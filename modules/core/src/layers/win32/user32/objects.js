/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The things a window or a process owns rather than is: the properties hung on
 * a window, its menus and accelerators, its scroll bars, the clipboard, and the
 * cursors and icons a program loads.
 *
 * None of these draw. A menu is a tree of items with identifiers until
 * something paints a menu bar; an accelerator table is a map from a key
 * combination to a command until something translates a key. That much is
 * exactly what a program relies on -- it reads back what it put in, and it acts
 * on the command identifier rather than on the pixels -- so the bookkeeping is
 * useful on its own and is not a stand-in for drawing that will replace it.
 *
 * Two lifetimes are load-bearing and are the reason this is a file rather than
 * a scattering of maps:
 *
 * - **A property dies with its window.** Handles are recycled, so a property
 *   that outlived its window would surface on whatever window is handed that
 *   value next, as a value the new owner never set and cannot account for.
 *   They live on the window record, which is what a destroyed window loses.
 * - **The clipboard is bracketed.** SetClipboardData outside an open clipboard
 *   fails, and EmptyClipboard is what transfers ownership. A program that is
 *   told its write succeeded when the clipboard was never opened has no reason
 *   to open it.
 */

import { MENU_HEIGHT, WS_CHILD, WS_DISABLED, WS_MINIMIZE, WS_SYSMENU, frameOf } from './frame.js';
import { layOutBar as layOutItems, paintBar } from './menu-bar.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { HANDLE_CHANGE } from '../../../system/handle-change.js';
import { guestFields } from '../../../system/port.js';
import { ddbToBgra, iconImage } from './cursors.js';
import {
    bitsFromPicture, blankBits, maskFromPixels, maskStride, pictureFromBits, scaleBits,
} from './icon-bits.js';
import { lowDword, wholeAddress } from '../common/pointers.js';
import { ICONINFO, MENUBARINFO, MENUITEMINFO, structIn, userLayouts } from './structs.js';
import { paired } from '../common/text.js';
import { decodeOem, encodeOem } from '../kernel32/locale.js';
import { MACHINE_LOCALE } from '../kernel32/locales.js';

/** @typedef {import('../common/text.js').Text} Text */
/** @typedef {import('../common/text.js').PairedHandler} PairedHandler */

/** @param {string} text @param {number} _offset @param {Uint8Array} part */
const appendOem = (text, _offset, part)=>text + decodeOem(part);

/** The resource directories a cursor and an icon are named in. */
export const RT_GROUP_CURSOR = 12;
export const RT_GROUP_ICON = 14;

/** The resource directory a menu template is filed under. */
const RT_MENU = 4;
/** And an accelerator table. */
const RT_ACCELERATOR = 9;

/** A resource name is an integer below this and a pointer to a string above. */
const MAX_INTEGER_RESOURCE = 0x10000;
const MAX_RESOURCE_NAME = 256;

/** DrawText's flags for an item of the bar. */
const DT_CENTER = 0x0001;
const DT_VCENTER = 0x0004;
const DT_SINGLELINE = 0x0020;

/**
 * What a resource is looked up by: the id an address below 64 KiB is, or the name it points at.
 *
 * @param {number} name @param {import('../common/text.js').Text} text
 * @returns {number | string}
 */
export const resourceKey = (name, text)=>{
    const raw = wholeAddress(name);
    return raw < MAX_INTEGER_RESOURCE ? raw
        : text.read(raw, MAX_RESOURCE_NAME);
};

/**
 * A cursor or icon as LoadCursor, LoadIcon and LoadImage hand one out.
 *
 * A standard one is named by a small integer on a null instance and exists
 * everywhere, so its number is its handle. One out of a module's own image
 * exists when the module carries the resource -- and then a program is owed a
 * handle it can put in a window class or pass to SetCursor. The bits are
 * decoded when SetCursor first shows it, not here: most loaded cursors are
 * never set. A program that gets null back concludes its own image is short
 * of a resource it was built with.
 *
 * @param {{ handles: { open: (type: string, object: any) => number },
 *           findResource?: (instance: number, type: number,
 *               name: number | string) => unknown }} host
 * @param {string} kind    The handle type opened: 'cursor' or 'icon'.
 * @param {number} type    RT_GROUP_CURSOR or RT_GROUP_ICON.
 * @param {number} instance
 * @param {number} name    An integer id or a pointer to a name.
 * @param {import('../common/text.js').Text} text  What a name is read by.
 * @param {{ width: number, height: number } | null} [size]  LoadImage's, where it gives one.
 */
export function loadResourceObject(host, kind, type, instance, name, text, size = null){
    const module = wholeAddress(instance);
    const raw = wholeAddress(name);
    if (module === 0)
    {
        return raw < MAX_INTEGER_RESOURCE ? raw : 0;
    }
    const key = resourceKey(raw, text);
    if (!host.findResource?.(module, type, key))
    {
        return 0;
    }
    return host.handles.open(kind, { instance: module, name: key, ...size });
}

/** How a menu item is addressed: by its command id, or by where it sits. */
const MF_BYCOMMAND = 0x0000;
const MF_BYPOSITION = 0x0400;
const MF_GRAYED = 0x0001;
const MF_DISABLED = 0x0002;
const MF_CHECKED = 0x0008;
/** MENUBARINFO's fBarFocused and fFocused. */
const [BAR_FOCUSED, FOCUSED] = [1, 2];
const MF_HILITE = 0x0080;
const MFT_SEPARATOR = 0x0800;
const MF_BITMAP = 0x0004;
const MF_POPUP = 0x0010;
const MF_END = 0x0080;
const MF_OWNERDRAW = 0x0100;
const MF_SEPARATOR = 0x0800;
const MF_MENUBARBREAK = 0x0020;
const MF_MENUBREAK = 0x0040;
/** MF_HELP, which MENUITEMINFO calls MFT_RIGHTJUSTIFY. */
const MF_HELP = 0x4000;
/** The check mark of the default menu font, in pixels each way. */
const CHECK_MARK_SIZE = 13;
/** What a call handed a handle that names no menu leaves for GetLastError. */
const ERROR_INVALID_MENU_HANDLE = 1401;
/** MENUINFO's fMask bits. */
const MIM_MAXHEIGHT = 0x1;
const MIM_BACKGROUND = 0x2;
const MIM_HELPID = 0x4;
const MIM_MENUDATA = 0x8;
const MIM_STYLE = 0x10;
const MIM_APPLYTOSUBMENUS = 0x80000000;
/** MENUINFO as each width lays it out: cbSize, fMask, dwStyle, cyMax, then the brush, help id and data. */
const MENUINFO_LAYOUTS = Object.freeze([
    { SIZE: 28, STYLE: 8, MAX_HEIGHT: 12, BACKGROUND: 16, HELP_ID: 20, DATA: 24 },
    { SIZE: 40, STYLE: 8, MAX_HEIGHT: 12, BACKGROUND: 16, HELP_ID: 24, DATA: 32 },
]);
/** And one handed a handle that names no window, or a bad argument. */
const ERROR_INVALID_WINDOW_HANDLE = 1400;
const ERROR_INVALID_PARAMETER = 87;

/** The item SetMenuDefaultItem marks, and the bullet CheckMenuRadioItem gives one. */
const MFS_DEFAULT = 0x1000;
const MFT_RADIOCHECK = 0x0200;
/** GetMenuDefaultItem: a disabled default counts; a default popup is looked into. */
const GMDI_USEDISABLED = 0x0001;
const GMDI_GOINTOPOPUPS = 0x0002;

/** What the clipboard viewer chain is told: the contents changed, a viewer left. */
const WM_DRAWCLIPBOARD = 0x0308;
const WM_CHANGECBCHAIN = 0x030d;

/**
 * The system menu every window has by default: the commands the frame's own
 * box offers, by the identifiers a program addresses them with.
 */
const SYSTEM_MENU_ITEMS = Object.freeze([
    { id: 0xf120, text: '&Restore' },
    { id: 0xf010, text: '&Move' },
    { id: 0xf000, text: '&Size' },
    { id: 0xf020, text: 'Mi&nimize' },
    { id: 0xf030, text: 'Ma&ximize' },
    { id: 0, type: MFT_SEPARATOR, text: '' },
    { id: 0xf060, text: '&Close\tAlt+F4' },
]);


/** Which members of a MENUITEMINFO the caller filled in, or wants back. */
const MIIM_STATE = 0x0001;
const MIIM_ID = 0x0002;
const MIIM_SUBMENU = 0x0004;
const MIIM_CHECKMARKS = 0x0008;
const MIIM_TYPE = 0x0010;
const MIIM_DATA = 0x0020;
const MIIM_STRING = 0x0040;
const MIIM_BITMAP = 0x0080;
const MIIM_FTYPE = 0x0100;
/** HBMMENU_CALLBACK is -1, the system's own bitmaps 1 to 11; a handle is above them. */
const HBMMENU_LAST = 11;

/** A scroll bar control's messages. */
const SBM_SETPOS = 0x00e0;
const SBM_GETPOS = 0x00e1;
const SBM_GETRANGE = 0x00e3;
const SBM_SETSCROLLINFO = 0x00e9;
const SBM_GETSCROLLINFO = 0x00ea;
/** SCROLLINFO. */
const SCROLLINFO = Object.freeze({
    cbSize: 0,
    fMask: 4,
    nMin: 8,
    nMax: 12,
    nPage: 16,
    nPos: 20,
    nTrackPos: 24,
    SIZE: 28,
});

/** Which members of a SCROLLINFO are meant. */
const SIF_RANGE = 0x0001;
const SIF_PAGE = 0x0002;
const SIF_POS = 0x0004;
const SIF_TRACKPOS = 0x0010;

/** Which bar: the two a window has, or a scroll-bar control. */
const SB_HORZ = 0;
const SB_VERT = 1;
const SB_CTL = 2;
const SB_BOTH = 3;

/** EnableScrollBar's wArrows: both arrows usable is the state a bar starts in. */
const ESB_ENABLE_BOTH = 0;

/**
 * ACCEL is six bytes, not eight: a BYTE, a pad byte, then two WORDs. An array
 * of them walked at four-byte stride reads every second entry as rubbish.
 */
const ACCEL_SIZE = 6;
/** An entry of an RT_ACCELERATOR resource, and the flag its last one carries. */
const ACCEL_RESOURCE_SIZE = 8;
const ACCEL_LAST = 0x80;
/** The flags a table keeps of an entry's byte. */
const ACCEL_FLAGS = 0x7f;
const FVIRTKEY = 0x01;
const FSHIFT = 0x04;
const FCONTROL = 0x08;
const FALT = 0x10;

/** The key messages an accelerator may be translated out of. */
const WM_KEYDOWN = 0x0100;
const WM_CHAR = 0x0102;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSCHAR = 0x0106;
const WM_COMMAND = 0x0111;
const WM_SYSCOMMAND = 0x0112;
const WM_INITMENU = 0x0116;
const WM_INITMENUPOPUP = 0x0117;
/** The high word of a command that says an accelerator made it, not a menu. */
const FROM_ACCELERATOR = 1 << 16;

/** Virtual keys the modifier flags refer to. */
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;

/** A string longer than this is a pointer that is not one. */
const MAX_TEXT = 1 << 16;

/**
 * The clipboard formats that are text, and the ceiling on how much of one is
 * read out. A program copies a whole error console in one go, which is well
 * past MAX_TEXT and still worth having.
 */
const CF_TEXT = 1;
const CF_OEMTEXT = 7;
const CF_UNICODETEXT = 13;
const CF_LOCALE = 16;
/** The text formats, each made of any other, in the order the system adds them. */
const TEXT_FORMATS = Object.freeze([CF_TEXT, CF_OEMTEXT, CF_UNICODETEXT]);
/** And by what each keeps of a text: the one that loses nothing first. */
const TEXT_SOURCES = Object.freeze([CF_UNICODETEXT, CF_TEXT, CF_OEMTEXT]);
const WM_RENDERFORMAT = 0x0305;
const ERROR_ACCESS_DENIED = 5;
const ERROR_CLIPBOARD_NOT_OPEN = 1418;
const MAX_CLIPBOARD_TEXT = 1 << 20;

/**
 * Closes a handle a program handed to a destroy entry point.
 *
 * A shared standard object -- a cursor or icon named by a small integer on a
 * null instance -- is never opened in the table, and an invalid handle is not
 * either; Windows fails the destroy of both rather than performing it. The
 * table's close throws on a handle it does not know, so that a guest whose
 * bookkeeping has gone wrong is diagnosed rather than silently ignored, which
 * makes the throw the failure answer here rather than something to let escape
 * into the guest and stop it.
 *
 * @param {{ handles: { close: (handle: number) => unknown } }} host
 * @param {number} handle
 * @returns {boolean} whether there was an object to destroy
 */
function destroyObjectHandle(host, handle){
    try
    {
        host.handles.close(handle);
        return true;
    }
    catch (e){
        void e;
        return false;
    }
}

/**
 * A parsed menu template: items end to end, a popup's own items nested in it.
 *
 * @typedef {Object} ParsedMenuItem
 * @property {number | null} id  null for an old-style popup, whose id is its submenu's handle
 * @property {number} type
 * @property {number} state
 * @property {ParsedMenuItem[] | null} popup  The items a popup holds, else null.
 * @property {string} text
 * @property {number} [help]  An extended popup's help id, its submenu's.
 */

/**
 * One entry of an accelerator table: the key -- a virtual key under FVIRTKEY,
 * else a character -- and the command it sends.
 *
 * @typedef {Object} AcceleratorEntry
 * @property {number} flags
 * @property {number} key
 * @property {number} command
 */

/**
 * How deep a menu may nest: a resource deeper is read as damaged, and a
 * submenu that would make a live menu deeper is refused (decisions.md A250).
 */
const MAX_MENU_DEPTH = 16;

/** @typedef {import('../../../system/port.js').GuestFields} MenuFields */

/**
 * The text a menu item carries: UTF-16 up to its terminator, read out of the
 * template's own bytes. Null when the bytes end first, which is a template
 * that was cut rather than a menu with an empty string in it.
 *
 * @param {MenuFields} bytes @param {number} at
 * @returns {{ text: string, end: number } | null}
 */
const wideText = (bytes, at)=>{
    let text = '';
    for (let index = at; ; index += 2)
    {
        if (index + 1 >= bytes.byteLength)
        {
            return null;
        }
        const unit = bytes.getUint16(index, true);
        if (unit === 0)
        {
            return { text, end: index + 2 };
        }
        text += String.fromCharCode(unit);
    }
};

/**
 * One menu level of an RT_MENU template, and where the level after it starts.
 *
 * The layout is the resource compiler's own: a WORD of option flags, a WORD id
 * that a popup does not carry, then the item's text. Items sit end to end with
 * no padding between them; a popup's items follow its own text at once, and
 * MF_END closes the level they are in -- which for the last popup on a level
 * closes both, its own flags carrying MF_POPUP and MF_END together. The top
 * level ends at the resource's end whether or not the last item said MF_END,
 * because a bar menu is not required to.
 *
 * @param {MenuFields} bytes @param {number} start @param {number} depth
 * @param {boolean} topLevel
 * @returns {{ items: ParsedMenuItem[], end: number } | null}
 *     Null when the bytes run out mid-item, or the nesting goes too deep.
 */
const parseMenuLevel = (bytes, start, depth, topLevel)=>{
    if (depth > MAX_MENU_DEPTH)
    {
        return null;
    }
    /** @type {ParsedMenuItem[]} */
    const items = [];
    let at = start;
    for (;;)
    {
        if (at + 2 > bytes.byteLength)
        {
            // Out of bytes. The top level may simply have ended; a popup that
            // ends without MF_END was cut, and guessing where it stopped would
            // invent items.
            return topLevel ? { items, end: at } : null;
        }
        const option = bytes.getUint16(at, true);
        at += 2;
        const popup = (option & MF_POPUP) !== 0;
        let id = 0;
        if (!popup)
        {
            if (at + 2 > bytes.byteLength)
            {
                return null;
            }
            id = bytes.getUint16(at, true);
            at += 2;
        }
        const named = wideText(bytes, at);
        if (named === null)
        {
            return null;
        }
        at = named.end;
        // A separator is an item with no id and no text; the compiler spells
        // it with the separator flag or with nothing at all, and either reads
        // the same.
        const separator = (option & MF_SEPARATOR) !== 0
            || (!popup && id === 0 && named.text === '');
        /** @type {ParsedMenuItem} */
        const item = {
            // An old-style popup has no id of its own: its submenu's handle is.
            id: popup ? null : id,
            type: (separator ? MFT_SEPARATOR : 0) | (option & MF_OWNERDRAW),
            state: (option & (MF_GRAYED | MF_DISABLED | MF_CHECKED))
                | (separator ? MF_GRAYED | MF_DISABLED : 0),
            popup: null,
            text: separator || (option & (MF_BITMAP | MF_OWNERDRAW)) !== 0 ? '' : named.text,
        };
        if (popup)
        {
            const inner = parseMenuLevel(bytes, at, depth + 1, false);
            if (inner === null)
            {
                return null;
            }
            item.popup = inner.items;
            at = inner.end;
        }
        items.push(item);
        if ((option & MF_END) !== 0)
        {
            return { items, end: at };
        }
    }
};

/**
 * One menu level of an extended (MENUEX) template, and where the level after
 * it starts.
 *
 * Each item is a DWORD type, state and id and a WORD of flags, its text
 * after them, padded to a DWORD; a popup (flag 0x01) carries its help id
 * next and then its own items, and flag 0x80 marks the last item of a
 * level. Offsets are counted from the template's start, which is where the
 * DWORD alignment is reckoned from.
 *
 * @param {MenuFields} bytes @param {number} start @param {number} depth
 * @returns {{ items: ParsedMenuItem[], end: number } | null}
 */
const parseMenuExLevel = (bytes, start, depth)=>{
    const POPUP = 0x01;
    const LAST = 0x80;
    if (depth > MAX_MENU_DEPTH)
    {
        return null;
    }
    /** @type {ParsedMenuItem[]} */
    const items = [];
    let at = start;
    for (;;)
    {
        if (at + 14 > bytes.byteLength)
        {
            return null;
        }
        const type = bytes.getUint32(at, true);
        const state = bytes.getUint32(at + 4, true);
        const id = bytes.getUint32(at + 8, true);
        const flags = bytes.getUint16(at + 12, true);
        const named = wideText(bytes, at + 14);
        if (named === null)
        {
            return null;
        }
        at = (named.end + 3) & ~3;
        /** @type {ParsedMenuItem} */
        const item = {
            id, type, state, popup: null,
            text: (type & (MF_BITMAP | MF_OWNERDRAW | MFT_SEPARATOR)) !== 0 ? '' : named.text,
        };
        if ((flags & POPUP) !== 0)
        {
            if (at + 4 > bytes.byteLength)
            {
                return null;
            }
            item.help = bytes.getUint32(at, true);
            const inner = parseMenuExLevel(bytes, at + 4, depth + 1);
            if (inner === null)
            {
                return null;
            }
            item.popup = inner.items;
            at = inner.end;
        }
        items.push(item);
        if ((flags & LAST) !== 0)
        {
            return { items, end: at };
        }
    }
};

/**
 * A whole menu template, as a resource carries it or LoadMenuIndirect is
 * handed it: a version word, then the items.
 *
 * Version 0 is the original template, whose second word counts the bytes
 * between the header and the first item. Version 1 is the extended one,
 * whose second word counts from itself to the first item and whose help id
 * the menu takes. A resource's top level ends where the resource does
 * (`bounded`); a template in memory has only its last item's flag to say
 * where it ends, and a template cut short of it is not a menu.
 *
 * @param {MenuFields} bytes @param {boolean} [bounded]
 * @returns {{ items: ParsedMenuItem[], help: number } | null}
 */
const parseMenuTemplate = (bytes, bounded = true)=>{
    if (bytes.byteLength < 4)
    {
        return null;
    }
    const version = bytes.getUint16(0, true);
    const offset = bytes.getUint16(2, true);
    if (version === 1)
    {
        const help = bytes.byteLength < 8 ? 0
            : bytes.getUint32(4, true);
        const parsed = parseMenuExLevel(bytes, 4 + offset, 0);
        return parsed ? { items: parsed.items, help } : null;
    }
    if (version !== 0)
    {
        return null;
    }
    const parsed = parseMenuLevel(bytes, 4 + offset, 0, bounded);
    return parsed ? { items: parsed.items, help: 0 } : null;
};


/**
 * The clipboard as a control reaches it -- an edit's WM_COPY and WM_PASTE --
 * rather than through the exports a program calls.
 *
 * @typedef {Object} ClipboardService
 * @property {() => string | null} text
 *           The text a paste takes: the program's own, else the host's, and
 *           nothing while a program holds the clipboard open.
 * @property {(text: string) => boolean} copy
 *           Makes text the clipboard's CF_TEXT, as a control that opens,
 *           empties, sets and closes it does; false while a program holds it
 *           open.
 */

/**
 * An icon's or cursor's bits: those it was made with, else those its picture
 * draws, else black of its size.
 *
 * @param {any} object
 * @param {import('./cursors.js').CursorPicture | null} [picture]  Its handle's, decoded.
 * @returns {import('./icon-bits.js').IconBits}
 */
const iconBits = (object, picture = object.picture)=>object.bits
    ?? (picture?.bgra ? bitsFromPicture(picture)
        : blankBits(object.width ?? 32, object.height ?? 32));

/** IDI_APPLICATION and IDC_ARROW, the first of winuser.h's; IDC_PERSON, the last. */
const [FIRST_STANDARD, LAST_STANDARD] = [32512, 32672];

/**
 * What a copy of a standard icon or cursor begins as: it is its own number, in no table.
 *
 * @param {number} raw
 */
const standardImage = raw=>(raw >= FIRST_STANDARD && raw <= LAST_STANDARD
    ? { standard: raw, width: 32, height: 32, hotSpot: { x: 16, y: 16 } } : null);

class IconPlanes extends ByteRange {
    references = 0;
}

/**
 * CopyIcon and same-size CopyImage share the immutable planes. A handle
 * duplicated across processes can outlive the process that made them.
 * @param {{ bits: { storage?: IconPlanes } }} image @param {number} delta
 */
function changeIconHandle(image, delta){
    const storage = image.bits.storage;
    if (!storage)
    {
        return;
    }
    if (storage.references === 0)
    {
        storage.detach();
    }
    storage.references += delta;
    if (storage.references === 0)
    {
        storage.dispose();
    }
}

/** CopyImage's image types it copies, and the flag that lets the original go. */
const IMAGE_BITMAP = 0;
const IMAGE_ICON = 1;
const IMAGE_CURSOR = 2;
const LR_COPYDELETEORG = 0x8;
/** What GetIconInfo answers for a handle that is no icon or cursor. */
const ERROR_INVALID_CURSOR_HANDLE = 1402;

/**
 * @param {Object} options
 * @param {any} options.host
 * @param {(hwnd: number) => any | null} options.live
 * @param {(service: ClipboardService) => void} [options.clipboardService]
 *        Handed the clipboard for the controls' own use.
 * @param {(record: any, previous: number) => number | Promise<number>} [options.menuChanged]
 *        Told a window's menu changed, which moves its client area when a bar
 *        comes or goes; answers what SetMenu answers once the window is told.
 * @param {(hwnd: number, message: number, wParam: number, lParam: number,
 *     thread?: unknown) => number | Promise<number>} [options.send]
 *        SendMessage, for an accelerator's command and what the clipboard viewer chain is
 *        told. Absent, the chain is kept and told nothing.
 * @param {() => number} [options.capture]  The window the mouse is captured to, 0 for none.
 * @param {(record: any) => { x: number, y: number, width: number,
 *     height: number }} [options.menuBar]
 *        Where a window's menu bar lies: its client area's top-left on the
 *        screen, which the bar sits just above, the bar's width and height.
 *        Absent, a menu bar has no place and its items no rectangles.
 * @param {(menus: { load: (instance: number, key: number | string) => number,
 *     barHeight: (record: any) => number, drawBar: (record: any, hdc: number,
 *         at: { left: number, top: number }, toolkit: any) => void,
 *     menuOf: (handle: number) => any, submenuOf: (item: any) => any,
 *     layOut: (record: any, menu: any) => import('./menu-bar.js').BarLayout,
 *     laidOut: (menu: any, layout: any) => void })
 *         => void} [options.menus]
 *        Handed what the window manager asks of menus: one loaded out of a module, for a
 *        window made with its class's, and a window's bar measured and drawn.
 * @param {(handle: number, flags: number, x: number, y: number, hwnd: number)
 *     => number | Promise<number>} [options.trackPopup]  TrackPopupMenu.
 * @param {() => void} [options.endMenu]
 * @param {(menu: any) => import('./menu-track.js').Level | null} [options.openPopup]
 *        Where a popup menu is on the screen, while it is.
 * @param {(record: any, change?: () => void) => number | Promise<number>} [options.barChanged]
 *        Draws a window's bar anew after `change`, the window told where it takes other room.
 * @param {(handle: number) => import('./cursors.js').CursorPicture | null} [options.pictureOf]
 *        What an icon or cursor handle draws, one out of a module's resources decoded.
 */
export function createObjectFunctions(options){
    const { host, live, clipboardService, menuChanged, barChanged, trackPopup, openPopup, send,
        capture, menuBar, pictureOf }
        = options;
    const { guest } = host;
    const [ITEM, BAR] = [structIn(guest, MENUITEMINFO), structIn(guest, MENUBARINFO)];
    /**
     * GetIconInfo needs the original mask and unmasked colour. The displayed
     * picture can outlive all handles when SetSystemCursor consumes one.
     * @param {'icon' | 'cursor'} kind @param {{ x: number, y: number }} hotSpot
     * @param {number} width @param {number} height @param {number} depth
     * @param {number} and @param {number} xor
     */
    const fromPlanes = (kind, hotSpot, width, height, depth, and, xor)=>{
        const size = maskStride(width) * height;
        const storage = new IconPlanes(guest.run);
        let handle = 0;
        try
        {
            storage.reserve(size + (depth === 1 ? size : width * height * 4));
            const bytes = storage.bytes.fill(0);
            const mask = depth === 1 ? bytes : bytes.subarray(0, size);
            const colour = depth === 1 ? null : bytes.subarray(size);
            if (wholeAddress(and))
            {
                guest.snapshot(wholeAddress(and), size, mask);
            }
            const pixels = depth === 1 ? mask.subarray(size) : null;
            const source = wholeAddress(xor);
            if (pixels && source)
            {
                guest.snapshot(source, size, pixels);
            }
            const length = ((width * depth + 15) >>> 4) * 2 * height;
            const image = pixels ?? (source ? guestFields(guest, source, length) : null);
            const bgra = ddbToBgra(width, height, depth, mask, image, colour);
            const bits = { width, height, mask, colour, storage };
            handle = host.handles.open(kind, { hotSpot, width, height, bits,
                picture: { width, height, hotSpot, bgra }, [HANDLE_CHANGE]: changeIconHandle });
            return handle;
        }
        catch (e){
            if (roomDenied(e))
            {
                return 0;
            }
            throw e;
        }
        finally
        {
            if (!handle && storage.references === 0)
            {
                storage.dispose();
            }
        }
    };

    /** @type {Map<number, any>} */
    const menus = new Map();
    /** @type {Map<number, any>} */
    const accelerators = new Map();
    /** The tables loaded out of a module, by module and name, to their handles. */
    /** @type {Map<string, number>} */
    const loadedAccelerators = new Map();

    const succeeded = ()=>1;

    /**
     * The clipboard, and who has it open. Zero is a valid owner -- a program may
     * open the clipboard without naming a window -- so whether it is open is a
     * flag of its own rather than a non-zero owner. Each format has its handle; 0,
     * one its owner makes when it is asked for (delayed rendering); or null, one the
     * system makes of another format.
     */
    const clipboard = { open: false, owner: 0, /** @type {any} */ thread: null, changed: false,
        rendering: false, emptiedAt: 0, /** @type {Map<number, number | null>} */
        formats: new Map() };

    /** Whether the calling thread has the clipboard open; ERROR_CLIPBOARD_NOT_OPEN where not. */
    const holdsClipboard = ()=>{
        const held = clipboard.open && clipboard.thread === host.callerThread?.();
        if (!held)
        {
            host.setLastError?.(ERROR_CLIPBOARD_NOT_OPEN);
        }
        return held;
    };

    /**
     * Who the clipboard belongs to, which is the window that had it open
     * when it was emptied, and how often its contents changed, which
     * GetClipboardSequenceNumber counts with the host's pastes.
     */
    const ownership = { window: 0, changes: 0 };

    /**
     * The first window of the clipboard viewer chain, the one told when the
     * contents change; each viewer passes the news on to the one SetClipboardViewer
     * answered it with. Zero for none, and a viewer destroyed without leaving
     * the chain is none.
     */
    let viewer = 0;
    const viewerNow = ()=>(viewer !== 0 && live(viewer) ? viewer : 0);

    /**
     * The chain told the contents changed, as CloseClipboard tells it.
     *
     * @returns {number | Promise<number>}
     */
    const drawClipboard = ()=>{
        const first = viewerNow();
        return first !== 0 && send
            ? send(first, WM_DRAWCLIPBOARD, ownerNow(), 0, host.callerThread?.())
            : 0;
    };

    /** The clipboard's owner, unless the host's paste has replaced what it put there. */
    const ownerNow = ()=>(hostText() === null && ownership.window !== 0
        && live(ownership.window) ? ownership.window : 0);

    /**
     * The guest copies of the host's pasted text, one per format asked for,
     * kept until the host pastes again: the handle a program is given has
     * to stay readable for as long as it keeps it, and a program that pastes
     * twice reads the same bytes twice.
     */
    const pasted = { version: 0, /** @type {Map<number, number>} */ handles: new Map() };

    /**
     * What the host last pasted, unless the program has emptied the
     * clipboard since: EmptyClipboard makes the program the owner, and what
     * it then puts there is the clipboard until the host pastes again.
     *
     * @returns {{ text: string, version: number } | null}
     */
    const hostText = ()=>{
        const board = host.pasteboard;
        return board && typeof board.text === 'string' && board.version > clipboard.emptiedAt
            ? board
            : null;
    };

    /**
     * The pasted text laid down in guest memory in one format: UTF-16 for
     * CF_UNICODETEXT, the ANSI page for CF_TEXT, the OEM page for CF_OEMTEXT,
     * a terminator after it each way.
     *
     * @param {number} format @param {string} text @returns {number}
     */
    const layDown = (format, text)=>{
        const clipped = text.slice(0, MAX_CLIPBOARD_TEXT);
        const bytes = format === CF_UNICODETEXT ? guest.W.encode(clipped, true)
            : format === CF_TEXT ? guest.A.encode(clipped, true) : encodeOem(`${clipped}\0`);
        const address = host.allocate(bytes.length);
        guest.setBytes(address, bytes);
        return address;
    };

    /**
     * The handle for a pasted text in one format, made on first request and
     * remade after the next paste, the old copies given back.
     *
     * @param {number} format @returns {number}
     */
    const pastedHandle = format=>{
        const board = hostText();
        if (!board || !TEXT_FORMATS.includes(format) || !host.allocate)
        {
            return 0;
        }
        if (pasted.version !== board.version)
        {
            for (const handle of pasted.handles.values())
            {
                host.release?.(handle);
            }
            pasted.handles.clear();
            pasted.version = board.version;
        }
        let handle = pasted.handles.get(format);
        if (handle === undefined)
        {
            handle = layDown(format, board.text);
            pasted.handles.set(format, handle);
        }
        return handle;
    };

    /** Every format the clipboard holds, the program's own first. */
    const clipboardFormats = ()=>[
        ...clipboard.formats.keys(),
        ...(hostText() ? TEXT_FORMATS.filter(format=>!clipboard.formats.has(format)) : []),
    ];

    /** A format's text, read where GlobalLock puts its handle. @param {number} format @param {number} handle */
    const textAs = (format, handle)=>{
        const at = host.lockGlobal?.(handle) ?? handle;
        return format === CF_OEMTEXT
            ? guest.foldBytes(at, guest.stringByteLength(at, false, MAX_CLIPBOARD_TEXT), appendOem,
                '')
            : guest.text(at, format === CF_UNICODETEXT, MAX_CLIPBOARD_TEXT);
    };

    /**
     * The text the clipboard holds, if it holds any: of a format with its data there, not one
     * its owner is still to make.
     *
     * @returns {string | null}
     */
    const clipboardText = ()=>{
        for (const format of TEXT_SOURCES)
        {
            const handle = clipboard.formats.get(format);
            if (handle)
            {
                return textAs(format, handle);
            }
        }
        return null;
    };

    /**
     * What the system can make of the formats put there, added after them as the clipboard is
     * closed: a text in the other two forms, and the locale its bytes are of.
     * ponytail: bitmaps and metafiles are not made of one another.
     */
    const addSynthesized = ()=>{
        const { formats } = clipboard;
        // cold: a copy made
        if (TEXT_FORMATS.some(format=>formats.has(format)))
        {
            for (const format of [CF_LOCALE, ...TEXT_FORMATS])
            {
                if (!formats.has(format))
                {
                    formats.set(format, null);
                }
            }
        }
    };

    /**
     * A format's data: as it was put there, made by its owner (WM_RENDERFORMAT) or by the
     * system of another format. 0 for none.
     *
     * @param {number} format @returns {number | Promise<number>}
     */
    const dataOf = format=>{
        const { formats } = clipboard;
        const held = formats.get(format);
        if (held === undefined)
        {
            return pastedHandle(format);
        }
        if (held === null)
        {
            return madeOfAnother(format);
        }
        return held !== 0 || !send || !live(ownership.window) || clipboard.rendering ? held
            : askOwner(format, send);
    };

    /** A format the system makes, once what it is made of is there. @param {number} format */
    const madeOfAnother = format=>{
        let data = /** @type {number | Promise<number>} */ (0);
        for (const source of format === CF_LOCALE ? [] : TEXT_SOURCES)
        {
            if ((clipboard.formats.get(source) ?? null) !== null)
            {
                data = dataOf(source);
                break;
            }
        }
        return typeof data === 'number' ? synthesized(format) : synthesizedAfter(data, format);
    };
    /** @param {Promise<unknown>} data @param {number} format */
    const synthesizedAfter = (data, format)=>
        // cold: a paste in another form
        data.then(()=>synthesized(format));

    /**
     * A format its owner left to be made when it is wanted.
     *
     * @param {number} format @param {NonNullable<typeof send>} told
     */
    const askOwner = (format, told)=>{
        clipboard.rendering = true;
        const made = ()=>{
            clipboard.rendering = false;
            return clipboard.formats.get(format) ?? 0;
        };
        const answer = /** @type {any} */ (told(ownership.window, WM_RENDERFORMAT, format, 0,
            host.callerThread?.()));
        return typeof answer?.then === 'function' ? answer.then(made) : made();
    };

    /** @param {number} format */
    const synthesized = format=>{
        const text = format === CF_LOCALE ? '' : clipboardText();
        if (text === null || !host.allocate)
        {
            return 0;
        }
        const handle = format === CF_LOCALE ? host.allocate(4) : layDown(format, text);
        if (format === CF_LOCALE)
        {
            guest.set32(handle, MACHINE_LOCALE.lcid);
        }
        clipboard.formats.set(format, handle);
        controlCopies.add(handle);
        return handle;
    };

    /**
     * What a control put on the clipboard, and what the system made of another format, is
     * memory of ours, given back when it is next emptied, as Windows frees what it held.
     *
     * @type {Set<number>}
     */
    const controlCopies = new Set();
    const releaseControlCopies = ()=>{
        for (const handle of controlCopies)
        {
            host.release?.(handle);
        }
        controlCopies.clear();
    };

    /** @returns {number | Promise<number>} */
    const closeClipboard = ()=>{
        clipboard.open = false;
        clipboard.thread = null;
        if (clipboard.changed)
        {
            clipboard.changed = false;
            addSynthesized();
            const text = clipboardText();
            if (text !== null)
            {
                host.clipboard?.(text);
            }
            const told = /** @type {any} */ (drawClipboard());
            return typeof told?.then === 'function' ? told.then(succeeded) : 1;
        }
        return 1;
    };
    // A thread that ends with the clipboard open closes it.
    host.onThreadEnd?.((/** @type {any} */ thread)=>{
        if (clipboard.open && clipboard.thread === thread)
        {
            void closeClipboard();
        }
    });

    clipboardService?.({
        text: ()=>(clipboard.open ? null : clipboardText() ?? hostText()?.text ?? null),
        copy: text=>{
            if (clipboard.open)
            {
                return false;
            }
            releaseControlCopies();
            clipboard.formats.clear();
            clipboard.emptiedAt = host.pasteboard?.version ?? 0;
            ownership.window = 0;
            ownership.changes++;
            if (host.allocate)
            {
                const handle = layDown(CF_TEXT, text);
                clipboard.formats.set(CF_TEXT, handle);
                controlCopies.add(handle);
                addSynthesized();
            }
            host.clipboard?.(text);
            // Told as a program's CloseClipboard would tell it; what the
            // viewer answers changes nothing about the copy.
            void drawClipboard();
            return true;
        },
    });

    /** @type {PairedHandler} */
    const menuString = ([handle, id, buffer, room, flags], form)=>{
        const menu = menuOf(handle);
        const found = menu ? findItem(menu, id, flags) : null;
        const text = found ? String(found.menu.items[found.at].text ?? '') : '';
        if ((buffer >>> 0) === 0)
        {
            return form.length(text);
        }
        if ((room | 0) <= 0)
        {
            return 0;
        }
        return form.write(wholeAddress(buffer), text, room | 0);
    };

    /**
     * SetMenuInfo and GetMenuInfo, the structure's layout told by its cbSize:
     * the pointer-wide brush and menu data at their places for each width.
     *
     * @param {string} sig
     * @param {boolean} set
     */
    const menuInfo = (sig, set)=>({
        sig,
        /** @param {number[]} args */
        handler: (/** @type {number[]} */ [handle, info])=>{
            const menu = menuOf(handle);
            if (!menu)
            {
                host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                return 0;
            }
            const size = (info >>> 0) === 0 ? 0 : guest.u32(wholeAddress(info));
            const layout = MENUINFO_LAYOUTS.find(each=>each.SIZE === size);
            if (!layout)
            {
                host.setLastError?.(ERROR_INVALID_PARAMETER);
                return 0;
            }
            const mask = guest.u32(wholeAddress(info) + 4);
            const fields = /** @type {const} */ ([[MIM_STYLE, 'style', layout.STYLE],
                [MIM_MAXHEIGHT, 'maxHeight', layout.MAX_HEIGHT],
                [MIM_BACKGROUND, 'background', layout.BACKGROUND],
                [MIM_HELPID, 'helpId', layout.HELP_ID], [MIM_MENUDATA, 'data', layout.DATA]]);
            if (set)
            {
                /** @param {any} each */
                const apply = each=>{
                    for (const [bit, name, at] of fields)
                    {
                        if ((mask & bit) !== 0)
                        {
                            each.info = { ...each.info,
                                [name]: guest.u32(wholeAddress(info) + at) };
                        }
                    }
                };
                apply(menu);
                if ((mask & MIM_APPLYTOSUBMENUS) !== 0)
                {
                    for (const item of menu.items)
                    {
                        const sub = item.submenu ? menuOf(item.submenu) : null;
                        if (sub)
                        {
                            apply(sub);
                        }
                    }
                }
                return 1;
            }
            for (const [bit, name, at] of fields)
            {
                if ((mask & bit) !== 0)
                {
                    guest.set32s(wholeAddress(info) + at, [menu.info?.[name] ?? 0]);
                }
            }
            return 1;
        },
    });

    /**
     * A property is named by a string or by an atom, and the two are told apart
     * the way GetProcAddress tells them apart: a value whose high word is zero
     * is a number rather than a pointer, because no string may live in the first
     * 64 KiB of the address space. A name is an atom underneath, so the case it
     * is spelled in, and the encoding, make no difference.
     *
     * @param {number} value @param {Text} text
     * @returns {string | number}
     */
    const propertyKey = (value, text)=>((value >>> 0) <= 0xffff
        ? value >>> 0
        : text.counted(wholeAddress(value), -1).toUpperCase());

    /** @param {any} record @returns {Map<string | number, number>} */
    const propertiesOf = record=>{
        record.properties ??= new Map();
        return record.properties;
    };

    /** @param {number} handle @returns {any | null} */
    const menuOf = handle=>menus.get(handle >>> 0) ?? null;

    /** The menu an item opens. One destroyed while the item holds it still opens from there. */
    const submenuOf = (/** @type {any} */ item)=>item.held ?? menuOf(item.submenu);

    /**
     * GetMenuDefaultItem, following a default popup down at most as deep
     * as a menu may nest.
     *
     * @param {number} handle @param {boolean} byPosition @param {number} flags
     * @param {number} depth
     * @returns {number}
     */
    const defaultItem = (handle, byPosition, flags, depth)=>{
        const NONE = -1 >>> 0;
        const menu = menuOf(handle);
        const at = menu ? menu.items.findIndex(
            (/** @type {any} */ item)=>(item.state & MFS_DEFAULT) !== 0) : -1;
        if (!menu || at === -1)
        {
            return NONE;
        }
        const item = menu.items[at];
        if ((flags & GMDI_USEDISABLED) === 0 && (item.state & (MF_GRAYED | MF_DISABLED)) !== 0)
        {
            return NONE;
        }
        if ((flags & GMDI_GOINTOPOPUPS) !== 0 && menuOf(item.submenu) && depth < MAX_MENU_DEPTH)
        {
            const inner = defaultItem(item.submenu, byPosition, flags, depth + 1);
            if (inner !== NONE)
            {
                return inner;
            }
        }
        return byPosition ? at : item.id >>> 0;
    };

    /**
     * The item a call means. MF_BYPOSITION indexes the list; the default,
     * MF_BYCOMMAND, searches it -- and searches submenus too, which is why a
     * program can delete a nested item without naming the menu it is in.
     *
     * @param {any} menu @param {number} id @param {number} flags
     * @returns {{ menu: any, at: number } | null}
     */
    const findItem = (menu, id, flags)=>{
        if ((flags & MF_BYPOSITION) !== 0)
        {
            const at = id | 0;
            return at >= 0 && at < menu.items.length ? { menu, at } : null;
        }
        // A popup item's own id is its submenu's handle, and its submenu is
        // searched before it.
        for (let at = 0; at < menu.items.length; at++)
        {
            const child = menuOf(menu.items[at].submenu);
            const nested = child ? findItem(child, id, flags) : null;
            if (nested)
            {
                return nested;
            }
            if (menu.items[at].id === (id >>> 0))
            {
                return { menu, at };
            }
        }
        return null;
    };

    /**
     * The item a MENUITEMINFOA or MENUITEMINFOW describes; the two differ only
     * in what dwTypeData points at. Null for a structure of no size this
     * knows, and for MIIM_TYPE with MIIM_STRING, MIIM_FTYPE or MIIM_BITMAP:
     * the old member and its newer halves describe the same thing twice.
     *
     * Under MIIM_TYPE dwTypeData is a string only for a string item: for a
     * bitmap it is the bitmap's handle, for an owner-drawn item the
     * program's own value and for a separator nothing, and reading any of
     * them as a pointer reads wherever it happens to point. Such an item
     * carries no text. Under MIIM_STRING it is text whatever the type --
     * an owner-drawn item may have some -- and NULL is no text at all,
     * which is not the empty string: a string item without one reads back
     * as a separator.
     *
     * @param {number} address @param {Text} form
     * @returns {any | null}
     */
    const readItemInfo = (address, form)=>{
        const declared = ITEM.get(address, 'cbSize');
        if (declared !== ITEM.SIZE && declared !== ITEM.at.hbmpItem)
        {
            return null;
        }
        const mask = ITEM.get(address, 'fMask');
        if ((mask & MIIM_TYPE) !== 0 && (mask & (MIIM_STRING | MIIM_FTYPE | MIIM_BITMAP)) !== 0)
        {
            return null;
        }
        const type = ITEM.get(address, 'fType');
        // MFT_BITMAP is MIIM_TYPE's way of naming a bitmap; the newer
        // members name it with MIIM_BITMAP and refuse the type bit.
        if ((mask & MIIM_FTYPE) !== 0 && (type & MF_BITMAP) !== 0)
        {
            return null;
        }
        const typeData = ITEM.get(address, 'dwTypeData');
        const notText = (mask & MIIM_TYPE) !== 0 && !isStringType(type);
        /** @type {string | null} null when the mask gives no text */
        let text = null;
        let noText = false;
        if ((mask & (MIIM_STRING | MIIM_TYPE)) !== 0)
        {
            noText = notText || typeData === 0;
            text = noText ? '' : form.read(typeData, MAX_TEXT);
        }
        return {
            mask,
            type,
            state: ITEM.get(address, 'fState'),
            id: ITEM.get(address, 'wID'),
            submenu: ITEM.get(address, 'hSubMenu'),
            data: ITEM.get(address, 'dwItemData'),
            text,
            noText,
            // What dwTypeData held in place of text, which MIIM_TYPE hands
            // back: a bitmap item's handle.
            typeData: notText && (type & MF_BITMAP) !== 0 ? typeData : 0,
            // hbmpItem, which a structure of the older size does not have.
            bitmap: declared === ITEM.SIZE ? ITEM.get(address, 'hbmpItem') : 0,
            checked: ITEM.get(address, 'hbmpChecked'),
            unchecked: ITEM.get(address, 'hbmpUnchecked'),
        };
    };

    /** Whether an item of this type shows text. @param {number} type */
    const isStringType = type=>(type & (MF_BITMAP | MF_OWNERDRAW | MFT_SEPARATOR)) === 0;

    /**
     * Parsed items made into a live menu, its popups made into live menus of
     * their own first so an item's `submenu` is the handle a program then
     * addresses them by. Every menu is registered as it is made, so a popup
     * this walks past is one GetSubMenu and DestroyMenu already know.
     *
     * @param {ParsedMenuItem[]} parsed @param {boolean} popup
     * @param {number} [help]  The menu's context help id, which an extended
     *     template gives.
     * @returns {number} the new menu's handle
     */
    const materializeMenu = (parsed, popup, help = 0)=>{
        /** @type {{ handle: number, popup: boolean, items: any[], help: number }} */
        const record = { handle: 0, popup, items: [], help };
        record.handle = host.handles.open('menu', record);
        menus.set(record.handle, record);
        for (const item of parsed)
        {
            const submenu = item.popup === null ? 0 : materializeMenu(item.popup, true, item.help);
            record.items.push({
                id: item.id ?? submenu, type: item.type, state: item.state, data: 0,
                text: item.text, submenu,
            });
        }
        return record.handle;
    };

    /**
     * A menu template a program built in its own memory, which only its last
     * item's flag ends: read a piece at a time until it parses, so a short
     * template does not cost the ceiling and the read never runs past what
     * is mapped further than a piece.
     *
     * @param {number} address
     * @returns {number} the new menu's handle, or zero
     */
    const loadMenuIndirect = address=>{
        const MAX_TEMPLATE = 0x10000;
        for (let size = 0x400; size <= MAX_TEMPLATE; size *= 2)
        {
            /** @type {MenuFields} */
            let bytes;
            try
            {
                bytes = guestFields(guest, wholeAddress(address), size);
            }
            catch {
                return 0;
            }
            const parsed = parseMenuTemplate(bytes, false);
            if (parsed)
            {
                return materializeMenu(parsed.items, false, parsed.help);
            }
        }
        return 0;
    };

    /**
     * A menu out of a module's resources: the template is found where the
     * loader mapped it, read in place, and built into the same records
     * CreateMenu keeps. Null answers zero rather than guessing at a menu a
     * program would then act on commands from.
     *
     * @param {number} instance @param {number | string} key  Its id or its name.
     * @returns {number} the loaded menu's handle, or zero
     */
    const loadMenu = (instance, key)=>{
        const module = wholeAddress(instance);
        const found = /** @type {{ rva: number, size: number } | null} */ (
            host.findResource?.(module, RT_MENU, key) ?? null);
        const base = host.moduleBase?.(module) ?? 0;
        if (found === null || base === 0)
        {
            return 0;
        }
        const parsed = parseMenuTemplate(
            guestFields(guest, base + found.rva, found.size));
        return parsed === null ? 0 : materializeMenu(parsed.items, false, parsed.help);
    };

    /**
     * The item AppendMenu and InsertMenu describe with flags: the id is a
     * submenu's handle when MF_POPUP is among them, and the last argument is
     * the text unless the item is a separator, a bitmap or owner-drawn --
     * when it is a handle or data the program will read back, not a string.
     *
     * @param {number} uFlags
     * @param {number | bigint} id  a UINT_PTR as it came @param {number} newItem
     * @param {Text} form
     */
    const flaggedItem = (uFlags, id, newItem, form)=>{
        const flags = wholeAddress(uFlags);
        const separator = (flags & MF_SEPARATOR) !== 0;
        const popup = (flags & MF_POPUP) !== 0;
        const bitmap = (flags & MF_BITMAP) !== 0;
        const text = !separator && !bitmap && (flags & MF_OWNERDRAW) === 0;
        return {
            // A popup's id is its submenu's handle, as MENUITEMINFO's wID
            // reads it back: a UINT, all that is kept of a wider one.
            id: lowDword(id),
            // The layout flags are the item's type as MENUITEMINFO reads it
            // back, MF_BITMAP among them.
            type: (separator ? MFT_SEPARATOR : 0)
                | (flags & (MF_OWNERDRAW | MF_BITMAP | MF_MENUBARBREAK | MF_MENUBREAK | MF_HELP)),
            // A separator is never chosen: it is grayed and disabled whatever
            // the flags say (Wine's menu test_CheckMenuRadioItem).
            state: (flags & (MF_GRAYED | MF_DISABLED | MF_CHECKED | MF_HILITE))
                | (separator ? MF_GRAYED | MF_DISABLED : 0),
            submenu: popup ? lowDword(id) : 0,
            data: (flags & MF_OWNERDRAW) !== 0 ? wholeAddress(newItem) : 0,
            // A bitmap item's last argument is its HBITMAP, a magic
            // HBMMENU value or a handle.
            bitmap: bitmap ? lowDword(newItem) : 0,
            text: !text || !newItem ? '' : form.read(wholeAddress(newItem), MAX_TEXT),
            noText: text && !newItem,
        };
    };

    /**
     * Where an item added at the end goes: before the system's own bitmaps
     * a menu bar ends with -- an MDI child's restore, minimize and close
     * buttons, magic bitmaps 1 to 6 -- which stay last whatever is added
     * after them (Wine's menu test, test_InsertMenu).
     *
     * @param {{ items: any[] }} menu
     */
    const endOf = menu=>{
        let at = menu.items.length;
        while (at > 0 && (menu.items[at - 1].bitmap ?? 0) >= 1 && menu.items[at - 1].bitmap <= 6)
        {
            at--;
        }
        return at;
    };

    /** AppendMenuA or AppendMenuW. @type {PairedHandler} */
    const appendMenu = ([handle, flags, id, newItem], text)=>{
        const menu = menuOf(handle);
        if (!menu || ((flags & MF_POPUP) !== 0 && !mayHang(menu.handle, id)))
        {
            return 0;
        }
        menu.items.splice(endOf(menu), 0, flaggedItem(flags, id, newItem, text));
        return 1;
    };

    /**
     * What a menu bar's layout depends on: a layout made before any of it
     * changed is no longer the menu's, as Windows recomputes the bar only
     * when it is drawn or asked where an item is.
     *
     * @param {{ items: any[] }} menu
     */
    const layoutInputs = menu=>menu.items.map((/** @type {any} */ item)=>
        [item, item.id, item.type ?? null, item.bitmap ?? 0, item.text ?? null]);

    /**
     * Whether a menu's items still are what its layout was made from.
     *
     * @param {{ items: any[] }} menu @param {any[][]} inputs
     */
    const sameInputs = (menu, inputs)=>menu.items.length === inputs.length
        && menu.items.every((/** @type {any} */ item, /** @type {number} */ at)=>{
            const [same, id, type, bitmap, text] = inputs[at];
            return item === same && item.id === id && (item.type ?? null) === type
                && (item.bitmap ?? 0) === bitmap && (item.text ?? null) === text;
        });

    /**
     * Lays a window's menu bar out for what its menu holds now, kept with the menu until it
     * changes.
     *
     * @param {any} record @param {any} menu
     */
    const layOutBar = (record, menu)=>{
        const width = record.width - 2 * frameOf(record.style, record.exStyle).edge;
        menu.barLayout = { inputs: layoutInputs(menu), ...layOutItems(menu.items, width,
            text=>host.draw?.measure(0, text).width ?? text.length * 8) };
        return menu.barLayout;
    };

    /**
     * How tall a window's bar is. It stands as last laid out for the window's width: items that
     * change move nothing until DrawMenuBar, as on Windows.
     *
     * @param {any} record
     */
    const barHeight = record=>{
        const { width, menu } = record;
        if (record.bar?.menu !== menu || record.bar.width !== width)
        {
            const items = menuOf(menu);
            record.bar = { menu, width, height: items ? layOutBar(record, items).height
                : MENU_HEIGHT };
        }
        return record.bar.height;
    };

    /**
     * Draws a window's bar into its frame.
     *
     * @param {any} record @param {number} hdc @param {{ left: number, top: number }} at
     * @param {any} toolkit  The system controls' drawing.
     */
    const drawBar = (record, hdc, at, toolkit)=>{
        const menu = menuOf(record.menu);
        const { draw } = host;
        if (!menu || !draw)
        {
            return;
        }
        paintBar({ color: toolkit.color,
            fill: (rect, color)=>draw.fill(hdc, rect, color),
            label: (text, rect, color)=>toolkit.drawText(hdc, text, rect,
                DT_CENTER | DT_VCENTER | DT_SINGLELINE, color),
            bitmap: (bitmap, rect)=>draw.bitmap(hdc, rect.left, rect.top, bitmap,
                rect.right - rect.left, rect.bottom - rect.top),
        }, menu.items, layOutBar(record, menu), at);
    };

    options.menus?.({ load: loadMenu, barHeight, drawBar, menuOf, submenuOf, layOut: layOutBar,
        /** A popup laid out to be shown, kept as a bar's layout is. */
        laidOut: (/** @type {any} */ menu, /** @type {any} */ layout)=>{
            menu.popupLayout = { ...layout, inputs: layoutInputs(menu) };
        } });

    /**
     * A layout kept with its menu as it stands, or null where none was made or
     * the menu changed since.
     *
     * @param {any} menu @param {any} layout
     */
    const standing = (menu, layout)=>(layout && sameInputs(menu, layout.inputs) ? layout : null);
    /**
     * The bar's layout for a call that asks where its items are, made anew; null where the
     * menu is not the window's bar.
     *
     * @param {any} record @param {any} menu
     */
    const askedLayout = (record, menu)=>(record && menu && record.menu === menu.handle
        ? layOutBar(record, menu) : null);
    /** A bar's. @param {any} menu */
    const currentLayout = menu=>standing(menu, menu.barLayout);

    /**
     * How deep a menu tree is: one for a menu with no submenus. A submenu
     * met again on its own path counts as past any limit, the cycle no
     * menu may hold.
     *
     * @param {number} handle @param {Set<number>} [path]
     * @returns {number}
     */
    const depthOf = (handle, path = new Set())=>{
        const menu = menuOf(handle);
        if (!menu)
        {
            return 0;
        }
        if (path.has(menu.handle))
        {
            return Infinity;
        }
        path.add(menu.handle);
        let deepest = 0;
        for (const item of menu.items)
        {
            deepest = Math.max(deepest, depthOf(item.submenu, path));
        }
        path.delete(menu.handle);
        return 1 + deepest;
    };

    /**
     * Whether a submenu may hang under an item of a menu: not the menu
     * itself or a menu above it, which would make the tree a cycle, and not
     * a tree as deep as MAX_MENU_DEPTH already (decisions.md A250). The
     * refusal leaves the last error alone (Wine's menu test_menu_maxdepth,
     * test_menu_circref).
     *
     * @param {number} parent @param {number} submenu
     */
    const mayHang = (parent, submenu)=>{
        /** @param {number} handle @param {Set<number>} seen @returns {boolean} */
        const holds = (handle, seen)=>{
            const menu = menuOf(handle);
            if (!menu || seen.has(menu.handle))
            {
                return false;
            }
            seen.add(menu.handle);
            return menu.handle === (parent >>> 0)
                || menu.items.some((/** @type {any} */ item)=>holds(item.submenu, seen));
        };
        const hung = lowDword(submenu);
        return !holds(hung, new Set()) && depthOf(hung) < MAX_MENU_DEPTH;
    };

    /** ModifyMenuA or ModifyMenuW. @type {PairedHandler} */
    const modifyMenu = ([handle, position, flags, id, newItem], text)=>{
        const menu = menuOf(handle);
        const found = menu ? findItem(menu, position, flags) : null;
        if (!found)
        {
            return 0;
        }
        if ((flags & MF_POPUP) !== 0 && !mayHang(found.menu.handle, id))
        {
            return 0;
        }
        const held = found.menu.items[found.at];
        found.menu.items[found.at] = { ...flaggedItem(flags, id, newItem, text),
            checked: held.checked ?? 0, unchecked: held.unchecked ?? 0 };
        return 1;
    };

    /** InsertMenuA or InsertMenuW. @type {PairedHandler} */
    const insertMenu = ([handle, position, flags, id, newItem], text)=>{
        const menu = menuOf(handle);
        if (!menu)
        {
            return 0;
        }
        const found = findItem(menu, position, flags);
        const into = found?.menu ?? menu;
        if ((flags & MF_POPUP) !== 0 && !mayHang(into.handle, id))
        {
            return 0;
        }
        into.items.splice(found ? found.at : endOf(into), 0,
            flaggedItem(flags, id, newItem, text));
        return 1;
    };

    /**
     * InsertMenuItemA or InsertMenuItemW. fByPosition is an argument here
     * rather than a flag inside the structure, which is the one thing that
     * makes this call differ from SetMenuItemInfo in shape as well as in
     * effect.
     *
     * @type {PairedHandler}
     */
    const insertMenuItem = ([handle, position, byPosition, info], text)=>{
        const menu = menuOf(handle);
        if ((info >>> 0) === 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const described = readItemInfo(info, text);
        if (!described)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (!menu || ((described.mask & MIIM_SUBMENU) !== 0 && described.submenu !== 0
            && !menuOf(described.submenu)))
        {
            return 0;
        }
        // A position past the last item, -1 among them, is the end.
        const at = (byPosition >>> 0) !== 0
            ? ((position >>> 0) < menu.items.length ? position >>> 0 : endOf(menu))
            : menu.items.findIndex((/** @type {any} */ item)=>item.id === (position >>> 0));
        // A member the mask does not name was not given: what the
        // structure holds there is whatever the caller left in it.
        const given = (/** @type {number} */ bit, /** @type {number} */ value)=>
            ((described.mask & bit) !== 0 ? value : 0);
        menu.items.splice(at < 0 ? menu.items.length : at, 0, {
            id: given(MIIM_ID, described.id),
            type: given(MIIM_TYPE | MIIM_FTYPE, described.type),
            state: given(MIIM_STATE, described.state),
            submenu: given(MIIM_SUBMENU, described.submenu),
            data: given(MIIM_DATA, described.data),
            text: described.text ?? '',
            noText: described.text === null || described.noText,
            typeData: given(MIIM_TYPE, described.typeData),
            bitmap: given(MIIM_BITMAP, described.bitmap),
            checked: given(MIIM_CHECKMARKS, described.checked),
            unchecked: given(MIIM_CHECKMARKS, described.unchecked),
        });
        return 1;
    };

    /**
     * The item GetMenuItemInfo or SetMenuItemInfo names, by place or by
     * command.
     *
     * @param {number} handle @param {number} item @param {number} byPosition
     */
    const itemNamed = (handle, item, byPosition)=>{
        const menu = menuOf(handle);
        return menu
            ? findItem(menu, item, (byPosition >>> 0) !== 0 ? MF_BYPOSITION : MF_BYCOMMAND)
            : null;
    };

    /**
     * GetMenuItemInfoA or GetMenuItemInfoW: the two write the same structure,
     * and the text in the caller's encoding with cch counting its characters.
     *
     * @type {PairedHandler}
     */
    const getMenuItemInfo = ([handle, item, byPosition, info], form)=>{
        const found = itemNamed(handle, item, byPosition);
        if (!found || (info >>> 0) === 0)
        {
            return 0;
        }
        const declared = ITEM.get(info, 'cbSize');
        if (declared !== ITEM.SIZE && declared !== ITEM.at.hbmpItem)
        {
            return 0;
        }
        const mask = ITEM.get(info, 'fMask');
        if ((mask & MIIM_TYPE) !== 0
            && (mask & (MIIM_STRING | MIIM_FTYPE | MIIM_BITMAP)) !== 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const held = found.menu.items[found.at];
        // MIIM_TYPE predates hbmpItem and reports an item's bitmap as a
        // bitmap item, its handle in dwTypeData; a magic HBMMENU value is
        // no bitmap of the program's and is not reported so.
        const bitmapped = (mask & MIIM_TYPE) !== 0 && (held.bitmap ?? 0) > HBMMENU_LAST;
        const type = (isStringType(held.type) && held.noText === true
            ? held.type | MFT_SEPARATOR : held.type) | (bitmapped ? MF_BITMAP : 0);
        /** @type {[number, string, number][]} */
        const members = [
            [MIIM_TYPE | MIIM_FTYPE, 'fType', type],
            [MIIM_STATE, 'fState', held.state],
            [MIIM_ID, 'wID', held.id],
            [MIIM_SUBMENU, 'hSubMenu', held.submenu],
            [MIIM_DATA, 'dwItemData', held.data],
            [MIIM_CHECKMARKS, 'hbmpChecked', held.checked ?? 0],
            [MIIM_CHECKMARKS, 'hbmpUnchecked', held.unchecked ?? 0],
        ];
        if (declared === ITEM.SIZE)
        {
            members.push([MIIM_BITMAP, 'hbmpItem', held.bitmap ?? 0]);
        }
        for (const [bit, name, value] of members)
        {
            if ((mask & bit) !== 0)
            {
                ITEM.put(info, { [name]: value });
            }
        }
        const length = held.noText === true ? 0 : form.length(held.text);
        if ((mask & MIIM_TYPE) !== 0 && !isStringType(type))
        {
            // dwTypeData is not a buffer for an item that is no string:
            // a bitmap item's is its handle, any other's nothing, and
            // cch is the length of what text the item has.
            ITEM.put(info, { dwTypeData: bitmapped ? held.bitmap : held.typeData ?? 0,
                cch: length });
        }
        else if ((mask & (MIIM_STRING | MIIM_TYPE)) !== 0)
        {
            // cch is the buffer's size going in and the length coming
            // out, and dwTypeData being null means the caller is asking
            // for that length rather than for the text.
            const buffer = ITEM.get(info, 'dwTypeData');
            const room = ITEM.get(info, 'cch');
            const text = held.noText === true ? '' : held.text;
            const written = buffer === 0
                ? form.length(text)
                : form.write(wholeAddress(buffer), text, room);
            ITEM.put(info, { cch: written });
        }
        return 1;
    };

    /** SetMenuItemInfoA or SetMenuItemInfoW. @type {PairedHandler} */
    const setMenuItemInfo = ([handle, item, byPosition, info], text)=>{
        if ((info >>> 0) === 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const found = itemNamed(handle, item, byPosition);
        const described = readItemInfo(info, text);
        if (!described)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        if (!found)
        {
            return 0;
        }
        const held = found.menu.items[found.at];
        // Only what the mask names is changed. Copying the whole
        // structure would blank every member the caller left alone.
        /** @type {[number, string][]} */
        const members = [
            [MIIM_TYPE | MIIM_FTYPE, 'type'], [MIIM_STATE, 'state'], [MIIM_ID, 'id'],
            [MIIM_SUBMENU, 'submenu'], [MIIM_DATA, 'data'], [MIIM_BITMAP, 'bitmap'],
            [MIIM_CHECKMARKS, 'checked'], [MIIM_CHECKMARKS, 'unchecked'],
        ];
        for (const [bit, name] of members)
        {
            if ((described.mask & bit) !== 0)
            {
                held[name] = described[name];
            }
        }
        if ((described.mask & MIIM_SUBMENU) !== 0)
        {
            held.held = null;
        }
        if (described.text !== null)
        {
            held.text = described.text;
            held.noText = described.noText;
        }
        if ((described.mask & MIIM_TYPE) !== 0)
        {
            held.typeData = described.typeData;
        }
        return 1;
    };

    /**
     * A table made out of its entries and given a handle.
     *
     * @param {AcceleratorEntry[]} entries @param {string | null} [loadedAs]
     *     The module and name a loaded table answers to again.
     */
    const openAccelerators = (entries, loadedAs = null)=>{
        /** @type {{ handle: number, entries: AcceleratorEntry[], loadedAs: string | null }} */
        const record = { handle: 0, entries, loadedAs };
        record.handle = host.handles.open('accelerator', record);
        accelerators.set(record.handle, record);
        return record;
    };

    /** LoadAcceleratorsA or LoadAcceleratorsW. @type {PairedHandler} */
    const loadAccelerators = ([instance, name], text)=>{
        const module = wholeAddress(instance);
        const raw = wholeAddress(name);
        const key = raw < MAX_INTEGER_RESOURCE
            ? raw
            : text.read(raw, MAX_RESOURCE_NAME);
        // A resource name compares without regard to case.
        const loadedAs = `${module}:${typeof key === 'number' ? `#${key}` : key.toUpperCase()}`;
        const held = loadedAccelerators.get(loadedAs);
        if (held !== undefined)
        {
            return held;
        }
        const found = /** @type {{ rva: number, size: number } | null} */ (
            host.findResource?.(module, RT_ACCELERATOR, key) ?? null);
        const base = host.moduleBase?.(module) ?? 0;
        if (found === null || base === 0)
        {
            return 0;
        }
        const bytes = guestFields(guest, (base + found.rva) >>> 0, found.size);
        /** @type {AcceleratorEntry[]} */
        const entries = [];
        for (let at = 0; at + ACCEL_RESOURCE_SIZE <= found.size; at += ACCEL_RESOURCE_SIZE)
        {
            const flags = bytes.getUint8(at);
            entries.push({
                flags: flags & ACCEL_FLAGS,
                key: bytes.getUint16(at + 2, true),
                command: bytes.getUint16(at + 4, true),
            });
            if ((flags & ACCEL_LAST) !== 0)
            {
                break;
            }
        }
        if (entries.length === 0)
        {
            return 0;
        }
        const record = openAccelerators(entries, loadedAs);
        loadedAccelerators.set(loadedAs, record.handle);
        return record.handle;
    };

    /** CopyAcceleratorTable, either spelling. @param {number[]} args */
    const copyAccelerators = ([handle, out, room])=>{
        const record = accelerators.get(handle >>> 0);
        if (!record)
        {
            return 0;
        }
        if ((out >>> 0) === 0)
        {
            return record.entries.length;
        }
        const count = Math.min(Math.max(room | 0, 0), record.entries.length);
        const bytes = new Uint8Array(count * ACCEL_SIZE);
        for (let index = 0; index < count; index++)
        {
            /** @type {AcceleratorEntry} */
            const entry = record.entries[index];
            const at = index * ACCEL_SIZE;
            bytes[at] = entry.flags;
            bytes[at + 2] = entry.key & 0xff;
            bytes[at + 3] = entry.key >>> 8;
            bytes[at + 4] = entry.command & 0xff;
            bytes[at + 5] = entry.command >>> 8;
        }
        guest.setBytes(wholeAddress(out), bytes);
        return count;
    };

    /** Whether a key is down as the thread's messages have it (GetKeyState). @param {number} key */
    const keyDown = key=>((host.queue?.syncedKeyState?.(key) ?? host.keyState?.(key) ?? 0)
        & 0x8000) !== 0;

    /**
     * Whether an entry is what the message says was pressed: a virtual key with the modifiers
     * held that the entry names and no others, or a character, whose entry names Alt alone.
     *
     * @param {AcceleratorEntry} entry @param {number} message @param {number} key
     * @param {number} held  the modifiers down, as an entry's flags
     */
    const accelerates = (entry, message, key, held)=>{
        const typed = message === WM_CHAR || message === WM_SYSCHAR;
        const asked = typed ? FALT : FSHIFT | FCONTROL | FALT;
        return entry.key === key && typed === ((entry.flags & FVIRTKEY) === 0)
            && (entry.flags & asked) === (held & asked);
    };

    /**
     * What an accelerator's command does to the window: nothing where the window is disabled or
     * the mouse is captured, else its menu is asked to bring itself up to date, and the command
     * is sent, not posted, unless its item is grayed. One of the system menu's is WM_SYSCOMMAND.
     *
     * @param {any} target @param {number} command
     */
    const runAccelerator = async(target, command)=>{
        const thread = host.callerThread?.();
        const tell = (/** @type {number} */ message, /** @type {number} */ wParam,
            /** @type {number} */ lParam)=>send?.(target.hwnd, message, wParam, lParam, thread);
        if ((target.style & WS_DISABLED) !== 0 || (capture?.() ?? 0) !== 0)
        {
            return 1;
        }
        const grayed = (/** @type {{ menu: any, at: number }} */ found)=>
            (found.menu.items[found.at].state & (MF_GRAYED | MF_DISABLED)) !== 0;
        const system = menuOf(target.systemMenu ?? 0);
        const inSystem = system && findItem(system, command, 0);
        if (inSystem || (target.style & WS_SYSMENU) !== 0
            // cold: once a key with an accelerator
            && SYSTEM_MENU_ITEMS.some(item=>item.id !== 0 && item.id === command))
        {
            // cold: once a key with an accelerator
            await (inSystem && grayed(inSystem) ? 0
                : tell(WM_SYSCOMMAND, command, FROM_ACCELERATOR));
            return 1;
        }
        const bar = (target.style & WS_CHILD) === 0 ? menuOf(target.menu) : null;
        if (bar && findItem(bar, command, 0))
        {
            // cold: once a key with an accelerator
            await tell(WM_INITMENU, bar.handle, 0);
            // cold: once a key with an accelerator
            const at = bar.items.findIndex((/** @type {any} */ item)=>
                menuOf(item.submenu) && findItem(menuOf(item.submenu), command, 0));
            // cold: once a key with an accelerator
            await (at < 0 ? 0 : tell(WM_INITMENUPOPUP, bar.items[at].submenu, at));
            // Told that its menu is about to be used, the program may have changed it.
            const found = live(target.hwnd) ? findItem(bar, command, 0) : null;
            if (!live(target.hwnd) || (target.style & WS_MINIMIZE) !== 0
                || found && grayed(found))
            {
                return 1;
            }
        }
        // cold: once a key with an accelerator
        await tell(WM_COMMAND, FROM_ACCELERATOR | command, 0);
        return 1;
    };

    /** @param {number[]} args @returns {number | Promise<number>} */
    const translateAccelerator = ([hwnd, handle, msg])=>{
        const record = accelerators.get(handle >>> 0);
        const target = live(hwnd);
        if (!record || !target || (msg >>> 0) === 0)
        {
            return 0;
        }
        const { MSG } = userLayouts(guest.pointerSize);
        const message = guest.u32(wholeAddress(msg) + MSG.message);
        if (message !== WM_KEYDOWN && message !== WM_SYSKEYDOWN
            && message !== WM_CHAR && message !== WM_SYSCHAR)
        {
            return 0;
        }
        const key = guest.u32(wholeAddress(msg) + MSG.wParam) & 0xffff;
        const held = (keyDown(VK_SHIFT) ? FSHIFT : 0) | (keyDown(VK_CONTROL) ? FCONTROL : 0)
            | (keyDown(VK_MENU) ? FALT : 0);
        const match = record.entries.find((/** @type {AcceleratorEntry} */ entry)=>
            accelerates(entry, message, key, held));
        return match ? runAccelerator(target, match.command) : 0;
    };

    const itself = (/** @type {number} */ answer)=>answer;
    /**
     * A call on a scroll bar control (SB_CTL) is the control's to answer, its procedure's or one
     * put over it: sent to it as the message Windows makes of the call.
     *
     * @param {any} record @param {number} message @param {number} wParam @param {number} lParam
     * @param {(answer: number) => number} [answered]
     * @returns {any}
     */
    const askBar = (record, message, wParam, lParam, answered = itself)=>{
        const answer = /** @type {any} */ (send?.(record.hwnd, message, wParam, lParam,
            host.callerThread?.()));
        return typeof answer?.then === 'function' ? answer.then(answered) : answered(answer ?? 0);
    };
    /** @param {number} bar */
    const isControl = bar=>(bar | 0) === SB_CTL && send !== undefined;

    /** @param {any} record @param {number} bar */
    const scrollOf = (record, bar)=>{
        record.scroll ??= new Map();
        const which = bar | 0;
        if (!record.scroll.has(which))
        {
            record.scroll.set(which,
                { min: 0, max: 100, page: 0, pos: 0, trackPos: 0, arrows: ESB_ENABLE_BOTH });
        }
        return record.scroll.get(which);
    };

    /**
     * Where a thumb can actually sit: the range less the page. The position
     * is clamped there after any change to the range, the page or itself.
     * @param {{ min: number, max: number, page: number, pos: number }} held
     */
    const clampScroll = held=>{
        const ceiling = Math.max(held.min, held.max - Math.max(held.page - 1, 0));
        held.pos = Math.min(Math.max(held.pos, held.min), ceiling);
        return held.pos;
    };

    /**
     * The icon or cursor CreateIconFromResource(Ex) makes of one resource
     * entry's bytes.
     *
     * @param {number} bits @param {number} size @param {number} isIcon @param {number} version
     */
    const createFromResource = (bits, size, isIcon, version)=>{
        const ICON_RESOURCE_MIN = 0x00020000;
        const ICON_RESOURCE_MAX = 0x00030000;
        const at = bits >>> 0;
        const length = size >>> 0;
        const ver = wholeAddress(version);
        const icon = (isIcon >>> 0) !== 0;
        const skip = icon ? 0 : 4;
        if (at === 0 || length < skip + 40 || ver < ICON_RESOURCE_MIN || ver > ICON_RESOURCE_MAX)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const view = guestFields(guest, at + skip, Math.min(length, 0x100000) - skip);
        const decoded = iconImage(view);
        if (!decoded)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const { width, height, bgra } = decoded;
        const hotSpot = icon ? { x: width >> 1, y: height >> 1 }
            : { x: guest.u16(at), y: guest.u16(at + 2) };
        return host.handles.open(icon ? 'icon' : 'cursor', { hotSpot, width, height,
            picture: { width, height, hotSpot, bgra } });
    };

    /**
     * An accelerator table from the caller's six-byte entries, for either width.
     * @param {number[]} args
     */
    const createAccelerators = ([table, count])=>{
        const entries = count | 0;
        if ((table >>> 0) === 0 || entries <= 0)
        {
            return 0;
        }
        const bytes = guestFields(guest, wholeAddress(table), entries * ACCEL_SIZE);
        /** @type {AcceleratorEntry[]} */
        const read = [];
        for (let index = 0; index < entries; index++)
        {
            const at = index * ACCEL_SIZE;
            read.push({
                flags: bytes.getUint8(at) & ACCEL_FLAGS,
                key: bytes.getUint16(at + 2, true),
                command: bytes.getUint16(at + 4, true),
            });
        }
        return openAccelerators(read).handle;
    };

    return paired(guest, {
        SetProp: {
            text: true,
            sig: 'BOOL SetProp(HWND hWnd, LPCTSTR lpString, HANDLE hData)',
            handler: ([hwnd, name, data], text)=>{
                const record = live(hwnd);
                if (record)
                {
                    propertiesOf(record).set(propertyKey(name, text), data >>> 0);
                }
                return record ? 1 : 0;
            },
        },

        GetProp: {
            text: true,
            sig: 'HANDLE GetProp(HWND hWnd, LPCTSTR lpString)',
            handler: ([hwnd, name], text)=>{
                const record = live(hwnd);
                return record ? propertiesOf(record).get(propertyKey(name, text)) ?? 0 : 0;
            },
        },

        /**
         * Answers with what was removed, because the value is usually a handle
         * the program now has to free -- and a program that gets zero back has
         * nothing to free.
         */
        RemoveProp: {
            text: true,
            sig: 'HANDLE RemoveProp(HWND hWnd, LPCTSTR lpString)',
            handler: ([hwnd, name], text)=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                const key = propertyKey(name, text);
                const held = propertiesOf(record).get(key) ?? 0;
                propertiesOf(record).delete(key);
                return held;
            },
        },

        /**
         * A number the program hangs on a window for its own help to find
         * when F1 is pressed over it; it lives on the window record, so it
         * dies with the window as a property does. Zero for no window.
         */
        SetWindowContextHelpId: {
            sig: 'BOOL SetWindowContextHelpId(HWND hwnd, DWORD dwContextHelpId)',
            /** @param {number[]} args */
            handler: ([hwnd, id])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                record.contextHelpId = id >>> 0;
                return 1;
            },
        },
        GetWindowContextHelpId: {
            sig: 'DWORD GetWindowContextHelpId(HWND hwnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>live(hwnd)?.contextHelpId ?? 0,
        },

        CreateMenu: {
            sig: 'HMENU CreateMenu(void)',
            handler: ()=>{
                const record = { handle: 0, popup: false, items: [] };
                record.handle = host.handles.open('menu', record);
                menus.set(record.handle, record);
                return record.handle;
            },
        },

        CreatePopupMenu: {
            sig: 'HMENU CreatePopupMenu(void)',
            handler: ()=>{
                const record = { handle: 0, popup: true, items: [] };
                record.handle = host.handles.open('menu', record);
                menus.set(record.handle, record);
                return record.handle;
            },
        },

        /**
         * A menu the program's own resources carry, built into the records the
         * menu calls above already read. Zero when there is no such resource,
         * which is what a program checks before it puts the menu on a window.
         */
        LoadMenu: {
            text: true,
            sig: 'HMENU LoadMenu(HINSTANCE hInstance, LPCTSTR lpMenuName)',
            handler: ([instance, name], text)=>loadMenu(instance, resourceKey(name, text)),
        },

        /**
         * A submenu is destroyed with the menu that holds it: it was handed over
         * at the moment it was inserted, and a program that destroyed it itself
         * would be freeing something twice.
         */
        DestroyMenu: {
            sig: 'BOOL DestroyMenu(HMENU hMenu)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const menu = menuOf(handle);
                if (!menu)
                {
                    return 0;
                }
                // The menu and every submenu under it, each once: a submenu
                // may hang under two items, or be gone already.
                /** @param {any} each */
                const destroy = each=>{
                    menus.delete(each.handle);
                    host.handles.close(each.handle);
                    for (const holder of menus.values())
                    {
                        for (const item of holder.items)
                        {
                            if (item.submenu === each.handle && !item.held)
                            {
                                item.held = each;
                            }
                        }
                    }
                    for (const item of each.items)
                    {
                        const child = menuOf(item.submenu);
                        if (child)
                        {
                            item.held = child;
                            destroy(child);
                        }
                    }
                };
                destroy(menu);
                return 1;
            },
        },

        /**
         * Whether the handle names a menu that has not been destroyed; a
         * handle that does not is refused with the reason, as Windows refuses
         * it.
         */
        IsMenu: {
            sig: 'BOOL IsMenu(HMENU hMenu)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                if (menuOf(handle))
                {
                    return 1;
                }
                host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                return 0;
            },
        },

        GetSubMenu: {
            sig: 'HMENU GetSubMenu(HMENU hMenu, int nPos)',
            /** @param {number[]} args */
            handler: ([handle, position])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, position, MF_BYPOSITION) : null;
                return found ? found.menu.items[found.at].submenu >>> 0 : 0;
            },
        },

        /**
         * The item's text, cut to the room given with its terminator, and the
         * count of characters copied; a null buffer asks for the length.
         * An item that is not there answers 0, as a separator does.
         */
        GetMenuString: {
            text: true,
            sig: 'int GetMenuString(HMENU hMenu, UINT uIDItem, LPTSTR lpString, int cchMax, UINT '
                + 'flags)',
            handler: menuString,
        },

        /**
         * -1 for an item that opens a submenu, as documented: a submenu has no
         * command of its own.
         */
        GetMenuItemID: {
            sig: 'UINT GetMenuItemID(HMENU hMenu, int nPos)',
            /** @param {number[]} args */
            handler: ([handle, position])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, position, MF_BYPOSITION) : null;
                if (!found)
                {
                    return -1;
                }
                const item = found.menu.items[found.at];
                return item.submenu ? -1 : item.id >>> 0;
            },
        },

        /**
         * The item's state and type flags together, which is the shape of the
         * old MF_ bits; for a submenu the low byte alone, MF_POPUP in it, under
         * the number of its items. -1 when there is no such item.
         */
        GetMenuState: {
            sig: 'UINT GetMenuState(HMENU hMenu, UINT uId, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([handle, id, flags])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, id, flags) : null;
                if (!found)
                {
                    return -1;
                }
                const item = found.menu.items[found.at];
                const child = menuOf(item.submenu);
                const bits = (item.state | item.type) >>> 0;
                return child ? (child.items.length & 0xff) << 8 | MF_POPUP | bits & 0xff : bits;
            },
        },

        /**
         * Each answers the previous state of the bits it sets, or -1 for no
         * such item, which is the documented shape for both.
         */
        EnableMenuItem: {
            sig: 'BOOL EnableMenuItem(HMENU, UINT uIDEnableItem, UINT uEnable)',
            /** @param {number[]} args */
            handler: ([handle, id, flags])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, id, flags) : null;
                if (!found)
                {
                    return -1;
                }
                const item = found.menu.items[found.at];
                const previous = item.state & (MF_GRAYED | MF_DISABLED);
                item.state = (item.state & ~(MF_GRAYED | MF_DISABLED))
                    | (flags & (MF_GRAYED | MF_DISABLED));
                return previous;
            },
        },

        CheckMenuItem: {
            sig: 'DWORD CheckMenuItem(HMENU, UINT uIDCheckItem, UINT uCheck)',
            /** @param {number[]} args */
            handler: ([handle, id, flags])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, id, flags) : null;
                if (!found)
                {
                    return -1;
                }
                const item = found.menu.items[found.at];
                const previous = item.state & MF_CHECKED;
                item.state = (item.state & ~MF_CHECKED) | (flags & MF_CHECKED);
                return previous;
            },
        },

        /**
         * The item named by command or by place made over as AppendMenu
         * would describe it, its check-mark pictures kept; no such item is
         * FALSE (Wine's menu test_system_menu).
         */
        ModifyMenu: {
            text: true,
            sig: 'BOOL ModifyMenu(HMENU, UINT uPosition, UINT uFlags, UINT_PTR uIDNewItem, LPCTSTR '
                + 'lpNewItem)',
            handler: modifyMenu,
        },

        /**
         * The pictures an item shows unchecked and checked, which
         * GetMenuItemInfo's MIIM_CHECKMARKS reads back; no such item is FALSE.
         */
        SetMenuItemBitmaps: {
            sig: 'BOOL SetMenuItemBitmaps(HMENU, UINT uPosition, UINT uFlags, '
                + 'HBITMAP hBitmapUnchecked, HBITMAP hBitmapChecked)',
            /** @param {number[]} args */
            handler: ([handle, position, flags, unchecked, checked])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, position, flags) : null;
                if (!found)
                {
                    return 0;
                }
                const item = found.menu.items[found.at];
                item.unchecked = unchecked >>> 0;
                item.checked = checked >>> 0;
                return 1;
            },
        },

        /**
         * The size of the check mark a menu draws, width in the low word. A
         * program sizes its owner-drawn items from it, so it is a metric
         * rather than nothing: the one the display's default menu font gives.
         */
        GetMenuCheckMarkDimensions: {
            sig: 'LONG GetMenuCheckMarkDimensions(VOID)',
            handler: ()=>CHECK_MARK_SIZE | CHECK_MARK_SIZE << 16,
        },

        DeleteMenu: {
            sig: 'BOOL DeleteMenu(HMENU hMenu, UINT uPosition, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([handle, position, flags])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, position, flags) : null;
                if (!found)
                {
                    return 0;
                }
                found.menu.items.splice(found.at, 1);
                return 1;
            },
        },

        /**
         * DeleteMenu without the destruction: an item that opens a submenu
         * is taken out and the submenu stays the program's, which is what
         * lets it be put back or hung elsewhere.
         */
        RemoveMenu: {
            sig: 'BOOL RemoveMenu(HMENU hMenu, UINT uPosition, UINT uFlags)',
            /** @param {number[]} args */
            handler: ([handle, position, flags])=>{
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, position, flags) : null;
                if (!found)
                {
                    return 0;
                }
                found.menu.items.splice(found.at, 1);
                return 1;
            },
        },

        /**
         * A window's system menu is made the first time it is asked for, with
         * the standard commands, and kept: a program asks for it to gray the
         * close command and expects the next ask to find that done. Revert
         * throws the copy away and answers nothing, as documented.
         */
        GetSystemMenu: {
            sig: 'HMENU GetSystemMenu(HWND hWnd, BOOL bRevert)',
            /** @param {number[]} args */
            handler: ([hwnd, revert])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                if ((revert >>> 0) !== 0)
                {
                    const held = menuOf(record.systemMenu ?? 0);
                    if (held)
                    {
                        menus.delete(held.handle);
                        host.handles.close(held.handle);
                    }
                    record.systemMenu = 0;
                    return 0;
                }
                if (!menuOf(record.systemMenu ?? 0))
                {
                    const menu = { handle: 0, popup: true, items: SYSTEM_MENU_ITEMS.map(item=>({
                        id: item.id, type: item.type ?? 0, state: 0, submenu: 0, data: 0,
                        text: item.text,
                    })) };
                    menu.handle = host.handles.open('menu', menu);
                    menus.set(menu.handle, menu);
                    record.systemMenu = menu.handle;
                }
                return record.systemMenu;
            },
        },

        /**
         * A menu's own settings, each field written or read as fMask names
         * it: its style, its greatest height, its background brush, its help
         * context and the program's own value. MIM_APPLYTOSUBMENUS hands what
         * is set to every submenu as well. A structure whose cbSize is
         * neither width's MENUINFO is refused with ERROR_INVALID_PARAMETER,
         * a handle that names no menu with ERROR_INVALID_MENU_HANDLE.
         */
        SetMenuInfo: menuInfo('BOOL SetMenuInfo(HMENU, LPCMENUINFO)', true),
        GetMenuInfo: menuInfo('BOOL GetMenuInfo(HMENU hMenu, LPMENUINFO lpcmi)', false),

        GetMenuItemCount: {
            sig: 'int GetMenuItemCount(HMENU hMenu)',
            /** @param {number[]} args */
            handler: ([handle])=>menuOf(handle)?.items.length ?? -1,
        },

        InsertMenuItem: {
            text: true,
            sig: 'BOOL InsertMenuItem(HMENU hmenu, UINT item, BOOL fByPosition, '
                + 'LPCMENUITEMINFOA/W lpmi)',
            handler: insertMenuItem,
        },

        /**
         * The older spelling of an insertion at the end, the item described
         * by flags rather than by a MENUITEMINFO (`flaggedItem`).
         */
        AppendMenu: {
            text: true,
            sig: 'BOOL AppendMenu(HMENU hMenu, UINT uFlags, UINT_PTR uIDNewItem, LPCTSTR '
                + 'lpNewItem)',
            handler: appendMenu,
        },

        /**
         * The new item goes before the one uPosition names. MF_BYPOSITION
         * counts places, and -1 or a place past the last item is the end;
         * by command the item is searched for through the submenus as every
         * by-command call searches, and the new one joins whichever menu
         * holds it. A command no item has puts the new one at the end of the
         * menu named, as a position past the last does.
         */
        InsertMenu: {
            text: true,
            sig: 'BOOL InsertMenu(HMENU hMenu, UINT uPosition, UINT uFlags, UINT_PTR uIDNewItem, '
                + 'LPCTSTR lpNewItem)',
            handler: insertMenu,
        },

        GetMenuItemInfo: {
            text: true,
            sig: 'BOOL GetMenuItemInfo(HMENU, UINT, BOOL, LPMENUITEMINFOA/W)',
            handler: getMenuItemInfo,
        },

        SetMenuItemInfo: {
            text: true,
            sig: 'BOOL SetMenuItemInfo(HMENU, UINT, BOOL, LPCMENUITEMINFOA/W)',
            handler: setMenuItemInfo,
        },

        GetMenu: {
            sig: 'HMENU GetMenu(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>live(hwnd)?.menu ?? 0,
        },

        SetMenu: {
            sig: 'BOOL SetMenu(HWND hWnd, HMENU hMenu)',
            /** @param {number[]} args */
            handler: ([hwnd, menu])=>{
                const record = live(hwnd);
                if (!record || ((menu >>> 0) !== 0 && !menuOf(menu)))
                {
                    return 0;
                }
                const previous = record.menu;
                record.menu = menu >>> 0;
                return menuChanged?.(record, previous) ?? 1;
            },
        },

        /** The bar laid out for what its menu holds now, and drawn. */
        DrawMenuBar: {
            sig: 'BOOL DrawMenuBar(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                return menuOf(record.menu) && barChanged ? barChanged(record, ()=>{
                    record.bar = null;
                }) : 1;
            },
        },

        /**
         * Where an item is on the screen. An item of the window's menu bar is
         * laid out now, the bar recomputed for what it holds; an item of a
         * popup open now is where its window shows it, whichever window is
         * named; of one not open, where its last showing laid it out, from the
         * client area - an empty rectangle there for one never shown.
         */
        GetMenuItemRect: {
            sig: 'BOOL GetMenuItemRect(HWND hWnd, HMENU hMenu, UINT uItem, LPRECT lprcItem)',
            /** @param {number[]} args */
            handler: ([hwnd, handle, item, out])=>{
                const menu = menuOf(handle);
                if (!menu || (item >>> 0) >= menu.items.length || wholeAddress(out) === 0)
                {
                    return 0;
                }
                const shown = openPopup?.(menu);
                const placed = shown?.layout.rects[item >>> 0];
                if (placed)
                {
                    guest.set32s(out, [placed.left + shown.x, placed.top + shown.y,
                        placed.right + shown.x, placed.bottom + shown.y]);
                    return 1;
                }
                const record = live(hwnd);
                const origin = record ? menuBar?.(record) ?? { x: 0, y: 0 } : { x: 0, y: 0 };
                const bar = askedLayout(record, menu);
                const rect = (bar ?? standing(menu, menu.popupLayout))?.rects[item >>> 0]
                    ?? { left: 0, top: 0, right: 0, bottom: 0 };
                const top = origin.y - (bar?.height ?? 0);
                guest.set32s(out, [rect.left + origin.x, rect.top + top,
                    rect.right + origin.x, rect.bottom + top]);
                return 1;
            },
        },

        /**
         * A window's menu bar (OBJID_MENU), the whole of it for item 0 and
         * an item from 1, on the screen as it was last laid out - nothing
         * since its menu changed. No window is ERROR_INVALID_WINDOW_HANDLE;
         * OBJID_CLIENT names a popup menu's own window, which this is not,
         * ERROR_INVALID_MENU_HANDLE; no menu bar, another object, or an item
         * past the last is FALSE with the error untouched; a structure of
         * another size ERROR_INVALID_PARAMETER (Wine's menu test_getmenubarinfo).
         */
        GetMenuBarInfo: {
            sig: 'BOOL GetMenuBarInfo(HWND hwnd, LONG idObject, LONG idItem, PMENUBARINFO pmbi)',
            /** @param {number[]} args */
            handler: ([hwnd, object, item, out])=>{
                const OBJID_MENU = -3;
                const OBJID_CLIENT = -4;
                const record = live(hwnd);
                if (!record)
                {
                    host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
                    return 0;
                }
                if ((object | 0) === OBJID_CLIENT)
                {
                    host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                    return 0;
                }
                const menu = (object | 0) === OBJID_MENU ? menuOf(record.menu) : null;
                if (!menu)
                {
                    return 0;
                }
                if (wholeAddress(out) === 0 || BAR.get(wholeAddress(out), 'cbSize') !== BAR.SIZE)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                if ((item | 0) < 0 || (item | 0) > menu.items.length)
                {
                    return 0;
                }
                const layout = currentLayout(menu);
                const origin = menuBar?.(record) ?? { x: 0, y: 0, width: 0 };
                /** @type {{ left: number, top: number, right: number, bottom: number } | null} */
                let rect = null;
                if (layout && (item | 0) === 0 && layout.rects.length > 0)
                {
                    rect = { left: 0, top: 0, right: layout.width, bottom: layout.height - 1 };
                }
                else if (layout && (item | 0) > 0)
                {
                    rect = layout.rects[(item | 0) - 1];
                }
                const top = origin.y - (layout?.height ?? 0);
                guest.set32s(wholeAddress(out) + BAR.at.rcBar, rect
                    ? [rect.left + origin.x, rect.top + top, rect.right + origin.x,
                        rect.bottom + top]
                    : [0, 0, 0, 0]);
                // The bar has the focus from WM_ENTERMENULOOP to WM_EXITMENULOOP, and of its
                // items the one chosen, whose popup is named while it is open.
                const tracked = record.barTracked;
                const chosen = tracked && (item | 0) === tracked.selected() + 1;
                BAR.put(wholeAddress(out), { hMenu: record.menu,
                    hwndMenu: chosen && (item | 0) > 0 ? tracked.popup() : 0,
                    focused: tracked ? BAR_FOCUSED | (chosen || (item | 0) === 0 ? FOCUSED : 0)
                        : 0 });
                return 1;
            },
        },

        /**
         * The item of an open popup, or of a window's menu bar by its last
         * layout, under a point on the screen; -1 for none.
         */
        MenuItemFromPoint: {
            sig: 'int MenuItemFromPoint(HWND hWnd, HMENU hMenu, POINT ptScreen)',
            /** @param {number[]} args */
            handler: ([hwnd, handle, x, y])=>{
                const menu = menuOf(handle);
                const shown = menu ? openPopup?.(menu) : null;
                const record = live(hwnd);
                const layout = shown?.layout ?? askedLayout(record, menu);
                const origin = shown ?? (record ? menuBar?.(record) : null);
                if (!layout || !origin)
                {
                    return -1;
                }
                const top = shown ? shown.y : origin.y - layout.height;
                return layout.rects.findIndex((/** @type {any} */ rect)=>
                    (x | 0) >= rect.left + origin.x && (x | 0) < rect.right + origin.x
                    && (y | 0) >= rect.top + top && (y | 0) < rect.bottom + top);
            },
        },

        /** A popup menu shown until a person chooses from it (`menu-track.js`). */
        TrackPopupMenu: {
            sig: 'BOOL TrackPopupMenu(HMENU hMenu, UINT uFlags, int x, int y, int nReserved, '
                + 'HWND hWnd, const RECT *prcRect)',
            /** @param {number[]} args */
            handler: ([handle, flags, x, y, , hwnd])=>trackPopup?.(handle, flags >>> 0, x | 0,
                y | 0, hwnd) ?? 0,
        },

        /** The same menu; the area to keep clear of (`lptpm`) is not looked at. */
        TrackPopupMenuEx: {
            sig: 'BOOL TrackPopupMenuEx(HMENU hMenu, UINT uFlags, int x, int y, HWND hwnd, '
                + 'LPTPMPARAMS lptpm)',
            /** @param {number[]} args */
            handler: ([handle, flags, x, y, hwnd])=>trackPopup?.(handle, flags >>> 0, x | 0,
                y | 0, hwnd) ?? 0,
        },

        /** Ends the menu being tracked; nothing with none, which succeeds too. */
        EndMenu: {
            sig: 'BOOL EndMenu(void)',
            handler: ()=>{
                options.endMenu?.();
                return 1;
            },
        },

        /**
         * One item of a menu is its default, drawn bold and chosen by a
         * double click; marking one unmarks the rest of that menu. -1 leaves
         * none. By command only the menu's own items are looked at, not its
         * submenus': the default is a property of one menu.
         */
        SetMenuDefaultItem: {
            sig: 'BOOL SetMenuDefaultItem(HMENU hMenu, UINT uItem, UINT fByPos)',
            /** @param {number[]} args */
            handler: ([handle, item, byPosition])=>{
                const menu = menuOf(handle);
                if (!menu)
                {
                    host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                    return 0;
                }
                let at = -1;
                if ((item | 0) !== -1)
                {
                    at = (byPosition >>> 0) !== 0
                        ? ((item >>> 0) < menu.items.length ? item >>> 0 : -1)
                        : menu.items.findIndex((/** @type {any} */ each)=>each.id === (item >>> 0));
                    if (at === -1)
                    {
                        return 0;
                    }
                }
                for (const each of menu.items)
                {
                    each.state &= ~MFS_DEFAULT;
                }
                if (at >= 0)
                {
                    menu.items[at].state |= MFS_DEFAULT;
                }
                return 1;
            },
        },

        /**
         * The default item's command or place, or -1 for none -- and for a
         * disabled one unless GMDI_USEDISABLED. With GMDI_GOINTOPOPUPS a
         * default that opens a submenu answers that submenu's default, and
         * itself when the submenu has none.
         */
        GetMenuDefaultItem: {
            sig: 'UINT GetMenuDefaultItem(HMENU hMenu, UINT fByPos, UINT gmdiFlags)',
            /** @param {number[]} args */
            handler: ([handle, byPosition, flags])=>defaultItem(handle, byPosition >>> 0 !== 0,
                flags >>> 0, 0),
        },

        /**
         * The items from first to last are a group of which one is chosen:
         * that one is checked with the radio bullet, the others unchecked.
         * By command the group is the items of the menu the first id found
         * is in; separators are no part of it. FALSE when `check` was not
         * among them.
         */
        CheckMenuRadioItem: {
            sig: 'BOOL CheckMenuRadioItem(HMENU hmenu, UINT first, UINT last, UINT check, '
                + 'UINT flags)',
            /** @param {number[]} args */
            handler: ([handle, first, last, check, flags])=>{
                const menu = menuOf(handle);
                if (!menu)
                {
                    host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                    return 0;
                }
                const from = first >>> 0;
                const to = last >>> 0;
                // The ids the range could name are the ones the menu holds:
                // walking every number between two ids may be four billion
                // steps for a group of three.
                /** @type {number[]} */
                let names = [];
                if ((flags & MF_BYPOSITION) !== 0)
                {
                    for (let at = from; at <= Math.min(to, menu.items.length - 1); at++)
                    {
                        names.push(at);
                    }
                }
                else
                {
                    /** @param {any} level */
                    const ids = level=>level.items.flatMap((/** @type {any} */ item)=>
                        [item.id, ...(menuOf(item.submenu) ? ids(menuOf(item.submenu)) : [])]);
                    names = [...new Set(ids(menu))].filter(id=>id >= from && id <= to)
                        .sort((a, b)=>a - b);
                }
                let group = null;
                let done = 0;
                for (const name of names)
                {
                    const found = findItem(menu, name, flags);
                    if (!found)
                    {
                        continue;
                    }
                    group ??= found.menu;
                    const item = found.menu.items[found.at];
                    if (found.menu !== group || (item.type & MFT_SEPARATOR) !== 0)
                    {
                        continue;
                    }
                    if (name === (check >>> 0))
                    {
                        item.type |= MFT_RADIOCHECK;
                        item.state |= MF_CHECKED;
                        done = 1;
                    }
                    else
                    {
                        item.state &= ~MF_CHECKED;
                    }
                }
                return done;
            },
        },

        /**
         * The item drawn highlighted in a menu bar, or not: MF_HILITE in its
         * state, which GetMenuState reads back. FALSE for no such item.
         */
        HiliteMenuItem: {
            sig: 'BOOL HiliteMenuItem(HWND hWnd, HMENU hMenu, UINT uIDHiliteItem, UINT uHilite)',
            /** @param {number[]} args */
            handler: ([hwnd, handle, id, flags])=>{
                const record = live(hwnd);
                const menu = menuOf(handle);
                const found = menu ? findItem(menu, id, flags) : null;
                if (!found)
                {
                    return 0;
                }
                const item = found.menu.items[found.at];
                item.state = (flags & MF_HILITE) !== 0
                    ? item.state | MF_HILITE : item.state & ~MF_HILITE;
                return askedLayout(record, menu) ? barChanged?.(record) ?? 1 : 1;
            },
        },

        /**
         * A number the program hangs on a menu for its help to find, as it
         * hangs one on a window; it dies with the menu.
         */
        SetMenuContextHelpId: {
            sig: 'BOOL SetMenuContextHelpId(HMENU hmenu, DWORD dwContextHelpId)',
            /** @param {number[]} args */
            handler: ([handle, id])=>{
                const menu = menuOf(handle);
                if (!menu)
                {
                    host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
                    return 0;
                }
                menu.help = id >>> 0;
                return 1;
            },
        },
        GetMenuContextHelpId: {
            sig: 'DWORD GetMenuContextHelpId(HMENU hmenu)',
            /** @param {number[]} args */
            handler: ([handle])=>menuOf(handle)?.help ?? 0,
        },

        /**
         * A menu out of a template in the program's memory rather than its
         * resources, either version of the template; the text in a template
         * is UTF-16 either way, so the two spellings are one call.
         */
        LoadMenuIndirect: {
            text: true,
            sig: 'HMENU LoadMenuIndirect(const MENUTEMPLATE *lpMenuTemplate)',
            handler: ([template])=>(wholeAddress(template) === 0 ? 0 : loadMenuIndirect(template)),
        },

        /**
         * Each entry is six bytes, not eight. Walking the array at four-byte
         * stride reads every second entry out of the middle of its neighbour,
         * which produces a table of plausible-looking rubbish rather than an
         * error.
         */
        CreateAcceleratorTable: {
            text: true,
            sig: 'HACCEL CreateAcceleratorTable(LPACCEL paccel, int cAccel)',
            handler: args=>createAccelerators(args),
        },

        /**
         * A table out of a module's RT_ACCELERATOR resource. The resource's
         * entries are eight bytes each, a word apiece for the flags, the key
         * and the command and one of padding, and the last says it is the
         * last with 0x80 in its flags; that bit is the resource's and not
         * the table's. The table belongs to the module: loading the same one
         * again answers the same handle rather than another copy, which is
         * why a program never destroys what it loaded. Null for a module
         * that does not carry the resource.
         */
        LoadAccelerators: {
            text: true,
            sig: 'HACCEL LoadAccelerators(HINSTANCE hInstance, LPCTSTR lpTableName)',
            handler: loadAccelerators,
        },

        /**
         * A null destination asks how many entries there are, whatever the
         * count says; otherwise as many as fit are written and their number
         * is the answer. The key is written back as it was given, in either
         * spelling, and the flags without their top bit -- user32's
         * resource tests read back 0x7f for a table made with 0xff.
         */
        CopyAcceleratorTable: {
            text: true,
            sig: 'int CopyAcceleratorTable(HACCEL hAccelSrc, LPACCEL lpAccelDst, int '
                + 'cAccelEntries)',
            handler: copyAccelerators,
        },

        DestroyAcceleratorTable: {
            sig: 'BOOL DestroyAcceleratorTable(HACCEL hAccel)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const record = accelerators.get(handle >>> 0);
                if (!record)
                {
                    return 0;
                }
                accelerators.delete(record.handle);
                if (record.loadedAs !== null)
                {
                    loadedAccelerators.delete(record.loadedAs);
                }
                host.handles.close(record.handle);
                return 1;
            },
        },

        /**
         * A match sends the window WM_COMMAND before it returns, and the caller must then
         * *not* translate or dispatch the key message, which is what the return value says.
         * A match answers 1 where no command is sent too: its item grayed, the window disabled.
         */
        TranslateAccelerator: {
            text: true,
            sig: 'int TranslateAccelerator(HWND hWnd, HACCEL hAccTable, LPMSG lpMsg)',
            handler: translateAccelerator,
        },

        OpenClipboard: {
            sig: 'BOOL OpenClipboard(HWND hWndNewOwner)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                const owner = hwnd >>> 0;
                // Open already, it opens again for the same window alone, whose thread takes it.
                if (clipboard.open && clipboard.owner !== owner)
                {
                    host.setLastError?.(ERROR_ACCESS_DENIED);
                    return 0;
                }
                clipboard.open = true;
                clipboard.owner = owner;
                clipboard.thread = host.callerThread?.();
                return 1;
            },
        },

        /**
         * Closing is when a copy is complete, so this is where the text goes
         * to the host -- and only when the contents changed under this open,
         * because a program that opened the clipboard to paste would
         * otherwise push its stale copy over whatever the person took since.
         */
        CloseClipboard: {
            sig: 'BOOL CloseClipboard(void)',
            handler: ()=>{
                if (!holdsClipboard())
                {
                    return 0;
                }
                return closeClipboard();
            },
        },

        /**
         * Only while it is open: this is the call that transfers ownership, and
         * a program that has not opened the clipboard is not the owner to
         * transfer it to.
         */
        EmptyClipboard: {
            sig: 'BOOL EmptyClipboard(void)',
            handler: ()=>{
                if (!holdsClipboard())
                {
                    return 0;
                }
                releaseControlCopies();
                clipboard.formats.clear();
                clipboard.changed = true;
                clipboard.emptiedAt = host.pasteboard?.version ?? 0;
                ownership.window = clipboard.owner;
                ownership.changes++;
                return 1;
            },
        },

        IsClipboardFormatAvailable: {
            sig: 'BOOL IsClipboardFormatAvailable(UINT format)',
            /** @param {number[]} args */
            handler: ([format])=>(clipboardFormats().includes(format >>> 0) ? 1 : 0),
        },

        CountClipboardFormats: {
            sig: 'int CountClipboardFormats(void)',
            handler: ()=>clipboardFormats().length,
        },

        /**
         * The format after the one given, zero for the first, and zero at
         * the end -- which is also the answer with the clipboard closed.
         */
        EnumClipboardFormats: {
            sig: 'UINT EnumClipboardFormats(UINT format)',
            /** @param {number[]} args */
            handler: ([format])=>{
                if (!holdsClipboard())
                {
                    return 0;
                }
                host.setLastError?.(0);
                const formats = clipboardFormats();
                const at = (format >>> 0) === 0 ? -1 : formats.indexOf(format >>> 0);
                return at === -1 && (format >>> 0) !== 0 ? 0 : formats[at + 1] ?? 0;
            },
        },

        SetClipboardData: {
            sig: 'HANDLE SetClipboardData(UINT uFormat, HANDLE hMem)',
            /** @param {number[]} args */
            handler: ([format, memory])=>{
                // The owner asked for a format puts it there from its own thread: no change.
                if (clipboard.rendering)
                {
                    clipboard.formats.set(format >>> 0, memory);
                    return memory;
                }
                // Another thread may add to what an owner has put there while it is open.
                if (!(clipboard.open && live(ownership.window)) && !holdsClipboard())
                {
                    return 0;
                }
                clipboard.formats.set(format >>> 0, memory);
                clipboard.changed = true;
                ownership.changes++;
                return wholeAddress(memory);
            },
        },

        /**
         * A handle a program put there goes back as it came in; a format the system makes, or
         * the owner was to make, is made now. What the host pasted is laid down in guest memory
         * in the format asked for, as a handle GlobalLock answers with itself.
         */
        GetClipboardData: {
            sig: 'HANDLE GetClipboardData(UINT uFormat)',
            /** @param {number[]} args */
            handler: ([format])=>(holdsClipboard() ? dataOf(format >>> 0) : 0),
        },

        /**
         * The window that had the clipboard open when it was last emptied --
         * none once the host's paste has replaced what it put there, or once
         * it is destroyed.
         */
        GetClipboardOwner: {
            sig: 'HWND GetClipboardOwner(void)',
            handler: ()=>ownerNow(),
        },

        /** Who has it open now, if anyone. */
        GetOpenClipboardWindow: {
            sig: 'HWND GetOpenClipboardWindow(void)',
            handler: ()=>(clipboard.open ? clipboard.owner : 0),
        },

        /**
         * A count that rises whenever the contents change: emptied, set, or
         * pasted into by the host. Only that it changed means anything.
         */
        GetClipboardSequenceNumber: {
            sig: 'DWORD GetClipboardSequenceNumber(void)',
            handler: ()=>(ownership.changes + (host.pasteboard?.version ?? 0)) >>> 0,
        },

        /**
         * The window joins the front of the viewer chain and is told the
         * contents at once, as WM_DRAWCLIPBOARD; the answer is the viewer
         * it now passes the news on to.
         */
        SetClipboardViewer: {
            sig: 'HWND SetClipboardViewer(HWND hWndNewViewer)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                const record = live(hwnd);
                if (!record)
                {
                    host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
                    return 0;
                }
                const next = viewerNow();
                viewer = record.hwnd >>> 0;
                const told = /** @type {any} */ (send?.(viewer, WM_DRAWCLIPBOARD, ownerNow(), 0,
                    host.callerThread?.()));
                return typeof told?.then === 'function' ? told.then(()=>next) : next;
            },
        },

        /** The first window of the chain. */
        GetClipboardViewer: {
            sig: 'HWND GetClipboardViewer(void)',
            handler: ()=>viewerNow(),
        },

        /**
         * A viewer leaves the chain. The first one leaving hands the front
         * to the one after it; any other is removed by the viewers before
         * it, so the first is told WM_CHANGECBCHAIN to pass along -- and the
         * answer is whether that went unanswered, which is success.
         */
        ChangeClipboardChain: {
            sig: 'BOOL ChangeClipboardChain(HWND hWndRemove, HWND hWndNewNext)',
            /** @param {number[]} args */
            handler: ([remove, next])=>{
                const first = viewerNow();
                if (first === 0)
                {
                    viewer = 0;
                    return 1;
                }
                if (first === (remove >>> 0))
                {
                    viewer = next >>> 0;
                    return 1;
                }
                if (!send)
                {
                    return 1;
                }
                const told = /** @type {any} */ (send(first, WM_CHANGECBCHAIN, remove >>> 0,
                    next >>> 0, host.callerThread?.()));
                return typeof told?.then === 'function'
                    ? told.then((/** @type {number} */ answer)=>(answer === 0 ? 1 : 0))
                    : (told === 0 ? 1 : 0);
            },
        },

        /**
         * The two planes are read now, as the call documents copying them:
         * the picture is what SetCursor hands the page.
         */
        CreateCursor: {
            sig: 'HCURSOR CreateCursor(HINSTANCE hInst, int xHotSpot, int yHotSpot, int nWidth, '
                + 'int nHeight, const VOID *pvANDPlane, const VOID *pvXORPlane)',
            /** @param {number[]} args */
            handler: ([, x, y, width, height, and, xor])=>{
                const MAX_SIDE = 256;
                const across = width | 0;
                const down = height | 0;
                if (across <= 0 || down <= 0 || across > MAX_SIDE || down > MAX_SIDE)
                {
                    return 0;
                }
                return fromPlanes('cursor', { x: x | 0, y: y | 0 }, across, down, 1, and, xor);
            },
        },

        /**
         * The AND plane monochrome as CreateCursor's, the XOR bitmap of the
         * planes times bits per pixel, device-dependent with its rows padded
         * to a WORD; both read now, as the call copies them.
         */
        CreateIcon: {
            sig: 'HICON CreateIcon(HINSTANCE hInstance, int nWidth, int nHeight, BYTE cPlanes, '
                + 'BYTE cBitsPixel, const BYTE *lpbANDbits, const BYTE *lpbXORbits)',
            /** @param {number[]} args */
            handler: ([, width, height, planes, bitsPixel, and, xor])=>{
                const MAX_SIDE = 256;
                const across = width | 0;
                const down = height | 0;
                const depth = (planes & 0xff) * (bitsPixel & 0xff);
                if (across <= 0 || down <= 0 || across > MAX_SIDE || down > MAX_SIDE
                    || ![1, 4, 8, 16, 24, 32].includes(depth))
                {
                    return 0;
                }
                const hotSpot = { x: across >> 1, y: down >> 1 };
                return fromPlanes('icon', hotSpot, across, down, depth, and, xor);
            },
        },

        /**
         * An icon or cursor made from the bytes of one RT_ICON or RT_CURSOR
         * entry, read now: a BITMAPINFOHEADER image, after a cursor's two
         * WORDs of hot spot. The version must lie in 0x00020000..0x00030000,
         * as the call documents; no bits, or a version outside it, is NULL.
         * The picture keeps the image's own size rather than being stretched
         * to the size desired.
         */
        CreateIconFromResourceEx: {
            sig: 'HICON CreateIconFromResourceEx(PBYTE presbits, DWORD dwResSize, BOOL fIcon, '
                + 'DWORD dwVer, int cxDesired, int cyDesired, UINT Flags)',
            /** @param {number[]} args */
            handler: ([bits, size, isIcon, version])=>
                createFromResource(bits, size, isIcon, version),
        },

        /** CreateIconFromResourceEx at the image's own size. */
        CreateIconFromResource: {
            sig: 'HICON CreateIconFromResource(PBYTE presbits, DWORD dwResSize, BOOL fIcon, '
                + 'DWORD dwVer)',
            /** @param {number[]} args */
            handler: ([bits, size, isIcon, version])=>
                createFromResource(bits, size, isIcon, version),
        },

        /**
         * An icon or cursor made of two bitmaps the program owns, copied now
         * as the call documents: the mask, and the colour drawn where the
         * mask is clear. Without a colour bitmap the mask is twice the
         * icon's height, its AND half on top and its XOR half below. An
         * icon's hot spot is its centre whatever the structure says.
         *
         * Pixels the mask lets through come out transparent, and that
         * includes where the screen would be inverted, which a picture
         * cannot say. With no way to read a bitmap's pixels, the icon has
         * its size and no picture, and drawing it says so.
         */
        CreateIconIndirect: {
            sig: 'HICON CreateIconIndirect(PICONINFO piconinfo)',
            /** @param {number[]} args */
            handler: ([info])=>{
                if (wholeAddress(info) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const I = ICONINFO.at(guest.pointerSize);
                const isIcon = guest.u32(info + I.fIcon) !== 0;
                const hotX = guest.u32(info + I.xHotspot);
                const hotY = guest.u32(info + I.yHotspot);
                const maskHandle = guest.u32(info + I.hbmMask);
                const colourHandle = guest.u32(info + I.hbmColor);
                const mono = colourHandle === 0;
                // A build that cannot measure a bitmap takes the standard
                // icon's size rather than refusing the icon.
                const maskSize = maskHandle === 0 ? null
                    : host.bitmapSize?.(maskHandle) ?? (host.bitmapSize ? null
                        : { width: 32, height: mono ? 64 : 32 });
                // No mask is refused with the last error left as it was (Wine's
                // cursoricon test_CreateIcon); a monochrome mask one line tall
                // makes an icon no lines tall, which Windows makes.
                if (!maskSize || maskSize.width <= 0)
                {
                    return 0;
                }
                const width = maskSize.width;
                const height = mono ? maskSize.height >> 1 : maskSize.height;
                const hotSpot = isIcon ? { x: width >> 1, y: height >> 1 }
                    : { x: hotX, y: hotY };
                const mask = host.bitmapPixels?.(maskHandle) ?? null;
                const colour = mono ? mask : host.bitmapPixels?.(colourHandle) ?? null;
                // The bitmaps copied as GetIconInfo hands them back: the mask
                // monochrome, the colour at the display's depth and the mask's size.
                const bits = mask && colour ? {
                    width, height, maskHeight: mask.height, mask: maskFromPixels(mask),
                    colour: mono ? null : scaleBits({ width: colour.width,
                        height: colour.height, mask: new Uint8Array(0),
                        colour: Uint8Array.from(colour.bgra) }, width, height).colour,
                } : null;
                /** @type {any} */
                let picture = null;
                if (mask && colour && height > 0)
                {
                    const bgra = new Uint8Array(width * height * 4);
                    /** @param {any} from @param {number} x @param {number} y */
                    const set = (from, x, y)=>{
                        const at = (y * from.width + x) * 4;
                        return x < from.width && y < from.height
                            && (from.bgra[at] | from.bgra[at + 1] | from.bgra[at + 2]) !== 0;
                    };
                    for (let y = 0; y < height; y++)
                    {
                        for (let x = 0; x < width; x++)
                        {
                            const to = (y * width + x) * 4;
                            if (set(mask, x, y))
                            {
                                continue;
                            }
                            if (mono)
                            {
                                const white = set(mask, x, y + height) ? 0xff : 0;
                                bgra.fill(white, to, to + 3);
                            }
                            else
                            {
                                const from = (y * colour.width + x) * 4;
                                bgra[to] = colour.bgra[from] ?? 0;
                                bgra[to + 1] = colour.bgra[from + 1] ?? 0;
                                bgra[to + 2] = colour.bgra[from + 2] ?? 0;
                            }
                            bgra[to + 3] = 0xff;
                        }
                    }
                    picture = { width, height, hotSpot, bgra };
                }
                return host.handles.open(isIcon ? 'icon' : 'cursor',
                    { hotSpot, width, height, picture, bits });
            },
        },

        /**
         * A new handle to the same picture, the program's to destroy; a
         * shared system icon copies to one too.
         */
        CopyIcon: {
            sig: 'HICON CopyIcon(HICON hIcon)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const raw = wholeAddress(handle);
                const kind = host.handles.typeOf?.(raw) ?? null;
                if (kind === 'icon' || kind === 'cursor')
                {
                    const object = host.handles.resolve?.(raw, kind) ?? null;
                    if (object)
                    {
                        return host.handles.open('icon', { ...object });
                    }
                }
                const standard = kind === null ? standardImage(raw) : null;
                if (standard)
                {
                    return host.handles.open('icon', standard);
                }
                host.setLastError?.(ERROR_INVALID_CURSOR_HANDLE);
                return 0;
            },
        },

        DestroyCursor: {
            sig: 'BOOL DestroyCursor(HCURSOR hCursor)',
            /** @param {number[]} args */
            handler: ([handle])=>(destroyObjectHandle(host, handle >>> 0) ? 1 : 0),
        },

        /**
         * A bitmap copied by GDI, in the form the flags ask (copyBitmap). An
         * icon or cursor copied at the size asked for, zero keeping a side:
         * a new handle with its own bits, stretched where the size changes.
         * LR_COPYDELETEORG lets the original go.
         */
        CopyImage: {
            sig: 'HANDLE CopyImage(HANDLE h, UINT type, int cx, int cy, UINT flags)',
            /** @param {number[]} args */
            handler: ([handle, type, cx, cy, flags])=>{
                if (type >>> 0 === IMAGE_BITMAP)
                {
                    const copy = host.copyBitmap?.(handle >>> 0, cx | 0, cy | 0, flags >>> 0) ?? 0;
                    if (copy !== 0 && (flags & LR_COPYDELETEORG) !== 0)
                    {
                        host.deleteObject?.(handle >>> 0);
                    }
                    return copy;
                }
                const kind = type >>> 0 === IMAGE_ICON ? 'icon'
                    : type >>> 0 === IMAGE_CURSOR ? 'cursor' : null;
                if (kind === null)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                /** @param {string} which */
                const held = which=>{
                    try
                    {
                        return host.handles.resolve?.(handle >>> 0, which) ?? null;
                    }
                    catch {
                        return null;
                    }
                };
                // LoadIcon and LoadCursor make the same picture; either kind is taken.
                const object = held(kind) ?? held(kind === 'icon' ? 'cursor' : 'icon')
                    ?? standardImage(wholeAddress(handle));
                if (!object)
                {
                    return 0;
                }
                const own = iconBits(object, pictureOf?.(handle >>> 0));
                const width = (cx | 0) > 0 ? cx | 0 : own.width;
                const height = (cy | 0) > 0 ? cy | 0 : own.height;
                /** @type {any} */
                const copied = { ...object };
                if (width !== own.width || height !== own.height)
                {
                    const bits = scaleBits(own, width, height);
                    const hotSpot = kind === 'icon' ? { x: width >> 1, y: height >> 1 }
                        : object.hotSpot ?? { x: 0, y: 0 };
                    Object.assign(copied, { width, height, hotSpot, bits,
                        picture: pictureFromBits(bits, hotSpot), standard: undefined });
                }
                const copy = host.handles.open(kind, copied);
                if (copy && (flags & LR_COPYDELETEORG) !== 0)
                {
                    destroyObjectHandle(host, handle >>> 0);
                }
                return copy;
            },
        },

        /**
         * Whether it is an icon, where its hot spot is, and its two bitmaps,
         * new ones the caller owns and deletes: the monochrome mask - twice
         * the height for a monochrome icon, which has no colour bitmap - and
         * the colour at the display's depth.
         */
        GetIconInfo: {
            sig: 'BOOL GetIconInfo(HICON hIcon, PICONINFO piconinfo)',
            /** @param {number[]} args */
            handler: ([handle, out])=>{
                /** @param {string} which */
                const held = which=>{
                    try
                    {
                        return host.handles.resolve?.(handle >>> 0, which) ?? null;
                    }
                    catch {
                        return null;
                    }
                };
                const icon = held('icon');
                const object = icon ?? held('cursor');
                if (!object || wholeAddress(out) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_CURSOR_HANDLE);
                    return 0;
                }
                const hotSpot = object.hotSpot ?? (icon
                    ? { x: (object.width ?? 32) >> 1, y: (object.height ?? 32) >> 1 }
                    : { x: 0, y: 0 });
                const bits = iconBits(object, pictureOf?.(handle >>> 0));
                const maskBitmap = host.bitmapFromBits?.(bits.width,
                    bits.maskHeight ?? (bits.colour ? bits.height : bits.height * 2), 1,
                    bits.mask) ?? 0;
                const colourBitmap = bits.colour
                    ? host.bitmapFromBits?.(bits.width, bits.height, 32, bits.colour) ?? 0 : 0;
                if (maskBitmap === 0)
                {
                    host.divergence?.('GetIconInfo', 'no bitmap can be made here: the mask'
                        + ' and colour bitmaps come back empty');
                }
                const I = ICONINFO.at(guest.pointerSize);
                guest.fill(out, 0, I.SIZE);
                guest.set32(out + I.fIcon, icon ? 1 : 0);
                guest.set32(out + I.xHotspot, hotSpot.x);
                guest.set32(out + I.yHotspot, hotSpot.y);
                guest.setIptr(out + I.hbmMask, maskBitmap);
                guest.setIptr(out + I.hbmColor, colourBitmap);
                return 1;
            },
        },

        DestroyIcon: {
            sig: 'BOOL DestroyIcon(HICON hIcon)',
            /** @param {number[]} args */
            handler: ([handle])=>(destroyObjectHandle(host, handle >>> 0) ? 1 : 0),
        },

        LoadIcon: {
            text: true,
            sig: 'HICON LoadIcon(HINSTANCE hInstance, LPCTSTR lpIconName)',
            handler: ([instance, name], text)=>
                loadResourceObject(host, 'icon', RT_GROUP_ICON, instance, name, text),
        },

        GetScrollInfo: {
            sig: 'BOOL GetScrollInfo(HWND hwnd, int nBar, LPSCROLLINFO lpsi)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, info])=>{
                const record = live(hwnd);
                if (!record || wholeAddress(info) === 0
                    || guest.u32(info + SCROLLINFO.cbSize) !== SCROLLINFO.SIZE)
                {
                    return 0;
                }
                if (isControl(bar))
                {
                    return askBar(record, SBM_GETSCROLLINFO, 0, info, succeeded);
                }
                const mask = guest.u32(info + SCROLLINFO.fMask);
                const held = scrollOf(record, bar);
                if ((mask & SIF_RANGE) !== 0)
                {
                    guest.set32s(info + SCROLLINFO.nMin, [held.min, held.max]);
                }
                if ((mask & SIF_PAGE) !== 0)
                {
                    guest.set32s(info + SCROLLINFO.nPage, [held.page]);
                }
                if ((mask & SIF_POS) !== 0)
                {
                    guest.set32s(info + SCROLLINFO.nPos, [held.pos]);
                }
                if ((mask & SIF_TRACKPOS) !== 0)
                {
                    guest.set32s(info + SCROLLINFO.nTrackPos, [held.trackPos]);
                }
                return 1;
            },
        },

        /**
         * The position is clamped to the range less the page, which is where a
         * thumb can actually sit -- and the return is the position after that
         * clamping rather than the one asked for, because a caller that scrolled
         * past the end needs to know where it ended up.
         */
        SetScrollInfo: {
            sig: 'int SetScrollInfo(HWND hwnd, int nBar, LPCSCROLLINFO lpsi, BOOL redraw)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, info, redraw])=>{
                const record = live(hwnd);
                if (!record || wholeAddress(info) === 0
                    || guest.u32(info + SCROLLINFO.cbSize) !== SCROLLINFO.SIZE)
                {
                    return 0;
                }
                if (isControl(bar))
                {
                    return askBar(record, SBM_SETSCROLLINFO, redraw, info);
                }
                const mask = guest.u32(info + SCROLLINFO.fMask);
                const held = scrollOf(record, bar);
                if ((mask & SIF_RANGE) !== 0)
                {
                    held.min = guest.u32(info + SCROLLINFO.nMin) | 0;
                    held.max = guest.u32(info + SCROLLINFO.nMax) | 0;
                }
                if ((mask & SIF_PAGE) !== 0)
                {
                    held.page = guest.u32(info + SCROLLINFO.nPage) | 0;
                }
                if ((mask & SIF_POS) !== 0)
                {
                    held.pos = guest.u32(info + SCROLLINFO.nPos) | 0;
                }
                return clampScroll(held);
            },
        },

        SetScrollPos: {
            sig: 'int SetScrollPos(HWND hWnd, int nBar, int nPos, BOOL bRedraw)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, position, redraw])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                if (isControl(bar))
                {
                    return askBar(record, SBM_SETPOS, position, redraw);
                }
                const held = scrollOf(record, bar);
                const previous = held.pos;
                held.pos = position | 0;
                clampScroll(held);
                return previous;
            },
        },

        /**
         * The older, pre-SCROLLINFO half of the same state: a range set through
         * one is read through the other, since a program of the era mixes them.
         */
        GetScrollRange: {
            sig: 'BOOL GetScrollRange(HWND hWnd, int nBar, LPINT lpMinPos, LPINT lpMaxPos)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, minOut, maxOut])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                if (isControl(bar))
                {
                    return askBar(record, SBM_GETRANGE, minOut, maxOut, succeeded);
                }
                const held = scrollOf(record, bar);
                if (wholeAddress(minOut) !== 0)
                {
                    guest.set32s(wholeAddress(minOut), [held.min]);
                }
                if (wholeAddress(maxOut) !== 0)
                {
                    guest.set32s(wholeAddress(maxOut), [held.max]);
                }
                return 1;
            },
        },

        SetScrollRange: {
            sig: 'BOOL SetScrollRange(HWND hWnd, int nBar, int nMinPos, int nMaxPos, BOOL bRedraw)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, min, max, redraw])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                if (isControl(bar))
                {
                    // The structure's message, as Windows NT sends it, not SBM_SETRANGE.
                    const info = host.allocate?.(SCROLLINFO.SIZE) ?? 0;
                    if (info === 0)
                    {
                        return 0;
                    }
                    guest.fill(info, 0, SCROLLINFO.SIZE);
                    guest.set32s(info, [SCROLLINFO.SIZE, SIF_RANGE, min, max]);
                    // cold: a range set on a control
                    return askBar(record, SBM_SETSCROLLINFO, redraw, info, ()=>{
                        host.release?.(info);
                        return 1;
                    });
                }
                const held = scrollOf(record, bar);
                held.min = min | 0;
                held.max = max | 0;
                clampScroll(held);
                return 1;
            },
        },

        GetScrollPos: {
            sig: 'int GetScrollPos(HWND hWnd, int nBar)',
            /** @param {number[]} args */
            handler: ([hwnd, bar])=>{
                const record = live(hwnd);
                return !record ? 0
                    : isControl(bar) ? askBar(record, SBM_GETPOS, 0, 0) : scrollOf(record, bar).pos;
            },
        },

        /**
         * Nothing here draws a window's own scroll bars, so there is nothing
         * to show or hide; the call succeeds for a live window, which is all
         * a caller checks.
         */
        ShowScrollBar: {
            sig: 'BOOL ShowScrollBar(HWND hWnd, int wBar, BOOL bShow)',
            /** @param {number[]} args */
            handler: ([hwnd])=>live(hwnd) ? 1 : 0,
        },

        /**
         * Zero when the arrows were already in the state asked for: a caller
         * that tracks its own state counts on the answer to say whether
         * anything changed.
         */
        EnableScrollBar: {
            sig: 'BOOL EnableScrollBar(HWND hWnd, UINT wSBflags, UINT wArrows)',
            /** @param {number[]} args */
            handler: ([hwnd, bar, arrows])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                const bars = (bar | 0) === SB_BOTH ? [SB_HORZ, SB_VERT] : [bar | 0];
                let changed = 0;
                for (const which of bars)
                {
                    const held = scrollOf(record, which);
                    if (held.arrows !== (arrows >>> 0))
                    {
                        held.arrows = arrows >>> 0;
                        changed = 1;
                    }
                }
                return changed;
            },
        },
    });
}

/** The layouts a test asserts against, so a change to one is visible. */
export const OBJECT_LAYOUT = Object.freeze({
    MENUITEMINFO: MENUITEMINFO.at(4),
    SCROLLINFO,
    ACCEL_SIZE,
    SB_HORZ,
    SB_VERT,
    VK_SHIFT,
    VK_CONTROL,
    VK_MENU,
});
