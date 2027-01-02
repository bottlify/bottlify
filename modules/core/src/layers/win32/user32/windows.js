/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The user32 surface a windowed program is built around: its classes, its
 * windows, and the loop that pulls messages out of the queue.
 *
 * This is the bookkeeping half. Nothing here calls the program's own window
 * procedure -- running guest code from inside a host call is the bridge's job,
 * and until that is wired, DispatchMessageA reports what it would have called
 * through `host.dispatch` instead. Everything else is real: a class remembers
 * the procedure address it registered, a window remembers the extra bytes its
 * class asked for, and the queue behaves the way a message loop expects.
 */

import { GuestSpan, checkedSpan } from '../../../system/byte-source.js';
import {
    ANY_WINDOW, QS_KEY, QS_MOUSEBUTTON, WM_PAINT, WM_QUIT, WM_TIMER, keyStateOf, threadIdOf,
} from './messages.js';
import { characterOf } from './keys.js';
import {
    createPaintFunctions, layoutText, offsetArea, subtractAreas,
} from './paint.js';
import { createMessageBoxFunctions } from './msgbox.js';
import { HOVER_SIZE, HOVER_TIME, createSystemColors, createSystemFunctions } from './system.js';
import { createUserWords } from './user-words.js';
import { createObjectFunctions, resourceKey } from './objects.js';
import { POPUP_CLASS, createMenuTracking } from './menu-track.js';
import { createDialogFunctions } from './dialogs.js';
import { createDesktopFunctions } from './desktops.js';
import { createRawInput } from './rawinput.js';
import { createCaret } from './caret.js';
import { createDirectoryListFunctions } from './dlgdir.js';
import { createMdi } from './mdi.js';
import { createWinEventHooks } from './hooks.js';
import {
    MENU_HEIGHT, WS_BORDER, WS_CAPTION, WS_CHILD, WS_CLIPSIBLINGS, WS_DISABLED, WS_THICKFRAME,
    contains,
    createGeometry, createdStyles, edgeFor, frameOf, frameRings, intersect, isEmpty,
} from './frame.js';
import {
    COLOR_3DDKSHADOW, COLOR_3DFACE, COLOR_3DHILIGHT, COLOR_3DSHADOW, COLOR_BTNTEXT,
    DLGWINDOWEXTRA, dialogLongs, HTCLIENT, HTNOWHERE, HTTRANSPARENT, SB_LINEDOWN, SB_ENDSCROLL,
    SB_LINEUP,
    SB_THUMBPOSITION, SB_THUMBTRACK, WM_LBUTTONUP, thumbOf, thumbValue,
    SB_PAGEDOWN, SB_PAGEUP, WM_CTLCOLORBTN, WM_CTLCOLORDLG, WM_CTLCOLOREDIT, WM_CTLCOLORLISTBOX,
    WM_CTLCOLORSCROLLBAR, WM_CTLCOLORSTATIC, WM_ERASEBKGND, WM_GETTEXT, WM_PRINTCLIENT,
    WM_GETTEXTLENGTH, WM_HSCROLL, WM_KILLFOCUS, WM_LBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEWHEEL,
    WM_NCHITTEST, WM_SETFOCUS, WM_SETTEXT, WM_SHOWWINDOW, WM_SYSCOMMAND, WM_VSCROLL,
    createControlProcedures, pointOf,
} from './controls.js';
import {
    readMessage,
    readRect,
    readWindowClass,
    userLayouts,
    writeActivation,
    writeFields,
    writeMessage,
    writeMouseHook,
    writeRect,
    writeSides,
    writeWindowClass, lowLevelBytes,
    BSMINFO, COPYDATASTRUCT, FLASHWINFO, TRACKMOUSEEVENT, structIn,
} from './structs.js';
import {
    carriesText, convertCharacter, crossesAsItCame, oursReads, textAs, toOurs, translated,
} from './unicode.js';
import { DESKTOP_WINDOW, HWND_BROADCAST } from './directory.js';
import { createClassRegistry } from './classes.js';
import { boundsOf, intersectAreas, subtractFromArea } from '../gdi32/rects.js';
import { areaOf } from '../gdi32/regions.js';
import {
    addressParams, addressed, forwarded, halvesOf, lowDword, messageAddress, paramsOf,
    passedOn, pointerWidth, wholeAddress, wholeAnswer, wideOf,
} from '../common/pointers.js';
import { afterWait } from '../after-wait.js';
import { withGuestBlock } from '../common/kept.js';
import { foldName } from '../../../system/text.js';
import { paired } from '../common/text.js';
import { dueAfter } from '../../../system/guest-time.js';

/** @typedef {import('../common/text.js').Text} Text */
/** @typedef {import('../gdi32/rects.js').Rect} Rect */

/** The messages whose wParam is a character code, in the encoding of the procedure. */
const CHARACTER_MESSAGES = new Set([0x0102, 0x0103, 0x0106, 0x0107]);

/** Messages this layer has an opinion about. */
const WM_DESTROY = 0x0002;
const WM_NCDESTROY = 0x0082;
const WM_MOVE = 0x0003;
const WM_SIZE = 0x0005;
/** WM_SIZE's wParam for a plain resize: not minimised, not maximised. */
const SIZE_RESTORED = 0;
const SIZE_MINIMIZED = 1;
const SIZE_MAXIMIZED = 2;
const WM_GETMINMAXINFO = 0x0024;
const WM_WINDOWPOSCHANGED = 0x0047;
/** In WM_WINDOWPOSCHANGED's flags: the client area kept its size, its place. */
const SWP_NOCLIENTSIZE = 0x0800;
/** WM_PARENTNOTIFY, and the style that keeps a child from sending it. */
const WM_PARENTNOTIFY = 0x0210;
const WM_RBUTTONUP = 0x0205;
const WM_CONTEXTMENU = 0x007b;
const WS_EX_NOPARENTNOTIFY = 0x00000004;
const SWP_NOCLIENTMOVE = 0x1000;
/** A minimised or maximised state changed: WM_SIZE told with it whatever the size did. */
const SWP_STATECHANGED = 0x8000;
const SWP_FRAMECHANGED = 0x0020;
/** Where Windows keeps a minimised top-level window: off the screen (WINDOWPLACEMENT). */
const ICON_PLACE = -32000;
const WM_NCCREATE = 0x0081;
const WM_CREATE = 0x0001;
const WM_CLOSE = 0x0010;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_CHAR = 0x0102;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const WM_SYSCHAR = 0x0106;

/** The rest of what DefWindowProc and the frame answer. */
const WM_ACTIVATE = 0x0006;
/** To every top-level window of a program that becomes, or stops being, the active one. */
const WM_ACTIVATEAPP = 0x001c;
const WM_MOUSEACTIVATE = 0x0021;
/** WM_ACTIVATE's wParam: who is being told, and why. */
const WA_INACTIVE = 0;
const WA_ACTIVE = 1;
const WA_CLICKACTIVE = 2;
const WM_CTLCOLOR = 0x0019;
const WM_CTLCOLORMSGBOX = 0x0132;
const WM_STYLECHANGING = 0x007c;
const WM_STYLECHANGED = 0x007d;
const WM_NCCALCSIZE = 0x0083;
const WM_NCPAINT = 0x0085;
/**
 * Sent before WM_ACTIVATE, to the same two windows in the same order: the
 * frame is told to draw itself inactive or active -- the caption's colour,
 * mainly -- before the client is told activation changed at all. wParam is
 * the same TRUE/FALSE a caller of DefWindowProc reads; lParam is unused.
 */
const WM_NCACTIVATE = 0x0086;
const WM_NCMOUSEMOVE = 0x00a0;
/** WM_NCXBUTTONDBLCLK, the last of the frame's mouse messages. */
const WM_NCMOUSELAST = 0x00ad;
const WM_NCLBUTTONDOWN = 0x00a1;
const WM_RBUTTONDOWN = 0x0204;
const WM_MBUTTONDOWN = 0x0207;
const WM_MOUSELAST = 0x020d;
const WM_CANCELMODE = 0x001f;
const WM_KEYFIRST = 0x0100;
const WM_KEYLAST = 0x0108;
const WM_CAPTURECHANGED = 0x0215;
/** Hit-test answers for the frame. */
const HTCAPTION = 2;
const HTMENU = 5;
const HTBORDER = 18;
const HTCLOSE = 20;
const HTVSCROLL = 7;
const HTHSCROLL = 6;
/** WM_MOUSEACTIVATE's answers: whether to activate, and whether the click still goes. */
const MA_ACTIVATE = 1;
const MA_ACTIVATEANDEAT = 2;
const MA_NOACTIVATE = 3;
const MA_NOACTIVATEANDEAT = 4;
/** How far a button's double click is from its press among the messages. */
const DOUBLE_CLICK = 2;
/** The double click's rectangle around the first press. */
const SM_CXDOUBLECLK = 36;
const SM_CYDOUBLECLK = 37;
/** The presses, client and non-client, that activate the window they land in. */
const PRESSES = new Set([WM_LBUTTONDOWN, WM_RBUTTONDOWN, WM_MBUTTONDOWN, 0x020b,
    WM_NCLBUTTONDOWN, 0x00a4, 0x00a7, 0x00ab]);
/** SC_CLOSE: what the close box asks for. */
const SC_CLOSE = 0xf060;
/** The window menu's other three commands, which DefWindowProc carries out as ShowWindow would. */
const SC_MINIMIZE = 0xf020;
const SC_MAXIMIZE = 0xf030;
const SC_RESTORE = 0xf120;
const SC_MOUSEMENU = 0xf090;
const SC_KEYMENU = 0xf100;
const VK_MENU = 0x12;
const VK_F10 = 0x79;
const VK_F4 = 0x73;
const VK_APPS = 0x5d;
const VK_SHIFT = 0x10;
/** WM_CONTEXTMENU's place when the keyboard asked for it: (-1, -1). */
const NO_PLACE = 0xffffffff;
/** A system key message's lParam bit: ALT was down as the key was pressed. */
const ALT_HELD = 0x20000000;
/** A class whose windows have no Close. */
const CS_NOCLOSE = 0x0200;
const [MF_GRAYED, MF_DISABLED] = [0x0001, 0x0002];
const SPACE = 0x20;
/** The keys that open a window's menu when let go alone. */
const MENU_KEYS = new Set([VK_MENU, VK_F10]);
/** SW_RESTORE: back from minimised or maximised. */
const SW_RESTORE = 9;
/** System colours the frame is painted from. */
const COLOR_BACKGROUND = 1;

/**
 * How long, by the guest's clock, a window waiting to paint holds back the
 * desktop's being shown after a draw: a pass a program pumps through takes a
 * few milliseconds, one it never pumps through takes for ever.
 */
const PAINT_HOLD_MS = 250;
const COLOR_ACTIVECAPTION = 2;
const COLOR_INACTIVECAPTION = 3;
const COLOR_CAPTIONTEXT = 9;
const COLOR_APPWORKSPACE = 12;
const COLOR_INACTIVECAPTIONTEXT = 19;
/** A system colour plus one, as a class background names it. */
const SYS_COLOR_BRUSH_LIMIT = 31;
/** The close box in a caption: its size and the gap around it. */
const CLOSE_BOX = 14;
const CLOSE_GAP = 2;

/** The class styles system classes are registered with. */
const CS_VREDRAW = 0x0001;
const CS_HREDRAW = 0x0002;
const CS_DBLCLKS = 0x0008;
const CS_PARENTDC = 0x0080;
const CS_SAVEBITS = 0x0800;
const CS_DROPSHADOW = 0x00020000;

/**
 * The system classes, with their atoms as Windows numbers them, so that
 * `#128` in a dialog template and the atom in a CreateWindowEx both name the
 * same class, and the styles Windows registers them with, as GetClassInfo
 * answers them (Wine's class test, test_styles). The dialog class carries the
 * extra bytes a dialog keeps its procedure and result in. An edit keeps its
 * text in its window's encoding, so its window's procedure read through the
 * other encoding's call is a handle (`keepsEncoding`, class.c test_builtinproc).
 */
const SYSTEM_CLASSES = Object.freeze([
    { name: 'Button', atom: 0x0080, windowExtra: 0, background: 0,
        style: CS_PARENTDC | CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW },
    { name: 'Edit', atom: 0x0081, windowExtra: 0, background: 0, cursor: 32513,
        style: CS_PARENTDC | CS_DBLCLKS, keepsEncoding: true },
    { name: 'Static', atom: 0x0082, windowExtra: 0, background: 0,
        style: CS_PARENTDC | CS_DBLCLKS },
    { name: 'ListBox', atom: 0x0083, windowExtra: 0, background: 0,
        style: CS_PARENTDC | CS_DBLCLKS },
    { name: 'ScrollBar', atom: 0x0084, windowExtra: 0, background: 0,
        style: CS_PARENTDC | CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW },
    { name: 'ComboBox', atom: 0x0085, windowExtra: 0, background: 0,
        style: CS_PARENTDC | CS_DBLCLKS | CS_HREDRAW | CS_VREDRAW },
    { name: '#32770', atom: 0x8002, windowExtra: DLGWINDOWEXTRA, background: COLOR_3DFACE + 1,
        style: CS_SAVEBITS | CS_DBLCLKS },
]);

/**
 * The other classes user32 registers under an atom-numbered name: the menu,
 * the desktop, the task switcher and the icon title. Their windows are this
 * build's own (a menu is not a window here, the desktop is made apart), so a
 * window a program makes of one answers as DefWindowProc, and says so.
 */
const ATOM_CLASSES = Object.freeze([
    { name: '#32768', atom: 0x8000, style: CS_DROPSHADOW | CS_SAVEBITS | CS_DBLCLKS },
    { name: '#32769', atom: 0x8001, style: CS_DBLCLKS },
    { name: '#32771', atom: 0x8003, style: CS_SAVEBITS | CS_HREDRAW | CS_VREDRAW },
    { name: '#32772', atom: 0x8004, style: 0 },
]);

/**
 * The class RealGetWindowClass names for a window whose messages one of
 * these built-in procedures handled, and the messages that set it: a
 * superclass of Button reports Button once Button's procedure has seen its
 * WM_NCCREATE (Wine's class test, test_RealGetWindowClass). ComboLBox is a
 * list box; the message-only window's class sets none.
 *
 * @type {Readonly<Record<string, { real: string, on: number[] }>>}
 */
const REAL_CLASSES = Object.freeze({
    Button: { real: 'Button', on: [0x0081] },
    Edit: { real: 'Edit', on: [0x0081] },
    ComboBox: { real: 'ComboBox', on: [0x0001, 0x0081] },
    ListBox: { real: 'ListBox', on: [0x0001, 0x0081] },
    ComboLBox: { real: 'ListBox', on: [0x0001, 0x0081] },
    ScrollBar: { real: 'ScrollBar', on: [0x0001] },
    Static: { real: 'Static', on: [0x0000, 0x0001, 0x0081] },
    MDIClient: { real: 'MDIClient', on: [0x0000, 0x0001, 0x0081] },
    '#32768': { real: '#32768', on: [0x0081] },
    '#32770': { real: '#32770', on: [0x0000, 0x0001, 0x0081] },
});

/**
 * The classes comctl32 registers on Windows, by the names it gives them:
 * those this build has a control for are registered by it, and the others
 * stand in as windows that answer as DefWindowProc does.
 */
const INERT_CLASSES = Object.freeze(['SysHeader32', 'ToolbarWindow32', 'ReBarWindow32',
    'tooltips_class32', 'msctls_statusbar32', 'msctls_trackbar32', 'msctls_updown32',
    'msctls_progress32', 'msctls_hotkey32', 'SysListView32', 'SysTreeView32', 'ComboBoxEx32',
    'SysTabControl32', 'SysAnimate32', 'SysMonthCal32', 'SysDateTimePick32', 'SysIPAddress32',
    'SysPager', 'NativeFontCtl', 'SysLink']);

/**
 * The classes only Common Controls 6 registers: a window of one is made by
 * its versioned name, or by its plain one under a context that holds that
 * assembly (`host.windowClass`), and by no other.
 */
const VERSION_6_CLASSES = new Set(['SYSLINK']);

/**
 * The standard arrow, as LoadCursor(NULL, IDC_ARROW) names it: the cursor of
 * every system class but the edit's, which is the I-beam above.
 */
const IDC_ARROW = 32512;

/** The hit-test codes of a sizing border, which a child keeps from its parent. */
const HTSIZEFIRST = 10;
const HTSIZELAST = 17;

const WM_SETCURSOR = 0x0020;
const WM_NOTIFYFORMAT = 0x0055;
const NFR_ANSI = 1;
const NFR_UNICODE = 2;

/**
 * Where a host procedure's address is when there is no bridge to hand one
 * out: a range no module is mapped at, spaced by the class atom, so a
 * program that calls it by hand faults where a test can see rather than
 * running somebody's code.
 */
const HOST_PROCEDURE_BASE = 0x7ff00000;
/** DrawText's flags a message box's text is measured with. */
const DT_WORDBREAK = 0x0010;
const DT_NOPREFIX = 0x0800;

/** The accessibility events the window manager raises, about a window or its client area. */
const EVENT_SYSTEM_FOREGROUND = 0x0003;
const EVENT_OBJECT_CREATE = 0x8000;
const EVENT_OBJECT_DESTROY = 0x8001;
const EVENT_OBJECT_FOCUS = 0x8005;
const EVENT_OBJECT_NAMECHANGE = 0x800c;
const EVENT_OBJECT_SHOW = 0x8002;
const OBJID_WINDOW = 0;
const OBJID_CLIENT = -4;
const CHILDID_SELF = 0;

/** The hook types this build calls. */
const WH_CBT = 5;
const WH_KEYBOARD = 2;
const WH_MOUSE = 7;
const WH_GETMESSAGE = 3;
/** The types a hook may be, and those that hear every thread or none. */
const WH_MIN = -1;
const WH_MAX = 14;
const WH_JOURNALRECORD = 0;
const WH_JOURNALPLAYBACK = 1;
const WH_SYSMSGFILTER = 6;
const WH_MSGFILTER = -1;
const WH_KEYBOARD_LL = 13;
const WH_MOUSE_LL = 14;

/**
 * What a low-level mouse hook is told a device's message is: a click, never
 * the double-click the queue may later make of it.
 *
 * @param {'mouse' | 'keyboard'} kind @param {number} message
 */
const lowLevelMessage = (kind, message)=>{
    if (kind === 'mouse')
    {
        switch (message)
        {
            case 0x0203: return 0x0201;
            case 0x0206: return 0x0204;
            case 0x0209: return 0x0207;
            case 0x020d: return 0x020b;
        }
    }
    return message;
};

/**
 * A low-level hook's structure as its process lays it out. The structures are
 * put together as a 32-bit process's, dwords one after another, with a
 * dwExtraInfo of eight bytes last (`lowLevelBytes`): a 32-bit process has its
 * low half, a 64-bit one the whole on an eight-byte boundary - 24 bytes into an
 * MSLLHOOKSTRUCT of 32, 16 into a KBDLLHOOKSTRUCT of 24.
 *
 * @param {number} type  WH_MOUSE_LL or WH_KEYBOARD_LL
 * @param {Uint8Array} bytes @param {boolean} wide
 */
export const lowLevelLayout = (type, bytes, wide)=>{
    if (!wide)
    {
        return bytes.subarray(0, bytes.length - 4);
    }
    const extraFrom = bytes.length - 8;
    const extraAt = type === WH_MOUSE_LL ? 24 : 16;
    const laid = new Uint8Array(extraAt + 8);
    laid.set(bytes.subarray(0, extraFrom));
    laid.set(bytes.subarray(extraFrom), extraAt);
    return laid;
};

/**
 * The MSLLHOOKSTRUCT or KBDLLHOOKSTRUCT a device's message is shown to a
 * low-level hook with. A keyboard hook is told which shift, control or alt:
 * the right shift by its scan code, the right control and alt by the
 * extended flag. A mouse hook is told where the cursor is and, for the wheel
 * and the extra buttons, the high word the message carries.
 *
 * @param {'mouse' | 'keyboard'} kind
 * @param {{ message: number, wParam: number, lParam: number, time?: number,
 *     x?: number, y?: number }} message
 */
const lowLevelStructure = (kind, message)=>{
    const time = (message.time ?? 0) >>> 0;
    if (kind === 'mouse')
    {
        const WM_MOUSEHWHEEL = 0x020e;
        const carries = [WM_MOUSEWHEEL, WM_MOUSEHWHEEL, 0x020b, 0x020c, 0x020d]
            .includes(message.message);
        return lowLevelBytes([(message.x ?? 0) >>> 0, (message.y ?? 0) >>> 0,
            carries ? (message.wParam & 0xffff0000) >>> 0 : 0, 0, time]);
    }
    const LLKHF_EXTENDED = 0x01, LLKHF_ALTDOWN = 0x20, LLKHF_UP = 0x80;
    const VK_CONTROL = 0x11, RIGHT_SHIFT_SCAN = 0x36;
    const scan = (message.lParam >>> 16) & 0xff;
    const extended = ((message.lParam >>> 24) & 1) !== 0;
    let vk = message.wParam & 0xff;
    if (vk === VK_SHIFT)
    {
        vk = scan === RIGHT_SHIFT_SCAN ? 0xa1 : 0xa0;
    }
    else if (vk === VK_CONTROL)
    {
        vk = extended ? 0xa3 : 0xa2;
    }
    else if (vk === VK_MENU)
    {
        vk = extended ? 0xa5 : 0xa4;
    }
    const flags = (extended ? LLKHF_EXTENDED : 0)
        | (((message.lParam >>> 29) & 1) !== 0 ? LLKHF_ALTDOWN : 0)
        | ((message.lParam >>> 31) !== 0 ? LLKHF_UP : 0);
    return lowLevelBytes([vk, scan, flags, time]);
};
const GLOBAL_ONLY_HOOKS = [WH_JOURNALRECORD, WH_JOURNALPLAYBACK, WH_SYSMSGFILTER, WH_KEYBOARD_LL,
    WH_MOUSE_LL];
const ERROR_INVALID_HOOK_HANDLE = 1404;
/** How long, in milliseconds, input waits for another thread's low-level hook: Windows' default. */
const LOW_LEVEL_HOOKS_TIMEOUT = 300;
const ERROR_INVALID_HOOK_FILTER = 1426;
const ERROR_INVALID_FILTER_PROC = 1427;
const ERROR_HOOK_NEEDS_HMOD = 1428;
const ERROR_GLOBAL_ONLY_HOOK = 1429;
/** A keyboard hook's codes: the message is being taken, or only looked at. */
const HC_ACTION = 0;
const HC_NOREMOVE = 3;
/** The CBT hook's codes: what is about to happen, which it may forbid. */
const HCBT_MINMAX = 1;
const HCBT_CREATEWND = 3;
const HCBT_DESTROYWND = 4;
const HCBT_ACTIVATE = 5;
/** Hook calls one thread may be inside at once; a deeper one is passed over, as Wine passes it. */
const HOOK_DEPTH = 25;
const HCBT_SYSCOMMAND = 8;
const HCBT_SETFOCUS = 9;

/** TranslateMessage answers for exactly these, translated or not. */
const KEY_MESSAGES = new Set([WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP]);

/**
 * A text cut to `room` as Windows cuts a caption that does not fit
 * (DT_END_ELLIPSIS): the longest start of it that leaves room for "...",
 * then the dots -- or as many of them as fit. Whole when it fits.
 *
 * @param {string} text @param {number} room @param {(text: string) => number} width
 */
export function endEllipsis(text, room, width){
    if (width(text) <= room)
    {
        return text;
    }
    let kept = text.length;
    while (kept > 0 && width(`${text.slice(0, kept)}...`) > room)
    {
        kept--;
    }
    if (kept > 0)
    {
        return `${text.slice(0, kept)}...`;
    }
    let dots = '...';
    while (dots.length > 0 && width(dots) > room)
    {
        dots = dots.slice(1);
    }
    return dots;
}

/**
 * Notes what a window procedure has been handed, until it gives it back.
 *
 * A procedure that never returns stops the thread pumping the queue, and with
 * it everything the program does -- and it does so invisibly. The call log
 * writes a call when it answers, so the one call holding the machine is the one
 * call missing from it; the report of a stall names the thread and the function
 * but not the message, which is the only part that says what the program was
 * asked to do.
 *
 * @template T
 * @param {Pick<WindowHost, 'dispatching'>} host
 * @param {{ hwnd: number, message: number }} message
 * @param {T} answer   What the procedure gave back: a promise, or a value.
 * @returns {T}
 */
export function watchDispatch(host, message, answer){
    const open = host.dispatching;
    // A procedure that answered without suspending has already returned; only a
    // promise leaves the call open.
    if (!open || typeof (/** @type {any} */ (answer))?.then !== 'function')
    {
        return answer;
    }
    const handed = spareCalls.pop() ?? openCall();
    handed.hwnd = message.hwnd >>> 0;
    handed.message = message.message >>> 0;
    handed.at = import.meta.BOTTLIFY_DIAGNOSTICS !== false ? Date.now() : 0;
    handed.open = open;
    open.push(handed);
    /** @type {any} */ (answer).then(handed.over, handed.over);
    return answer;
}

/**
 * A dispatched call that waits, and what takes it away: kept for the next one that does.
 *
 * @typedef {{ hwnd: number, message: number, at: number, open: any[],
 *     over: () => void }} OpenCall
 */
/** @type {OpenCall[]} */
const spareCalls = [];
/** @type {any[]} */
const NONE_OPEN = [];
/** A message sent as SendMessage sends one: waited for, nothing past its dwords.
 * @type {{ kind?: number, timeout?: number, callback?: number, data?: number,
 *     wide?: import('../common/pointers.js').WideParams }} */
const AS_SENT = Object.freeze({});

/** @returns {OpenCall} */
function openCall(){
    const handed = { hwnd: 0, message: 0, at: 0, open: NONE_OPEN, over: ()=>{
        const { open } = handed;
        // Moved down by hand: `splice` answers a list of what it took.
        for (let at = open.indexOf(handed); at < open.length - 1; at++)
        {
            open[at] = open[at + 1];
        }
        open.length--;
        handed.open = NONE_OPEN;
        spareCalls.push(handed);
    } };
    return handed;
}

/** The one style bit that changes what a window is rather than how it looks. */
const WS_VISIBLE = 0x10000000;

/** Every ShowWindow command shows the window; this one alone hides it. */
const SW_HIDE = 0;
const SW_SHOW = 5;
const SW_MINIMIZE = 6;
const SW_SHOWNA = 8;
/** SW_MAXIMIZE as well: the one command that maximises. */
const SW_SHOWMAXIMIZED = 3;
/** The show commands that leave the window minimised. */
const MINIMISING = new Set([2, SW_MINIMIZE, 7]);
/** The show commands that bring a minimised window back: SW_SHOWNORMAL, SW_RESTORE, SW_SHOWDEFAULT. */
const RESTORING = new Set([1, 9, 10]);
/**
 * The commands that bring a minimised window back: those, and showing it
 * maximised or without activating it. SW_SHOW and SW_SHOWNA leave it as it
 * is (msg.c test_ShowWindow).
 */
const RESTORED_BY = new Set([...RESTORING, 3, 4, 0xcc]);
const WS_MINIMIZE = 0x20000000;
const WS_MAXIMIZE = 0x01000000;
const WS_MAXIMIZEBOX = 0x00010000;
const WS_EX_TOPMOST = 0x00000008;

/**
 * The fields of a window's record its state on the screen is read from
 * (`stateOf`): a change to any of them is told to the run.
 */
const TRACKED_FIELDS = ['x', 'y', 'width', 'height', 'style', 'exStyle', 'parent', 'owner',
    'title', 'frameless', 'regionBox', 'menu', 'ncFrame', 'id'];
const WS_POPUP = 0x80000000;
const WS_EX_MDICHILD = 0x00000040;
const ERROR_INVALID_MENU_HANDLE = 1401;
/** What a call answering with a region says of it. */
const REGION_ERROR = 0;
const NULLREGION = 1;
const SIMPLEREGION = 2;
const COMPLEXREGION = 3;

/** Painted only once the siblings beneath it have been: a label over a picture. */
const WS_EX_TRANSPARENT = 0x20;
/** A floating toolbar: never handed the activation another window gave up. */
const WS_EX_TOOLWINDOW = 0x00000080;
const WS_CLIPCHILDREN = 0x02000000;
/** A layered window is one only once CreateWindowEx has shown the CBT hook the window. */
const WS_EX_LAYERED = 0x00080000;
/** RedrawWindow's flags for a window painted again whole, its children too. */
const RDW_INVALIDATE = 0x0001;
const RDW_ERASE = 0x0004;
const RDW_ALLCHILDREN = 0x0080;
const RDW_FRAME = 0x0400;
/** The ShowWindow commands that leave activation where it is. */
const SHOW_WITHOUT_ACTIVATING = new Set([SW_HIDE, 4, 6, 7, 8]);

/** The coordinate that asks the system to choose one. */
const CW_USEDEFAULT = 0x80000000;

/**
 * Where a window whose position the system chose ends up. Windows cascades
 * these across the desktop; there is no desktop to cascade across yet, so they
 * are fixed and will move to whatever owns screen metrics.
 */
const DEFAULT_ORIGIN = 0;
const DEFAULT_WIDTH = 640;
const DEFAULT_HEIGHT = 480;

/** The desktop's style: shown, and clipping what is drawn on it to itself. */
const DESKTOP_STYLE = 0x96000000;

/** GetWindowLong / SetWindowLong indices: negative ones name a field. */
const GWL_WNDPROC = -4;
const GWL_HINSTANCE = -6;
const GWL_HWNDPARENT = -8;
const GWL_ID = -12;
const GWL_STYLE = -16;
const GWL_EXSTYLE = -20;
const GWL_USERDATA = -21;
/** Those a 64-bit process reads and sets by the LongPtr calls alone: each is a pointer's size. */
const GWLP_ALONE = new Set([GWL_WNDPROC, GWL_HINSTANCE, GWL_HWNDPARENT]);
const WINDOW_FIELDS = new Set([...GWLP_ALONE, GWL_ID, GWL_STYLE, GWL_EXSTYLE, GWL_USERDATA]);

/** PeekMessage's wRemoveMsg is a flag word; PM_NOREMOVE is the absence of this. */
const PM_REMOVE = 1;

/** What MsgWaitForMultipleObjects answers, in kernel32's terms. */
const WAIT_OBJECT_0 = 0;
const WAIT_TIMEOUT = 0x102;
const WAIT_FAILED = 0xffffffff;
const INFINITE = 0xffffffff;

/**
 * The kernel objects whose signal a poll reads the same for every thread -- a
 * thread's is having ended -- where a mutex is owned by one, and a wait on a
 * process hands the machine to it.
 */
const POLLED_KINDS = new Set(['event', 'semaphore', 'timer', 'thread']);

/** How many handles a wait takes: MsgWaitForMultipleObjects one fewer, the input's place. */
const MAXIMUM_WAIT_OBJECTS = 64;

/** The parent a message-only window is made with. */
const HWND_MESSAGE = 0xfffffffd;

/** PeekMessage takes this where a window goes to mean "thread messages only". */
const HWND_THREAD_MESSAGES = 0xffffffff;

/** What PostThreadMessage reports for an identifier that names no thread. */
const ERROR_INVALID_THREAD_ID = 1444;
const ERROR_INVALID_PARAMETER = 87;
const ERROR_CLASS_DOES_NOT_EXIST = 1411;
const ERROR_CANNOT_FIND_WND_CLASS = 1407;
const ERROR_CLASS_HAS_WINDOWS = 1412;
const ERROR_INVALID_HANDLE = 6;
/** GetScrollBarInfo's objects: a window's own bars, and a scroll bar control's client area. */
const OBJID_HSCROLL = -6;
const OBJID_VSCROLL = -5;
/** SCROLLBARINFO: cbSize, rcScrollBar, dxyLineButton, xyThumbTop, xyThumbBottom, reserved, rgstate[6]. */
const SCROLLBARINFO_SIZE = 60;
const STATE_SYSTEM_UNAVAILABLE = 0x1;
const STATE_SYSTEM_INVISIBLE = 0x8000;
/** EnableScrollBar's arrows: the left or up one, the right or down one, both. */
const ESB_DISABLE_LTUP = 1;
const ESB_DISABLE_RTDN = 2;
const ESB_DISABLE_BOTH = 3;
const SBS_VERT_STYLE = 0x0001;
const WS_HSCROLL_STYLE = 0x00100000;
const WS_VSCROLL_STYLE = 0x00200000;
/** FLASHWINFO.dwFlags: the caption is what flashes here. */
const FLASHW_CAPTION = 0x1;
/** A pointer the call was to write through, and could not. */
const ERROR_NOACCESS = 998;
/** Another thread's window, which only its own may destroy. */
const ERROR_ACCESS_DENIED = 5;
const ERROR_INVALID_WINDOW_HANDLE = 1400;
const ERROR_INVALID_INDEX = 1413;
const ERROR_TLW_WITH_WSCHILD = 1406;

/**
 * InSendMessageEx's answer: how the message being handled was sent from
 * another thread, and whether ReplyMessage has answered it yet.
 */
const ISMEX_NOSEND = 0;
const ISMEX_SEND = 1;
const ISMEX_NOTIFY = 2;
const ISMEX_CALLBACK = 4;
const ISMEX_REPLIED = 8;

/**
 * The message whose block a sender in another process lends the receiver:
 * a COPYDATASTRUCT, then the bytes it points at.
 */
const WM_COPYDATA = 0x004a;
/** WM_PRINT and what of the window it asks for, in lParam. */
const WM_PRINT = 0x0317;
const PRF_CHECKVISIBLE = 0x01;
const PRF_NONCLIENT = 0x02;
const PRF_CLIENT = 0x04;
const PRF_ERASEBKGND = 0x08;
const PRF_CHILDREN = 0x10;
const PRF_OWNED = 0x20;
/** The longest text a message carries to another process, in characters. */
const MAX_CARRIED_TEXT = 0x10000;

/** TrackMouseEvent's request, its flags, and the messages its tracking posts. */
const TME_HOVER = 0x00000001;
const TME_LEAVE = 0x00000002;
const TME_NONCLIENT = 0x00000010;
const TME_QUERY = 0x40000000;
const TME_CANCEL = 0x80000000;
const HOVER_DEFAULT = 0xffffffff;
const WM_NCMOUSEHOVER = 0x02a0;
const WM_MOUSEHOVER = 0x02a1;
const WM_NCMOUSELEAVE = 0x02a2;
const WM_MOUSELEAVE = 0x02a3;
/** The queue's key for the hover asked for later: there is one tracking. */
const HOVER_KEY = 'TrackMouseEvent';
/** The MK_ bits of a mouse message's wParam, by the virtual key each reads. */
const MOUSE_KEYS = Object.freeze([[0x01, 0x0001], [0x02, 0x0002], [0x10, 0x0004],
    [0x11, 0x0008], [0x04, 0x0010], [0x05, 0x0020], [0x06, 0x0040]]);

const LAST_ATOM = 0xffff;
/** Atoms below are integral: "#<number>" names the atom that number is. */
const FIRST_STRING_ATOM = 0xc000;

/**
 * The integral atom a name spells, "#1234" being 1234, or null.
 *
 * @param {string} name
 */
const integralAtom = name=>{
    const spelled = /^#(\d+)$/.exec(name);
    const value = spelled ? Number(spelled[1]) : 0;
    return value > 0 && value < FIRST_STRING_ATOM ? value : null;
};

/** Windows caps a class name here, and a name is the only thing we scan for. */
const MAX_CLASS_NAME = 256;

/** Nothing bounds a window title, so something has to. */
const MAX_WINDOW_TEXT = 1 << 16;

/**
 * @typedef {Object} DispatchedMessage
 * @property {number} hwnd
 * @property {number} message
 * @property {number} wParam
 * @property {number} lParam
 * @property {boolean} [unicode]  whether its text is wide (`unicode.js`)
 * @property {import('../common/pointers.js').WideParams} [wide]  its WPARAM and LPARAM as a 64-bit
 *     caller passed them, where the dwords do not say them
 */

/**
 * @typedef {Object} WindowService
 * @property {(hdc: number) => void} refreshContext
 *           Brings a device context a program holds up to where its window
 *           now is, and what of it now shows, before it draws.
 * @property {() => { hwnd: string, x: number, y: number, width: number, height: number,
 *            rect: { left: number, top: number, right: number, bottom: number },
 *            client: { left: number, top: number, right: number, bottom: number },
 *            visible: boolean, className: string, title: string, parent: string | null,
 *            child: boolean, id: number, thread: number | null, style: string,
 *            exStyle: string }[]} list
 *           Every live window, children included: a dialog is its controls, and
 *           a report that shows the frame and not the button under the pointer
 *           says nothing about what a click would reach.
 * @property {(hwnd: number) => { left: number, top: number, right: number,
 *     bottom: number } | null} clientRect
 *           One window's client rectangle on the screen, or null for a handle
 *           that names none: GetClientRect's size at ClientToScreen's origin,
 *           for the callers outside this layer that must answer a size a
 *           program asked for as zero -- a back buffer's, which means exactly
 *           this rectangle -- or place a picture inside a window.
 * @property {(thread: unknown) => number | Promise<number>} modalPump
 *           What COM's modal loop runs for a thread waiting on another apartment.
 * @property {(hwnd: number) => { hwnd: number, rect: Rect } | null} surfaceOf
 *           The top-level window whose surface a window draws on, and where it is.
 * @property {() => { hwnd: number, rect: Rect, shown: boolean,
 *     shape: readonly Rect[] }[]} surfaces
 *           The top-level windows bottom to top, for the screen to be composed of.
 * @property {(hwnd: number) => boolean} windowExists  A hidden window still exists.
 * @property {(hwnd: number) => boolean} shownWindow
 *           Whether a window and every ancestor of it is shown; false for no window.
 * @property {(hwnd: number, x: number, y: number, width: number, height: number,
 *     how?: { announce?: boolean }) => boolean} place
 * @property {(hwnd: number) => void} cover
 *           Makes a window the one a full-screen device presents into, its
 *           frame taking no room.
 * @property {() => number} active
 *           The active top-level window -- what GetForegroundWindow answers --
 *           or zero while there is none.
 * @property {(listener: (hwnd: number) => void) => void} [whenActivationMoves]
 *           Tells the window the program activated, now and as it moves; zero
 *           while there is none and `active` answers by which are shown.
 * @property {() => boolean} deactivated
 *           Whether the application was last told WM_ACTIVATEAPP(0): from
 *           then until WM_ACTIVATEAPP(1) it is not the active application,
 *           whichever of its windows the program activates meanwhile.
 * @property {() => number} deactivations
 *           How many times the application has been told WM_ACTIVATEAPP(0),
 *           for a caller that looks only now and then and must still learn
 *           of a deactivation that came and went in between.
 * @property {(event: import('./rawinput.js').RawInputEvent) => void} rawInput
 *           One event of the mouse or the keyboard as the device reported it,
 *           posted as WM_INPUT to whoever registered for that device.
 * @property {(usage: number, flags: number, thread?: unknown) => number | Promise<number>}
 *     [claimRawInput]
 *           DirectInput 8 holding the mouse (usage 2) or the keyboard (6):
 *           registered for raw input to its hidden DIEmWin window, whose
 *           handle is answered.
 * @property {(usage: number) => void} [releaseRawInput]
 *           That device let go of: its collection unregistered.
 * @property {(hwnd: number, options: { thread: unknown,
 *     first?: import('./dialogs.js').ModalHook }) => number | Promise<number>} modalLoop
 *           Runs a dialog another library made as DialogBox runs one, on the
 *           thread named, each message offered to `first` before the dialog
 *           manager: what a property sheet's own loop is on Windows.
 * @property {(dc: any) => void} drawn
 *           Whether a window on the screen is still to paint what it was asked
 *           to: the screen is half drawn, and the window manager shows it once
 *           the pass is over rather than now.
 */

/**
 * @typedef {Object} WindowHost
 * @property {import('../devices.js').VideoCard} [videoCard]  The machine's; absent, one not known.
 * @property {number} [pointerSize]  8 in a 64-bit process, whose structures
 *     have their pointers, handles and message parameters eight bytes wide.
 * @property {number} [processId]  The running process's identifier, which
 *           GetWindowThreadProcessId reports for this process's windows.
 * @property {ReturnType<typeof import('./directory.js').createWindowDirectory>} directory
 *           The run's windows (`directory.js`): where a window handle comes
 *           from, and how a window of another process is found, described and
 *           posted to.
 * @property {{ width: number, height: number, bitsPerPixel: number }} [screen]
 *           The display every system metric is derived from.
 * @property {any} [registry]  The run's registry hive, where SystemParametersInfo
 *           keeps the user's settings.
 * @property {{ width: number, height: number, bits: Uint8Array } | null} [desktopPicture]
 *           What the desktop shows where no window is, in place of its colour:
 *           32 bits a pixel, top row first, scaled to the screen.
 * @property {() => any} [dc]
 *           The device-context service painting takes its DCs from.
 * @property {any} [draw]
 *           The window manager's own drawing over a device context: fills,
 *           text, the selected font's measure. Absent with `dc`.
 * @property {(region: number) => ({ left: number, top: number, right: number,
 *           bottom: number } | null)} [regionBox]
 *           The rectangle a GDI region holds, for the calls that name an area
 *           by a region.
 * @property {(region: number, rect: any) => boolean} [setRegion]
 *           Makes a GDI region hold a rectangle, for GetUpdateRgn.
 * @property {(region: number) => void} [deleteRegion]
 *           Deletes a GDI region the system took from GetDCEx.
 * @property {(dc?: any) => void} [present]
 *           Shows the desktop: once a paint pass has finished, and what a program drew
 *           through a context of the screen.
 * @property {(delay: number, fire: () => void) => boolean} [later]
 *           Runs `fire` once `delay` milliseconds of the guest's clock have
 *           passed, whatever the program's threads are doing; false when
 *           there is no such clock.
 * @property {(name: string, handler: (message: DispatchedMessage) => number | Promise<number>)
 *     => number} [registerProcedure]
 *           An address a program can call a host-side window procedure
 *           through. Absent in a build with no bridge, and then the address
 *           is one nothing in the guest can reach.
 * @property {(controlHost: any, toolkit: any,
 *     register: (definition: { name: string, procedure: any,
 *         windowExtra?: number, background?: number }) => void) => void} [registerControls]
 *           Where the common controls put their classes, as built-in as the
 *           ones here: handed the host and the drawing helpers the system
 *           classes paint with, and the function that files a class under its
 *           name. Absent in a build with no common controls, and then a
 *           program that makes one gets no window for it.
 * @property {(name: string) => ({ versioned: string, major: number } | null)} [windowClass]
 * @property {(name: string | null) => number} [moduleHandle]
 *           A loaded module's handle by name, the program's own for null:
 *           what a class's module is told apart by. Absent, every handle is 0.
 * @property {(himl: number) => ({ cx: number, cy: number } | null)} [imageListSize]
 *           An image list's image size, comctl32's, for a version 6 button.
 *           The class a window class name is under the running thread's
 *           activation context: its versioned name and the major version of
 *           the assembly that registers it, or null when no context
 *           redirects it. Absent, no name is redirected.
 * @property {import('../common/guest.js').Guest} guest
 * @property {(address: number, length: number) => boolean} [canWrite]
 *           Whether the guest may write there; without it every address is
 *           taken to be writable.
 * @property {(address: number) => { base: number, size: number } | null} [regionAt]
 *           The region an address sits in, from the memory layer's map: the
 *           `va_list` window wvsprintfA reads stops at its end.
 * @property {{ open: (type: string, object: any) => number,
 *              close: (handle: number) => any,
 *              typeOf?: (handle: number) => string | null,
 *              resolve?: (handle: number, type: string) => any }} handles
 *           typeOf names the kind of object a handle is, which decides how a
 *           wait that also watches the queue can hold it; resolve hands back
 *           the object, and throws for a handle of another kind.
 * @property {ReturnType<typeof import('./messages.js').createMessageQueue>} queue
 *           Where messages come from, including the ones the input layer posts.
 * @property {{ hwnd: number, message: number, at: number }[]} [dispatching]
 *           Where a window procedure that has not returned is noted, for
 *           whoever is measuring. Absent in a build that is not.
 * @property {(message: DispatchedMessage) => void} [trace]
 *           Told every message a window procedure is about to receive,
 *           whoever sends it: the queue, a SendMessage, this layer itself.
 *           What a program does on a message is decided in its procedure,
 *           and its calls into this library say what it asked, never what
 *           it was told.
 * @property {(text: string) => void} [traceActivation]
 *           Told each activation this layer decides: the window asked for,
 *           the one active before, and whether its thread answers here --
 *           what the messages it then sends cannot say when none is sent.
 * @property {(wndProc: number, message: DispatchedMessage, thread?: unknown,
 *           guarded?: boolean) => number} dispatch
 *           Runs a window procedure. One line from being the bridge's callback.
 *           A caller that has awaited names the thread whose call it answers;
 *           `guarded` calls it inside a frame of the host's own that ends the
 *           call answering zero on an exception the procedure leaves
 *           (`kernel32/dllentry.js`).
 * @property {(entry: number, args: number[], thread?: unknown) => number} [call]
 *           Runs any guest routine with the arguments it declares -- a hook
 *           procedure. Absent in a build with no bridge, and then no hook is
 *           ever called.
 * @property {(own: ArrayLike<number | bigint>, entry: number,
 *     args: ArrayLike<number | bigint>) => any} [goOn]  The bridge's `goOn`.
 * @property {() => unknown} [callerThread]
 *           Whose call is being handled, read before an await for `dispatch`
 *           afterwards. Absent in a build with no bridge, and then unnamed.
 * @property {<T>(thread: unknown, fn: () => T) => T} [answering]
 *           Runs `fn` as the call of `thread`: what it reads as its caller,
 *           and what it calls back into the guest, are that thread's.
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {boolean} [unattended]
 *           Nobody is at the screen: a modal dialog waiting for input is
 *           answered by `answer`, or with its default button.
 * @property {(dialog: import('./dialogs.js').UnattendedDialog)
 *     => number | Promise<number>} [answer]
 * @property {() => boolean} [faultReported]
 *           Whether the process has reported a fault (`fatal.js`).
 * @property {(notice: { text: string, caption: string, type: number }) => void} [fatal]
 *           Told of a box that reports the program is going down.
 * @property {(listener: (thread: any) => void) => void} [onThreadEnd]
 * @property {(id: number) => boolean} [threadExists]
 *           Whether a thread identifier names a thread of this process, which
 *           is the whole of what PostThreadMessage validates. Absent in a build
 *           with no scheduler behind it, which then only refuses zero.
 * @property {(id: number) => boolean} [processExists]
 *           Whether a process identifier names a running process, which
 *           AllowSetForegroundWindow validates. Absent, every id is taken.
 * @property {(code: number) => void} [setLastError]
 *           Where a refusal leaves its reason, for the caller that asks why.
 * @property {() => any} park   Stops the caller; returns the parked token.
 * @property {(instance: number, id: number) => string | null} [loadString]
 *           A string out of a module's resources. Absent in a build with no
 *           loader behind it, which answers as a module with no string table.
 * @property {(instance: number, type: number, name: number | string) => unknown} [findResource]
 *           Whether a module carries a resource of that type and name: what
 *           decides if a cursor or icon a program loads out of its own image
 *           exists. Absent for the same reason, and then none does.
 * @property {(instance: number) => number} [moduleBase]
 *           Where a module is mapped, which with a resource's own offset is
 *           the address of its bytes -- a dialog template is read in place.
 * @property {(info: number, bits: number) => number} [bitmapFromDib]
 *           A bitmap for the display made from a packed DIB in guest memory
 *           (its header and colours at `info`, its pixels at `bits`), as
 *           CreateDIBitmap on a screen context makes one; zero when it cannot.
 * @property {(info: number, bits: number) => number} [sectionFromDib]
 *           The same DIB as a section of its own depth and colours, as LoadImage
 *           with LR_CREATEDIBSECTION makes one.
 * @property {(handle: number) => { width: number, height: number } | null} [bitmapSize]
 *           A GDI bitmap's size, or null for a handle that is no bitmap: the
 *           size a bitmap caret and an icon made from bitmaps take.
 * @property {(handle: number) => { width: number, height: number,
 *     bgra: Uint8Array } | null} [bitmapPixels]
 *           A GDI bitmap's pixels, top row first, four bytes each in blue,
 *           green, red and a fourth byte: what CreateIconIndirect copies.
 *           Absent, an icon made from bitmaps has its size and no picture.
 * @property {(width: number, height: number, bitCount: number,
 *     pixels: Uint8Array) => number} [bitmapFromBits]
 *           A new device bitmap of bits in CreateBitmap's layout: the mask and
 *           colour GetIconInfo hands out. Absent, both come back empty.
 * @property {(handle: number, width: number, height: number,
 *     flags: number) => number} [copyBitmap]
 *           CopyImage of a bitmap, GDI's to make. Absent, no bitmap is copied.
 * @property {(handle: number) => void} [deleteObject]
 *           DeleteObject, for CopyImage's LR_COPYDELETEORG on a bitmap.
 * @property {import('../kernel32/files.js').FileSystem} [files]
 *           The volume every file call uses, which an image loaded from a
 *           file is read from. Absent, no file is there to load.
 * @property {{ text: string | null, version: number }} [pasteboard]
 *           What the host last pasted, with a version that rises on every
 *           paste: the clipboard's contents until a program empties it.
 * @property {(hwnd: number) => void} [created]
 *           A window now exists. Whoever delivers input needs to know.
 * @property {(bytes: number) => number} [allocate]
 *           Guest memory for a CREATESTRUCT. Absent in a build with no heap,
 *           and then a window is made without telling its procedure -- which
 *           is what this used to do always.
 * @property {(address: number) => void} [release]
 * @property {(address: number) => { size: number, capacity: number } | null} [block]
 *           A block of the process heap an address starts: an edit's text buffer.
 * @property {(thread?: any, deadline?: number) => Promise<void>} idle
 *           Settles as the queue may be looked at again; `deadline`, on the guest's clock, is
 *           when the thread's call gives up, Infinity for never.
 * @property {(args: number[], thread: number, slot: { event?: any }) => any}
 *           [waitForObjectsOrInput]
 *           A wait kernel32 holds on `count` handles and the thread's input: its
 *           answer `count` is input (`inputArrived` set it).
 * @property {(thread: number, event: any) => void} [inputArrived]
 *           Input came to a thread waiting in `waitForObjectsOrInput`.
 * @property {(args: number[]) => number | Promise<number>} [waitForObjects]
 *           kernel32's WaitForMultipleObjects, by its own arguments. What a
 *           wait that also watches the queue defers the handles to; absent, a
 *           wait on handles fails and a wait on the queue alone still works.
 * @property {() => number} [timeNow]  `now` brought up to the host's clock.
 * @property {() => number} [now]
 *           The guest's clock in milliseconds, for a wait with a deadline.
 * @property {(service: WindowService) => void} [windowService]
 *     Handed the two things the rest of the machine needs from the windows:
 *     a reader of every top-level window's rectangle, for a diagnostic -- the
 *     window is the space a program declares its cursor in, and a cursor that
 *     lands short of where it was aimed is that rectangle disagreeing with the
 *     picture -- and a way to place a window as the system would, which a
 *     fullscreen device has to do to the window it presents into.
 * @property {() => { x: number, y: number }} [cursor]
 *           Where the pointer is. Absent in a build with no input, and then
 *           the answer is the origin.
 * @property {(listener: (x: number, y: number) => void) => void} [whenCursorMoves]
 * @property {(listener: () => void) => void} [whenTurns]  Called as each turn of the run
 *           begins.
 *           Tells the listener where the pointer is, now and at every move, for the
 *           guest's own GetCursorPos (`user-words.js`).
 * @property {boolean | string[]} [userWords]  Which calls answer from words in the guest.
 * @property {number} [timeStampMhz]  The rate the program's `rdtsc` counts at, in MHz.
 * @property {import('./user-words.js').CodeBytes} [allocateCode]  Pages for guest code.
 * @property {(address: number, expected: number, value: number) => number} [compareExchangeU32]
 * @property {(address: number, bytes: number) => Int32Array | null} [wordsOver]
 * @property {(key: number) => number} [keyState]
 *           Whether a virtual key is down, as GetKeyState reports it: the
 *           high bit set while it is held. Absent means nothing is pressed,
 *           which is the one safe wrong answer.
 * @property {(key: number) => number} [asyncKeyState]
 *           Whether a virtual key is down and whether it has gone down since
 *           the last call, as GetAsyncKeyState reports it: the high bit held,
 *           the low bit pressed since the previous read, which the read
 *           clears. Absent means nothing is pressed.
 * @property {(into?: Uint8Array) => Uint8Array | null} [keyboardState]
 *           256 bytes, one per virtual key, as GetKeyboardState fills its
 *           caller's array: the high bit down and the low bit the toggle for
 *           CapsLock, NumLock and ScrollLock. Absent means no keyboard, and
 *           then the caller's array is zeroed.
 * @property {() => void} [modeSet]  Told as the display's size or depth is set.
 * @property {(rect: { left: number, top: number, right: number,
 *           bottom: number } | null) => void} [clipCursor]
 *           The cursor space a program declares with ClipCursor, forwarded to
 *           the input layer so it can scale pointer motion into it. Null
 *           releases the cursor to the whole viewport. Absent in a build with
 *           no input, and then the declaration is simply not acted on.
 * @property {(x: number, y: number) => void} [placeCursor]
 *           Where a program puts the cursor with SetCursorPos, in the same
 *           space, forwarded to the input layer so the cursor it reports and
 *           the motion it derives start from there. Absent in a build with no
 *           input, and then the cursor stays where the pointer is.
 * @property {(event: { kind: string, dx?: number, dy?: number, x?: number,
 *           y?: number, button?: string, down?: boolean, delta?: number,
 *           vk?: number, scan?: number, extended?: boolean, text?: string })
 *           => void} [sendInput]
 *           Where SendInput's events go: the input layer's own stream, so a
 *           move becomes a message and a DirectInput delta both, as a real
 *           mouse's would, and a key named by virtual key or scan code takes
 *           the same path a real key press does. Absent in a build with no
 *           input, and then the call injects nothing.
 * @property {(picture: { shown: boolean, width?: number, height?: number,
 *           hotSpot?: { x: number, y: number }, bgra?: Uint8Array }) => void} [reportCursor]
 *           The page's cursor, as user32's own state changed it: shown while
 *           ShowCursor's count is not below zero and SetCursor has not named the
 *           null cursor, with the bitmap -- four bytes a pixel, top row first --
 *           and the hot spot of a cursor the program made or loaded, and none
 *           for a standard cursor, which the page shows as its own. Handed up
 *           only on a change, through the same event the Direct3D device
 *           methods use. Absent in a build with nothing showing a cursor, and
 *           then the derived picture is kept to ourselves.
 * @property {(notice: { id: number, text: string, caption: string, type: number,
 *           buttons: { id: number, label: string }[], defaultButton: number })
 *           => number | Promise<number> | null | undefined} [messageBox]
 *           Who answers a message box when nobody is at the screen
 *           (`unattended`): the id of the button chosen, or nothing for the
 *           box's own default. With somebody there the box is a dialog on the
 *           program's desktop and this is not asked.
 * @property {(handle: number) => number} [lockGlobal]  Where GlobalLock puts a handle's memory.
 * @property {(text: string) => void} [clipboard]
 *           The text a program copied, handed up when it closes the clipboard.
 *           A copy that stays inside the guest is one the person cannot paste
 *           anywhere they would want to.
 * @property {(text: string) => void} [say]  Where a program's own words go.
 * @property {(text: string) => void} [note]  The journal, for what is worth a line once.
 */

/**
 * The windows by handle, and their records as a list kept until the table
 * next changes: every look into a queue walks every window for one that owes
 * a paint, a game's loop looks hundreds of thousands of times a second, and
 * walking the map made an iterator and a result a window at each look.
 *
 * @extends {Map<number, any>}
 */
class WindowTable extends Map {
    /** @type {any[] | null} */
    listed = null;

    /** @param {number} hwnd @param {any} record */
    set(hwnd, record){
        this.listed = null;
        return super.set(hwnd, record);
    }

    /** @param {number} hwnd */
    delete(hwnd){
        this.listed = null;
        return super.delete(hwnd);
    }

    clear(){
        this.listed = null;
        super.clear();
    }

    /** The records in the order they were made. @returns {any[]} */
    records(){
        return this.listed ??= Array.from(super.values());
    }
}

/**
 * Builds the function table: name -> { sig, handler }.
 *
 * All of user32 is stdcall, the bridge's default, so none of them says so.
 *
 * @param {WindowHost} host
 */
export function createWindowFunctions(host){
    const { guest } = host;
    const pointers = pointerWidth(guest.pointerSize);
    const DWLP = dialogLongs.at(guest.pointerSize);
    const [TRACK, COPIED, REFUSED, FLASH] = [TRACKMOUSEEVENT, COPYDATASTRUCT, BSMINFO, FLASHWINFO]
        .map(layout=>structIn(guest, layout));
    /**
     * The structures a handler here reads and writes, at the process's
     * width: a 64-bit process's have their pointers, handles and message
     * parameters eight bytes wide (`structs.js`).
     */
    const L = userLayouts(host.guest.pointerSize);
    /**
     * The classes the process registered, by module and name, as Windows
     * looks them up (`classes.js`).
     */
    const classes = createClassRegistry({
        main: ()=>host.moduleHandle?.(null) ?? 0,
        user32: ()=>host.moduleHandle?.('user32.dll') ?? 0,
        isSystem: name=>systemClasses.has(foldName(name)),
    });
    /** @type {Map<number, string>} */
    const atoms = new Map();
    /**
     * Windows are kept here after they are destroyed, so that a WM_DESTROY
     * already in the queue still finds the procedure it has to reach. The handle
     * itself is closed at that moment, which is what makes the window stop
     * existing as far as the guest is concerned.
     *
     * @type {WindowTable}
     */
    const windows = new WindowTable();
    /**
     * Moves on with every change that can change what part of the screen a
     * window's device context reaches: a window made, gone or restacked --
     * the map's order is the stacking -- and any field its place, size,
     * style or parent is read from. A context handed out under an older
     * one has its origin and visible region worked out again before it
     * draws (`paint.refreshContext`).
     */
    let layoutRevision = 0;
    /** Such a change: a window hidden with a paint owed may show, and its thread find it. */
    const layoutMoved = ()=>{
        layoutRevision++;
        userWords.moved();
        host.queue.stir?.(null);
    };
    for (const change of /** @type {const} */ (['set', 'delete', 'clear']))
    {
        const plain = windows[change].bind(windows);
        windows[change] = /** @type {any} */ ((/** @type {any[]} */ ...args)=>{
            layoutMoved();
            return /** @type {any} */ (plain)(...args);
        });
    }
    const processId = host.processId ?? 0x1000;
    const { directory } = host;
    /** What this library's guest code reads (`user-words.js`). */
    const userWords = createUserWords(host, word=>directory.mirror?.(processId, word));
    host.queue.whenStirred?.(userWords.stirred);
    host.onThreadEnd?.(userWords.threadEnded);

    /**
     * Resolves the argument every API takes where a class name is declared. It
     * is a pointer to a string, or -- because that is what registration handed
     * back -- an atom stuffed into the low word.
     *
     * @param {number} pointer
     * @param {Text} text  whether the name is a wide string
     * @param {number} [instance]  the module the call names, for a local class
     * @param {import('./classes.js').Asking} [asking]  what the call is
     * @returns {any | null}
     */
    const classOf = (pointer, text, instance = 0, asking = 'create')=>{
        const value = wholeAddress(pointer);
        if (value === 0)
        {
            return null;
        }
        if (value <= LAST_ATOM)
        {
            // An atom names its class as its name would, through the
            // context too.
            const name = atoms.get(value);
            return name === undefined ? null : classByName(name, instance, asking);
        }
        return classByName(text.read(value, MAX_CLASS_NAME), instance, asking);
    };

    /**
     * A class by a name a program passed: under a context that redirects
     * the name, the class of the assembly's version - Common Controls 6's
     * Button, not user32's - and otherwise the name's own.
     *
     * @param {string} name @param {number} [instance]
     * @param {import('./classes.js').Asking} [asking]
     * @returns {any | null}
     */
    const classByName = (name, instance = 0, asking = 'create')=>{
        const redirected = host.windowClass?.(name);
        if (redirected)
        {
            // The context's name only: a class registered by the base name
            // while no context held it is out of reach while one does.
            return classes.find(redirected.versioned, instance, asking)
                ?? versionedClass(redirected.versioned, redirected.major, instance, asking);
        }
        // A versioned name asked for by itself, as a program that read it
        // from its context's class section does: a class registered by that
        // name, else the system class of that version.
        const version = /^(\d+)\.\d+\.\d+\.\d+!/.exec(name);
        return version ? classNamed(name, instance, asking)
            ?? versionedClass(name, Number(version[1]), instance, asking)
            : classNamed(name, instance, asking);
    };

    /**
     * A system class by its versioned name, `6.0.2600.2180!Button`: the
     * class that assembly registers, with a procedure address of its own and
     * the version its windows answer as (`controlsVersion`), made the first
     * time the name is wanted from the system class it is a version of.
     * Null for a name with no system class behind it.
     *
     * @param {string} versioned @param {number} major @param {number} [instance]
     * @param {import('./classes.js').Asking} [asking]
     * @returns {any | null}
     */
    const versionedClass = (versioned, major, instance = 0, asking = 'create')=>{
        const key = foldName(versioned);
        if (!systemClasses.has(key))
        {
            const base = systemClasses.get(key.slice(key.indexOf('!') + 1));
            if (!base)
            {
                return null;
            }
            // A version's classes are its library's: Common Controls 6's.
            systemClasses.set(key, { ...base, wndProc: 0, version: major,
                label: versioned, since: undefined, library: true });
        }
        return classNamed(versioned, instance, asking);
    };

    /**
     * A class by name: the program's own first, then a system one. Names
     * compare without regard to case, and a system class also answers to
     * its atom spelled out -- `#128` is Button in a dialog template.
     *
     * @param {string} name @param {number} [instance]
     * @param {import('./classes.js').Asking} [asking]
     * @returns {any | null}
     */
    const classNamed = (name, instance = 0, asking = 'create')=>{
        const own = classes.find(name, instance, asking);
        if (own)
        {
            return own;
        }
        const folded = foldName(name);
        const found = systemClasses.get(folded);
        // A class of a later version only by its versioned name.
        const system = found?.since !== undefined && found.label === undefined ? null : found;
        if (system && system.wndProc === 0)
        {
            // The address is made when the class is first wanted rather than
            // when the tables are built: a stub the bridge hands out needs
            // the machine to be up, and a build that never makes a control
            // never needs one.
            // The stub calls its own address, not the class's procedure: a
            // program may set the class's procedure to its own and call this
            // one from it, as superclassing does.
            /** @type {number} */
            const address = host.registerProcedure
                ? host.registerProcedure(`<${system.label ?? system.name}>`,
                    message=>callProcedure(address, message, host.callerThread?.()))
                : HOST_PROCEDURE_BASE + system.atom * 16;
            // Its wide entry: the same procedure, reading what it is handed as
            // wide text, whoever calls it.
            /** @type {number} */
            const wide = host.registerProcedure
                ? host.registerProcedure(`<${system.label ?? system.name} W>`,
                    message=>callProcedure(wide, { ...message, unicode: true },
                        host.callerThread?.()))
                : address + 8;
            system.wndProc = address;
            wideEntries.set(address, wide);
            ansiEntries.set(wide, address);
            if (system.keepsEncoding)
            {
                keepsEncoding.add(address);
            }
            for (const entry of [address, wide])
            {
                procedures.set(entry, controlProcedures[system.name]);
                if (system.label === undefined)
                {
                    // Only user32's own procedures mark a window's real class;
                    // a version's, comctl32's, does not.
                    procedureClasses.set(entry, system.name);
                }
            }
        }
        // Asked for by a call that would use it, a library's class is
        // registered again; one being unregistered is not.
        if (system?.unregistered && system.library && asking !== 'unregister')
        {
            system.unregistered = false;
        }
        if (system && system.instance === 0)
        {
            // A system class is user32's: GetClassLongPtr(GCLP_HMODULE) of
            // one of its windows answers that module.
            system.instance = host.moduleHandle?.('user32.dll') ?? 0;
        }
        return system && !system.unregistered ? system : null;
    };

    /**
     * The window procedures that live on this side, by address, and the
     * classes they belong to.
     *
     * @type {Map<number, (record: any, message: DispatchedMessage, thread?: unknown)
     *     => number | Promise<number>>}
     */
    const procedures = new Map();
    /** @type {Map<string, any>} lower-case name or atom spelling -> class */
    const systemClasses = new Map();

    /**
     * Window procedures read through the other encoding's call. A procedure
     * set through SetWindowLongA reads ANSI text; GetWindowLongW answers a
     * handle for it rather than its address, and CallWindowProcW converts
     * the message on its way through that handle (win32u winproc.c's
     * WINPROC_HANDLE, class.c test_wndproc_handles, win.c
     * test_set_window_long). A procedure on this side reads either.
     *
     * @type {{ address: number, unicode: boolean }[]}
     */
    const winprocs = [];
    const WINPROC_HANDLE = 0xffff0000;
    /**
     * A system class's procedure has two entries on Windows, as ButtonWndProcA
     * and ButtonWndProcW: GetWindowLongA and GetClassLongA answer the first,
     * the wide calls the second. Here one procedure has both addresses.
     *
     * @type {Map<number, number>} ANSI entry -> wide entry
     */
    const wideEntries = new Map();
    /** @type {Map<number, number>} wide entry -> ANSI entry */
    const ansiEntries = new Map();
    /** The ANSI entries of classes that keep their window's encoding. @type {Set<number>} */
    const keepsEncoding = new Set();
    /**
     * What a window's procedure reads: the encoding it was set in, which a
     * SetWindowLong of NULL leaves although IsWindowUnicode then answers the
     * call's.
     *
     * @param {any} record
     */
    const procReads = record=>record.procUnicode ?? record.unicode === true;
    /**
     * How many handles there are room for. Past them, a procedure is answered
     * as its address, as Windows answers it once its table is full (win.c
     * test_winproc_limit).
     */
    const WINPROC_ROOM = 4096;
    /** @param {number} address @param {boolean} unicode */
    const procHandle = (address, unicode)=>{
        let index = winprocs.findIndex(each=>each.address === address && each.unicode === unicode);
        if (index < 0)
        {
            if (winprocs.length >= WINPROC_ROOM)
            {
                return address;
            }
            index = winprocs.length;
            winprocs.push({ address, unicode });
        }
        return (WINPROC_HANDLE | index) >>> 0;
    };
    /**
     * The procedure a handle stands for, or null for an address.
     *
     * @param {number} value
     */
    const procBehind = value=>(value < 2 ** 32
        && ((value >>> 0) & 0xffff0000) >>> 0 === WINPROC_HANDLE
        ? winprocs[value & 0xffff] ?? null : null);
    /**
     * A procedure as a call of one encoding reads it: its address when it
     * reads that encoding or lives on this side, else its handle.
     *
     * @param {number} address @param {boolean} unicode  what the procedure reads
     * @param {boolean} reader  whether the call reading it is the wide one
     */
    const procAs = (address, unicode, reader)=>{
        const ansi = ansiEntries.get(wholeAddress(address)) ?? wholeAddress(address);
        const wide = wideEntries.get(ansi);
        if (wide !== undefined)
        {
            return reader ? wide : ansi;
        }
        return ansi === 0 || procedures.has(ansi) || unicode === reader
            ? ansi : procHandle(ansi, unicode);
    };
    /**
     * The encoding a system class's procedure entry reads when it is called
     * by its address: its ANSI entry ANSI, its wide entry wide, whatever the
     * call was (class.c test_builtinproc: CallWindowProcA of the procedure
     * GetWindowLongPtrW answers writes wide text). Undefined for any other.
     *
     * @param {number} address
     */
    const entryReads = address=>(wideEntries.has(address) ? false
        : ansiEntries.has(address) ? true : undefined);
    /**
     * A window's procedure as GetWindowLong of one encoding reads it: as
     * procAs answers, save that a class keeping its window's encoding answers
     * the other encoding's call with a handle to the entry of its own.
     *
     * @param {any} record @param {boolean} reader
     */
    const procOfWindow = (record, reader)=>{
        const reads = procReads(record);
        const ansi = ansiEntries.get(record.wndProc >>> 0) ?? record.wndProc >>> 0;
        return keepsEncoding.has(ansi) && reads !== reader
            ? procHandle(reads ? wideEntries.get(ansi) ?? ansi : ansi, reads)
            : procAs(record.wndProc, reads, reader);
    };
    /**
     * The procedure of each built-in class by name: the seven user32 ones and
     * whatever the common controls file beside them. Kept apart from the
     * address map because a class is looked up by name long before it has an
     * address, and registering a class only adds a name.
     *
     * @type {Record<string, (record: any, message: DispatchedMessage,
     *     thread?: unknown) => number | Promise<number>>}
     */
    const controlProcedures = {};
    /** The system class a procedure on this side is, by its address. @type {Map<number, string>} */
    const procedureClasses = new Map();
    /**
     * A built-in procedure handling the message that makes a window of its
     * kind marks it so, whatever class the window was made of.
     *
     * @param {any} record @param {number} address @param {number} message
     */
    const markReal = (record, address, message)=>{
        const real = REAL_CLASSES[procedureClasses.get(address) ?? ''];
        if (record && real?.on.includes(message))
        {
            record.realClass = real.real;
        }
    };

    /** @param {any} procedure @param {any} record @param {unknown} on @param {any} text */
    const runOurs = (procedure, record, on, text)=>
        watchDispatch(host, text, procedure(record, text, on));

    /** @param {number} address @param {unknown} thread @param {any} text */
    const runTheirs = (address, thread, text)=>
        watchDispatch(host, text, host.dispatch(wholeAddress(address), text, thread));

    /**
     * Runs a window procedure by address: a host one directly, a guest one
     * through the bridge. Every message a window receives goes through here,
     * so that a system class, a subclassed one and a program's own are one
     * case to the callers.
     *
     * @param {number} address @param {DispatchedMessage} message @param {unknown} [thread]
     * @param {boolean} [unicode]  The encoding a program's procedure reads, when
     *     the caller knows it -- a dialog's procedure is of its dialog's kind.
     * @returns {number | Promise<number>}
     */
    const callProcedure = (address, message, thread, unicode = undefined)=>{
        host.trace?.(message);
        const procedure = procedures.get(wholeAddress(address));
        const record = windows.get(message.hwnd >>> 0);
        if (procedure)
        {
            markReal(record, address, message.message);
            // Named now, while the call that brought us here still holds the
            // processor: a procedure on this side that sends to guest code
            // and goes on afterwards is past an await by then.
            const on = thread ?? host.callerThread?.();
            // The procedures on this side read the ANSI page, save the dialog
            // class's: it is DefDlgProcA or DefDlgProcW by the window's kind,
            // and hands the dialog procedure the message as the window took
            // it (`controls.js` dialogProc).
            const dialog = procedure === controlProcedures['#32770'];
            const reads = dialog ? record?.unicode === true : oursReads(message);
            return !record ? 0
                : crossesAsItCame(message, reads) ? runOurs(procedure, record, on, message)
                    : translated(host, message, reads,
                        runOurs.bind(null, procedure, record, on), record.style);
        }
        // A window's own procedure reads text in the encoding it was set in; a
        // procedure named by its address, as CallWindowProc names one, is
        // handed the message as it came.
        const reads = unicode ?? (record && wholeAddress(address) === record.wndProc
            ? procReads(record) : message.unicode === true);
        return crossesAsItCame(message, reads) ? runTheirs(address, thread, message)
            : translated(host, message, reads, runTheirs.bind(null, address, thread),
                record?.style);
    };

    /** What a procedure a call goes on in is handed. @type {(number | bigint)[]} */
    const handedOn = [0, 0, 0, 0];
    /**
     * A message that is its call's last act goes on in the program's own procedure, which
     * takes it as it came (`bridge.goOn`): null where a procedure of this side has it, or
     * the call was not the program's own.
     *
     * @param {ArrayLike<number | bigint>} own  the call's arguments, as its handler has them
     * @param {number} address @param {number} hwnd @param {number} message
     * @param {number | bigint} wParam @param {number | bigint} lParam
     */
    const goOnIn = (own, address, hwnd, message, wParam, lParam)=>{
        if (!host.goOn || procedures.has(wholeAddress(address)))
        {
            return null;
        }
        handedOn[0] = hwnd;
        handedOn[1] = message;
        handedOn[2] = wParam;
        handedOn[3] = lParam;
        return host.goOn(own, address, handedOn);
    };

    /**
     * SendMessage's last act where the window is the caller's own thread's and its procedure
     * reads the text of the call: null for every other window (`sendAcross`).
     *
     * @param {number[]} own  hWnd, Msg, wParam, lParam
     * @param {import('../common/text.js').Text} text
     */
    const sendOn = (own, text)=>{
        const record = live(own[0]);
        if (!record || record.wndProc === 0
            || procReads(record) !== text.wide && carriesText(own[1] >>> 0))
        {
            return null;
        }
        const owner = creatorOf(record);
        const self = threadIdOf(host.callerThread?.());
        return owner !== null && self !== null && owner !== self ? null
            : goOnIn(own, record.wndProc, record.hwnd, own[1], forwarded(own, 2),
                forwarded(own, 3, true));
    };

    /**
     * DispatchMessage's, for a message of a window: a timer's own routine is guarded, and
     * runs by `deliver`.
     *
     * @param {number[]} own @param {DispatchedMessage} message
     */
    const deliverOn = (own, message)=>{
        const record = windows.get(message.hwnd);
        if (!record || record.wndProc === 0
            || procReads(record) !== (message.unicode === true) && carriesText(message.message)
            || message.message === WM_TIMER && message.lParam !== 0)
        {
            return null;
        }
        const wide = message.wide ? paramsOf(message) : null;
        return goOnIn(own, record.wndProc, message.hwnd, message.message,
            wide ? wide[0] : message.wParam, wide ? wide[1] : message.lParam | 0);
    };

    /** `deliver` for a 64-bit caller, whose procedure may answer past a dword.
     * @param {DispatchedMessage} message */
    const deliverWhole = message=>{
        const wide = message.wide ??= {};
        // cold: what waits for a procedure of this side or a text's conversion
        return andThen(deliver(message), answer=>wholeAnswer(answer, wide));
    };

    /**
     * Whether a window is another thread's than the caller's: GetWindowText
     * reads such a window's caption rather than wait on its thread, and says
     * so once.
     *
     * @param {any} record
     */
    const ownedElsewhere = record=>{
        const owner = creatorOf(record);
        const asking = threadIdOf(host.callerThread?.());
        if (owner === null || asking === null || owner === asking)
        {
            return false;
        }
        if (!toldCaption)
        {
            toldCaption = true;
            host.divergence?.('GetWindowText', 'another thread\'s window is read from its caption,'
                + ' not sent WM_GETTEXT');
        }
        return true;
    };
    let toldCaption = false;
    /** UpdateLayeredWindow's alpha and key, drawn opaque: said once. */
    let layeredBlendSaid = false;

    /**
     * SendMessage, to a live window: its procedure runs before this returns,
     * or the answer is a promise of when it will have.
     *
     * @param {number} hwnd @param {number} message @param {number} wParam @param {number} lParam
     * @param {unknown} [thread]
     * @param {boolean} [unicode]  whether the text the message carries is wide
     * @param {import('../common/pointers.js').WideParams} [wide]  the WPARAM and LPARAM a
     *     64-bit caller passed, where the dwords do not say them
     * @returns {number | Promise<number>}
     */
    const send = (hwnd, message, wParam, lParam, thread, unicode = false, wide = undefined)=>{
        const record = live(hwnd);
        if (!record || record.wndProc === 0)
        {
            return 0;
        }
        const carries = addressed(wParam, lParam, wide);
        // What the window manager sends itself -- activation, destruction,
        // the messages a call it answers makes -- runs the procedure on the
        // thread that caused it, even for another thread's window, where
        // Windows hands it to that thread as a program's SendMessage is.
        const owner = creatorOf(record);
        const sender = threadIdOf(thread);
        if (owner !== null && sender !== null && owner !== sender)
        {
            host.divergence?.('SendMessage', 'a message the window manager sends to another '
                + 'thread\'s window runs on the thread that sent it');
        }
        return callProcedure(record.wndProc, {
            hwnd: record.hwnd, message: message >>> 0, wParam: wParam >>> 0, lParam: lParam >>> 0,
            ...unicode ? { unicode } : {}, ...carries ? { wide: carries } : {},
        }, thread);
    };

    /**
     * A message sent to a window of another thread: it waits for that thread
     * to look at its queue, which runs the window's procedure on its own
     * thread and hands the answer back to the sender.
     *
     * @typedef {{ hwnd: number, message: number, wParam: number, lParam: number,
     *     unicode: boolean, kind: number, replied: boolean, result: number,
     *     from: number | null, callback: number, data: number,
     *     elsewhere?: number,
     *     wide?: import('../common/pointers.js').WideParams }} SentMessage
     *     `elsewhere`: the number another process asks for its answer by.
     */

    /**
     * What other threads have sent to each thread's windows, oldest first,
     * and the answers a thread that sent with SendMessageCallback is still
     * to be told of -- both waiting for the thread's next look at its queue.
     *
     * @type {Map<number, SentMessage[]>}
     */
    const inbox = new Map();
    /** @type {Map<number, SentMessage[]>} */
    const answered = new Map();
    /**
     * The threads that have a message queue: made a window, or looked at
     * their queue. A thread's queue is made the first time it needs one.
     *
     * @type {Set<number>}
     */
    const queueing = new Set();
    /** @param {unknown} thread */
    const hasQueue = thread=>{
        const id = threadIdOf(thread);
        if (id !== null)
        {
            queueing.add(id);
        }
    };
    /**
     * The sent messages a thread's procedures are inside, innermost last:
     * what InSendMessage and ReplyMessage answer about.
     *
     * @type {Map<number, SentMessage[]>}
     */
    const handling = new Map();

    /** @param {Map<number, SentMessage[]>} map @param {number} thread */
    const listOf = (map, thread)=>{
        let list = map.get(thread);
        if (!list)
        {
            list = [];
            map.set(thread, list);
        }
        return list;
    };

    /**
     * Answers a sent message, once: an answer ReplyMessage gave early is the
     * one the sender reads, whatever the procedure returns after it.
     *
     * @param {SentMessage} sent @param {number} result
     */
    const reply = (sent, result)=>{
        if (sent.replied)
        {
            return;
        }
        sent.replied = true;
        sent.result = result;
        // A notification from another process: nobody asks for its answer,
        // and what it lent is given back now.
        if (sent.elsewhere !== undefined && sent.kind === ISMEX_NOTIFY)
        {
            settleElsewhere(sent.elsewhere);
        }
        if (sent.kind === ISMEX_CALLBACK && sent.from !== null)
        {
            listOf(answered, sent.from).push(sent);
            host.queue.sent?.(sent.from);
        }
    };

    /**
     * Runs what other threads sent to this thread's windows, and the
     * callbacks its own SendMessageCallback is owed: what every look at a
     * thread's queue does before it looks for a posted message, and what a
     * thread waiting on a send of its own keeps doing, or two threads
     * sending to each other would each wait for ever.
     *
     * The steps that wait are functions of their own: a function whose
     * variables a closure takes keeps them in an environment made at every
     * call, and an empty queue is looked at hundreds of thousands of times a
     * second.
     *
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const receiveSent = thread=>{
        const id = threadIdOf(thread);
        if (id === null)
        {
            return 0;
        }
        const owed = answered.get(id)?.shift();
        if (owed)
        {
            return answerOwed(owed, thread);
        }
        const sent = inbox.get(id)?.shift();
        return sent ? runSent(sent, id, thread) : 0;
    };

    /**
     * A SendMessageCallback's callback, then whatever else is waiting.
     *
     * @param {any} owed @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const answerOwed = (owed, thread)=>andThen(host.call?.(owed.callback,
        [owed.hwnd, owed.message, owed.data, owed.result], thread) ?? 0,
    ()=>receiveSent(thread));

    /**
     * A message another thread sent, then whatever else is waiting.
     *
     * @param {any} sent @param {number} id @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const runSent = (sent, id, thread)=>{
        // Work another process asked of this thread, done on it.
        if (/** @type {any} */ (sent).run)
        {
            return andThen(/** @type {any} */ (sent).run(thread), ()=>receiveSent(thread));
        }
        const inside = listOf(handling, id);
        inside.push(sent);
        return andThen(send(sent.hwnd, sent.message, sent.wParam, sent.lParam, thread,
            sent.unicode, sent.wide), result=>{
            inside.splice(inside.lastIndexOf(sent), 1);
            reply(sent, result);
            return receiveSent(thread);
        });
    };

    /**
     * SendMessage and its relatives as a program calls them: to a window of
     * the caller's own thread the procedure runs now; to another thread's
     * the message waits for that thread to take it, and SendMessage waits
     * for the answer -- a notification and a message sent with a callback do
     * not. A window whose thread is not known is its caller's.
     *
     * @param {number} hwnd @param {number} message @param {number} wParam
     * @param {number} lParam @param {unknown} thread
     * @param {boolean} [unicode]
     * @param {{ kind?: number, timeout?: number, callback?: number, data?: number,
     *     wide?: import('../common/pointers.js').WideParams }} [how]
     *     `timeout` in milliseconds, for SendMessageTimeout; `wide` the WPARAM
     *     and LPARAM a 64-bit caller passed where the dwords do not say them.
     * @returns {number | null | Promise<number | null>} the answer; null when
     *     the timeout passed first
     */
    const sendAcross = (hwnd, message, wParam, lParam, thread, unicode = false, how = AS_SENT)=>{
        if ((hwnd >>> 0) === HWND_BROADCAST)
        {
            return broadcastSend(message, wParam, lParam, thread, unicode, how);
        }
        const record = live(hwnd);
        if (!record && directory.describe(hwnd, processId))
        {
            return sendElsewhere(hwnd, message, wParam, lParam, thread, unicode, how);
        }
        const owner = record ? creatorOf(record) : null;
        const self = threadIdOf(thread);
        if (!record || owner === null || self === null || owner === self)
        {
            return send(hwnd, message, wParam, lParam, thread, unicode, how.wide);
        }
        const wide = addressed(wParam, lParam, how.wide);
        /** @type {SentMessage} */
        const sent = {
            hwnd: record.hwnd, message: message >>> 0, wParam: wParam >>> 0,
            lParam: lParam >>> 0, unicode, kind: how.kind ?? ISMEX_SEND, replied: false,
            result: 0, from: self, callback: how.callback ?? 0, data: how.data ?? 0,
            ...wide ? { wide } : {},
        };
        listOf(inbox, owner).push(sent);
        host.queue.sent?.(owner);
        if (sent.kind !== ISMEX_SEND)
        {
            return 1;
        }
        const clock = host.now ?? (()=>0);
        const deadline = how.timeout === undefined ? Infinity : fromNow(how.timeout);
        return (async()=>{
            while (!sent.replied)
            {
                // A window destroyed, or whose thread ended, answers nothing.
                if (!live(sent.hwnd) || clock() >= deadline)
                {
                    const waiting = inbox.get(owner) ?? [];
                    if (waiting.includes(sent))
                    {
                        waiting.splice(waiting.indexOf(sent), 1);
                    }
                    return live(sent.hwnd) ? null : 0;
                }
                await host.idle(thread, deadline);
                const received = receiveSent(thread);
                if (promised(received))
                {
                    await received;
                }
            }
            return sent.result;
        })();
    };

    /**
     * Whether a message to a window runs its procedure on the calling thread
     * now -- its own window, or one whose thread takes no messages -- rather
     * than waiting in that thread's queue.
     *
     * @param {number} hwnd @param {unknown} [thread]
     */
    const answeredHere = (hwnd, thread)=>{
        const record = live(hwnd);
        const owner = record ? creatorOf(record) : null;
        const self = threadIdOf(thread ?? host.callerThread?.());
        return !record || owner === null || self === null || owner === self
            || !queueing.has(owner);
    };

    /**
     * What activation and the focus moving tell a window: WM_NCACTIVATE,
     * WM_ACTIVATE, WM_ACTIVATEAPP, WM_KILLFOCUS, WM_SETFOCUS. A window of the
     * thread that moved them hears it now; a window of another thread hears it
     * on that thread, when it next looks at its queue, and the thread that
     * moved them does not wait for it -- activation and the focus are each
     * thread's own, and a thread that loses them learns it in its own message
     * loop. Run on the mover instead, a program's procedure would answer on a
     * thread it never runs on: a splash screen's thread taking the foreground
     * would run the game window's WM_KILLFOCUS -- a whole device reset --
     * beside the game's own thread drawing with that device.
     *
     * @param {number} hwnd @param {number} message @param {number} wParam
     * @param {number} lParam @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const tellOwner = (hwnd, message, wParam, lParam, thread)=>{
        if (answeredHere(hwnd, thread))
        {
            return send(hwnd, message, wParam, lParam, thread);
        }
        sendAcross(hwnd, message, wParam, lParam, thread ?? host.callerThread?.(), false,
            { kind: ISMEX_NOTIFY });
        return 0;
    };

    /**
     * Every top-level window a broadcast reaches: this process's, in the
     * order they were made, then every other process's. A message-only window
     * is not top-level, and a child is not reached.
     */
    const broadcastTargets = ()=>{
        const targets = [...windows.values()]
            .filter(record=>!record.destroyed && record.parent === 0 && live(record.hwnd))
            .map(record=>record.hwnd);
        for (let at = directory.find(processId, 0, 0, null, null); at !== 0;
            at = directory.find(processId, 0, at, null, null))
        {
            targets.push(at);
        }
        return targets;
    };

    /**
     * SendMessage to HWND_BROADCAST: to each top-level window in turn, each
     * answer waited for as a send to it alone is -- a process that runs
     * nothing now is passed over -- and TRUE once all have been asked.
     *
     * @param {number} message @param {number} wParam @param {number} lParam
     * @param {unknown} thread @param {boolean} unicode
     * @param {{ kind?: number, timeout?: number }} how
     * @returns {number | Promise<number>}
     */
    const broadcastSend = (message, wParam, lParam, thread, unicode, how)=>{
        const targets = broadcastTargets();
        /** @param {number} at @returns {number | Promise<number>} */
        const next = at=>(at >= targets.length ? 1
            : andThen(sendAcross(targets[at], message, wParam, lParam, thread, unicode, how),
                ()=>next(at + 1)));
        return next(0);
    };

    /**
     * What a message's pointers point at, as the bytes another process is
     * handed: the messages Windows itself carries between processes. Any
     * other is sent as its four words, as Windows sends it.
     *
     * @param {number} message @param {number} wParam @param {number} lParam
     * @param {boolean} unicode
     * @returns {import('./directory.js').SentRequest['carried']}
     */
    const carriedOf = (message, wParam, lParam, unicode)=>{
        if (message === WM_COPYDATA && lParam !== 0)
        {
            const [data, count, at] = ['dwData', 'cbData', 'lpData']
                .map(name=>COPIED.get(lParam, name));
            const bytes = count > 0 && at !== 0 ? checkedSpan(guest, at, count)
                : new GuestSpan(guest, 0, 0);
            return { kind: 'copydata', data, bytes };
        }
        if (message === WM_SETTEXT && lParam !== 0)
        {
            const width = unicode ? 2 : 1;
            const size = guest.stringByteLength(lParam, unicode, MAX_CARRIED_TEXT * width);
            return { kind: 'text', bytes: new GuestSpan(guest, lParam, size), terminator: width };
        }
        if (message === WM_GETTEXT && lParam !== 0 && wParam !== 0)
        {
            return { kind: 'room',
                bytes: Math.min(wParam, MAX_CARRIED_TEXT) * (unicode ? 2 : 1) };
        }
        return null;
    };

    /**
     * SendMessage to another process's window: the message crosses as values,
     * and the caller waits for the answer the way it waits for another
     * thread's -- taking what is sent to its own windows meanwhile, or two
     * processes sending to each other would wait for ever.
     *
     * @param {number} hwnd @param {number} message @param {number} wParam
     * @param {number} lParam @param {unknown} thread @param {boolean} unicode
     * @param {{ kind?: number, timeout?: number }} how
     * @returns {number | null | Promise<number | null>} null when the timeout passed first
     */
    const sendElsewhere = (hwnd, message, wParam, lParam, thread, unicode, how)=>{
        const wait = (how.kind ?? ISMEX_SEND) === ISMEX_SEND;
        const sent = directory.send(processId, hwnd, {
            message: message >>> 0, wParam: wParam >>> 0, lParam: lParam >>> 0, unicode, wait,
            carried: carriedOf(message >>> 0, wParam >>> 0, lParam >>> 0, unicode),
        });
        if (!sent)
        {
            // A process that runs nothing now answers nothing: as a window
            // that does not answer in time.
            return how.timeout === undefined ? 0 : null;
        }
        if (!wait)
        {
            return 1;
        }
        const clock = host.now ?? (()=>0);
        const deadline = how.timeout === undefined ? Infinity : fromNow(how.timeout);
        return (async()=>{
            for (;;)
            {
                const answer = directory.answer(sent);
                if (!answer)
                {
                    return 0;
                }
                if (answer.replied)
                {
                    if (answer.bytes)
                    {
                        guest.setBytes(wholeAddress(lParam), answer.bytes);
                    }
                    return answer.result ?? 0;
                }
                if (clock() >= deadline)
                {
                    directory.withdraw(sent);
                    return null;
                }
                await host.idle(thread, deadline);
                const received = receiveSent(thread);
                if (promised(received))
                {
                    await received;
                }
            }
        })();
    };

    /**
     * Messages other processes sent to this one's windows, by the number
     * each sender asks for its answer by, with the memory lent to carry what
     * their pointers pointed at.
     *
     * @type {Map<number, { sent: SentMessage, owner: number, lent: number, replyBytes: number }>}
     */
    const sentFromElsewhere = new Map();
    let nextElsewhere = 1;

    /**
     * A message from another process done with: what was lent for it goes
     * back to the heap.
     *
     * @param {number} id
     */
    const settleElsewhere = id=>{
        const entry = sentFromElsewhere.get(id);
        if (!entry)
        {
            return;
        }
        sentFromElsewhere.delete(id);
        const waiting = inbox.get(entry.owner) ?? [];
        if (waiting.includes(entry.sent))
        {
            waiting.splice(waiting.indexOf(entry.sent), 1);
        }
        if (entry.lent !== 0)
        {
            host.release?.(entry.lent);
        }
    };

    /** @param {number} target @param {number} offset @param {Uint8Array} part */
    const deliverPart = (target, offset, part)=>{
        guest.setBytes(target + offset, part);
        return target;
    };

    /** @param {number} target @param {import('../../../system/byte-source.js').ByteSource} source */
    const deliverBytes = (target, source)=>{
        if (source instanceof GuestSpan)
        {
            if (source.length)
            {
                source.guest.foldBytes(source.address, source.length, deliverPart, target);
            }
        }
        else
        {
            guest.setBytes(target, source);
        }
    };

    /**
     * Takes a message another process sent, as a thread of this one sends
     * one: into the inbox of the thread that made the window, with what it
     * carries put where the procedure can read it.
     *
     * @param {number} hwnd @param {import('./directory.js').SentRequest} request
     * @returns {number | null}
     */
    const receiveElsewhere = (hwnd, request)=>{
        const record = live(hwnd);
        const owner = record ? creatorOf(record) : null;
        if (!record || owner === null)
        {
            return null;
        }
        const carried = request.carried;
        let lParam = request.lParam;
        let lent = 0;
        if (carried)
        {
            const size = carried.kind === 'copydata'
                ? COPIED.SIZE + carried.bytes.length
                : carried.kind === 'text' ? carried.bytes.length + (carried.terminator ?? 0)
                    : carried.bytes;
            lent = host.allocate?.(Math.max(size, 1)) ?? 0;
            if (lent === 0)
            {
                return null;
            }
            try
            {
                if (carried.kind === 'copydata')
                {
                    COPIED.put(lent, { dwData: carried.data, cbData: carried.bytes.length,
                        lpData: carried.bytes.length > 0 ? lent + COPIED.SIZE : 0 });
                    deliverBytes(lent + COPIED.SIZE, carried.bytes);
                }
                else if (carried.kind === 'text')
                {
                    deliverBytes(lent, carried.bytes);
                    if (carried.terminator)
                    {
                        guest.fill(lent + carried.bytes.length, 0, carried.terminator);
                    }
                }
                else
                {
                    guest.fill(lent, 0, carried.bytes);
                }
            }
            catch (e){
                host.release?.(lent);
                throw e;
            }
            lParam = lent;
        }
        const id = nextElsewhere++;
        /** @type {SentMessage} */
        const sent = {
            hwnd: record.hwnd, message: request.message, wParam: request.wParam, lParam,
            unicode: request.unicode, kind: request.wait ? ISMEX_SEND : ISMEX_NOTIFY,
            replied: false, result: 0, from: null, callback: 0, data: 0, elsewhere: id,
        };
        const replyBytes = carried?.kind === 'room' ? carried.bytes : 0;
        sentFromElsewhere.set(id, { sent, owner, lent, replyBytes });
        listOf(inbox, owner).push(sent);
        host.queue.sent?.(owner);
        return id;
    };

    /**
     * Where a message from another process stands; its answer, once, and
     * with it what the procedure wrote into a buffer it was lent.
     *
     * @param {number} id
     * @returns {import('./directory.js').SentAnswer | null}
     */
    const answerElsewhere = id=>{
        const entry = sentFromElsewhere.get(id);
        if (!entry)
        {
            return null;
        }
        if (!entry.sent.replied)
        {
            if (live(entry.sent.hwnd))
            {
                return { replied: false };
            }
            settleElsewhere(id);
            return null;
        }
        // A copy: the reply goes back to the sending thread, maybe another process's.
        const bytes = entry.replyBytes ? guest.snapshot(entry.lent, entry.replyBytes) : undefined;
        settleElsewhere(id);
        return { replied: true, result: entry.sent.result, ...bytes ? { bytes } : {} };
    };

    const andThen = afterWait(host);

    /**
     * Whether a step answered with a promise rather than at once.
     *
     * @param {any} value @returns {value is Promise<any>}
     */
    const promised = value=>typeof value?.then === 'function';

    /** When a wait of `ms` from now is over, on the clock `host.now` reads. @param {number} ms */
    const fromNow = ms=>dueAfter(host.timeNow?.() ?? host.now?.() ?? 0, ms);

    /**
     * The QS_* mask of each thread's last MsgWaitForMultipleObjects that
     * kernel32 holds: input of those classes to the thread ends the wait
     * (`waitForObjectsOrInput`). An entry outlives its wait; the next such
     * wait starts from nothing set.
     *
     * @type {Map<number, { mask: number, event?: any }>}
     */
    const kernelWaits = new Map();
    host.onThreadEnd?.(thread=>kernelWaits.delete(threadIdOf(thread) ?? thread));
    host.queue.whenNews?.((thread, arrived)=>{
        for (const [waiting, { mask, event }] of kernelWaits)
        {
            if ((thread === null || thread === waiting) && (arrived & mask) !== 0)
            {
                host.inputArrived?.(waiting, event);
            }
        }
    });

    /**
     * Whether every handle a wait names is one a poll can answer for whichever
     * thread asks, which is what a wait held across turns asks it from.
     *
     * @param {number} array  The guest's array of handles. @param {number} total
     */
    const pollable = (array, total)=>{
        const typeOf = host.handles.typeOf;
        if (!typeOf || array === 0)
        {
            return false;
        }
        for (let at = 0; at < total; at++)
        {
            if (!POLLED_KINDS.has(typeOf(guest.u32(array + at * 4)) ?? ''))
            {
                return false;
            }
        }
        return true;
    };

    /**
     * The window a FindWindow of either spelling answers with, or zero.
     *
     * Windows compares both names without regard to case, and searches in
     * creation order, which is the order the records are kept in.
     *
     * @param {number} parent  Zero for the top-level windows.
     * @param {number} after   Resume after this one, for a caller walking them.
     * @param {number} classPointer  A name or an atom; zero matches any class.
     * @param {number} namePointer   Zero matches any title.
     * @param {Text} text     Whether the two names are wide strings.
     */
    const findWindow = (parent, after, classPointer, namePointer, text)=>{
        const cls = classPointer === 0 ? null : classOf(classPointer, text);
        // A class this process never registered can still be another's, named
        // by its string; an atom is only ever this process's to spell out.
        const className = classPointer === 0 ? null
            : cls?.name ?? (wholeAddress(classPointer) > LAST_ATOM
                ? text.read(wholeAddress(classPointer), MAX_CLASS_NAME) : null);
        if (classPointer !== 0 && className === null)
        {
            return 0;
        }
        const title = namePointer === 0
            ? null
            : text.read(namePointer, MAX_WINDOW_TEXT);
        // This process's windows first, then every other process's: a walk
        // that has gone past the last of its own goes on in the next process.
        if (after !== 0 && !windows.has(after))
        {
            return directory.find(processId, parent, after, className, title);
        }
        const own = cls || classPointer === 0 ? findOwn(parent, after, className, title) : 0;
        return own !== 0 ? own : directory.find(processId, parent, 0, className, title);
    };

    /**
     * The first of this process's windows under `parent` and after `after`, in
     * creation order, whose class and title match without regard to case.
     *
     * @param {number} parent @param {number} after
     * @param {string | null} className  Null matches any class.
     * @param {string | null} title      Null matches any title.
     */
    const findOwn = (parent, after, className, title)=>{
        const cls = className === null ? null : foldName(className);
        const text = title === null ? null : foldName(title);
        let reached = after === 0;
        for (const record of windows.values())
        {
            if (!reached)
            {
                reached = record.hwnd === after;
                continue;
            }
            if (record.destroyed || record.parent !== parent)
            {
                continue;
            }
            if (cls !== null && foldName(String(record.className)) !== cls)
            {
                continue;
            }
            if (text !== null && foldName(record.title) !== text)
            {
                continue;
            }
            return record.hwnd;
        }
        return 0;
    };

    /**
     * The desktop: the window every top-level window sits on, as
     * GetDesktopWindow names it. Made when a program first asks for it, and
     * kept out of the table the other windows are walked in: it is behind
     * all of them, never painted over them or found before them.
     *
     * @type {any}
     */
    let desktop = null;
    const desktopWindow = ()=>{
        if (!desktop)
        {
            desktop = {
                hwnd: 0, className: '#32769', title: '', style: DESKTOP_STYLE, exStyle: 0,
                parent: 0, owner: 0, instance: 0, id: 0, wndProc: 0, menu: 0, x: 0, y: 0,
                width: 0, height: 0, userData: 0, extra: new DataView(new ArrayBuffer(0)),
                destroyed: false, updateArea: null, updateRect: null, erase: false, ncDirty: false,
            };
            desktop.hwnd = DESKTOP_WINDOW;
        }
        return desktop;
    };

    /** @param {number} hwnd @returns {any | null} */
    const live = hwnd=>{
        if (desktop !== null && (hwnd >>> 0) === desktop.hwnd)
        {
            // The screen, whatever mode it was last switched to, and nothing
            // a program placed it at instead.
            desktop.x = 0;
            desktop.y = 0;
            desktop.width = host.screen?.width ?? DEFAULT_WIDTH;
            desktop.height = host.screen?.height ?? DEFAULT_HEIGHT;
            return desktop;
        }
        const record = windows.get(hwnd >>> 0);
        if (!record || record.destroyed)
        {
            return null;
        }
        if (record.thread?.state === 'terminated')
        {
            reap(record);
            return null;
        }
        return record;
    };

    /**
     * The window a handle names, or null with ERROR_INVALID_WINDOW_HANDLE as
     * the last error: what the window long and word calls answer for a
     * handle that is no window (Wine's shlwapi test_SHSetWindowBits).
     *
     * @param {number} hwnd @returns {any | null}
     */
    const windowNamed = hwnd=>{
        const record = live(hwnd);
        if (!record)
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
        }
        return record;
    };

    /**
     * The thread that created a window, whose queue its messages wait in and
     * whose loop its procedure runs on; null when the bridge named none.
     *
     * @param {any} record
     * @returns {number | null}
     */
    const creatorOf = record=>threadIdOf(record.thread);

    /**
     * Takes down a window whose thread has ended, as Windows destroys a
     * thread's windows with it, and its children with it. No procedure is
     * told: the thread that would have run it is gone.
     *
     * @param {any} record
     */
    const reap = record=>{
        for (const child of [...windows.values()])
        {
            if (!child.destroyed && child.parent === record.hwnd && isChild(child))
            {
                reap(child);
            }
        }
        const watched = beforeChange(record);
        forget(record);
        afterChange(watched);
    };

    /**
     * Whether it is placed inside another window: WS_CHILD of a window. A
     * WS_CHILD window of the desktop is a top-level one, stacked, painted
     * and found among them - a combo box's dropped list is one.
     *
     * @param {any} record
     */
    const isChild = record=>(record.style & WS_CHILD) !== 0 && record.parent !== 0;

    /**
     * Whether a window is somewhere under another, by parents.
     *
     * @param {any} record @param {any} ancestor
     */
    const isDescendant = (record, ancestor)=>{
        for (let at = record; at && isChild(at); at = live(at.parent))
        {
            if (at.parent === ancestor.hwnd)
            {
                return true;
            }
        }
        return false;
    };

    /** @param {any} record @returns {any} the top-level window it is inside */
    const topLevelOf = record=>{
        let at = record;
        while (isChild(at) && windows.get(at.parent))
        {
            at = windows.get(at.parent);
        }
        return at;
    };

    /**
     * The top-level window at the end of a window's owner chain: the one whose
     * popups GetLastActivePopup answers about. A chain a program looped with
     * SetWindowLong ends where it comes round.
     *
     * @param {any} record
     */
    const rootOwnerOf = record=>{
        let at = topLevelOf(record);
        const seen = new Set([at]);
        for (let owner = live(at.owner ?? 0); owner && !seen.has(topLevelOf(owner));
            owner = live(at.owner ?? 0))
        {
            at = topLevelOf(owner);
            seen.add(at);
        }
        return at;
    };

    /** @param {any} record @returns {any[]} its live children, in creation order */
    const childrenOf = record=>[...windows.values()]
        .filter(child=>!child.destroyed && child.parent === record.hwnd && isChild(child));

    /**
     * A window's children in the order their WM_PAINT comes: from the top of
     * their stacking down, except that a WS_EX_TRANSPARENT one waits for the
     * siblings beneath it, as its style promises -- so that a label over a
     * picture is drawn over the picture, and not first and then painted over.
     * Taken one window at a time the rule is "the first transparent window
     * gives way to the first opaque one beneath it"; applied until nothing is
     * left, that is every opaque sibling in its order, then every transparent
     * one in its order.
     *
     * @param {any} record
     */
    const paintedChildrenOf = record=>{
        const children = childrenOf(record);
        const transparent = (/** @type {any} */ child)=>(child.exStyle & WS_EX_TRANSPARENT) !== 0;
        return [...children.filter(child=>!transparent(child)), ...children.filter(transparent)];
    };

    /**
     * A window's descendants in the order they paint, each followed by its
     * own: what RDW_ALLCHILDREN sends WM_PAINT to after the window.
     *
     * @param {any} record
     * @returns {any[]}
     */
    const paintedDescendantsOf = record=>paintedChildrenOf(record)
        .flatMap(child=>[child, ...paintedDescendantsOf(child)]);

    /**
     * Every live window in the order it is painted: top-level windows from
     * the bottom up, each followed by its descendants in their painting
     * order.
     *
     * @returns {any[]}
     */
    const paintOrder = ()=>{
        // Every window's children gathered in one pass, in creation order, as
        // childrenOf finds them: a pass of every window for each window grew
        // with the square of every window a program ever made, which is what
        // a destroyed one stays among.
        /** @type {Map<number, any[]>} */
        const byParent = new Map();
        for (const record of windows.values())
        {
            if (!record.destroyed && isChild(record))
            {
                const siblings = byParent.get(record.parent);
                if (siblings)
                {
                    siblings.push(record);
                }
                else
                {
                    byParent.set(record.parent, [record]);
                }
            }
        }
        /** @type {any[]} */
        const listed = [];
        /** @param {any} record */
        const visit = record=>{
            listed.push(record);
            const children = byParent.get(record.hwnd);
            if (!children)
            {
                return;
            }
            // Opaque siblings first, then the transparent ones, as
            // paintedChildrenOf orders them.
            for (const child of children)
            {
                if ((child.exStyle & WS_EX_TRANSPARENT) === 0)
                {
                    visit(child);
                }
            }
            for (const child of children)
            {
                if ((child.exStyle & WS_EX_TRANSPARENT) !== 0)
                {
                    visit(child);
                }
            }
        };
        for (const record of windows.values())
        {
            if (!record.destroyed && !isChild(record))
            {
                visit(record);
            }
        }
        return listed;
    };

    /**
     * Whether paintOrder lists a window: it and every window it is placed
     * inside still standing, up to a top-level one.
     *
     * @param {any} record
     */
    const inPaintOrder = record=>{
        // Bounded: children a program looped into each other with SetParent
        // reach no top-level window, and paintOrder lists none of them.
        let steps = windows.size;
        for (let at = record; steps-- >= 0; at = windows.get(at.parent))
        {
            if (!at || at.destroyed)
            {
                return false;
            }
            if (!isChild(at))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * The rectangles, in screen coordinates, of the windows over a window
     * inside its own top-level window's surface: each shown sibling above
     * it, or above an ancestor, that clips its siblings; and with
     * WS_CLIPCHILDREN its own shown children. What its visible region leaves
     * out, so that a window repainting itself does not draw over the control
     * in front of it. Another top-level window covers nothing: each draws on
     * a surface of its own and the screen is composed of them, as with the
     * desktop window manager. A transparent window paints after what is
     * beneath it and covers nothing.
     *
     * @param {any} record
     * @param {boolean} [withChildren]  Whether its own children count; a move
     *        that takes them along leaves them out.
     * @returns {import('../gdi32/rects.js').Rect[]}
     */
    const coveringOf = (record, withChildren = true)=>{
        /** @type {import('../gdi32/rects.js').Rect[]} */
        const covers = [];
        /** @param {any} each */
        const covering = each=>shown(each) && (each.exStyle & WS_EX_TRANSPARENT) === 0;
        // What a window region leaves out of it and its ancestors: nothing of
        // it is shown there, and what is beneath shows instead.
        for (let at = record; at; at = isChild(at) ? windows.get(at.parent) : null)
        {
            covers.push(...geometry.holesOf(at));
        }
        for (let at = record; at && isChild(at); at = windows.get(at.parent))
        {
            if ((at.style & WS_CLIPSIBLINGS) === 0)
            {
                continue;
            }
            // Siblings are kept topmost first: those before it are over it.
            for (const sibling of childrenOf({ hwnd: at.parent }))
            {
                if (sibling === at)
                {
                    break;
                }
                if (covering(sibling))
                {
                    covers.push(...geometry.shapeRects(sibling));
                }
            }
        }
        if (withChildren && (record.style & WS_CLIPCHILDREN) !== 0)
        {
            for (const child of childrenOf(record))
            {
                if (shown(child))
                {
                    covers.push(...geometry.shapeRects(child));
                }
            }
        }
        return covers;
    };

    /**
     * Puts a top-level window on top of the others: last in the order the
     * records are kept in, which is the order they are painted and hit in.
     * What it now shows that the windows over it hid is marked to paint;
     * the rest of it still shows its pixels.
     *
     * @param {any} record
     * @param {boolean} [marks]  False when the caller marks what changed itself,
     *        as SetWindowPos does for the move it restacks with.
     * @returns {boolean} whether it moved in the stacking
     */
    const raise = (record, marks = true)=>{
        const top = topLevelOf(record);
        // On top already when the last record is it or one of its own, which
        // follow it.
        const last = [...windows.values()].at(-1);
        if (windows.get(top.hwnd) !== top || (last && topLevelOf(last) === top))
        {
            return false;
        }
        const watched = marks && shown(top) ? beforeChange(top) : null;
        // Its descendants follow it, so that a walk in record order still
        // meets a parent before its children.
        const moved = [top, ...descendantsOf(top)];
        for (const each of moved)
        {
            windows.delete(each.hwnd);
        }
        for (const each of moved)
        {
            windows.set(each.hwnd, each);
        }
        directory.raise?.(top.hwnd);
        if (watched)
        {
            afterChange(watched);
        }
        tell(top);
        adoptOrder();
        return true;
    };

    /**
     * Moves a child within its siblings' stacking -- which for children is
     * the order the records are kept in, topmost first -- as SetWindowPos's
     * hWndInsertAfter says: HWND_BOTTOM below them all, a sibling's handle
     * just below that sibling, and the top for anything else.
     *
     * What it now shows is marked to paint, and what it now hides of itself
     * shows what is beneath, which paints there.
     *
     * @param {any} record @param {number} after
     * @param {boolean} [marks]  As `raise`.
     * @returns {boolean} whether it moved in the stacking
     */
    const restack = (record, after, marks = true)=>{
        if (inPlace(record, after))
        {
            return false;
        }
        const watched = marks && shown(record) ? beforeChange(record) : null;
        const order = stackingFor(record, after);
        const moved = new Set(order);
        /** @type {any[]} */
        const kept = [];
        let placed = false;
        for (const each of windows.values())
        {
            if (!moved.has(each))
            {
                kept.push(each);
            }
            else if (!placed)
            {
                kept.push(...order);
                placed = true;
            }
        }
        windows.clear();
        for (const each of kept)
        {
            windows.set(each.hwnd, each);
        }
        if (watched)
        {
            afterChange(watched);
        }
        tell(record);
        return true;
    };

    /**
     * A child's siblings, itself among them, as `restack` would order them.
     *
     * @param {any} record @param {number} after
     */
    const stackingFor = (record, after)=>{
        const HWND_BOTTOM = 1;
        const others = childrenOf({ hwnd: record.parent }).filter(each=>each !== record);
        const sibling = others.findIndex(each=>each.hwnd === (after >>> 0));
        const at = (after >>> 0) === HWND_BOTTOM ? others.length : sibling + 1;
        return [...others.slice(0, at), record, ...others.slice(at)];
    };

    /**
     * Whether SetWindowPos's restacking would leave what shows as it is: a
     * child already where hWndInsertAfter puts it; a top-level window with
     * nothing shown over it, or sent to the bottom, which this build does not
     * do. A top-level window raised over hidden ones is still raised.
     *
     * @param {any} record @param {number} after
     */
    const inPlace = (record, after)=>{
        if (isChild(record))
        {
            const order = stackingFor(record, after);
            const was = childrenOf({ hwnd: record.parent });
            return was.length === order.length && was.every((each, index)=>each === order[index]);
        }
        const top = topLevelOf(record);
        if ((after | 0) === 1 || windows.get(top.hwnd) !== top)
        {
            return true;
        }
        const records = [...windows.values()];
        return records.slice(records.indexOf(top) + 1)
            .every(each=>each.destroyed || !shown(each) || topLevelOf(each) === top);
    };

    /** @param {any} record  Whether it and every ancestor is shown. */
    const shown = record=>{
        for (let at = record; at; at = isChild(at) ? windows.get(at.parent) : null)
        {
            if ((at.style & WS_VISIBLE) === 0)
            {
                return false;
            }
        }
        return true;
    };

    /** What the menu objects answer of menus, once they are made. @type {any} */
    let menus = null;
    const geometry = createGeometry(hwnd=>windows.get(hwnd >>> 0) ?? null,
        record=>menus?.barHeight(record) ?? MENU_HEIGHT);

    /**
     * Has the guest answer where a window lies until any changes (`layoutMoved`). Not the
     * desktop, whose size is the screen's, nor what lies in a window with a menu: DrawMenuBar may
     * make its bar another height, which is no field of the window's.
     *
     * @param {any} record
     */
    const keepPlace = record=>{
        for (let at = record; at; at = isChild(at) ? windows.get(at.parent >>> 0) : null)
        {
            if (at === desktop || (at.menu ?? 0) !== 0)
            {
                return;
            }
        }
        userWords.placeKept(record.hwnd, geometry.windowRect(record),
            geometry.clientOrigin(record), geometry.clientSize(record));
    };
    /**
     * Has the guest answer a window of the caller's own to GetFocus or GetActiveWindow.
     *
     * @param {number} hwnd @param {(hwnd: number, thread: number) => void} keep
     */
    const keepOwn = (hwnd, keep)=>{
        const record = hwnd === 0 ? null : windows.get(hwnd >>> 0);
        const caller = threadIdOf(host.callerThread?.());
        if (record && !record.destroyed && record !== desktop && caller !== null
            && creatorOf(record) === caller)
        {
            keep(hwnd, caller);
        }
    };

    /**
     * The window the program is active through.
     *
     * There is one process on this machine and its windows are the only ones
     * there are, so the foreground window is whichever of them was last shown
     * or given the focus -- and never nothing while a visible top-level window
     * exists. A program told that no window is in the foreground concludes it
     * has been put behind another, and one of this era then re-activates
     * itself every frame: it brings its window to the top, clips the cursor
     * again, and restarts whatever it plays when it comes back -- the menu
     * sliding in, the camera settling -- so the picture never stops arriving.
     */
    let active = 0;
    /** Who is told of it as it moves (`whenActivationMoves`). @type {((hwnd: number) => void)[]} */
    const activationListeners = [];
    /** @param {number} hwnd */
    const setActive = hwnd=>{
        active = hwnd;
        userWords.moved();
        for (let at = 0; at < activationListeners.length; at++)
        {
            activationListeners[at](hwnd);
        }
    };
    // Its windows go as they are next looked for (`live`): until then who was told is told less.
    host.onThreadEnd?.(thread=>{
        if (active !== 0 && windows.get(active)?.thread === thread)
        {
            // cold: once a thread's end
            activationListeners.forEach(listener=>listener(0));
        }
    });
    /**
     * The window of this program that held the focus when activation moved
     * the run's foreground away from it, until the focus moves on.
     */
    let detached = 0;
    /**
     * Whether the run's foreground window is another process's: this one's
     * windows were told they lost it, and none of them is active until one is
     * activated again.
     */
    let foreignForeground = false;
    /** What WM_ACTIVATEAPP last told the application: false once it went. */
    let applicationActive = true;
    let deactivations = 0;
    const activeWindow = ()=>{
        if (active !== 0 && live(active))
        {
            return active;
        }
        if (foreignForeground)
        {
            return 0;
        }
        // From the last one made, by index: asked at every read of an input device.
        const records = windows.records();
        for (let at = records.length - 1; at >= 0; at--)
        {
            const record = records[at];
            if (!record.destroyed && (record.style & WS_VISIBLE) !== 0 && !isChild(record))
            {
                return record.hwnd;
            }
        }
        return 0;
    };
    /**
     * A thread's own active window, made by its SetActiveWindow while another
     * thread of the program had the activation: as Windows keeps the active
     * window per message queue, the window is active to its thread and hears
     * so, and the foreground stays where it is (Wine's ddraw test_window_style:
     * a window of the test's second thread has the foreground). Gone once the
     * thread has the activation itself.
     *
     * @type {Map<number, number>}
     */
    const threadActive = new Map();
    /** @param {unknown} thread @returns {number} that thread's own active window, or zero */
    const activeOfThread = thread=>{
        const hwnd = threadActive.get(threadIdOf(thread) ?? -1) ?? 0;
        return live(hwnd) ? hwnd : 0;
    };
    /**
     * SetActiveWindow from a thread without the activation: the thread's
     * window before it hears WM_NCACTIVATE(FALSE) and WA_INACTIVE, this one
     * WM_NCACTIVATE(FALSE) -- it is not the foreground window -- and
     * WA_ACTIVE, each naming the other. The keyboard focus stays with the
     * thread that has the activation.
     *
     * @param {number} hwnd @param {unknown} thread
     * @returns {number | Promise<number>} the thread's active window before
     */
    const activateInThread = (hwnd, thread)=>{
        const id = threadIdOf(thread);
        const record = live(hwnd);
        if (id === null || !record)
        {
            return 0;
        }
        const target = topLevelOf(record).hwnd;
        const previous = activeOfThread(thread);
        if (previous === target)
        {
            return previous;
        }
        threadActive.set(id, target);
        /** @type {[number, number, number, number][]} */
        const told = previous !== 0
            ? [[previous, WM_NCACTIVATE, 0, target], [previous, WM_ACTIVATE, WA_INACTIVE, target]]
            : [];
        told.push([target, WM_NCACTIVATE, 0, previous], [target, WM_ACTIVATE, WA_ACTIVE, previous]);
        return andThen(told.reduce((/** @type {unknown} */ before, [to, message, wParam, lParam])=>
            andThen(before, ()=>(live(to) ? send(to, message, wParam, lParam, thread) : 0)),
        0), ()=>previous);
    };

    /**
     * Makes a top-level window the active one, telling the window that loses
     * activation and the one that gains it, and moving the focus into it.
     *
     * Everything is sent, before the call that caused it returns -- SetFocus,
     * ShowWindow, CreateWindowEx with WS_VISIBLE, a click taken from the
     * queue -- in the order user32's message tests pin: WM_NCACTIVATE(0) and
     * WM_ACTIVATE(WA_INACTIVE) to the window losing it, WM_NCACTIVATE(1) and
     * WM_ACTIVATE to the one gaining it, then WM_KILLFOCUS and WM_SETFOCUS as
     * the focus follows (SetActiveWindowSeq2). When nothing of the program was
     * active the program itself becomes the active application, and each of
     * its top-level windows hears WM_ACTIVATEAPP(1) first (WmCreatePopupSeq).
     *
     * @param {number} hwnd
     * @param {{ thread?: unknown, how?: number, focus?: boolean,
     *     from?: { hwnd: number, thread: number } | null }} [options]
     *        `how` is WM_ACTIVATE's wParam for the window gaining it:
     *        WA_CLICKACTIVE when a click did it. `focus`: false when SetFocus
     *        activates, which places the focus itself.
     * @returns {number | Promise<number>} once every procedure told has answered
     */
    const activate = (hwnd, options = {})=>{
        const record = live(hwnd);
        const target = record ? topLevelOf(record).hwnd : 0;
        if (target === 0 || target === active)
        {
            return activateNow(hwnd, options);
        }
        // A CBT hook hears first, while the window losing activation is
        // still the active one, and may forbid it.
        return andThen(askActivate(target, options.how ?? WA_ACTIVE,
            options.thread ?? host.callerThread?.()),
        refused=>((refused | 0) !== 0 ? 0 : activateNow(hwnd, options)));
    };

    /**
     * HCBT_ACTIVATE, whose lParam is a CBTACTIVATESTRUCT: whether a click
     * did it, and the window active until now.
     *
     * @param {number} target @param {number} how @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const askActivate = (target, how, thread)=>{
        if (!nextHook(WH_CBT, thread))
        {
            return 0;
        }
        const at = host.allocate?.(L.CBTACTIVATESTRUCT.SIZE) ?? 0;
        return withGuestBlock(host, at, ()=>{
            if (at !== 0)
            {
                writeActivation(guest, at, L, how === WA_CLICKACTIVE, active);
            }
            return callHook(WH_CBT, null, [HCBT_ACTIVATE, target, at], thread);
        });
    };

    /**
     * The activation itself, once nothing has forbidden it.
     *
     * @param {number} hwnd
     * @param {{ thread?: unknown, how?: number, focus?: boolean,
     *     from?: { hwnd: number, thread: number } | null }} options
     *     `from`: the window and thread of another program that had the
     *     foreground, when that program made this window the foreground one
     * @returns {number | Promise<number>}
     */
    const activateNow = (hwnd, { thread, how = WA_ACTIVE, from = null, focus = true })=>{
        const record = live(hwnd);
        const previous = active;
        // The run's foreground window as it was, before the focus moving
        // into this one makes this one the run's.
        const runBefore = directory.foreground?.() ?? 0;
        const focusBefore = focusWindow();
        setActive(record ? topLevelOf(record).hwnd : 0);
        if (record)
        {
            threadActive.delete(creatorOf(record) ?? -1);
        }
        host.traceActivation?.(`hwnd=0x${(hwnd >>> 0).toString(16)} active=0x${active.toString(16)}`
            + ` previous=0x${previous.toString(16)} focus=0x${focusBefore.toString(16)}`
            + ` here=${active !== 0 && answeredHere(active, thread)}`);
        if (record)
        {
            rootOwnerOf(record).lastActivePopup = active;
        }
        if (active === previous)
        {
            return 0;
        }
        const gained = active;
        // A window of the program's is the run's foreground window now; the
        // one before it, another program's, is named to it below.
        let foreign = 0;
        let foreignThread = 0;
        if (gained !== 0 && gained !== desktop?.hwnd)
        {
            // Another program activated this window and moved the run's
            // foreground to it already, saying whose it had been.
            const prior = from ? from.hwnd : runBefore;
            if (prior !== 0 && directory.ownerOf(prior) !== processId)
            {
                foreign = prior;
                foreignThread = from ? from.thread : directory.stateOf?.(prior)?.threadId ?? 0;
            }
            foreignForeground = false;
            directory.setForeground?.(gained);
            // Made the foreground window, it came to the top of its band.
            adoptOrder();
        }
        else
        {
            // The desktop, or nothing: the run's foreground window, when it
            // was this program's, is no window now.
            const prior = directory.foreground?.() ?? 0;
            if (prior !== 0 && directory.ownerOf(prior) === processId)
            {
                directory.setForeground?.(0);
            }
        }
        // The run lets go of a focus outside the new foreground window at
        // once; to this program it is still where it was until the focus
        // moves and that window hears WM_KILLFOCUS.
        if (focusBefore !== 0 && (directory.focus?.() ?? 0) === 0)
        {
            detached = focusBefore;
        }
        /** @type {[number, number, number, number][]} */
        const told = [];
        if (previous !== 0)
        {
            told.push([previous, WM_NCACTIVATE, 0, 0],
                [previous, WM_ACTIVATE, WA_INACTIVE, gained]);
        }
        // The program is the active application or stops being it when the
        // activation comes from, or goes to, nothing or the desktop -- the
        // one window here that is not the program's -- or another program's
        // window. lParam names the thread on the other side: that program's.
        /** @param {number} which */
        const programs = which=>which !== 0 && which !== desktop?.hwnd;
        if (programs(previous) !== programs(gained))
        {
            applicationActive = programs(gained);
            deactivations += applicationActive ? 0 : 1;
            for (const top of [...windows.values()]
                .filter(each=>!each.destroyed && !isChild(each)).reverse())
            {
                told.push([top.hwnd, WM_ACTIVATEAPP, programs(gained) ? 1 : 0, foreignThread]);
            }
        }
        else if (programs(previous) && programs(gained))
        {
            // Between two threads of the program, each thread's top-level
            // windows hear that their thread lost or gained the activation,
            // the other thread named (Wine's ddraw test_coop_level_activateapp:
            // a window of the test's second thread had the foreground).
            const lost = live(previous) ? creatorOf(live(previous)) : null;
            const won = live(gained) ? creatorOf(live(gained)) : null;
            if (lost !== null && won !== null && lost !== won)
            {
                const tops = [...windows.values()]
                    .filter(each=>!each.destroyed && !isChild(each)).reverse();
                for (const [whose, flag, other] of /** @type {const} */ ([[lost, 0, won],
                    [won, 1, lost]]))
                {
                    for (const top of tops.filter(each=>creatorOf(each) === whose))
                    {
                        told.push([top.hwnd, WM_ACTIVATEAPP, flag, other]);
                    }
                }
            }
        }
        if (gained !== 0)
        {
            told.push([gained, WM_NCACTIVATE, 1, 0],
                [gained, WM_ACTIVATE, how, previous !== 0 ? previous : foreign]);
        }
        /**
         * The messages from `index` up to `end`, one after another.
         *
         * @param {number} index @param {number} end
         * @returns {number | Promise<number>}
         */
        const tell = (index, end)=>{
            if (index >= end)
            {
                return 0;
            }
            const [target, message, wParam, lParam] = told[index];
            return andThen(live(target) ? tellOwner(target, message, wParam, lParam, thread) : 0,
                ()=>tell(index + 1, end));
        };
        const SWP_RAISE = 0x0001 | 0x0002;
        const deactivating = previous !== 0 ? 2 : 0;
        // The order Windows tells it in: the window losing the activation,
        // EVENT_SYSTEM_FOREGROUND, the one gaining it brought to the top
        // (WM_WINDOWPOSCHANGING, and WM_WINDOWPOSCHANGED only if it moved in
        // the stacking), the applications, the window gaining it -- whose
        // WM_ACTIVATE gives it the focus in the default procedure -- and then,
        // unless SetFocus asked, the focus put in it if it still has none
        // (win32u set_active_window; msg.c WmSetFocus_1, WmShowNormal).
        // The raise is the gaining window's own thread's to make: another
        // thread's window hears only the notifications, which wait for nobody.
        return andThen(tell(0, deactivating), ()=>andThen(programs(gained)
            ? winEvent(EVENT_SYSTEM_FOREGROUND, gained, OBJID_WINDOW, thread) : 0,
        ()=>andThen(programs(gained) && live(gained) && answeredHere(gained, thread)
            ? placeWindow([gained, 0, 0, 0, 0, 0, SWP_RAISE], thread) : 0,
        ()=>andThen(tell(deactivating, told.length), ()=>{
            const current = focusWindow();
            // Gone to the desktop or to nothing, the program keeps no focus.
            if (!programs(gained) && current !== 0 && detached === current)
            {
                detached = 0;
                return tellOwner(current, WM_KILLFOCUS, 0, 0, thread);
            }
            // Another thread's window answers WM_ACTIVATE -- and its default
            // procedure takes the focus -- only when that thread looks at its
            // queue; the focus is placed for it now, as SetFocus expects to
            // find it (msg.c test_SetFocus, input attached).
            if ((!focus && answeredHere(gained, thread)) || active !== gained || !programs(gained)
                || !live(gained) || (current !== 0 && topLevelOf(live(current)).hwnd === gained))
            {
                return 0;
            }
            holdFocus(gained);
            return andThen(current !== 0 ? tellOwner(current, WM_KILLFOCUS, gained, 0, thread) : 0,
                ()=>andThen(winEvent(EVENT_OBJECT_FOCUS, gained, OBJID_CLIENT, thread),
                    ()=>(live(gained) ? tellOwner(gained, WM_SETFOCUS, current, 0, thread) : 0)));
        }))));
    };

    /**
     * The window the keyboard goes to. Separate from the active window: the
     * active one is a top-level window, the focus is usually a control in
     * it, and both are asked for by name.
     */
    //
    // There is one focus for every program, and it is the run's: this program
    // keeps no copy of it, and reads where the run keeps it (`manager.js`'s
    // cells). One of its windows has the focus when that word names it.
    const focusWindow = ()=>{
        const held = directory.focus?.() ?? 0;
        if (held !== 0)
        {
            detached = 0;
            return live(held) ? held : 0;
        }
        return detached !== 0 && live(detached) ? detached : 0;
    };
    /**
     * A window of this program takes the focus, from every window of every
     * program (`manager.setFocus`), or this program lets it go. The run lists
     * the window first, if it has not yet, as one taking the focus while it
     * is being made does.
     *
     * @param {number} hwnd
     */
    const holdFocus = hwnd=>{
        detached = 0;
        const record = live(hwnd);
        if (record)
        {
            tell(record);
        }
        directory.noteFocus?.(hwnd, processId);
    };
    /**
     * Moves the focus, telling the window that loses it and the one that
     * gains it -- in that order, as Windows sends them -- and activating the
     * new one's top-level window.
     *
     * @param {number} hwnd  Zero takes the focus from everything.
     * @param {unknown} [thread]
     * @returns {number | Promise<number>} the window that had it
     */
    const setFocus = (hwnd, thread)=>{
        const before = focusWindow();
        const target = wholeAddress(hwnd);
        const on = thread ?? host.callerThread?.();
        const WS_POPUP_CHILD = WS_CHILD | 0x80000000;
        if (target === 0)
        {
            // Taking the focus from everything: nothing to do with none.
            if (before === 0)
            {
                return 0;
            }
            return andThen(askCbt(HCBT_SETFOCUS, 0, before, on), refused=>{
                if ((refused | 0) !== 0)
                {
                    return 0;
                }
                holdFocus(0);
                return andThen(tellOwner(before, WM_KILLFOCUS, 0, 0, on), ()=>before);
            });
        }
        const record = live(target);
        if (!record)
        {
            return 0;
        }
        // The desktop, and a window of a thread whose input is not joined to
        // the caller's, are not the caller's to focus (msg.c test_SetFocus).
        if (record === desktop || heldByCaller(target) === 0)
        {
            host.setLastError?.(ERROR_ACCESS_DENIED);
            return 0;
        }
        if (before === target)
        {
            return before;
        }
        // Up to the top-level window, which is activated first: none on the
        // way may be minimized or disabled, and a child must have a parent.
        let top = record;
        // A child whose parent is the desktop takes no focus, though the CBT
        // hook still hears it asked for (msg.c WmSetFocus_3).
        let orphan = false;
        for (;;)
        {
            if ((top.style & (WS_MINIMIZE | WS_DISABLED)) !== 0)
            {
                return 0;
            }
            if ((top.style & WS_POPUP_CHILD) !== WS_CHILD)
            {
                break;
            }
            const parent = live(top.parent);
            if (!parent || parent === desktop)
            {
                orphan = true;
                break;
            }
            top = parent;
        }
        // A CBT hook hears first, and may forbid it: then nothing moves.
        return andThen(askCbt(HCBT_SETFOCUS, target, before, on), refused=>{
            if ((refused | 0) !== 0)
            {
                return 0;
            }
            if (orphan)
            {
                host.setLastError?.(ERROR_INVALID_PARAMETER);
                return 0;
            }
            // Activation is told first, the top-level window taking the focus
            // with it; then the focus moves on, from whatever has it by then,
            // which is what the call answers.
            const activated = top.hwnd !== active
                ? activate(top.hwnd, { thread: on, focus: false }) : 0;
            return andThen(activated, ()=>{
                if (!live(target) || active !== top.hwnd)
                {
                    return 0;
                }
                const previous = focusWindow();
                if (previous === target)
                {
                    return previous;
                }
                holdFocus(target);
                // EVENT_OBJECT_FOCUS between the one losing it hearing so and
                // the one gaining it.
                return andThen(previous !== 0
                    ? tellOwner(previous, WM_KILLFOCUS, target, 0, on) : 0,
                ()=>andThen(winEvent(EVENT_OBJECT_FOCUS, target, OBJID_CLIENT, on),
                    ()=>andThen(tellOwner(target, WM_SETFOCUS, previous, 0, on),
                        ()=>previous)));
            });
        });
    };

    /** The threads AttachThreadInput joined, each to the ones it shares input with. */
    /** @type {Map<number, Set<number>>} */
    const attachedInput = new Map();

    /**
     * A window the calling thread's input holds, or zero: the active window
     * and the focus are a thread's own, as Windows keeps them per message
     * queue, and another thread asking is answered NULL unless
     * AttachThreadInput joined the two, directly or through other threads
     * joined to both: attached threads share one input state (input.c
     * test_attach_input, test_AttachThreadInput). A setup
     * that made its wizard while a please-wait dialog of another thread was
     * active had it owned by that dialog, and gone with it.
     *
     * @param {number} hwnd
     */
    const heldByCaller = hwnd=>{
        const record = live(hwnd);
        const caller = threadIdOf(host.callerThread?.());
        const owner = record ? creatorOf(record) : null;
        if (!record || caller === null || owner === null || owner === caller)
        {
            return hwnd;
        }
        const reached = new Set([caller]);
        const pending = [caller];
        for (let at = pending.pop(); at !== undefined; at = pending.pop())
        {
            for (const next of attachedInput.get(at) ?? [])
            {
                if (next === owner)
                {
                    return hwnd;
                }
                if (!reached.has(next))
                {
                    reached.add(next);
                    pending.push(next);
                }
            }
        }
        return 0;
    };

    /** The window that has the mouse, or zero. */
    let captured = 0;
    /**
     * Gives the mouse to a window, or to none, and tells the window that had it - the same one
     * taking it again too (Wine's msg.c, test_DoubleSetCapture). Answers which that was.
     *
     * @param {number} hwnd @param {unknown} [thread] @returns {number | Promise<number>}
     */
    const setCapture = (hwnd, thread = host.callerThread?.())=>{
        const previous = captured;
        captured = live(hwnd) ? hwnd >>> 0 : 0;
        // The run routes the page's pointer to the window holding it.
        directory.noteCapture?.(captured, processId);
        if (dragged && !insideOf(live(captured), dragged.record))
        {
            endDrag();
        }
        return live(previous) ? andThen(tellOwner(previous, WM_CAPTURECHANGED, 0, captured, thread),
            ()=>previous) : previous;
    };
    /** @param {unknown} [thread] */
    const releaseCapture = thread=>setCapture(0, thread);

    /**
     * The class's menu by its id or its name, the name read now: the program may write over it
     * once the class is registered. None for a name that cannot be read.
     *
     * @param {number} name  lpszMenuName. @param {Text} text
     */
    const menuKeyOf = (name, text)=>{
        try
        {
            return resourceKey(name, text);
        }
        catch (e){
            if (/** @type {{ code?: string }} */ (e)?.code !== 'GUEST_ACCESS')
            {
                throw e;
            }
            host.divergence?.('RegisterClass', 'a menu name that cannot be read: no menu');
            return 0;
        }
    };

    /**
     * The menu of its class a window made without one has, a menu of its own out of the module
     * that makes it or the one that registered the class.
     *
     * @param {any} cls @param {number} instance
     * @returns {number} its handle, or zero
     */
    const classMenu = (cls, instance)=>{
        const key = cls?.menuKey ?? 0;
        const menu = key === 0 ? 0 : menus.load(instance, key) || menus.load(cls.instance, key);
        if (menu !== 0 && !cls.menuNoted)
        {
            cls.menuNoted = true;
            const named = typeof key === 'string' ? `"${key}"` : key;
            host.note?.(`the class ${cls.baseName ?? cls.name} names a menu, ${named}: `
                + 'its windows made with none have it');
        }
        return menu;
    };

    /**
     * @param {import('./structs.js').WindowClassFields} fields
     * @param {Text} text  registered through the wide form, so its
     *     procedure reads wide text
     * @returns {number} the atom, or zero if the class cannot be registered
     */
    const register = (fields, text)=>{
        // A name, or an integral atom, which is the class "#<number>"; a
        // string atom names the class its name does.
        const given = fields.className;
        const asked = given > LAST_ATOM ? text.read(given, MAX_CLASS_NAME)
            : given !== 0 && given < FIRST_STRING_ATOM ? `#${given}`
                : directory.registeredName(given) ?? '';
        if (asked.length === 0 || (fields.classExtra | 0) < 0 || (fields.windowExtra | 0) < 0)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        // Under a context whose manifest names the class, it is registered by
        // its versioned name, which only that context's base name and the
        // versioned name itself then find (`classByName`); it is still known
        // by the name it was registered by (GetClassName).
        const name = host.windowClass?.(asked)?.versioned ?? asked;
        // A handle registers the procedure behind it, reading what it reads.
        const behind = procBehind(fields.wndProc);
        const cls = { ...fields, name, baseName: asked, atom: 0, unicode: text.wide,
            menuKey: menuKeyOf(fields.menuName, text),
            ...behind ? { wndProc: behind.address, unicode: behind.unicode } : {} };
        const refused = classes.add(cls);
        if (refused !== 0)
        {
            host.setLastError?.(refused);
            return 0;
        }
        // The atom is the name's in the table registered messages and
        // clipboard formats share, as Windows' is: two classes of one name
        // have one, and GetClipboardFormatName reads the name back - the
        // name it was registered by, a versioned class's too.
        cls.atom = integralAtom(asked) ?? directory.holdClass(asked);
        atoms.set(cls.atom, asked);
        return cls.atom;
    };

    /**
     * GetClassInfo(Ex) in either width: the class the module's call finds,
     * its instance as Windows reports it (`classes.reportedInstance`), the
     * name the caller asked by, and its atom for an answer.
     *
     * @param {number} instance @param {number} className @param {number} out
     * @param {Text} text @param {boolean} extended
     */
    const classInfo = (instance, className, out, text, extended)=>{
        const cls = classOf(className, text, wholeAddress(instance), 'info');
        if (!cls)
        {
            host.setLastError?.(ERROR_CLASS_DOES_NOT_EXIST);
            return 0;
        }
        if (wholeAddress(out) === 0)
        {
            return 0;
        }
        // lpszClassName is what the caller asked by, a name or an atom.
        const reported = { ...procRead(cls, text.wide),
            instance: classes.reportedInstance(cls, instance),
            className: wholeAddress(className) };
        writeWindowClass(guest, wholeAddress(out), reported, L,
            extended ? L.WNDCLASSEXA : undefined);
        return cls.atom || 1;
    };

    /**
     * A class with its procedure as a call of one encoding reads it.
     *
     * @param {any} cls @param {boolean} reader
     */
    const procRead = (cls, reader)=>({ ...cls,
        wndProc: procAs(cls.wndProc, cls.unicode === true, reader) });

    /**
     * Forgets a class, which only a class with no window left may be.
     *
     * @param {number} className  A name or an atom.
     * @param {Text} text   Whether the name is a wide string.
     * @param {number} instance  The module whose local class it is; none, the program's.
     */
    const unregister = (className, text, instance)=>{
        const cls = classOf(className, text, instance, 'unregister');
        if (!cls)
        {
            host.setLastError?.(ERROR_CLASS_DOES_NOT_EXIST);
            return 0;
        }
        for (const record of windows.values())
        {
            if (record.cls === cls && !record.destroyed)
            {
                host.setLastError?.(ERROR_CLASS_HAS_WINDOWS);
                return 0;
            }
        }
        if (!classes.has(cls))
        {
            // A system class may be unregistered too, and is then gone for
            // the process.
            cls.unregistered = true;
            return 1;
        }
        classes.remove(cls);
        directory.releaseClass(cls.atom);
        const named = cls.atom < FIRST_STRING_ATOM
            ? classes.all().some(other=>other.atom === cls.atom)
            : directory.registeredName(cls.atom) !== null;
        if (!named)
        {
            atoms.delete(cls.atom);
        }
        return 1;
    };

    /**
     * @param {number} value
     * @param {number} fallback  Used when the guest asked the system to choose.
     */
    const coordinate = (value, fallback)=>
        (value >>> 0) === CW_USEDEFAULT ? fallback : (value | 0);

    /**
     * Destroys a window and everything that hangs off it. A child outliving its
     * parent is a handle nobody is left to close.
     *
     * WM_DESTROY is *sent*: the window procedure runs before this returns,
     * while whatever the program keeps behind the window still exists. A
     * program that destroys its window and then frees the object the
     * procedure reads through GWL_USERDATA is entitled to that order, and
     * one handed the message later, from its queue, called into freed
     * memory. Then the children go, then WM_NCDESTROY, the last message a
     * window sees, and only then does the handle stop resolving.
     *
     * A window whose creation failed part way is taken down with less: one
     * refused by the CBT hook never existed to its procedure and hears
     * nothing; one whose WM_CREATE answered -1 hears WM_NCDESTROY alone.
     *
     * @param {number} hwnd @param {unknown} [thread]
     * @param {'all' | 'ncdestroy' | 'none'} [told]  Which of the two it hears.
     * @returns {number | Promise<number>} 1 when there was a window to destroy
     */
    const destroyWindow = (hwnd, thread, told = 'all')=>{
        const record = live(hwnd);
        if (!record || record === desktop)
        {
            return 0;
        }
        host.queue.purge(record.hwnd);
        // Its timers go with it. Windows destroys them, and one left behind
        // would go on making WM_TIMER for a window that no longer exists.
        host.queue.killTimersFor?.(record.hwnd);
        // So do its hot keys: one left registered would keep eating the
        // keystroke for a window that can no longer be delivered to.
        host.queue.unregisterHotKeysFor?.(record.hwnd);
        const on = thread ?? host.callerThread?.();
        // Windows hides the window before WM_DESTROY, so from here neither it
        // nor a child of it is handed a WM_PAINT: a framework pumping its
        // queue from WM_DESTROY was given one for a child already past
        // WM_NCDESTROY, where BeginPaint fails.
        record.dying = true;
        /** @param {number} message @returns {number | Promise<number>} */
        const tell = message=>(told === 'all' || (told === 'ncdestroy' && message === WM_NCDESTROY)
            ? send(record.hwnd, message, 0, 0, on)
            : 0);
        // The active window hands the activation on before WM_DESTROY, as
        // Windows hides it first (Wine's WINPOS_ActivateOtherWindow): the
        // window before it is active again, the run's foreground and focus
        // with it. A run whose foreground and focus went with the window sent
        // the keyboard to nobody -- a game's loader brought a popup forward
        // and destroyed it at once, and no key reached the game after.
        // Before it hears WM_DESTROY, as DestroyWindow takes it down
        // (msg.c WmDestroyChildSeq, WmDestroyOverlappedSeq): a child's
        // parents are told, a child is told it is hidden, a visible window is
        // hidden -- which hands the activation on, and a child's focus to its
        // parent -- and EVENT_OBJECT_DESTROY. A window that was never made to
        // its procedure is spared all of it.
        const SWP_HIDING = 0x0080 | 0x0010 | 0x0004 | 0x0002 | 0x0001;
        const aChild = (record.style & WS_CHILD) !== 0;
        const hide = ()=>andThen(aChild ? send(record.hwnd, WM_SHOWWINDOW, 0, 0, on) : 0,
            ()=>((record.style & WS_VISIBLE) !== 0
                ? placeWindow([record.hwnd, 0, 0, 0, 0, 0, SWP_HIDING], on) : 0));
        const focus = focusWindow();
        const holdsFocus = aChild && focus !== 0 && (focus === record.hwnd
            || isDescendant(live(focus), record));
        const before = told !== 'all' ? (record.hwnd === active ? activateOther(record, on) : 0)
            : andThen(aChild ? parentNotify(record, WM_DESTROY, on) : 0, ()=>andThen(hide(),
                ()=>andThen(record.hwnd === active ? activateOther(record, on) : 0,
                    ()=>andThen(holdsFocus && live(record.parent)
                        ? setFocus(record.parent, on) : 0,
                    ()=>winEvent(EVENT_OBJECT_DESTROY, record.hwnd, OBJID_WINDOW, on)))));
        return andThen(before, ()=>andThen(tell(WM_DESTROY), ()=>{
            // Its children and the windows it owns go with it.
            const children = [...windows.values()].filter(child=>child !== record
                && !child.destroyed
                && (child.parent === record.hwnd || child.owner === record.hwnd));
            /** @param {number} index @returns {number | Promise<number>} */
            const destroyChildren = index=>(index < children.length
                ? andThen(destroyWindow(children[index].hwnd, on, told),
                    ()=>destroyChildren(index + 1))
                : 1);
            return andThen(destroyChildren(0),
                ()=>andThen(tell(WM_NCDESTROY), ()=>{
                    // What it shows is read as it goes: its children went
                    // before it, and what they left is its own now.
                    const watched = beforeChange(record);
                    forget(record);
                    if (!watched.wasShown)
                    {
                        return 1;
                    }
                    afterChange(watched);
                    return andThen(eraseShown(on), ()=>1);
                }));
        }));
    };

    /**
     * DestroyWindow as a program calls it: only the thread that made the
     * window may, another is refused with ERROR_ACCESS_DENIED (msg.c
     * test_interthread_messages); a CBT hook hears first, and one that
     * answers non-zero keeps the window.
     *
     * @param {number} hwnd @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const destroyAsked = (hwnd, thread)=>{
        const record = live(hwnd);
        if (!record || record === desktop)
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }
        const on = thread ?? host.callerThread?.();
        const maker = creatorOf(record);
        const asking = threadIdOf(on);
        if (maker !== null && asking !== null && maker !== asking)
        {
            host.setLastError?.(ERROR_ACCESS_DENIED);
            return 0;
        }
        return andThen(askCbt(HCBT_DESTROYWND, record.hwnd, 0, on),
            refused=>((refused | 0) !== 0 ? 0 : destroyWindow(record.hwnd, on)));
    };

    /**
     * The end of a window, once its procedure has heard the last it will:
     * the handle stops resolving, and nothing it held is left behind.
     *
     * @param {any} record
     */
    const forget = record=>{
        host.queue.purge(record.hwnd);
        host.queue.killTimersFor?.(record.hwnd);
        host.queue.unregisterHotKeysFor?.(record.hwnd);
        record.destroyed = true;
        layoutMoved();
        // A dialog's font is the dialog manager's, made from its template,
        // and goes with the dialog.
        if (record.dialogFont)
        {
            draw?.deleteFont?.(record.dialogFont);
        }
        directory.close(record.hwnd);
        toldRun.delete(record.hwnd);
        paint.forgetContexts(record);
        if (active === record.hwnd)
        {
            setActive(0);
        }
        if ((directory.focus?.() ?? 0) === record.hwnd)
        {
            holdFocus(0);
        }
        if (captured === record.hwnd)
        {
            captured = 0;
        }
        if (tracking?.hwnd === record.hwnd)
        {
            stopTracking();
        }
        // Its menu goes with it, as DestroyWindow is documented to destroy
        // it; one a program took back with SetMenu is its own again.
        if ((record.menu ?? 0) !== 0)
        {
            table.DestroyMenu.handler([record.menu]);
        }
    };

    /**
     * Whether a window has a word of `size` bytes at an index, by a call that takes that size:
     * in the bytes its class asked for, or of a field. ERROR_INVALID_INDEX where not.
     *
     * @param {any} record @param {number} index @param {2 | 4 | 8} size
     */
    const hasLong = (record, index, size)=>{
        const at = index | 0;
        const has = at >= 0 ? at + size <= record.extra.byteLength
            : size === 2 ? at === GWL_USERDATA
                : WINDOW_FIELDS.has(at) && (size === L.pointerSize || !GWLP_ALONE.has(at));
        if (!has)
        {
            host.setLastError?.(ERROR_INVALID_INDEX);
        }
        return has;
    };

    /**
     * @param {any} record @param {number} index
     * @param {boolean} [unicode]  Read through GetWindowLongW.
     */
    const windowLong = (record, index, unicode = false)=>{
        switch (index | 0){
            case GWL_WNDPROC:
                return procOfWindow(record, unicode);
            case GWL_HINSTANCE:
                return record.instance;
            case GWL_HWNDPARENT:
                // The parent, or for a window on the desktop its owner.
                return record.parent !== 0 ? record.parent : record.owner ?? 0;
            case GWL_ID:
                return record.id;
            case GWL_STYLE:
                return record.style;
            case GWL_EXSTYLE:
                return record.exStyle;
            case GWL_USERDATA:
                return record.userData;
            default:
                break;
        }
        const at = index | 0;
        // A dialog's procedure, as its window procedure is: a handle to a
        // reader of the other encoding (dialog.c test_aw_conversion_dlgproc).
        if (at === DWLP.DLGPROC && record.dlgProcUnicode !== undefined)
        {
            return procAs(pointers.get(record.extra, at), record.dlgProcUnicode, unicode);
        }
        // Anything outside the extra bytes the class asked for is not this
        // window's storage, and reading it would be reading somebody else's.
        return at >= 0 && at + 4 <= record.extra.byteLength ? record.extra.getUint32(at, true) : 0;
    };

    /**
     * A pointer-sized long of a 64-bit process's window: eight of its extra
     * bytes whole, or a field GWLP_ names. The procedure and the module are
     * addresses, zero-extended: one past 2 GiB in a program linked
     * /LARGEADDRESSAWARE is itself, not 0xFFFFFFFF_8... (a procedure's handle,
     * 0xFFFFxxxx, is ULONG_PTR-wide as Wine's WINPROC_HANDLE is). USERDATA
     * and ID are LONG_PTRs: whole where SetWindowLongPtr set them
     * (`longHigh`), a LONG set through SetWindowLong sign-extended; a handle
     * and a style sign-extended, as RAX is.
     *
     * @param {any} record @param {number} index
     * @param {boolean} [unicode]  Read through GetWindowLongPtrW: a procedure is
     *     its address to a reader of its own encoding, as `windowLong` answers.
     * @returns {bigint}
     */
    const windowLongPtr = (record, index, unicode = false)=>{
        const at = index | 0;
        const dialogProcedure = at === DWLP.DLGPROC && record.dlgProcUnicode !== undefined;
        if (at >= 0 && !dialogProcedure)
        {
            return at + 8 <= record.extra.byteLength ? record.extra.getBigUint64(at, true) : 0n;
        }
        const value = windowLong(record, index, unicode);
        if (at === GWL_WNDPROC || at === GWL_HINSTANCE || dialogProcedure)
        {
            // Whole: an image a 64-bit program keeps at its own base past 4 GiB.
            return BigInt(wholeAddress(value));
        }
        const low = value >>> 0;
        const high = record.longHigh?.get(at);
        return high !== undefined ? BigInt(high) << 32n | BigInt(low)
            : BigInt.asUintN(64, BigInt(low | 0));
    };

    /**
     * SetWindowLongPtr: its value whole in the extra bytes, its low half in a
     * field GWLP_ names; answers the long it replaced.
     *
     * @param {number} hwnd @param {number} index @param {number | bigint} value
     * @param {boolean} unicode
     * @returns {bigint | Promise<bigint>}
     */
    const changeWindowLongPtr = (hwnd, index, value, unicode)=>{
        const [low, high] = halvesOf(value);
        const record = windowNamed(hwnd);
        if (!record || !hasLong(record, index, 8))
        {
            return 0n;
        }
        const previous = windowLongPtr(record, index, unicode);
        const at = index | 0;
        const dialogProcedure = at === DWLP.DLGPROC && record.dlgProcUnicode !== undefined;
        if (at < 0 || dialogProcedure)
        {
            // A procedure or an instance of an image past 4 GiB: whole, as
            // the bridge joins a declared address (a high half that names one).
            const address = at === GWL_WNDPROC || at === GWL_HINSTANCE || dialogProcedure;
            const field = address && high !== 0 && high < 2 ** 21 ? high * 2 ** 32 + low : low | 0;
            return andThen(changeWindowLong(record, index, field, unicode), done=>{
                if (done === false)
                {
                    return 0n;
                }
                if (at === GWL_USERDATA || at === GWL_ID)
                {
                    (record.longHigh ??= new Map()).set(at, high >>> 0);
                }
                return previous;
            });
        }
        if (at + 8 <= record.extra.byteLength)
        {
            record.extra.setUint32(at, low >>> 0, true);
            record.extra.setUint32(at + 4, high >>> 0, true);
        }
        return previous;
    };

    /**
     * SetWindowLong's change, a style's asked about first: the window hears
     * WM_STYLECHANGING with a STYLESTRUCT whose styleNew it may change, gets
     * what it left, and hears WM_STYLECHANGED with the old style and the one
     * it got (MSDN, WM_STYLECHANGING and WM_STYLECHANGED).
     *
     * @param {any} record @param {number} index @param {number} value
     * @param {boolean} unicode
     * @returns {boolean | undefined | Promise<boolean | undefined>} false when refused
     */
    const changeWindowLong = (record, index, value, unicode)=>{
        const at = (index | 0) === GWL_STYLE || (index | 0) === GWL_EXSTYLE
            ? host.allocate?.(8) ?? 0 : 0;
        if (at === 0)
        {
            return storeWindowLong(record, index, value, unicode);
        }
        return andThen(changeStyle(at, record, index, value, unicode), ignoreStyleAnswer);
    };

    // Neither notification can refuse the change. The window can edit the
    // new style during the first one, and reads both styles during the second.
    const ignoreStyleAnswer = ()=>undefined;
    /**
     * @param {number} at @param {any} record @param {number} index
     * @param {number} value @param {boolean} unicode
     */
    const changeStyle = (at, record, index, value, unicode)=>withGuestBlock(host, at, ()=>{
        const thread = host.callerThread?.();
        const old = windowLong(record, index) >>> 0;
        guest.set32(at, old);
        guest.set32(at + 4, value);
        return andThen(send(record.hwnd, WM_STYLECHANGING, index, at, thread), ()=>{
            storeWindowLong(record, index, guest.u32(at + 4), unicode);
            guest.set32(at, old);
            guest.set32(at + 4, windowLong(record, index));
            return send(record.hwnd, WM_STYLECHANGED, index, at, thread);
        });
    });

    /**
     * @param {any} record @param {number} index @param {number} value
     * @param {boolean} [unicode]  Set through SetWindowLongW: a procedure set
     *     so reads wide text, and one set through the ANSI form reads bytes.
     * @returns {boolean | undefined} false when the change is refused
     */
    const storeWindowLong = (record, index, value, unicode = false)=>{
        switch (index | 0){
            case GWL_WNDPROC: {
                // A handle sets the procedure behind it, reading what it
                // reads; NULL keeps the procedure and only switches the
                // encoding (win.c test_set_window_long).
                const behind = procBehind(value);
                if (wholeAddress(value) === 0)
                {
                    record.procUnicode = procReads(record);
                    record.unicode = unicode;
                    return;
                }
                delete record.procUnicode;
                record.wndProc = behind ? behind.address : wholeAddress(value);
                record.unicode = behind ? behind.unicode : unicode;
                return;
            }
            case GWL_HWNDPARENT: {
                // A window whose parent is the desktop is given an owner this
                // way, never itself; any other is moved to another parent, the
                // desktop making it one of the desktop's (win.c
                // test_parent_owner). Neither may close a loop.
                const target = live(value >>> 0);
                const toDesktop = (value >>> 0) === 0 || target === desktop;
                if (record === desktop || ((value >>> 0) !== 0 && !target))
                {
                    return false;
                }
                if (record.parent === 0)
                {
                    if (target === record)
                    {
                        return false;
                    }
                    record.owner = toDesktop ? 0 : target.hwnd;
                }
                else
                {
                    if (!toDesktop && (target === record || isDescendant(target, record)))
                    {
                        return false;
                    }
                    record.parent = toDesktop ? 0 : target.hwnd;
                }
                tell(record);
                return true;
            }
            case GWL_ID:
                record.id = value >>> 0;
                record.longHigh?.delete(GWL_ID);
                return;
            case GWL_STYLE:
                // A top-level window clips its siblings whatever it is given,
                // a minimized one stays minimized until it is restored (win.c
                // test_set_window_style), and the window edge follows the
                // frame it now has.
                record.style = ((record.parent === 0 ? value | WS_CLIPSIBLINGS : value)
                    | (record.style & WS_MINIMIZE)) >>> 0;
                record.exStyle = edgeFor(record.style, record.exStyle);
                tell(record);
                return;
            case GWL_EXSTYLE:
                // A window no longer layered forgets how it was: set layered
                // again, it has neither attributes nor a picture of its own.
                if ((value & WS_EX_LAYERED) === 0)
                {
                    record.layered = undefined;
                    record.layeredBy = undefined;
                }
                record.exStyle = edgeFor(record.style, value);
                tell(record);
                return;
            case GWL_USERDATA:
                record.userData = value >>> 0;
                record.longHigh?.delete(GWL_USERDATA);
                return;
            case GWL_HINSTANCE:
                record.instance = wholeAddress(value);
                return;
            default:
                break;
        }
        const at = index | 0;
        if (at === DWLP.DLGPROC && record.dlgProcUnicode !== undefined)
        {
            // Set through one encoding, the dialog procedure is of it; a
            // handle sets the procedure behind it, of the encoding it stands for.
            const behind = procBehind(value);
            pointers.set(record.extra, at, wholeAddress(behind ? behind.address : value));
            record.dlgProcUnicode = behind ? behind.unicode : unicode;
            return;
        }
        if (at >= 0 && at + 4 <= record.extra.byteLength)
        {
            record.extra.setUint32(at, value >>> 0, true);
        }
    };

    /**
     * A retrieved message as the retrieving call's encoding reads it: a
     * character posted by one kind of caller, or made by TranslateMessage out
     * of a key, reaches the other kind as its own code for the character.
     *
     * @param {any} entry @param {boolean} unicode  The retrieving call's.
     */
    const retrieved = (entry, unicode)=>(CHARACTER_MESSAGES.has(entry.message >>> 0)
        && (entry.unicode === true) !== unicode
        ? { ...entry, wParam: convertCharacter(entry.wParam,
            textAs(guest, entry.unicode === true), textAs(guest, unicode)), unicode }
        : entry);

    /**
     * @param {number} hwnd  The window filter PeekMessage and GetMessage take.
     * @returns {number | null}
     */
    const windowFilter = hwnd=>{
        const value = wholeAddress(hwnd);
        if (value === 0)
        {
            return ANY_WINDOW;
        }
        return value === HWND_THREAD_MESSAGES ? 0 : value;
    };

    /**
     * Delivers a retrieved message to the procedure it is for: what
     * DispatchMessage does, and what a modal loop does in its own pump.
     *
     * @param {DispatchedMessage & { time?: number }} message
     * @param {unknown} [thread]  Whose call this answers, when the caller has awaited.
     * @returns {number | Promise<number>}
     */
    const deliver = (message, thread)=>{
        // A timer that named a TIMERPROC is called instead of the window
        // procedure, and that is the whole reason a timer may have no window
        // at all: the procedure is where it goes.
        if (message.message === WM_TIMER && message.lParam !== 0)
        {
            // Only a procedure a live timer registered: anyone can post a
            // WM_TIMER, and its lParam is otherwise an address to call that
            // the poster chose. Windows drops such a message undispatched.
            const [id, whole] = paramsOf(message);
            const proc = typeof whole === 'bigint' ? Number(whole) : message.lParam >>> 0;
            if (host.queue.isTimerProc && !host.queue.isTimerProc(message.hwnd, id, proc))
            {
                return 0;
            }
            // Inside a frame of DispatchMessage's own, as Windows' __except
            // around the call: an exception the procedure does not take ends
            // the call answering zero (UOI_TIMERPROC_EXCEPTION_SUPPRESSION,
            // on by default).
            return host.dispatch(proc, {
                ...message,
                // A TIMERPROC takes the tick count where a window procedure
                // takes the lParam.
                lParam: message.time ?? 0,
                wide: typeof id === 'bigint' ? { w: id } : undefined,
            }, thread, true);
        }
        // Not `live`: a WM_DESTROY still has to reach the procedure of the
        // window it is telling about its own end.
        const record = windows.get(message.hwnd);
        if (!record)
        {
            return 0;
        }
        if (record.wndProc === 0)
        {
            // A window of a class nobody supplied a procedure for: the
            // message goes where a procedure would have sent it anyway, to
            // the default one, which is what keeps a WM_PAINT for such a
            // window from being retrieved for ever.
            return translated(host, message, false, ansi=>table.DefWindowProcA.handler(
                [ansi.hwnd, ansi.message, ansi.wParam, ansi.lParam]));
        }
        // Whatever comes back is the answer, including a promise: running a
        // window procedure means running guest code, and the bridge suspends
        // this call until it returns.
        return callProcedure(record.wndProc, message, thread);
    };

    /**
     * Hooks in installation order. A thread hears its own hooks newest
     * first, then the global ones newest first (`nextHook`).
     *
     * @type {{ handle: number, type: number, proc: number, thread: number,
     *     owner?: number | null }[]}
     */
    const hooks = [];

    /**
     * The accessibility events (hooks.js), which the window manager raises
     * where Windows does: a window made, shown, hidden, moved, destroyed,
     * given the focus or brought to the foreground, and its text set
     * (user32:msg's sequences place each among the messages).
     */
    const winEvents = createWinEventHooks(host, {
        windowThread: hwnd=>{
            const record = live(hwnd);
            return record ? threadIdOf(record.thread) : null;
        },
        later: (owner, run)=>{
            listOf(inbox, owner).push(/** @type {any} */ ({ run }));
            host.queue.sent?.(owner);
        },
    });

    /**
     * @param {number} event @param {number} hwnd @param {number} object
     * @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const winEvent = (event, hwnd, object, thread)=>winEvents.notify(event, hwnd >>> 0, object,
        CHILDID_SELF, thread);

    /**
     * WM_PARENTNOTIFY up a child's line of parents: each is told, the low
     * word the event, the high word the id of the window under it and lParam
     * that window, as long as the window under it is a child without
     * WS_EX_NOPARENTNOTIFY (msg.c WmCreateChildSeq, WmDestroyChildSeq).
     *
     * @param {any} record @param {number} message  WM_CREATE or WM_DESTROY.
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const parentNotify = (record, message, thread)=>{
        /** @type {[number, number, number][]} */
        const told = [];
        for (let below = record; below && (below.style & WS_CHILD) !== 0
            && (below.exStyle & WS_EX_NOPARENTNOTIFY) === 0;)
        {
            const above = live(below.parent);
            if (!above || above === desktop)
            {
                break;
            }
            told.push([above.hwnd, ((below.id & 0xffff) << 16 | message) >>> 0, below.hwnd]);
            below = above;
        }
        /** @param {number} at @returns {number | Promise<number>} */
        const next = at=>(at >= told.length ? 0
            : andThen(send(told[at][0], WM_PARENTNOTIFY, told[at][1], told[at][2], thread),
                ()=>next(at + 1)));
        return next(0);
    };

    /** How deep each thread is in hook calls, by thread identifier. */
    /** @type {Map<number, number>} */
    const hookDepth = new Map();

    /**
     * The first hook, or the one following `after` in this thread's chain.
     * A caller without a thread id hears every thread's hooks.
     *
     * @param {number} type @param {unknown} thread @param {number | null} [after]
     */
    const nextHook = (type, thread, after = null)=>{
        const id = threadIdOf(thread);
        for (let group = 0; group < 2; group++)
        {
            const global = group === 1;
            for (let at = hooks.length - 1; at >= 0; at--)
            {
                const hook = hooks[at];
                if (hook.type !== type || (hook.thread === 0) !== global
                    || (!global && id !== null && hook.thread !== id))
                {
                    continue;
                }
                if (after === null)
                {
                    return hook;
                }
                if (hook.handle === after)
                {
                    after = null;
                }
            }
        }
        return null;
    };

    /**
     * A message shown to the message filter hooks - WH_SYSMSGFILTER's, the
     * system's, then the thread's WH_MSGFILTER - as a modal loop shows them
     * each message it is about to process: 1 when a hook answered nonzero,
     * and the message is not to be processed.
     *
     * @param {number} msg  the MSG in guest memory
     * @param {number} code @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const msgFilter = (msg, code, thread)=>andThen(
        callHook(WH_SYSMSGFILTER, null, [code, 0, msg], thread), system=>(system !== 0 ? 1
            : andThen(callHook(WH_MSGFILTER, null, [code, 0, msg], thread),
                own=>(own !== 0 ? 1 : 0))));

    /**
     * A message a loop of this side's is about to process, shown to the filter hooks as a MSG.
     *
     * @param {any} message @param {number} code @param {unknown} thread
     */
    const filtered = (message, code, thread)=>{
        const at = host.allocate?.(L.MSG.SIZE) ?? 0;
        return at === 0 ? 0 : withGuestBlock(host, at, ()=>{
            writeMessage(guest, at, message, L);
            return msgFilter(at, code, thread);
        });
    };

    /**
     * Calls the first hook of a thread's chain of a type, or the one after `after`.
     *
     * @param {number} type @param {number | null} after  A hook handle, or null for the first.
     * @param {number[]} args @param {unknown} thread
     * @returns {number | Promise<number>} what the hook answered; 0 with none to call.
     */
    const callHook = (type, after, args, thread)=>{
        const next = nextHook(type, thread, after);
        if (!next || !host.call)
        {
            return 0;
        }
        // A hook whose own work sets off what it hooks -- a CBT hook clicking
        // a button, whose focus activates the window the hook is hearing
        // about -- would call itself without end; past a depth the thread's
        // hooks are passed over and what they hook goes on (Wine's
        // dialog.c msgbox_hook_proc).
        const id = threadIdOf(thread ?? host.callerThread?.()) ?? 0;
        const depth = hookDepth.get(id) ?? 0;
        if (depth >= HOOK_DEPTH)
        {
            return 0;
        }
        hookDepth.set(id, depth + 1);
        /** @param {any} answer */
        const out = answer=>{
            hookDepth.set(id, (hookDepth.get(id) ?? 1) - 1);
            return answer;
        };
        /** @type {any} */
        let answer;
        try
        {
            answer = host.call(next.proc, args, thread);
        }
        catch (e){
            out(0);
            throw e;
        }
        return typeof answer?.then === 'function' ? answer.then(out, (/** @type {unknown} */ e)=>{
            out(0);
            throw e;
        }) : out(answer);
    };

    /**
     * Shows an input event to the low-level hooks of a type before it is
     * queued: the newest WH_KEYBOARD_LL or WH_MOUSE_LL hook, which reaches
     * the older ones through CallNextHookEx, is called on the thread that
     * installed it with the event's structure in guest memory. A hook of the
     * thread putting the event in is called there and then; one of another
     * thread is called as that thread next looks at its queue, and the
     * thread putting the event in waits for it -- for LowLevelHooksTimeout
     * at most, after which the event goes in as if nobody had objected.
     * Either way an answer other than zero takes the event away. With no
     * such hook nothing is made.
     *
     * @param {number} type @param {number} wParam  The message the event makes.
     * @param {() => Uint8Array} structure  The MSLLHOOKSTRUCT or KBDLLHOOKSTRUCT.
     * @param {unknown} [thread]  The thread putting the event in.
     * @param {boolean} [device]  The event is the device's, put in by no
     *     thread of the program: every hook is called on its own thread.
     * @returns {number | Promise<number>}
     */
    const lowLevelHook = (type, wParam, structure, thread, device = false)=>{
        const on = device ? null : thread ?? host.callerThread?.();
        const hook = nextHook(type, on);
        if (!hook || !host.call || !host.allocate)
        {
            return 0;
        }
        const call = host.call;
        const allocate = host.allocate;
        const bytes = lowLevelLayout(type, structure(), host.pointerSize === 8);
        /** @param {unknown} who */
        const run = who=>{
            const at = allocate(bytes.length);
            return at === 0 ? 0 : withGuestBlock(host, at, ()=>{
                guest.setBytes(at, bytes);
                return call(hook.proc, [HC_ACTION, wParam >>> 0, at], who);
            });
        };
        const caller = threadIdOf(on);
        if (hook.owner === undefined || hook.owner === null
            || (!device && (caller === null || hook.owner === caller)))
        {
            return run(on);
        }
        const owner = hook.owner;
        return new Promise(resolve=>{
            let settled = false;
            /** @param {number} answer */
            const settle = answer=>{
                if (!settled)
                {
                    settled = true;
                    resolve(answer);
                }
            };
            listOf(inbox, owner).push(/** @type {any} */ ({ run: (/** @type {unknown} */ who)=>
                andThen(run(who), (/** @type {number} */ answer)=>{
                    settle(answer);
                    return 0;
                }) }));
            host.queue.sent?.(owner);
            if (!host.later?.(LOW_LEVEL_HOOKS_TIMEOUT, ()=>settle(0)))
            {
                // No clock to time it out by: the event goes in now.
                settle(0);
            }
        });
    };

    // Device input, from the input layer, is shown to the low-level hooks
    // through the queue it is posted to. With no such hook nothing is asked
    // and the input layer posts as it always did.
    if (host.queue && 'lowLevel' in host.queue)
    {
        /** @param {'mouse' | 'keyboard'} kind */
        const typeOf = kind=>(kind === 'mouse' ? WH_MOUSE_LL : WH_KEYBOARD_LL);
        host.queue.lowLevel = {
            hooked: kind=>nextHook(typeOf(kind), null) !== null,
            show: (kind, message)=>lowLevelHook(typeOf(kind),
                lowLevelMessage(kind, message.message), ()=>lowLevelStructure(kind, message),
                null, true),
        };
    }

    /**
     * Asks a thread's CBT hooks about what is about to happen to a window;
     * an answer other than zero forbids it. A thread with no CBT hook is
     * asked nothing, and nothing waits.
     *
     * @param {number} code @param {number} wParam @param {number} lParam
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const askCbt = (code, wParam, lParam, thread)=>(!nextHook(WH_CBT, thread) ? 0
        : callHook(WH_CBT, null, [code, wParam >>> 0, lParam >>> 0], thread));

    /**
     * A window record and the handle that names it, with everything a window
     * has defaulted.
     *
     * Separate from CreateWindowExA because not every window comes from that
     * call: a dialog's controls are windows of system classes this build does
     * not register, and they still need real handles that DestroyWindow,
     * GetWindowTextA and the message queue all work on.
     *
     * @param {any} fields
     */
    const makeWindow = fields=>{
        const record = {
            hwnd: 0,
            className: '',
            title: '',
            style: 0,
            exStyle: 0,
            parent: 0,
            instance: 0,
            id: 0,
            wndProc: 0,
            // Whether the procedure reads wide text: IsWindowUnicode.
            unicode: false,
            menu: 0,
            x: 0,
            y: 0,
            width: 0,
            height: 0,
            userData: 0,
            extra: new DataView(new ArrayBuffer(0)),
            destroyed: false,
            // The update region, its rectangles and the one around them
            // (paint.js `setUpdate`).
            /** @type {{ left: number, top: number, right: number, bottom: number }[] | null} */
            updateArea: null,
            /** @type {{ left: number, top: number, right: number, bottom: number } | null} */
            updateRect: null,
            erase: false,
            ncDirty: false,
            // The thread whose call made it: its messages wait in that
            // thread's queue, and it ends with that thread.
            thread: host.callerThread?.() ?? null,
            ...fields,
        };
        // hWndParent names the parent of a child window and the owner of any
        // other, which sits on the desktop: the top-level window of what it
        // names, since only a top-level window owns another. A message-only
        // window keeps the parent that makes it one.
        if (record.owner === undefined)
        {
            record.owner = 0;
            if ((record.style & (WS_CHILD | WS_POPUP)) !== WS_CHILD && record.parent !== 0
                && record.parent !== HWND_MESSAGE)
            {
                const named = windows.get(record.parent);
                record.owner = named && !named.destroyed ? topLevelOf(named).hwnd : 0;
                record.parent = 0;
            }
        }
        // A system class supplies the procedure and the name a program reads
        // back: `#128` in a template is the Button class.
        const system = systemClasses.has(foldName(String(record.className)))
            ? classNamed(String(record.className)) : null;
        if (system && record.wndProc === 0)
        {
            record.className = system.name;
            record.wndProc = system.wndProc;
            if (record.extra.byteLength < system.windowExtra)
            {
                record.extra = new DataView(new ArrayBuffer(system.windowExtra));
            }
        }
        record.hwnd = directory.open(processId);
        windows.set(record.hwnd, watchFields(record));
        hasQueue(record.thread);
        if ((record.style & WS_VISIBLE) !== 0)
        {
            appear(record);
        }
        tell(record);
        return record;
    };

    /**
     * A top-level window created visible is activated once it has been told
     * it is shown, as CreateWindowEx activates it (WmCreatePopupSeq); a child,
     * or a window refused on the way, is not.
     *
     * @param {any} record @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const activateCreated = (record, thread)=>((record.style & WS_VISIBLE) !== 0
        && !isChild(record) && live(record.hwnd) ? activate(record.hwnd, { thread }) : 0);

    /**
     * CreateWindowExA and CreateWindowExW, and the forms without the extended
     * style once its missing argument is filled in.
     *
     * A window of a program's class reads text in the encoding its class was
     * registered in; one of a system class, whose procedure takes both, in the
     * encoding of the call that created it -- which is what IsWindowUnicode
     * then answers.
     *
     * @param {number[]} args  The extended style first, then the eleven that
     *                         both entry points share.
     * @param {boolean} [unicode]  Whether the two names are wide strings.
     * @param {unknown} [caller]  The thread whose call this answers, named by
     *     a caller that is past an await.
     */
    const createWindow = (args, unicode = false, caller = undefined)=>{
        const child = mdi.childOf(args);
        if (child?.refused || (!child && (args[0] & WS_EX_MDICHILD) !== 0))
        {
            // WS_EX_MDICHILD names a child of an MDI client: anywhere else, or
            // a popup under MDIS_ALLCHILDSTYLES, it is no window at all.
            return 0;
        }
        return child ? createMdiChild(child, args, unicode, caller)
            : makeWindowFor(args, unicode, caller);
    };

    /**
     * Empties a text buffer the program handed over, answering whether it
     * could: zero, or an address nothing is mapped at, cannot be written.
     *
     * @param {number} out @param {number} width  Of a character, in bytes.
     */
    const emptied = (out, width)=>{
        if ((out >>> 0) === 0)
        {
            return false;
        }
        try
        {
            guest.fill(wholeAddress(out), 0, width);
            return true;
        }
        catch {
            return false;
        }
    };

    /**
     * A window's text or its length, asked of the window as a program's SendMessage asks: its
     * own thread runs the procedure, which alone knows the text.
     *
     * @param {number} hwnd @param {number} message @param {number} room
     * @param {number} out  A whole address. @param {import('../common/text.js').Text} text
     * @returns {number | Promise<number>}
     */
    const askText = (hwnd, message, room, out, text)=>
        // Null for a window that went while its thread was waited for.
        andThen(sendAcross(hwnd, message, room, out, host.callerThread?.(), text.wide),
            answer=>answer ?? 0);

    /**
     * WM_NCCALCSIZE: the procedure is handed where the window goes, in its
     * parent's client coordinates, and answers where its client area is in
     * it -- in an NCCALCSIZE_PARAMS, with the old rectangles and the
     * WINDOWPOS, when SetWindowPos asks. DefWindowProc answers the style's
     * frame; a procedure that answers otherwise has its client area where it
     * said (msg.c WmCreateOverlappedSeq; MSDN WM_NCCALCSIZE).
     *
     * @param {any} record
     * @param {{ x: number, y: number, width: number, height: number }} placed
     * @param {unknown} thread
     * @param {number} [pos]  the WINDOWPOS SetWindowPos places it with
     * @returns {number | Promise<number>}
     */
    const calcClient = (record, placed, thread, pos = 0)=>{
        const at = host.allocate?.(pos !== 0 ? L.NCCALCSIZE_PARAMS.SIZE : 16) ?? 0;
        if (at === 0)
        {
            return 0;
        }
        const window = { left: placed.x, top: placed.y, right: placed.x + placed.width,
            bottom: placed.y + placed.height };
        const words = [window.left, window.top, window.right, window.bottom];
        if (pos !== 0)
        {
            const edges = geometry.frame(record);
            const old = [record.x, record.y, record.x + record.width, record.y + record.height];
            words.push(...old, old[0] + edges.left, old[1] + edges.top, old[2] - edges.right,
                old[3] - edges.bottom);
        }
        guest.set32s(at, words);
        if (pos !== 0)
        {
            // The WINDOWPOS's address after the three rectangles, a pointer wide.
            guest.setPtr(at + L.NCCALCSIZE_PARAMS.lppos, pos);
        }
        return andThen(send(record.hwnd, WM_NCCALCSIZE, pos !== 0 ? 1 : 0, at, thread), ()=>{
            const [left, top, right, bottom] = [0, 4, 8, 12].map(offset=>guest.i32(at + offset));
            host.release?.(at);
            const style = geometry.styleFrame(record);
            const inset = { left: left - window.left, top: top - window.top,
                right: window.right - right, bottom: window.bottom - bottom };
            const frame = inset.left === style.left && inset.top === style.top
                && inset.right === style.right && inset.bottom === style.bottom ? null
                : { left: Math.max(0, inset.left), top: Math.max(0, inset.top),
                    right: Math.max(0, inset.right), bottom: Math.max(0, inset.bottom) };
            // The same frame again is no change to the layout.
            const was = record.ncFrame;
            if (!(frame && was && frame.left === was.left && frame.top === was.top
                && frame.right === was.right && frame.bottom === was.bottom))
            {
                record.ncFrame = frame;
            }
            return 0;
        });
    };

    /**
     * What a scroll leaves to be painted, worked out on regions rather than
     * the strip along one edge. Only the pixels inside `clip` move, and
     * only there do they land: of the part of `scroll` that changes -- in
     * `clip` and in what the context shows -- what the moved pixels cover
     * is good; the rest is not: the strip moved away from, what would have
     * come in from outside `clip`, and where the pixels came from a part
     * that does not show, as under a sibling over the window (win.c
     * test_scrollvalidate, dce.c test_scroll_window; MSDN ScrollWindowEx).
     *
     * @param {Rect[]} visible  What the context draws in.
     * @param {Rect} scroll @param {Rect} clip
     * @param {number} dx @param {number} dy
     * @returns {{ changed: Rect[], uncovered: Rect[] }}
     */
    const scrollAreas = (visible, scroll, clip, dx, dy)=>{
        const changed = intersectAreas(intersectAreas(visible, [scroll]), [clip]);
        const moved = intersectAreas(intersectAreas(offsetArea(changed, dx, dy), [clip]), visible);
        return { changed, uncovered: subtractAreas(changed, moved) };
    };

    /**
     * Moves the pixels of a scroll within the context, and answers what it
     * leaves to be painted.
     *
     * @param {number} hdc @param {Rect[]} visible
     * @param {Rect} scroll @param {Rect} clip
     * @param {number} dx @param {number} dy
     */
    const scrollPixels = (hdc, visible, scroll, clip, dx, dy)=>{
        if (dx === 0 && dy === 0)
        {
            return { changed: [], uncovered: [] };
        }
        const areas = scrollAreas(visible, scroll, clip, dx, dy);
        if (hdc !== 0 && areas.changed.length > 0)
        {
            // The context is clipped to what it shows already; a pixel moved
            // from a part that does not show lands in the update area.
            draw?.scroll?.(hdc, intersect(scroll, clip), dx, dy, clip);
        }
        return areas;
    };

    /**
     * Hands a scroll's update area back -- into the region and the rectangle
     * a caller gave -- and answers its kind of region.
     *
     * @param {Rect[]} update @param {number} region @param {number} updateRect
     */
    const handScrollBack = (update, region, updateRect)=>{
        const area = areaOf(update);
        const bounds = boundsOf(area);
        if ((updateRect >>> 0) !== 0)
        {
            guest.set32s(updateRect, [bounds.left, bounds.top, bounds.right,
                bounds.bottom]);
        }
        if ((region >>> 0) !== 0)
        {
            host.setRegion?.(region >>> 0, area);
        }
        return area.length === 0 ? NULLREGION : area.length === 1 ? SIMPLEREGION : COMPLEXREGION;
    };

    /**
     * An MDI child, however it was asked for: made with the style, place,
     * size and id its client gives it, its WM_CREATE handed an MDICREATESTRUCT
     * of what was asked -- in guest memory for as long as the window is being
     * made -- and then the client's, activated when it is shown.
     *
     * @param {{ client: number, args: number[], asked: number[] }} child
     * @param {number[]} args @param {boolean} unicode @param {unknown} [caller]
     */
    const createMdiChild = (child, args, unicode, caller)=>{
        const thread = caller ?? host.callerThread?.();
        const layout = L.MDICREATESTRUCT;
        const asked = host.allocate?.(layout.SIZE) ?? 0;
        const made = withGuestBlock(host, asked, ()=>{
            if (asked)
            {
                const [szClass, szTitle, hOwner, x, y, cx, cy, style, lParam] = child.asked;
                guest.fill(asked, 0, layout.SIZE);
                writeFields(guest, asked, layout, { szClass, szTitle, hOwner, x, y, cx, cy,
                    style, lParam });
            }
            return makeWindowFor([...child.args.slice(0, 11), asked || (args[11] ?? 0)],
                unicode, thread);
        });
        return andThen(made, window=>(window >>> 0) === 0 ? 0
            : andThen(mdi.adopt(child.client, window >>> 0, thread), ()=>window));
    };

    /**
     * @param {number[]} args @param {boolean} unicode @param {unknown} [caller]
     */
    const makeWindowFor = (args, unicode = false, caller = undefined)=>{
        const [exStyle, className, windowName, style, x, y, width, height, parent, menu, instance]
            = args;
        const cls = classOf(className, textAs(guest, unicode), wholeAddress(instance),
            'create');
        if (!cls)
        {
            host.setLastError?.(ERROR_CANNOT_FIND_WND_CLASS);
            return 0;
        }
        // A child needs something to be inside.
        if ((style & (WS_CHILD | WS_POPUP)) === WS_CHILD && (parent >>> 0) === 0)
        {
            host.setLastError?.(ERROR_TLW_WITH_WSCHILD);
            return 0;
        }
        // A child that leaves its place and size to the system is given none:
        // CW_USEDEFAULT means something only for a top-level window.
        const isChildStyle = (style & (WS_CHILD | WS_POPUP)) === WS_CHILD;
        // Any other window's hMenu is a menu, and one that is not makes no window.
        if (!isChildStyle && (menu >>> 0) !== 0
            && !(/** @type {any} */ (table)).IsMenu.handler([menu >>> 0]))
        {
            host.setLastError?.(ERROR_INVALID_MENU_HANDLE);
            return 0;
        }
        const bar = isChildStyle ? 0 : menu >>> 0 || classMenu(cls, wholeAddress(instance));
        const record = makeWindow({
            className: cls.baseName ?? cls.name,
            // The class it was made of, which its class longs read and
            // UnregisterClass looks for: a name is not enough where two
            // modules each have a class of it.
            cls,
            // The version of the common controls the window answers as: 6
            // for a class of Common Controls 6, reached by its versioned name.
            controlsVersion: cls.version ?? 5,
            title: (windowName >>> 0) === 0
                ? '' : textAs(guest, unicode).read(windowName, MAX_WINDOW_TEXT),
            unicode: procedures.has(cls.wndProc) || cls.wndProc === 0
                ? unicode : cls.unicode === true,
            // Not yet visible while it is being made: CreateWindowEx shows it
            // once WM_CREATE has been answered (announce), and a CBT hook or
            // the window's own procedure reads it hidden until then.
            style: (style & ~WS_VISIBLE) >>> 0,
            exStyle: exStyle >>> 0,
            // A window made on the desktop is a top-level window, which is
            // what a parent of zero already says.
            parent: desktop !== null && (parent >>> 0) === desktop.hwnd ? 0 : parent >>> 0,
            instance: wholeAddress(instance),
            // For a child window hMenu is its control id; for any other --
            // an owned popup included, and WS_CHILD | WS_POPUP, which is a
            // popup -- it is a menu handle, which the menu bookkeeping hangs
            // on to, the frame makes room for and DestroyWindow destroys.
            id: (style & (WS_CHILD | WS_POPUP)) === WS_CHILD ? menu >>> 0 : 0,
            menu: bar,
            wndProc: cls.wndProc,
            // x as CW_USEDEFAULT has the system choose the place and ignore
            // y, and nWidth the size, ignoring nHeight: the skeleton every
            // tutorial teaches passes 0 for both, and a window taken at its
            // word was zero pixels tall.
            x: coordinate(x, DEFAULT_ORIGIN),
            y: (x >>> 0) === CW_USEDEFAULT && !isChildStyle
                ? DEFAULT_ORIGIN : coordinate(y, DEFAULT_ORIGIN),
            width: coordinate(width, isChildStyle ? 0 : DEFAULT_WIDTH),
            height: (width >>> 0) === CW_USEDEFAULT && !isChildStyle
                ? DEFAULT_HEIGHT : coordinate(height, isChildStyle ? 0 : DEFAULT_HEIGHT),
            extra: new DataView(new ArrayBuffer(Math.max(cls.windowExtra, 0))),
        });
        // Input has to land somewhere, and what a person is looking at is the
        // window that was made most recently until something says otherwise.
        // Telling the host here is the only way it can know a handle it never
        // saw created.
        host.created?.(record.hwnd);
        return announce(record, args, unicode, caller);
    };

    /**
     * Tells a new window's procedure that it exists.
     *
     * This is not a courtesy. A window procedure does its setup in WM_CREATE --
     * it builds the object the window stands for, starts its timers, and hangs
     * that object off the window. A program whose procedure never receives it
     * gets a window that looks real from every angle and does nothing, and what
     * that looks like from outside is a program waiting patiently for something
     * it was supposed to have started itself.
     *
     * Both messages are *sent*, which means running guest code and answering
     * with a promise the bridge parks the caller on. WM_NCCREATE answering
     * FALSE and WM_CREATE answering -1 each mean the window must not exist, and
     * both are how a program refuses a window it cannot set up.
     *
     * The CREATESTRUCT holds the caller's own name pointers, so it is in the
     * encoding of the call, and reaches the procedure converted to its own.
     *
     * A window name given as text rather than a pointer -- what a dialog
     * template holds, which is not in guest memory -- is written behind the
     * structure, in the call's encoding, and lpszName points at it.
     *
     * @param {any} record @param {Array<number | string>} args
     * @param {boolean} [unicode]  Whether the call's names are wide strings.
     * @param {unknown} [caller]  Whose call this answers, when the caller has
     *     awaited before making the window.
     */
    const announce = (record, args, unicode = false, caller = undefined)=>{
        const [exStyle, className, , style, x, y, width, height,
            parent, menu, instance, params] = /** @type {number[]} */ (args);
        const givenName = args[2];
        const name = typeof givenName === 'string' ? givenName : null;
        // The class the procedure is told it was made of: the name it was
        // registered by where the caller named it by another - a versioned
        // class asked for by its base name under a context, or the reverse;
        // an atom, or the name itself, as the caller passed it.
        const registeredName = record.cls?.baseName;
        const alternate = wholeAddress(className) > LAST_ATOM && registeredName !== undefined
            && foldName(textAs(guest, unicode).read(wholeAddress(className),
                MAX_CLASS_NAME))
                !== foldName(registeredName) ? registeredName : null;
        // Named once, before anything is awaited: a call made after the hook
        // has answered is answering a call the bridge has already let go of.
        const thread = caller ?? host.callerThread?.();
        // Kept for a procedure on this side that reads it (the MDI client's
        // CLIENTCREATESTRUCT), which is handed no CREATESTRUCT.
        record.createParams = wholeAddress(Number(params ?? 0));
        // And the name as it was given, which a static loads its picture by.
        if (name === null)
        {
            record.createName = wholeAddress(Number(givenName ?? 0));
            record.createText = textAs(guest, unicode);
        }
        // The CBT hook sees the styles asked for, the window edge already
        // following the frame; the procedure, from WM_NCCREATE on, sees the
        // window as the window manager has settled it.
        const asked = edgeFor(style, exStyle);
        record.exStyle = (asked & ~WS_EX_LAYERED) >>> 0;
        const settle = ()=>{
            const created = createdStyles(record.style, record.exStyle | (asked & WS_EX_LAYERED));
            record.style = created.style;
            record.exStyle = created.exStyle;
        };
        /**
         * Visible now, when it was asked to be: the last thing CreateWindowEx
         * does, and EVENT_OBJECT_SHOW with it.
         *
         * @returns {number | Promise<number>}
         */
        const reveal = ()=>{
            if ((style & WS_VISIBLE) !== 0 && (record.style & WS_VISIBLE) === 0
                && live(record.hwnd))
            {
                record.style = (record.style | WS_VISIBLE) >>> 0;
                appear(record);
                return winEvent(EVENT_OBJECT_SHOW, record.hwnd, OBJID_WINDOW, thread);
            }
            return 0;
        };
        /** EVENT_OBJECT_CREATE, once WM_CREATE has let the window be. */
        const made = ()=>winEvent(EVENT_OBJECT_CREATE, record.hwnd, OBJID_WINDOW, thread);
        /**
         * A window made maximised or minimised is made in its normal place
         * and then put in that state, as ShowWindow would, before its parent
         * is told of it and before it is shown (win32u create_window; msg.c
         * WmCreateMaxPopupSeq).
         */
        const minMaxed = ()=>{
            const state = record.style & (WS_MINIMIZE | WS_MAXIMIZE);
            if (state === 0 || !live(record.hwnd))
            {
                return 0;
            }
            record.style = (record.style & ~(WS_MINIMIZE | WS_MAXIMIZE)) >>> 0;
            const minimising = (state & WS_MINIMIZE) !== 0;
            return andThen(askCbt(HCBT_MINMAX, record.hwnd, minimising ? SW_MINIMIZE
                : SW_SHOWMAXIMIZED, thread), refused=>{
                if ((refused | 0) !== 0 || !live(record.hwnd))
                {
                    return 0;
                }
                const normal = placeOf(record);
                return andThen(minimising ? (isChild(record) ? normal : iconPlace())
                    : maximisedPlace(record, thread), place=>{
                    record.style = (record.style | state) >>> 0;
                    record.normalPlace = normal;
                    const SWP_NOZORDER = 0x0004;
                    const SWP_NOACTIVATE = 0x0010;
                    return placeWindow([record.hwnd, 0, place.x, place.y, place.width,
                        place.height, SWP_FRAMECHANGED | SWP_STATECHANGED | SWP_NOZORDER
                        | SWP_NOACTIVATE], thread);
                });
            });
        };
        /**
         * The window, shown and then activated when it was created visible.
         * Made without being told its size, it is told when first shown.
         */
        const activated = ()=>{
            record.needsSize = (style & WS_VISIBLE) === 0;
            return andThen(reveal(), ()=>andThen(activateCreated(record, thread),
                ()=>andThen(eraseShown(thread), ()=>record.hwnd)));
        };
        // A procedure on this side reads no CREATESTRUCT: what it needs of one
        // is on the record.
        /** EVENT_OBJECT_CREATE, then the parents told of the child. */
        const told = ()=>andThen(made(), ()=>parentNotify(record, WM_CREATE, thread));
        // A window made on this side is not sent WM_NCCREATE; its procedure
        // marks it as that message would have. It is asked WM_NCCALCSIZE
        // before WM_CREATE all the same: a control that keeps a frame of its
        // own (a rebar's WS_BORDER is two pixels) is created with it.
        const onThisSide = ()=>{
            if (record.wndProc === 0)
            {
                return andThen(minMaxed(), ()=>andThen(told(), activated));
            }
            markReal(record, record.wndProc, WM_NCCREATE);
            return andThen(andThen(calcClient(record, record, thread), ()=>callProcedure(
                record.wndProc, { hwnd: record.hwnd, message: WM_CREATE, wParam: 0, lParam: 0 },
                thread)), created=>{
                if ((created | 0) === -1)
                {
                    return andThen(destroyWindow(record.hwnd, undefined, 'ncdestroy'), ()=>0);
                }
                return andThen(minMaxed(), ()=>andThen(told(), activated));
            });
        };
        /** Whether the window's procedure is still one this side runs. */
        const systemProcedure = ()=>record.wndProc === 0 || procedures.has(record.wndProc);
        // A CBT hook hears of every window, a system class's too: a framework
        // subclasses a dialog there, and the messages that follow go to it.
        const hooked = nextHook(WH_CBT, thread) !== null;
        if (!hooked)
        {
            settle();
        }
        if (systemProcedure() && !hooked)
        {
            return onThisSide();
        }
        if (!host.allocate)
        {
            settle();
            return activated();
        }
        // The CREATESTRUCT, and behind it the two words a CBT hook is handed
        // that point at it.
        const { CREATESTRUCTA, CBT_CREATEWNDA } = L;
        const nameAt = CREATESTRUCTA.SIZE + CBT_CREATEWNDA.SIZE;
        const unit = unicode ? 2 : 1;
        const classAt = nameAt + (name === null ? 0 : (name.length + 1) * unit);
        const create = host.allocate(classAt + (alternate === null ? 0
            : (alternate.length + 1) * unit));
        if (create === 0)
        {
            settle();
            return activated();
        }
        return withGuestBlock(host, create, ()=>{
            guest.fill(create, 0, nameAt);
            writeFields(guest, create, CREATESTRUCTA, {
                lpCreateParams: params ?? 0,
                hInstance: instance,
                hMenu: record.menu || menu,
                hwndParent: parent,
                cy: record.height,
                cx: record.width,
                y: record.y,
                x: record.x,
                style,
                lpszName: name === null ? Number(givenName) : create + nameAt,
                lpszClass: alternate === null ? className : create + classAt,
                dwExStyle: asked,
            });
            writeFields(guest, create + CREATESTRUCTA.SIZE, CBT_CREATEWNDA,
                { lpcs: create, hwndInsertAfter: 0 });
            if (name !== null)
            {
                guest.setText(create + nameAt, name, unicode);
            }
            if (alternate !== null)
            {
                guest.setText(create + classAt, alternate, unicode);
            }
            void width;
            void height;
            void x;
            void y;

            /** @param {number} message */
            const tell = message=>callProcedure(record.wndProc, {
                hwnd: record.hwnd, message, wParam: 0, lParam: create, unicode,
                wide: addressParams(guest.pointerSize, create),
            }, thread);
            // Between the two, WM_NCCALCSIZE: where the client area is in it
            // (msg.c WmCreateOverlappedSeq).
            const placedThenCreated = ()=>andThen(calcClient(record, record, thread),
                ()=>tell(WM_CREATE));
            // The CBT hook first, before the window's own procedure has run: a
            // framework attaches its object to the window here and subclasses the
            // procedure, so the messages that follow reach the framework and not
            // the class. A hook that answers non-zero refuses the window.
            // Not yet among its siblings while the hook decides whether it may be.
            record.unlinked = true;
            const cbt = andThen(callHook(WH_CBT, null,
                [HCBT_CREATEWND, record.hwnd, create + L.CREATESTRUCTA.SIZE], thread), answer=>{
                delete record.unlinked;
                return answer;
            });
            /** @returns {number | Promise<number>} */
            const refuse = ()=>andThen(destroyWindow(record.hwnd, thread, 'ncdestroy'), ()=>0);
            return andThen(cbt, refused=>{
                if ((refused | 0) !== 0)
                {
                    return andThen(destroyWindow(record.hwnd, thread, 'none'), ()=>0);
                }
                settle();
                // Left with its own procedure by the hook: created as a system
                // window is.
                if (systemProcedure())
                {
                    return onThisSide();
                }
                // WM_NCCREATE before WM_CREATE, with the same structure: a
                // procedure that keeps lpCreateParams takes it from the first.
                // A window that can be sized, or an overlapped one, is asked its
                // limits before either, and made within them.
                const nonClient = andThen(sizedWithin(record, thread), ()=>tell(WM_NCCREATE));
                return andThen(nonClient, accepted=>((accepted | 0) === 0 ? refuse()
                    : andThen(placedThenCreated(), created=>((created | 0) === -1 ? refuse()
                        : andThen(made(), ()=>{
                        // A child or a popup hears its own size and its place
                        // once WM_CREATE has been answered, shown or not, as the
                        // real CreateWindowEx sends them: a framework lays out
                        // the controls inside a window when it is told its size,
                        // and a page made hidden inside a notebook is sized then
                        // or never. An overlapped window hears them when it is
                        // first shown. A window created visible is then told it
                        // is shown -- a program that never calls ShowWindow
                        // measures the screen it lays itself out and rasterises
                        // its text for from the size it is told here -- and is
                        // activated.
                            const visible = (style & WS_VISIBLE) !== 0;
                            if (!visible && (record.style & (WS_CHILD | WS_POPUP)) === 0)
                            {
                                record.needsSize = true;
                                return andThen(minMaxed(), ()=>record.hwnd);
                            }
                            const client = geometry.clientRect(record);
                            return andThen(send(record.hwnd, WM_SIZE, SIZE_RESTORED,
                                ((((client.bottom - client.top) & 0xffff) << 16)
                                | ((client.right - client.left) & 0xffff)) >>> 0, thread),
                            ()=>andThen(send(record.hwnd, WM_MOVE, 0,
                                (((y & 0xffff) << 16) | (x & 0xffff)) >>> 0, thread),
                            ()=>andThen(minMaxed(), ()=>andThen(parentNotify(record, WM_CREATE,
                                thread), ()=>(!visible
                                ? record.hwnd
                                : andThen(send(record.hwnd, WM_SHOWWINDOW, 1, 0, thread),
                                    ()=>andThen(reveal(),
                                        ()=>andThen(activateCreated(record, thread),
                                            ()=>andThen(eraseShown(thread),
                                                ()=>record.hwnd)))))))));
                        })))));
            });
        });
    };

    // --- Painting: the desktop, the frame, and who repaints after whom ---

    /** Whether something has been drawn since the desktop was last shown. */
    let presentPending = false;
    /**
     * The one context a program drew it through; undefined where there were several or the
     * window manager drew.
     *
     * @type {any}
     */
    let presentFor;
    /** Whether the clock was asked to show a draw held back (`showHeld`). */
    let showing = false;
    /**
     * When the windows on the screen last started to have something to
     * paint, by the guest's clock; null while none has.
     *
     * @type {number | null}
     */
    let paintingSince = null;
    const painted = ()=>{
        presentPending = true;
        presentFor = undefined;
        // Shown by the next look that finds nothing to paint.
        host.queue.stir?.(null);
    };

    /**
     * Shows the desktop once nothing is left to paint. Called when the queue
     * finds no window with an update area -- which is the end of a paint
     * pass, and also the next pump after a program drew outside one.
     */
    const presentIfPainted = ()=>{
        if (presentPending)
        {
            const dc = presentFor;
            presentPending = false;
            presentFor = undefined;
            host.present?.(dc);
        }
    };

    /** Whether a draw now is the middle of a paint pass (`WindowService.drawn`). */
    const midPass = ()=>{
        for (const record of windows.values())
        {
            if (paint.owesPaint(record) && !record.destroyed && shown(record) && !frozen(record))
            {
                const at = host.now?.() ?? 0;
                paintingSince ??= at;
                return at - paintingSince < PAINT_HOLD_MS;
            }
        }
        paintingSince = null;
        return false;
    };

    /** Shows what is held back once its time is over, for a program that never paints. */
    const showHeld = ()=>{
        if (!midPass())
        {
            presentIfPainted();
            return;
        }
        // The pass may end with nothing painted: the look that finds it so has to come here.
        host.queue.stir?.(null);
        if (presentPending && !showing)
        {
            showing = host.later?.(PAINT_HOLD_MS - ((host.now?.() ?? 0)
                - /** @type {number} */ (paintingSince)), ()=>{
                showing = false;
                showHeld();
            }) ?? false;
        }
    };

    /** The colours GetSysColor answers and SetSysColors changes. */
    const systemColors = createSystemColors();

    /** @param {number} index  A system colour, as a COLORREF. */
    const sysColor = index=>systemColors.get(index);

    /**
     * The window manager's drawing, over gdi32's, with the system colours
     * added: the one description of the classic look a program can also
     * read, through GetSysColor.
     */
    const draw = host.draw
        ? Object.assign(Object.create(host.draw), { sysColor })
        : null;

    /**
     * Marks a window's whole client area, frame included, for repainting --
     * the window alone: its children have their own to mark.
     *
     * @param {any} record
     */
    const repaint = record=>{
        const size = geometry.clientSize(record);
        record.ncDirty = true;
        paint.invalidate(record, { left: 0, top: 0, right: size.width, bottom: size.height },
            true, 'none');
        host.queue.dirtied?.(creatorOf(record));
    };

    /**
     * A window's update area grew: its thread has a WM_PAINT to find. The
     * windows over it are left out of its context, so its paint cannot reach
     * them, and its parent is not its to repaint. A WS_EX_TRANSPARENT sibling
     * over it is the exception: it clips nothing beneath it, and shows only
     * because it is painted after its siblings beneath have been ("the bits of
     * underlying sibling windows have already been painted"), so it paints
     * again where they do.
     *
     * @param {any} record
     */
    const invalidated = record=>{
        if (!shown(record))
        {
            return;
        }
        host.queue.dirtied?.(creatorOf(record));
        if (!isChild(record) || !record.updateArea)
        {
            return;
        }
        const client = geometry.clientRect(record);
        const dirty = offsetArea(record.updateArea, client.left, client.top);
        // Siblings are kept topmost first: those before it are over it.
        for (const sibling of childrenOf({ hwnd: record.parent }))
        {
            if (sibling === record)
            {
                break;
            }
            if ((sibling.exStyle & WS_EX_TRANSPARENT) === 0 || !shown(sibling))
            {
                continue;
            }
            const over = geometry.clientRect(sibling);
            const area = offsetArea(intersectAreas(dirty, [over]), -over.left, -over.top);
            if (area.length > 0 && subtractAreas(area, sibling.updateArea ?? []).length > 0)
            {
                paint.invalidate(sibling, area, true, 'none');
            }
        }
    };

    /** @param {any} a @param {any} b */
    const sameRect = (a, b)=>a.left === b.left && a.top === b.top && a.right === b.right
        && a.bottom === b.bottom;

    /**
     * The desktop itself, painted in the desktop colour before the first
     * window goes on it, and again in each display mode: its background is
     * a surface of its own, under every window, and nothing covers or
     * uncovers it.
     *
     * It is painted and **not presented**: the desktop colour is the window
     * manager's own background, not a picture the program drew, and the first
     * frame a display is handed is what a launcher hides its loading screen
     * on. Presenting this one showed a blank coloured screen as if it were
     * the program's first frame, before the program had presented anything.
     * What the program draws still reaches the screen -- a GDI draw presents
     * the desktop itself, and a window's frame or the uncovering of one marks
     * it painted below -- so nothing legitimate is lost.
     */
    /** The display size the desktop was painted at, or null. @type {string | null} */
    let desktopPainted = null;

    /**
     * The desktop's own background over `area`: its picture when the host
     * gave it one, else the desktop colour.
     *
     * @param {number} hdc
     * @param {{ left: number, top: number, right: number, bottom: number }[]} area
     * @param {boolean} seen  Whether this is a repaint the screen should see.
     */
    const desktopBackground = (hdc, area, seen)=>{
        if (host.desktopPicture && host.screen
            && draw?.wallpaper?.(hdc, area, host.desktopPicture, host.screen))
        {
            return;
        }
        for (const piece of area)
        {
            (seen ? draw?.fill : draw?.fillBackground ?? draw?.fill)?.call(draw, hdc, piece,
                sysColor(COLOR_BACKGROUND));
        }
    };

    const paintDesktop = ()=>{
        const screen = host.screen;
        const size = screen ? `${screen.width}x${screen.height}` : null;
        if (!screen || desktopPainted === size)
        {
            return;
        }
        const hdc = host.dc?.()?.background?.() ?? 0;
        if (hdc === 0)
        {
            return;
        }
        desktopPainted = size;
        desktopBackground(hdc,
            [{ left: 0, top: 0, right: screen.width, bottom: screen.height }], false);
        host.dc?.()?.release(0, hdc);
    };

    /**
     * A window appeared: it and everything inside it paint from scratch.
     *
     * @param {any} record
     */
    const appear = record=>{
        tell(record);
        paintDesktop();
        underParent(record, sightOf(record, false));
        for (const each of [record, ...descendantsOf(record)])
        {
            if (shown(each))
            {
                repaint(each);
                if (erasedWith(record, each))
                {
                    unerased.add(each);
                }
            }
        }
    };

    /**
     * A child now shows where it did not: a parent that does not clip its
     * children repaints under it, and the child paints after it (msg.c
     * test_swp_paint_region_on_show and _on_extend_zerosize: the parent's
     * update region is the child's new rectangle). One that clips them never
     * draws there, and is left alone.
     *
     * @param {any} record
     * @param {import('../gdi32/rects.js').Rect[]} area  Screen coordinates.
     */
    const underParent = (record, area)=>{
        const parent = isChild(record) ? live(record.parent) : null;
        if (!parent || area.length === 0 || !shown(parent)
            || (parent.style & WS_CLIPCHILDREN) !== 0)
        {
            return;
        }
        const client = geometry.clientRect(parent);
        paint.invalidate(parent, offsetArea(area, -client.left, -client.top), true, 'none');
        host.queue.dirtied?.(creatorOf(parent));
        unerased.add(parent);
    };

    /**
     * Windows that appeared since their frames and backgrounds were last
     * painted at once, parents before their children.
     *
     * @type {Set<any>}
     */
    const unerased = new Set();

    /**
     * The frames and backgrounds of the windows that appeared, painted now --
     * WM_NCPAINT and WM_ERASEBKGND sent, parents first -- as Windows XP's
     * SetWindowPos paints a window it shows before it returns; the client
     * waits for its WM_PAINT, as it does there. Asked for by the calls that
     * show a window. Only the calling thread's windows: another thread's are
     * its own to paint when it next looks at its queue.
     *
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const eraseShown = thread=>{
        const asking = threadIdOf(thread);
        /** @returns {number | Promise<number>} */
        const next = ()=>{
            const first = unerased.values().next();
            if (first.done)
            {
                return 1;
            }
            const record = first.value;
            unerased.delete(record);
            const owner = threadIdOf(record.thread);
            return live(record.hwnd) && shown(record)
                && (owner === null || asking === null || owner === asking)
                ? andThen(paint.eraseNow(record, thread), next) : next();
        };
        return next();
    };

    /** @param {any} record @returns {any[]} every live descendant, in paint order */
    const descendantsOf = record=>childrenOf(record)
        .flatMap(child=>[child, ...descendantsOf(child)]);

    /**
     * Whether a window's frame and background go with it when it is erased
     * now: the window itself, and a descendant only through parents that clip
     * their children. One inside a parent that does not waits for the
     * parent's WM_PAINT and is erased in its own BeginPaint (server
     * window.c get_window_update_flags: "here we only want to repaint
     * children of windows that clip them, others need to wait for WM_PAINT
     * to be done in the parent first"). A skin that paints its controls from
     * their WM_ERASEBKGND, calling BeginPaint there, otherwise validated
     * them before their WM_PAINT drew their faces.
     *
     * @param {any} record @param {any} each  `record` or one of its descendants
     */
    const erasedWith = (record, each)=>{
        for (let at = each; at !== record; at = live(at.parent))
        {
            const parent = live(at.parent);
            if (!parent || (parent.style & WS_CLIPCHILDREN) === 0)
            {
                return false;
            }
        }
        return true;
    };

    /** @param {{ left: number, top: number, right: number, bottom: number }} rect */
    const rectOf = rect=>({ left: rect.left, top: rect.top, right: rect.right,
        bottom: rect.bottom });

    /**
     * What the run knows of a window (`manager.js`), as its record has it.
     *
     * @param {any} record @returns {import('./manager.js').WindowState}
     */
    const stateOf = record=>({
        hwnd: record.hwnd >>> 0,
        processId,
        threadId: creatorOf(record) ?? 0,
        parent: isChild(record) ? record.parent >>> 0 : 0,
        owner: (record.owner ?? 0) >>> 0,
        className: String(record.className),
        title: String(record.title),
        style: record.style >>> 0,
        exStyle: record.exStyle >>> 0,
        rect: geometry.windowRect(record),
        client: geometry.clientRect(record),
        visible: shown(record),
        enabled: (record.style & WS_DISABLED) === 0,
        minimized: (record.style & WS_MINIMIZE) !== 0,
        maximized: (record.style & WS_MAXIMIZE) !== 0,
        topmost: (record.exStyle & WS_EX_TOPMOST) !== 0,
        region: record.regionBox ? rectOf(record.regionBox) : null,
    });

    /**
     * What the run was last told of each window.
     *
     * @type {Map<number, import('./manager.js').WindowState>}
     */
    const toldRun = new Map();

    /** Windows changed since the run was last told of them. @type {Set<any>} */
    const unsaid = new Set();

    /**
     * Makes the fields a window's state is read from tell the run when they
     * change: whichever of user32's calls assigns one, the run hears of the
     * window once that call is over, in a microtask.
     *
     * @param {any} record
     */
    const watchFields = record=>{
        for (const field of TRACKED_FIELDS)
        {
            let value = record[field];
            Object.defineProperty(record, field, {
                enumerable: true,
                get: ()=>value,
                set: changed=>{
                    if (changed !== value)
                    {
                        value = changed;
                        layoutMoved();
                        if (unsaid.size === 0)
                        {
                            queueMicrotask(()=>{
                                const pending = [...unsaid];
                                unsaid.clear();
                                for (const each of pending)
                                {
                                    tell(each);
                                }
                            });
                        }
                        unsaid.add(record);
                    }
                },
            });
        }
        return record;
    };

    /**
     * Tells the run what a window is now, and the windows inside its
     * top-level one: a parent that moved moved them on the screen. Only a
     * window that changed since it was last told crosses.
     *
     * @param {any} record
     */
    const tell = record=>{
        if (!record || record.destroyed || record.hwnd === 0 || record === desktop
            || windows.get(record.hwnd) !== record)
        {
            return;
        }
        const top = topLevelOf(record);
        if (top.parent === HWND_MESSAGE)
        {
            return;
        }
        if (tellWithin(top))
        {
            adoptOrder();
        }
    };

    /**
     * Tells a window and those inside it, in the order they paint; whether one may have moved in
     * the run's order: a new top-level window, or one whose band or owner changed.
     *
     * @param {any} record @returns {boolean}
     */
    const tellWithin = record=>{
        reordered = false;
        tellFrom(record);
        return reordered;
    };
    let reordered = false;
    /** @param {any} record */
    const tellFrom = record=>{
        const was = toldRun.get(record.hwnd >>> 0) ?? null;
        if (was === null || !stands(was, record))
        {
            const state = stateOf(record);
            toldRun.set(state.hwnd, state);
            directory.publish?.(state);
            reordered ||= state.parent === 0 && (was === null || was.parent !== 0
                || was.topmost !== state.topmost || was.owner !== state.owner);
        }
        windows.forEach(tellInside, record);
    };
    /** @this {any} the window it is asked within @param {any} child */
    const tellInside = function(child){
        if (!child.destroyed && child.parent === this.hwnd && isChild(child))
        {
            tellFrom(child);
        }
    };

    /** Whether what the run was told of a window is what `stateOf` would say now: every window
     * inside one that changed is asked, a console's at each line of it.
     * @param {any} was @param {any} record */
    const stands = (was, record)=>was.style === record.style >>> 0
        && was.exStyle === record.exStyle >>> 0 && was.title === String(record.title)
        && was.rect === geometry.windowRect(record) && was.client === geometry.clientRect(record)
        && was.visible === shown(record) && was.owner === (record.owner ?? 0) >>> 0
        && was.parent === (isChild(record) ? record.parent >>> 0 : 0)
        && was.threadId === (creatorOf(record) ?? 0) && was.className === String(record.className)
        && sameRegion(was.region, record.regionBox ?? null);
    /** @param {Rect | null} told @param {Rect | null} now */
    const sameRegion = (told, now)=>(told === null || now === null ? told === now
        : told.left === now.left && told.top === now.top && told.right === now.right
            && told.bottom === now.bottom);

    /**
     * Takes the order of this process's top-level windows from the run's,
     * which keeps Windows' rules for it -- the topmost band above the rest,
     * an owned window above its owner -- and is the order across processes
     * too. A window's descendants follow it; a window that came up is shown
     * again where it now overlaps another.
     */
    const adoptOrder = ()=>{
        const run = directory.topLevel?.();
        if (!run)
        {
            return;
        }
        const wanted = run.filter(state=>state.processId === processId)
            .map(state=>state.hwnd).reverse();
        const placed = new Set(wanted);
        const current = [...windows.values()]
            .filter(each=>!each.destroyed && !isChild(each) && placed.has(each.hwnd))
            .map(each=>each.hwnd);
        if (current.join() === wanted.join())
        {
            return;
        }
        /** @type {Map<number, any[]>} */
        const groups = new Map(wanted.map(hwnd=>[hwnd, []]));
        /** @type {any[]} */
        const rest = [];
        for (const each of windows.values())
        {
            const top = each.destroyed ? each : topLevelOf(each);
            (groups.get(top.hwnd) ?? rest).push(each);
        }
        windows.clear();
        for (const each of [...rest, ...wanted.flatMap(hwnd=>groups.get(hwnd) ?? [])])
        {
            windows.set(each.hwnd, each);
        }
        // Only a window that moved among those shown shows anything new: one
        // raised over hidden windows keeps its pixels.
        /** @param {number} hwnd */
        const visible = hwnd=>{
            const record = windows.get(hwnd);
            return Boolean(record) && shown(record);
        };
        const wantedShown = wanted.filter(visible);
        const currentShown = current.filter(visible);
        for (const [index, hwnd] of wantedShown.entries())
        {
            if (index !== currentShown.indexOf(hwnd))
            {
                appear(windows.get(hwnd));
            }
        }
    };

    /**
     * What of the screen a window shows, in screen coordinates: its shape,
     * inside every ancestor's client area, less what is over it -- the
     * windows above, the siblings it clips, and with `own` and
     * WS_CLIPCHILDREN its children. Held while dragged too: this is where it
     * is, not where it may draw.
     *
     * @param {any} record @param {boolean} [own]
     * @returns {import('../gdi32/rects.js').Rect[]}
     */
    const sightOf = (record, own = true)=>{
        if (record.destroyed || !shown(record))
        {
            return [];
        }
        const visible = geometry.visibleWindowRect(record);
        return isEmpty(visible) ? []
            : subtractAreas([visible], coveringOf(record, own));
    };

    /**
     * Part of the screen a window now shows that it did not: added to its
     * update region and marked to erase, its frame marked where the part
     * reaches past the client area; erased before the call that showed it
     * returns, when that is the window's own thread (`eraseShown`).
     *
     * @param {any} record
     * @param {import('../gdi32/rects.js').Rect[]} area  Screen coordinates.
     */
    const exposeIn = (record, area)=>{
        if (area.length === 0)
        {
            return;
        }
        const client = geometry.clientRect(record);
        const inside = intersectAreas(area, [client]);
        if (subtractAreas(area, [client]).length > 0)
        {
            record.ncDirty = true;
        }
        paint.invalidate(record, offsetArea(inside, -client.left, -client.top), true, 'none');
        host.queue.dirtied?.(creatorOf(record));
        // Erased now only where its parents clip it: one inside a parent that
        // does not waits for that parent's WM_PAINT, which paints over it --
        // erased first, a control that paints from WM_ERASEBKGND was painted
        // over by its window's background a moment later and stayed blank.
        if (erasedWith(topLevelOf(record), record))
        {
            unerased.add(record);
        }
    };

    /**
     * A window inside a top-level window left part of it -- moved, shrank,
     * was hidden, lowered or destroyed: each window of that top-level window
     * now seen there has what it shows of it added to its update region, to
     * erase, and nothing else is touched. Neither the windows over it, which
     * never stopped showing, nor the rest of the windows beneath, whose
     * pixels are still there (msg.c test_swp_paint_regions: the parent's
     * update region is the old rectangle less the new one). The window that
     * left, and what is inside it, are not counted.
     *
     * A top-level window leaves nothing to paint: every top-level window and
     * the desktop keep their own pixels, and the screen is composed of them.
     *
     * @param {import('../gdi32/rects.js').Rect[]} area  Screen coordinates.
     * @param {any} leaving  The window that left it.
     * @param {boolean} [quiet]  SWP_NOREDRAW: the program asked for no painting.
     */
    const expose = (area, leaving, quiet = false)=>{
        if (area.length === 0 || quiet || !isChild(leaving))
        {
            return;
        }
        const top = topLevelOf(leaving);
        const box = boundsOf(area);
        for (const other of paintOrder())
        {
            if (shown(other) && !insideOf(other, leaving) && topLevelOf(other) === top
                && !isEmpty(intersect(box, geometry.shapedRect(other))))
            {
                exposeIn(other, intersectAreas(sightOf(other), area));
            }
        }
    };

    /**
     * What a window and its descendants show before it is moved, sized,
     * restacked, shown or hidden, for `afterChange` to compare with afterwards.
     *
     * @param {any} record
     * @param {boolean} [held]  Being dragged: what it shows of itself is not
     *        asked afterwards, and is not read -- a drag moves it at every
     *        mouse move.
     */
    const beforeChange = (record, held = false)=>({
        record,
        wasShown: shown(record),
        occupied: sightOf(record, false),
        sights: new Map(held ? [] : [record, ...descendantsOf(record)].filter(each=>shown(each))
            .map(each=>[each, { sight: sightOf(each), client: geometry.clientRect(each) }])),
    });

    /**
     * After a change `beforeChange` saw the start of: what the window left is
     * exposed beneath it (`expose`), and the window and its descendants are
     * marked where they now show what they did not. A window whose pixels
     * came along with it (`shift`, the distance moveBits copied them, or none
     * for a window that did not move) is marked only there; one whose client
     * area went anywhere else, or that has just appeared, is marked whole.
     *
     * @param {ReturnType<typeof beforeChange>} watched
     * @param {{ shift?: { dx: number, dy: number }, moved?: boolean, sized?: boolean,
     *     held?: boolean, redraw?: boolean, quiet?: boolean }} [how]
     *        `held`: the window is being dragged and paints nothing of its own;
     *        `redraw`: its class asks for the whole of it on this size change;
     *        `quiet`: SWP_NOREDRAW, nothing of the program's is marked.
     */
    const afterChange = (watched, how = {})=>{
        const { record } = watched;
        const isShown = shown(record) && !record.destroyed;
        // A top-level window on the screen moved, restacked, hidden or gone
        // changes it with nothing painted: it is composed and shown again. One
        // appearing is shown once it has painted.
        if (!isChild(record) && watched.wasShown)
        {
            painted();
        }
        const now = isShown ? sightOf(record, false) : [];
        expose(subtractAreas(watched.occupied, now), record, how.quiet === true);
        if (!isShown || how.held || how.quiet)
        {
            return;
        }
        if (!watched.wasShown)
        {
            appear(record);
            return;
        }
        const dx = how.shift?.dx ?? 0;
        const dy = how.shift?.dy ?? 0;
        for (const each of [record, ...descendantsOf(record)])
        {
            if (!shown(each))
            {
                continue;
            }
            const before = watched.sights.get(each);
            const client = geometry.clientRect(each);
            if (!before || client.left !== before.client.left + dx
                || client.top !== before.client.top + dy || (each === record && how.redraw))
            {
                repaint(each);
                if (erasedWith(record, each))
                {
                    unerased.add(each);
                }
                continue;
            }
            if (each === record)
            {
                underParent(record, subtractAreas(sightOf(record, false),
                    offsetArea(watched.occupied, dx, dy)));
            }
            if (each === record && how.sized)
            {
                // Its frame is drawn where its edges now are, at its next
                // paint: SetWindowPos sends no WM_NCPAINT for a window it
                // only resizes (comctl32's updown test, add_updown_with_edit_seq).
                record.ncDirty = true;
                host.queue.dirtied?.(creatorOf(record));
            }
            exposeIn(each, subtractAreas(sightOf(each), offsetArea(before.sight, dx, dy)));
        }
    };

    /** Whether a window is `outer` or inside it. @param {any} record @param {any} outer */
    const insideOf = (record, outer)=>{
        if (!outer)
        {
            return false;
        }
        for (let at = record; at; at = isChild(at) ? live(at.parent) : null)
        {
            if (at === outer)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * Whether all of a window's pixels are its own, so that a move can take
     * them along: a top-level window's always are, its surface being its
     * own; a window inside one's are when it is all inside its parents and
     * under none of its siblings.
     *
     * @param {any} record
     */
    const wholeOnScreen = record=>{
        const rect = geometry.shapedRect(record);
        return !isEmpty(rect) && (!isChild(record)
            || (sameRect(geometry.visibleWindowRect(record), rect)
                && coveringOf(record, false).every(cover=>isEmpty(intersect(cover, rect)))));
    };

    /**
     * A context on the whole of the top-level window a window is inside --
     * the surface its pixels are in -- with the offset from the screen's
     * coordinates to the context's.
     *
     * @param {any} record
     */
    const surfaceContext = record=>{
        const top = topLevelOf(record);
        const corner = geometry.windowRect(top);
        const hdc = host.dc?.()?.get(top.hwnd, corner) ?? 0;
        return { hdc, hwnd: top.hwnd, dx: -corner.left, dy: -corner.top };
    };

    /**
     * Where a window is seen inside its top-level window's surface, in that
     * surface's context: inside its parents, under none of its siblings.
     *
     * @param {any} record @param {{ dx: number, dy: number }} at
     */
    const seenIn = (record, at)=>offsetArea(coveringOf(record, false).reduce(
        (area, cover)=>subtractFromArea(area, cover), [geometry.visibleWindowRect(record)]),
    at.dx, at.dy);

    /**
     * The window a program is dragging -- moving it while it, or a window in
     * it, holds the mouse -- held as it is until the mouse is let go, with
     * its picture, which is all that moves: it paints nothing and is handed
     * nothing to paint meanwhile, and only what it leaves is rendered, by
     * what is under it. Painting itself at every step of a drag, it showed
     * half-drawn frames for nothing.
     *
     * @type {{ record: any, shot: any } | null}
     */
    let dragged = null;

    /** Whether a window is the dragged one or inside it. @param {any} record */
    const frozen = record=>dragged !== null && insideOf(record, dragged.record);

    /**
     * Asked before a window moves: whether it is being dragged, its picture
     * taken where it still is the first time. A top-level window is never
     * held: its surface goes where it goes, pixels and all.
     *
     * @param {any} record
     */
    const dragging = record=>{
        if (dragged?.record === record)
        {
            return true;
        }
        const holder = live(captured);
        if (!isChild(record) || !holder || !insideOf(holder, record) || !shown(record)
            || !draw?.snapshot)
        {
            return false;
        }
        const at = surfaceContext(record);
        const shot = at.hdc !== 0
            ? draw.snapshot(at.hdc, offsetArea([geometry.shapedRect(record)], at.dx, at.dy)[0])
            : null;
        host.dc?.()?.release(at.hwnd, at.hdc);
        if (!shot)
        {
            return false;
        }
        endDrag();
        dragged = { record, shot };
        return true;
    };

    /**
     * A dragged window moved: its picture drawn where it now is and seen.
     * What it left is the caller's to expose (`afterChange`).
     *
     * @param {any} record
     */
    const dragMove = record=>{
        if (!dragged)
        {
            return;
        }
        const at = surfaceContext(record);
        if (at.hdc === 0)
        {
            return;
        }
        const after = geometry.shapedRect(record);
        draw.clip?.(at.hdc, seenIn(record, at));
        draw.paste(at.hdc, dragged.shot, after.left + at.dx, after.top + at.dy);
        host.dc?.()?.release(at.hwnd, at.hdc);
        painted();
    };

    /** The mouse let go: the dragged window is itself again, and paints where it now is. */
    const endDrag = ()=>{
        if (!dragged)
        {
            return;
        }
        const { record, shot } = dragged;
        dragged = null;
        draw?.drop?.(shot);
        if (live(record.hwnd) && shown(record))
        {
            appear(record);
        }
    };

    /**
     * A window moved, its size the same: its pixels go with it, as Windows'
     * SetWindowPos copies a window's bits, and only what it left is painted,
     * by the windows of its top-level window under it. A top-level window's
     * surface moves with it and nothing is copied. Repainted instead, the
     * window and every control in it ran the program's painting again at
     * every step of a drag. Asked only for a window whose pixels were all its
     * own (`wholeOnScreen`). Answers whether they moved.
     *
     * @param {any} record
     * @param {{ left: number, top: number, right: number, bottom: number }} before
     *        Its rectangle on the screen before the move.
     */
    const moveBits = (record, before)=>{
        if (!isChild(record))
        {
            return true;
        }
        const at = draw?.scroll ? surfaceContext(record) : null;
        if (!at || at.hdc === 0)
        {
            return false;
        }
        const after = geometry.shapedRect(record);
        // Drawn only where it is seen now: inside its parents, under no sibling above.
        draw.clip?.(at.hdc, seenIn(record, at));
        const [from, to] = offsetArea([before, after], at.dx, at.dy);
        draw.scroll(at.hdc, from, after.left - before.left, after.top - before.top, to);
        host.dc?.()?.release(at.hwnd, at.hdc);
        painted();
        return true;
    };

    /**
     * A window's menu bar changed by `change` and drawn: where it takes other room than before
     * the client area moves, and the window hears its new size as from any frame change.
     *
     * @param {any} record @param {() => void} [change]
     * @returns {number | Promise<number>}
     */
    const barChanged = (record, change = ()=>{})=>{
        const before = geometry.clientSize(record);
        change();
        const after = geometry.clientSize(record);
        const same = after.width === before.width && after.height === before.height;
        if (shown(record))
        {
            // The whole window where its parts have moved, else the frame alone.
            (same ? paintFrame : appear)(record);
        }
        return same ? 1 : andThen(send(record.hwnd, WM_SIZE, SIZE_RESTORED,
            ((after.height & 0xffff) << 16 | after.width & 0xffff) >>> 0,
            host.callerThread?.()), ()=>1);
    };

    /**
     * Paints a window's frame: the border, the caption with the title and
     * the close box, and the scroll bars its styles give it. What
     * DefWindowProc does with WM_NCPAINT.
     *
     * @param {any} record
     */
    const paintFrame = record=>{
        const frame = geometry.frame(record);
        if (!draw || (frame.left === 0 && frame.top === 0 && frame.right === 0
            && frame.bottom === 0))
        {
            return;
        }
        const hdc = paint.contextOn(record, true);
        if (hdc === 0)
        {
            return;
        }
        const width = record.width;
        const height = record.height;
        const face = sysColor(COLOR_3DFACE);
        // FlashWindow's inverted caption lasts until the activation it
        // inverted changes, as the flag WM_NCACTIVATE sets does.
        const activeNow = topLevelOf(record).hwnd === activeWindow();
        const isActive = record.flash?.active === activeNow ? record.flash.shown : activeNow;
        // The edge, one ring per pixel, each in the colours its part of the
        // frame is drawn in: raised, banded, bordered or sunken.
        const rings = frameRings(record.style, record.exStyle, isActive);
        for (let ring = 0; ring < frame.edge; ring++)
        {
            const colours = rings[ring] ?? { topLeft: COLOR_3DFACE, bottomRight: COLOR_3DFACE };
            const topLeft = sysColor(colours.topLeft);
            const bottomRight = sysColor(colours.bottomRight);
            draw.fill(hdc, { left: ring, top: ring, right: width - ring - 1, bottom: ring + 1 },
                topLeft);
            draw.fill(hdc, { left: ring, top: ring, right: ring + 1, bottom: height - ring - 1 },
                topLeft);
            draw.fill(hdc, { left: ring, top: height - ring - 1, right: width - ring,
                bottom: height - ring }, bottomRight);
            draw.fill(hdc, { left: width - ring - 1, top: ring, right: width - ring,
                bottom: height - ring }, bottomRight);
        }
        if (frame.caption > 0)
        {
            const bar = { left: frame.edge, top: frame.edge, right: width - frame.edge,
                bottom: frame.edge + frame.caption };
            draw.fill(hdc, bar, sysColor(isActive ? COLOR_ACTIVECAPTION : COLOR_INACTIVECAPTION));
            const box = closeBox(record);
            const metrics = draw.measure(hdc, 'M');
            const clip = { ...bar, right: box ? box.left - 2 : bar.right };
            draw.text(hdc, bar.left + 4, bar.top + Math.floor((frame.caption - metrics.height) / 2),
                endEllipsis(record.title, clip.right - bar.left - 4,
                    text=>draw.measure(hdc, text).width), {
                    color: sysColor(isActive ? COLOR_CAPTIONTEXT : COLOR_INACTIVECAPTIONTEXT),
                    clip,
                });
            if (box)
            {
                draw.fill(hdc, box, face);
                draw.fill(hdc, { ...box, right: box.right - 1, bottom: box.top + 1 },
                    sysColor(COLOR_3DHILIGHT));
                draw.fill(hdc, { ...box, right: box.left + 1, bottom: box.bottom - 1 },
                    sysColor(COLOR_3DHILIGHT));
                draw.fill(hdc, { ...box, top: box.bottom - 1 }, sysColor(COLOR_3DDKSHADOW));
                draw.fill(hdc, { ...box, left: box.right - 1 }, sysColor(COLOR_3DDKSHADOW));
                draw.fill(hdc, { left: box.left + 1, top: box.bottom - 2, right: box.right - 1,
                    bottom: box.bottom - 1 }, sysColor(COLOR_3DSHADOW));
                draw.fill(hdc, { left: box.right - 2, top: box.top + 1, right: box.right - 1,
                    bottom: box.bottom - 1 }, sysColor(COLOR_3DSHADOW));
                // The cross: two diagonals, two pixels wide, drawn a pixel at a time.
                const ink = sysColor(COLOR_BTNTEXT);
                for (let step = 0; step < 7; step++)
                {
                    const x = box.left + 3 + step;
                    const y = box.top + 3 + step;
                    draw.fill(hdc, { left: x, top: y, right: x + 2, bottom: y + 1 }, ink);
                    draw.fill(hdc, { left: box.right - 5 - step, top: y,
                        right: box.right - 3 - step, bottom: y + 1 }, ink);
                }
            }
        }
        if (frame.menu > 0)
        {
            menus?.drawBar(record, hdc, { left: frame.edge, top: frame.edge + frame.caption },
                controls.toolkit);
        }
        if (frame.right > frame.edge)
        {
            const bar = scrollBarRect(record, true);
            controls.helpers.paintScrollBar(hdc, bar, true, scrollOf(record, SB_VERT));
        }
        if (frame.bottom > frame.edge)
        {
            const bar = scrollBarRect(record, false);
            controls.helpers.paintScrollBar(hdc, bar, false, scrollOf(record, SB_HORZ));
        }
        host.dc?.()?.release(record.hwnd, hdc);
        painted();
    };

    /** SetScrollInfo's bars for a window's own, and a scroll bar control's. */
    const SB_HORZ = 0;
    const SB_VERT = 1;
    const SB_CONTROL = 2;
    /** @param {any} record @param {number} bar */
    const scrollOf = (record, bar)=>{
        record.scroll ??= new Map();
        if (!record.scroll.has(bar))
        {
            record.scroll.set(bar, { min: 0, max: 100, page: 0, pos: 0, trackPos: 0 });
        }
        return record.scroll.get(bar);
    };

    /**
     * Where a window's own scroll bar is, in window coordinates.
     *
     * @param {any} record @param {boolean} vertical
     */
    const scrollBarRect = (record, vertical)=>{
        const frame = geometry.frame(record);
        return vertical
            ? { left: record.width - frame.right, top: frame.top,
                right: record.width - frame.edge, bottom: record.height - frame.bottom }
            : { left: frame.left, top: record.height - frame.bottom,
                right: record.width - frame.right, bottom: record.height - frame.edge };
    };

    /** WS_SYSMENU: the caption's buttons, the close box among them. */
    const WS_SYSMENU_STYLE = 0x00080000;

    /** The close box, in window coordinates. @param {any} record */
    const closeBox = record=>{
        // Only a window with a system menu has caption buttons.
        if ((record.style & WS_SYSMENU_STYLE) === 0)
        {
            return null;
        }
        const frame = geometry.frame(record);
        const size = Math.min(CLOSE_BOX, frame.caption - 2 * CLOSE_GAP);
        const top = frame.edge + Math.floor((frame.caption - size) / 2);
        return { left: record.width - frame.edge - CLOSE_GAP - size, top,
            right: record.width - frame.edge - CLOSE_GAP, bottom: top + size };
    };

    /**
     * Whether a screen point is in a window's shape: its rectangle, or the
     * rectangles of its window region.
     *
     * @param {any} record @param {number} x @param {number} y
     */
    const inShape = (record, x, y)=>{
        const pieces = geometry.shapeRects(record);
        for (let at = 0; at < pieces.length; at++)
        {
            if (contains(pieces[at], x, y))
            {
                return true;
            }
        }
        return false;
    };

    /**
     * What part of a window a screen point is on: the client area, the
     * caption, its close box, the border, or nowhere.
     *
     * @param {any} record @param {number} x @param {number} y
     */
    const hitTest = (record, x, y)=>{
        const rect = geometry.windowRect(record);
        if (!inShape(record, x, y))
        {
            return HTNOWHERE;
        }
        if (contains(geometry.clientRect(record), x, y))
        {
            return HTCLIENT;
        }
        const frame = geometry.frame(record);
        const local = { x: x - rect.left, y: y - rect.top };
        if (frame.caption > 0 && local.y >= frame.edge && local.y < frame.edge + frame.caption
            && local.x >= frame.edge && local.x < record.width - frame.edge)
        {
            const box = closeBox(record);
            return box && contains(box, local.x, local.y) ? HTCLOSE : HTCAPTION;
        }
        const barTop = frame.edge + frame.caption;
        if (frame.menu > 0 && local.y >= barTop && local.y < barTop + frame.menu
            && local.x >= frame.edge && local.x < record.width - frame.edge)
        {
            return HTMENU;
        }
        if (frame.right > frame.edge && contains(scrollBarRect(record, true), local.x, local.y))
        {
            return HTVSCROLL;
        }
        if (frame.bottom > frame.edge && contains(scrollBarRect(record, false), local.x, local.y))
        {
            return HTHSCROLL;
        }
        return HTBORDER;
    };

    /**
     * Every window under a screen point that could take the pointer, in the
     * order they are offered it: from the top, a window's children at the
     * point before the window itself, deepest first. A hidden window is
     * never among them, nor, unless asked for, a disabled one.
     *
     * @param {number} x @param {number} y @param {boolean} [disabledToo]
     * @returns {any[]}
     */
    const windowsAt = (x, y, disabledToo = false)=>{
        /** @type {any[]} */
        const found = [];
        /** @param {any[]} candidates  Topmost first. */
        const visit = candidates=>{
            for (const record of candidates)
            {
                if ((record.style & WS_VISIBLE) === 0
                    || !inShape(record, x, y)
                    || (!disabledToo && (record.style & WS_DISABLED) !== 0))
                {
                    continue;
                }
                if (hitTest(record, x, y) === HTCLIENT)
                {
                    visit(childrenOf(record));
                }
                found.push(record);
            }
        };
        // Top-level windows are kept bottom-up and children top-down: the
        // stacking GetWindow walks, and the one that decides who is hit.
        visit([...windows.values()].filter(record=>!record.destroyed
            && !isChild(record)).reverse());
        return found;
    };

    /**
     * The window under a screen point: the first in the order of `windowsAt` that does
     * not say the point passes through it. Only the procedures on this side
     * are asked, as this answers without running the program -- routing
     * the input layer's messages as they arrive -- and `askedFromPoint`
     * asks the program's own.
     *
     * @param {number} x @param {number} y
     * @param {{ disabled?: boolean, transparent?: boolean }} [skip]
     *        Whether a disabled or a transparent window is passed over,
     *        which ChildWindowFromPointEx lets a caller choose.
     * @returns {{ record: any, hit: number } | null}
     */
    const windowFromPoint = (x, y, skip = { disabled: true, transparent: true })=>{
        const record = recordAt(x, y, null, skip.disabled !== true, skip.transparent !== true);
        return record && { record, hit: hitTest(record, x, y) };
    };

    /**
     * The record `windowFromPoint` finds, of the top-level windows or of one window's children,
     * no list made of them: the pointer is looked for at every move of it.
     *
     * @param {number} x @param {number} y @param {any} parent  Null for the top-level ones.
     * @param {boolean} disabledToo @param {boolean} transparentToo
     * @returns {any}
     */
    const recordAt = (x, y, parent, disabledToo, transparentToo)=>{
        let found = null;
        for (const record of windows.values())
        {
            if (record.destroyed || (parent === null ? isChild(record)
                : record.parent !== parent.hwnd || !isChild(record))
                || (record.style & WS_VISIBLE) === 0 || !inShape(record, x, y)
                || (!disabledToo && (record.style & WS_DISABLED) !== 0))
            {
                continue;
            }
            const inside = hitTest(record, x, y) !== HTCLIENT ? null
                : recordAt(x, y, record, disabledToo, transparentToo);
            const here = inside ?? (!transparentToo && transparentAt(record) ? null : record);
            // Children are kept topmost first, the top-level windows bottom first.
            if (here !== null && parent !== null)
            {
                return here;
            }
            found = here ?? found;
        }
        return found;
    };

    /**
     * Whether a window lets the pointer through, asked of a procedure on
     * this side that answers without the program: what it answers
     * WM_NCHITTEST with. One that would run the program is not asked.
     *
     * @param {any} record
     */
    const transparentAt = record=>{
        const procedure = procedures.get(record.wndProc);
        if (!procedure || reachesProgram(record))
        {
            return false;
        }
        const answer = procedure(record, {
            hwnd: record.hwnd, message: WM_NCHITTEST, wParam: 0, lParam: 0,
        });
        return typeof answer === 'number' && (answer | 0) === HTTRANSPARENT;
    };

    /**
     * Whether a message to a window can run the program's code: its
     * procedure is the program's own, or the dialog class's, which hands
     * every message to the program's dialog procedure first.
     *
     * @param {any} record
     */
    const reachesProgram = record=>record.wndProc !== 0
        && (!procedures.has(record.wndProc)
            || procedures.get(record.wndProc) === controlProcedures['#32770']);

    /**
     * The window under a screen point as the program would find it, asked
     * from its own thread: each window in turn is sent WM_NCHITTEST -- a
     * program's own procedure run -- and the first that does not answer
     * HTTRANSPARENT is the one, with the hit it answered.
     *
     * @param {number} x @param {number} y @param {unknown} thread
     * @returns {{ record: any, hit: number } | null
     *     | Promise<{ record: any, hit: number } | null>}
     */
    const askedFromPoint = (x, y, thread)=>{
        const candidates = windowsAt(x, y);
        /** @param {number} index @returns {any} */
        const next = index=>{
            const record = candidates[index];
            if (!record)
            {
                return null;
            }
            if (!reachesProgram(record))
            {
                return transparentAt(record) ? next(index + 1)
                    : { record, hit: hitTest(record, x, y) };
            }
            return andThen(send(record.hwnd, WM_NCHITTEST, 0,
                ((y & 0xffff) << 16 | x & 0xffff) >>> 0, thread), answer=>((answer | 0)
                === HTTRANSPARENT ? next(index + 1) : { record, hit: answer | 0 }));
        };
        return next(0);
    };

    /**
     * Whether a key is down for the message being handled.
     *
     * @param {number} vk @param {unknown} [thread]
     */
    const keyDown = (vk, thread)=>(keyStateOf(host, vk, thread) & 0x8000) !== 0;

    /** The buttons and keys held, as a client mouse message's wParam reports them. */
    const mouseKeys = (/** @type {unknown} */ thread = undefined)=>{
        let keys = 0;
        for (const [vk, bit] of MOUSE_KEYS)
        {
            keys |= keyDown(vk, thread) ? bit : 0;
        }
        return keys;
    };

    /**
     * What TrackMouseEvent was asked to report: of which window, its hover or
     * its leaving or both, of its client area or, with TME_NONCLIENT, its
     * frame, and where the pointer was when the hover time last started.
     *
     * @type {{ hwnd: number, flags: number, hoverTime: number, x: number,
     *     y: number } | null}
     */
    let tracking = null;

    /**
     * Whether the point is over this window's client area, or its frame: a
     * child over it is not, since the pointer is then over the child.
     *
     * @param {number} x @param {number} y @param {number} hwnd @param {boolean} frame
     */
    const pointerIn = (x, y, hwnd, frame)=>{
        const record = recordAt(x, y, null, false, false);
        return record !== null && record.hwnd === hwnd
            && (hitTest(record, x, y) !== HTCLIENT) === frame;
    };

    const stopTracking = ()=>{
        tracking = null;
        host.queue.cancelLater(HOVER_KEY);
    };

    /** @param {number} hwnd @param {number} flags */
    const postLeave = (hwnd, flags)=>host.queue.post({ hwnd,
        message: (flags & TME_NONCLIENT) !== 0 ? WM_NCMOUSELEAVE : WM_MOUSELEAVE,
        wParam: 0, lParam: 0 });

    /**
     * The hover, made when its time has come: where the pointer is then, in
     * client coordinates with the buttons and keys held, or on the frame with
     * the hit and the screen point. Posting it ends the hover tracking.
     *
     * @returns {import('./messages.js').PostedMessage | null}
     */
    const hoverMessage = ()=>{
        const track = tracking;
        const record = track ? live(track.hwnd) : null;
        if (!track || !record || (track.flags & TME_HOVER) === 0)
        {
            return null;
        }
        track.flags &= ~TME_HOVER;
        if ((track.flags & TME_LEAVE) === 0)
        {
            tracking = null;
        }
        const at = host.cursor?.() ?? { x: 0, y: 0 };
        if ((track.flags & TME_NONCLIENT) !== 0)
        {
            return { hwnd: record.hwnd, message: WM_NCMOUSEHOVER,
                wParam: hitTest(record, at.x, at.y) >>> 0,
                lParam: ((at.y & 0xffff) << 16 | at.x & 0xffff) >>> 0 };
        }
        const origin = geometry.clientOrigin(record);
        return { hwnd: record.hwnd, message: WM_MOUSEHOVER, wParam: mouseKeys(),
            lParam: (((at.y - origin.y) & 0xffff) << 16 | (at.x - origin.x) & 0xffff) >>> 0 };
    };

    /** @param {number} x @param {number} y */
    const armHover = (x, y)=>{
        if (tracking)
        {
            tracking.x = x;
            tracking.y = y;
            host.queue.postLater(HOVER_KEY, tracking.hoverTime, hoverMessage);
        }
    };

    /**
     * The tracking, told where the pointer has gone: out of the area tracked
     * ends it with the leave if one was asked for, and out of the hover
     * rectangle starts the hover time again from there.
     *
     * @param {number} x @param {number} y
     */
    const followPointer = (x, y)=>{
        const track = tracking;
        if (!track)
        {
            return;
        }
        if (!pointerIn(x, y, track.hwnd, (track.flags & TME_NONCLIENT) !== 0))
        {
            stopTracking();
            if ((track.flags & TME_LEAVE) !== 0 && live(track.hwnd))
            {
                postLeave(track.hwnd, track.flags);
            }
            return;
        }
        if ((track.flags & TME_HOVER) !== 0 && (Math.abs(x - track.x) > HOVER_SIZE / 2
            || Math.abs(y - track.y) > HOVER_SIZE / 2))
        {
            armHover(x, y);
        }
    };

    /**
     * TrackMouseEvent's request, read from guest memory: a query filled in,
     * a cancellation of what it names, or tracking of the window the pointer
     * is over -- and for one it is not over, a leave posted at once.
     *
     * @param {number} request
     */
    const trackMouseEvent = request=>{
        const at = wholeAddress(request);
        if (at === 0 || TRACK.get(at, 'cbSize') !== TRACK.SIZE)
        {
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        const flags = TRACK.get(at, 'dwFlags');
        if ((flags & TME_QUERY) !== 0)
        {
            const track = tracking && live(tracking.hwnd) ? tracking : null;
            TRACK.put(at, { dwFlags: track?.flags ?? 0, hwndTrack: track?.hwnd ?? 0,
                dwHoverTime: track?.hoverTime ?? 0 });
            return 1;
        }
        const record = live(TRACK.get(at, 'hwndTrack'));
        if (!record || record === desktop)
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }
        const asked = flags & (TME_HOVER | TME_LEAVE);
        const area = flags & TME_NONCLIENT;
        if ((flags & TME_CANCEL) !== 0)
        {
            if (tracking && tracking.hwnd === record.hwnd
                && (tracking.flags & TME_NONCLIENT) === area)
            {
                tracking.flags &= ~asked;
                if ((tracking.flags & TME_HOVER) === 0)
                {
                    host.queue.cancelLater(HOVER_KEY);
                }
                if ((tracking.flags & (TME_HOVER | TME_LEAVE)) === 0)
                {
                    stopTracking();
                }
            }
            return 1;
        }
        const pointer = host.cursor?.() ?? { x: 0, y: 0 };
        // Whatever was tracked is brought up to where the pointer is first,
        // so a window it has left hears so before another is tracked.
        followPointer(pointer.x, pointer.y);
        if (!pointerIn(pointer.x, pointer.y, record.hwnd, area !== 0))
        {
            if ((flags & TME_LEAVE) !== 0)
            {
                postLeave(record.hwnd, area);
            }
            return 1;
        }
        if (asked === 0)
        {
            return 1;
        }
        if (!tracking || tracking.hwnd !== record.hwnd
            || (tracking.flags & TME_NONCLIENT) !== area)
        {
            stopTracking();
            tracking = { hwnd: record.hwnd, flags: area, hoverTime: HOVER_TIME,
                x: pointer.x, y: pointer.y };
        }
        tracking.flags |= asked;
        if ((flags & TME_HOVER) !== 0)
        {
            const time = TRACK.get(at, 'dwHoverTime');
            tracking.hoverTime = time === 0 || time === HOVER_DEFAULT ? HOVER_TIME : time;
            armHover(pointer.x, pointer.y);
        }
        return 1;
    };

    /**
     * Where a message from the input layer goes. A mouse message carries the
     * pointer's position on the screen; it goes to the window that has the
     * mouse, or the one under the point, with the position made relative to
     * that window's client area -- or, on the frame, as a non-client message
     * with the hit code. A key goes to the window with the focus.
     *
     * @param {import('./messages.js').PostedMessage} message  Written over: it is the queue's.
     * @returns {import('./messages.js').PostedMessage | null} null to drop it
     */
    const route = message=>{
        // Only what the input layer posts names a position; a message a
        // program posts to a window of its choosing is left to it.
        if (message.x === undefined || message.y === undefined)
        {
            return message;
        }
        const kind = message.message >>> 0;
        if (kind >= WM_KEYFIRST && kind <= WM_KEYLAST)
        {
            const target = focusWindow() || activeWindow();
            message.hwnd = target === 0 ? message.hwnd : target;
            return message;
        }
        if (kind < WM_MOUSEMOVE || kind > WM_MOUSELAST)
        {
            return message;
        }
        const x = message.x | 0;
        const y = message.y | 0;
        followPointer(x, y);
        if (kind === WM_MOUSEWHEEL)
        {
            // To the window under the pointer, as Windows 10 scrolls inactive
            // windows by default -- a list scrolls without being clicked
            // first -- to the one holding the mouse while one does, and to
            // the focus over nothing that takes input.
            const under = captured === 0 ? recordAt(x, y, null, false, false) : null;
            const target = captured !== 0 && live(captured) ? captured
                : under && (under.style & WS_DISABLED) === 0 ? under.hwnd
                    : focusWindow() || activeWindow();
            message.hwnd = target === 0 ? message.hwnd : target;
            return message;
        }
        if (captured !== 0 && live(captured))
        {
            return inClient(message, windows.get(captured), x, y);
        }
        const record = recordAt(x, y, null, false, false);
        if (!record)
        {
            return null;
        }
        const hit = hitTest(record, x, y);
        // A press activates the window it lands in when the program takes
        // it from the queue -- `mouseActivate` -- not here, where nothing of
        // the program is running to be told.
        if (hit !== HTCLIENT)
        {
            message.hwnd = record.hwnd;
            message.message = kind + WM_NCMOUSEMOVE - WM_MOUSEMOVE;
            message.wParam = hit >>> 0;
            message.lParam = ((y & 0xffff) << 16 | x & 0xffff) >>> 0;
            return message;
        }
        return inClient(message, record, x, y);
    };
    /**
     * A mouse message made one of a window's client area.
     *
     * @param {import('./messages.js').PostedMessage} message @param {any} record
     * @param {number} x @param {number} y  On the screen.
     */
    const inClient = (message, record, x, y)=>{
        const origin = geometry.clientOrigin(record);
        message.hwnd = record.hwnd;
        message.lParam = (((y - origin.y) & 0xffff) << 16 | (x - origin.x) & 0xffff) >>> 0;
        return message;
    };
    host.queue.routeWith?.(route);

    /**
     * What a press does as the program takes it from the queue: the window
     * it landed in is asked with WM_MOUSEACTIVATE whether to activate --
     * sent from the thread taking it, before the press reaches the window --
     * and its top-level window is activated and raised unless it says not
     * to. An answer that eats the click means the press is not delivered.
     *
     * @param {any} entry @param {unknown} thread
     * @returns {boolean | Promise<boolean>} whether the press is still delivered
     */
    const mouseActivate = (entry, thread)=>{
        const record = PRESSES.has(entry.message >>> 0) ? live(entry.hwnd) : null;
        if (!record)
        {
            return true;
        }
        const top = topLevelOf(record);
        if (top.hwnd === activeWindow())
        {
            return true;
        }
        return pressActivates(entry, record, top, thread);
    };
    /**
     * Apart from what every message taken goes through: an answer that is waited for holds what
     * this was given, in an object made at each call.
     *
     * @param {any} entry @param {any} record  the window pressed @param {any} top  over it
     * @param {unknown} thread @returns {boolean | Promise<boolean>}
     */
    const pressActivates = (entry, record, top, thread)=>{
        const hit = (entry.message >>> 0) >= WM_MOUSEMOVE ? HTCLIENT : entry.wParam & 0xffff;
        return andThen(send(record.hwnd, WM_MOUSEACTIVATE, top.hwnd,
            ((entry.message & 0xffff) << 16 | hit) >>> 0, thread), answer=>{
            const how = wholeAddress(answer);
            const eaten = how === MA_ACTIVATEANDEAT || how === MA_NOACTIVATEANDEAT;
            if (how === MA_NOACTIVATE || how === MA_NOACTIVATEANDEAT)
            {
                return !eaten;
            }
            raise(top);
            return andThen(activate(top.hwnd, { thread, how: WA_CLICKACTIVE }),
                ()=>!eaten);
        });
    };

    /**
     * WM_SETCURSOR, sent as a message of the mouse's own is taken, to the
     * window the pointer is over -- its hit, and the client form of the mouse
     * message, in lParam -- as Windows sends it whenever the cursor moves in
     * a window with the mouse not captured. Sent from the thread taking the
     * message, like WM_MOUSEACTIVATE; the wheel moves no cursor, and a
     * message a program posted itself is no move of it.
     *
     * @param {any} entry @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const askCursor = (entry, thread)=>{
        const kind = entry.message >>> 0;
        const client = kind >= WM_MOUSEMOVE && kind <= WM_MOUSELAST && kind !== WM_MOUSEWHEEL;
        const frame = kind >= WM_NCMOUSEMOVE && kind <= WM_NCMOUSELAST;
        const record = client || frame ? live(entry.hwnd) : null;
        if (!record || captured !== 0 || !host.queue.fromInput(entry))
        {
            return 0;
        }
        const hit = client ? HTCLIENT : entry.wParam & 0xffff;
        const mouse = client ? kind : kind - WM_NCMOUSEMOVE + WM_MOUSEMOVE;
        return send(record.hwnd, WM_SETCURSOR, record.hwnd, ((mouse & 0xffff) << 16 | hit) >>> 0,
            thread);
    };

    /**
     * The mouse's own message, sent where the program's procedures say the
     * pointer is: it was routed as it arrived by what this side can answer
     * alone, and a window whose messages run the program's code -- its own
     * procedure, or a dialog's -- is asked WM_NCHITTEST as the message is
     * taken: one that answers HTTRANSPARENT passes it to the window beneath,
     * and the hit answered decides whether it is the client or the frame
     * form of the message.
     *
     * @param {any} entry @param {unknown} thread
     * @returns {any} the entry, placed
     */
    const rehit = (entry, thread)=>{
        const kind = entry.message >>> 0;
        const client = kind >= WM_MOUSEMOVE && kind <= WM_MOUSELAST;
        const x = entry.x | 0;
        const y = entry.y | 0;
        return andThen(askedFromPoint(x, y, thread), found=>{
            if (!found)
            {
                return entry;
            }
            const clientKind = client ? kind : kind - WM_NCMOUSEMOVE + WM_MOUSEMOVE;
            // An XBUTTON's number rides in the high word of either form.
            const high = entry.wParam & 0xffff0000;
            entry.hwnd = found.record.hwnd;
            if (found.hit === HTCLIENT)
            {
                const origin = geometry.clientOrigin(found.record);
                entry.message = clientKind;
                entry.wParam = (high | (client ? entry.wParam & 0xffff : mouseKeys(thread))) >>> 0;
                entry.lParam = (((y - origin.y) & 0xffff) << 16 | (x - origin.x) & 0xffff) >>> 0;
            }
            else
            {
                entry.message = clientKind + WM_NCMOUSEMOVE - WM_MOUSEMOVE;
                entry.wParam = (high | found.hit & 0xffff) >>> 0;
                entry.lParam = ((y & 0xffff) << 16 | x & 0xffff) >>> 0;
            }
            return entry;
        });
    };

    /**
     * Whether `rehit` asks the program's procedures where a message goes: a
     * mouse message from the input layer, for a window whose messages run
     * the program's code, while nothing holds the capture.
     *
     * @param {any} entry
     */
    const askable = entry=>{
        const kind = entry.message >>> 0;
        const client = kind >= WM_MOUSEMOVE && kind <= WM_MOUSELAST && kind !== WM_MOUSEWHEEL;
        const frame = kind >= WM_NCMOUSEMOVE && kind <= WM_NCMOUSELAST;
        const target = client || frame ? live(entry.hwnd) : null;
        return target !== null && reachesProgram(target) && captured === 0
            && host.queue.fromInput(entry);
    };

    /**
     * A key of the keyboard's goes to the window with the focus as it is taken, not as it was
     * pressed: one pressed while the focus was on its way is the new window's. A window of
     * another thread's has a queue of its own, and the key stays in this one's.
     *
     * @param {any} entry
     */
    const toFocus = entry=>{
        const target = focusWindow() || activeWindow();
        if (target !== 0 && target !== entry.hwnd && (entry.hwnd === 0 || !live(entry.hwnd)
            || threadIdOf(live(target)?.thread) === threadIdOf(live(entry.hwnd)?.thread)))
        {
            entry.hwnd = target;
        }
    };

    /**
     * Settle where the waiting messages go before filtering by window
     * or message number. A hit test can change the queue, so look again
     * afterwards, skipping the messages already asked about.
     *
     * @param {import('./messages.js').MessageFilter} filter @param {unknown} thread
     * @param {Set<object> | null} [asked]
     * @returns {null | Promise<null>}
     */
    const placeWaiting = (filter, thread, asked = null)=>{
        const entry = host.queue.toPlace(filter.thread ?? threadIdOf(thread), filter,
            needsHit, asked);
        return entry ? placeMouse(entry, filter, thread, asked ?? new Set()) : null;
    };

    /**
     * @param {any} entry @param {import('./messages.js').MessageFilter} filter
     * @param {unknown} thread @param {Set<object>} asked
     */
    const placeMouse = (entry, filter, thread, asked)=>{
        asked.add(entry);
        return andThen(rehit(entry, thread), ()=>placeWaiting(filter, thread, asked));
    };

    /** @param {import('./messages.js').MessageFilter} filter @param {number} kind */
    const inRange = (filter, kind)=>(filter.first === 0 && filter.last === 0)
        || (kind >= filter.first && kind <= filter.last);

    /**
     * @param {any} entry @param {import('./messages.js').MessageFilter} filter
     * @param {Set<object> | null} asked
     */
    const needsHit = (entry, filter, asked)=>{
        const kind = entry.message >>> 0;
        if (kind >= WM_KEYFIRST && kind <= WM_KEYLAST && host.queue.fromInput(entry))
        {
            toFocus(entry);
        }
        if (asked?.has(entry) || !askable(entry))
        {
            return false;
        }
        const client = kind >= WM_MOUSEMOVE ? kind : kind - WM_NCMOUSEMOVE + WM_MOUSEMOVE;
        return inRange(filter, client) || inRange(filter, client + WM_NCMOUSEMOVE - WM_MOUSEMOVE);
    };

    /** The last press of the mouse taken, which the next may be the second click of. */
    let lastPress = /** @type {any} */ (null);
    /** @param {any} entry @param {'x' | 'y'} axis @param {number} metric */
    const nearPress = (entry, axis, metric)=>Math.abs(entry[axis] - lastPress[axis])
        <= (/** @type {any} */ (table)).GetSystemMetrics.handler([metric]) / 2;
    /**
     * A press being retrieved as the program gets it: the second of two of one button, soon
     * enough and near enough in one window, is its double click - in the frame always, in the
     * client area for a class with CS_DBLCLKS. The press after a double click begins anew.
     *
     * @param {any} entry @param {boolean} remove  Taken, not only looked at.
     */
    const asClick = (entry, remove)=>{
        const press = entry.message >>> 0;
        if (!PRESSES.has(press) || !host.queue.fromInput(entry))
        {
            return entry;
        }
        const second = lastPress !== null && lastPress.message === press
            && lastPress.hwnd === entry.hwnd && lastPress.wParam >>> 16 === entry.wParam >>> 16
            && (entry.time - lastPress.time >>> 0)
                <= (/** @type {any} */ (table)).GetDoubleClickTime.handler([])
            && nearPress(entry, 'x', SM_CXDOUBLECLK) && nearPress(entry, 'y', SM_CYDOUBLECLK);
        const doubled = second && (press < WM_MOUSEMOVE
            || ((live(entry.hwnd)?.cls ?? classNamed(live(entry.hwnd)?.className ?? ''))?.style
                & CS_DBLCLKS) !== 0);
        if (remove)
        {
            lastPress = doubled ? null : { ...entry };
        }
        return doubled ? Object.assign(remove ? entry : { ...entry },
            { message: press + DOUBLE_CLICK }) : entry;
    };

    /**
     * The next message a retrieval takes, placed where the program's
     * procedures say the pointer is, a press having activated its window
     * first and the window under the pointer asked for its cursor; a press
     * its window ate is passed over for the one after.
     *
     * @param {import('./messages.js').MessageFilter} filter @param {unknown} thread
     * @returns {any}
     */
    const takeThrough = (filter, thread)=>{
        const placed = placeWaiting(filter, thread);
        return placed === null ? takeNext(filter, thread)
            : thenStep(placed, takeNext, filter, thread);
    };

    /**
     * What a found entry goes through before it is taken: mouse activation, the cursor and the
     * input hooks. Apart from the look, which finds nothing most often and keeps nothing.
     *
     * @param {any} entry @param {any} filter @param {any} thread @returns {any}
     */
    const offered = (entry, filter, thread)=>{
        const keep = mouseActivate(entry, thread);
        const cursor = !promised(keep) && keep ? askCursor(entry, thread) : undefined;
        if (promised(keep) || promised(cursor))
        {
            return offeredLater(keep, cursor, entry, filter, thread);
        }
        if (!keep)
        {
            return takeThrough(filter, thread);
        }
        const refused = askInputHooks(asClick(entry, true), HC_ACTION, thread);
        return promised(refused) ? refusedLater(refused, entry, filter, thread)
            : (refused | 0) !== 0 ? takeThrough(filter, thread) : entry;
    };

    /**
     * `offered` where the mouse's activation or the cursor's question waits.
     *
     * @param {any} keep @param {any} cursor @param {any} entry @param {any} filter
     * @param {any} thread @returns {any}
     */
    const offeredLater = (keep, cursor, entry, filter, thread)=>
        andThen(keep, (/** @type {boolean} */ kept)=>(kept
            ? andThen(cursor ?? askCursor(entry, thread), ()=>andThen(
                askInputHooks(asClick(entry, true), HC_ACTION, thread),
                (/** @type {number} */ refused)=>((refused | 0) !== 0
                    ? takeThrough(filter, thread) : entry)))
            : takeThrough(filter, thread)));

    /** Where a hook's answer waits. @param {Promise<number>} answer @param {any} entry
     * @param {any} filter @param {any} thread @returns {any} */
    const refusedLater = (answer, entry, filter, thread)=>andThen(answer, refused=>(
        (refused | 0) !== 0 ? takeThrough(filter, thread) : entry));

    /**
     * `takeThrough` once the waiting messages are placed.
     *
     * @param {import('./messages.js').MessageFilter} filter @param {unknown} thread
     * @returns {any}
     */
    const takeNext = (filter, thread)=>{
        const entry = host.queue.peek(filter.thread === undefined
            ? { ...filter, thread: threadIdOf(thread) } : filter);
        if (!entry)
        {
            return null;
        }
        return offered(entry, filter, thread);
    };

    /**
     * The point and the hit live as long as the hook call. Only a hook
     * that will run needs a block and the callback that borrows it.
     * @param {any} entry @param {number} code @param {unknown} thread @param {number} hit
     */
    const askMouseHooks = (entry, code, thread, hit)=>{
        const at = host.allocate?.(L.MOUSEHOOKSTRUCT.SIZE) ?? 0;
        return at === 0 ? 0 : withGuestBlock(host, at, ()=>{
            writeMouseHook(guest, at, L, entry, hit);
            return callHook(WH_MOUSE, null, [code, entry.message >>> 0, at], thread);
        });
    };

    /**
     * A hook sees HC_NOREMOVE on a look and HC_ACTION on a take.
     * Only a nonzero answer on the take discards the message.
     * @param {any} entry @param {number} code @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const askInputHooks = (entry, code, thread)=>{
        const kind = entry.message >>> 0;
        if (KEY_MESSAGES.has(kind))
        {
            return nextHook(WH_KEYBOARD, thread)
                ? callHook(WH_KEYBOARD, null, [code, entry.wParam >>> 0, entry.lParam | 0], thread)
                : 0;
        }
        const client = kind >= WM_MOUSEMOVE && kind <= WM_MOUSELAST;
        const frame = kind >= WM_NCMOUSEMOVE && kind <= WM_NCMOUSELAST;
        return (client || frame) && nextHook(WH_MOUSE, thread)
            ? askMouseHooks(entry, code, thread, client ? HTCLIENT : entry.wParam & 0xffff)
            : 0;
    };

    /**
     * A message GetMessage or PeekMessage has written for its caller, shown to
     * the thread's WH_GETMESSAGE hooks before the call returns: HC_ACTION,
     * whether it was removed, and the caller's MSG, which a hook may change.
     * A program that keeps its key state in such a hook -- reading keys as
     * they leave the queue rather than in its window procedure -- heard no
     * key at all while the hook was installed and never called.
     *
     * @param {number} out  The caller's MSG.
     * @param {boolean} remove @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const showGotMessage = (out, remove, thread)=>(!nextHook(WH_GETMESSAGE, thread)
        ? 0 : callHook(WH_GETMESSAGE, null, [HC_ACTION, remove ? PM_REMOVE : 0, out >>> 0],
            thread));

    /**
     * WM_PRINT: the window drawn into the context in wParam, the background and the client area
     * each by the message that draws it, as its flags ask.
     *
     * @param {any} record @param {import('./controls.js').ControlMessage} message
     * @param {unknown} [thread]
     */
    const printWindow = (record, message, thread)=>{
        const flags = message.lParam;
        const unprinted = flags & (PRF_NONCLIENT | PRF_CHILDREN | PRF_OWNED);
        if (message.wParam === 0 || ((flags & PRF_CHECKVISIBLE) !== 0 && !shown(record)))
        {
            return 0;
        }
        if (unprinted !== 0 && !printSaid)
        {
            printSaid = true;
            host.divergence?.('WM_PRINT', 'the frame, the children and the owned windows asked for'
                + ` are not printed (PRF_* 0x${unprinted.toString(16)})`);
        }
        return andThen((flags & PRF_ERASEBKGND) !== 0
            ? send(record.hwnd, WM_ERASEBKGND, message.wParam, 0, thread) : 0,
        ()=>((flags & PRF_CLIENT) !== 0
            ? andThen(send(record.hwnd, WM_PRINTCLIENT, message.wParam, flags, thread), ()=>0)
            : 0));
    };
    let printSaid = false;

    /**
     * Whether a window's menu has Close to choose, which its box and Alt+F4 are too: not in a
     * CS_NOCLOSE class, nor where the program grayed the item or took it out (that a gray one
     * stops the key too is chosen, no test of Windows says it).
     *
     * @param {any} record
     */
    const closes = record=>{
        const menu = menus.menuOf(record.systemMenu ?? 0);
        const item = menu?.items.find((/** @type {any} */ each)=>each.id === SC_CLOSE);
        return ((record.cls ?? classNamed(record.className))?.style & CS_NOCLOSE) === 0
            && (!menu || Boolean(item) && ((item.state ?? 0) & (MF_GRAYED | MF_DISABLED)) === 0);
    };

    /** The key of `MENU_KEYS` held with nothing pressed since, or 0. */
    let menuKey = 0;

    // The default answers that go on after a send, each apart: what the rest of one keeps
    // is made on entry, and `defWindowProc` is entered for every message.

    /**
     * WM_SYSCOMMAND's.
     *
     * @param {any} record @param {DispatchedMessage} message @param {unknown} [thread]
     */
    const systemCommand = (record, message, thread)=>{
        // A CBT hook hears the command before it is carried out.
        return andThen(askCbt(HCBT_SYSCOMMAND, message.wParam, message.lParam,
            thread ?? host.callerThread?.()), refused=>{
            const command = message.wParam & 0xfff0;
            if ((refused | 0) !== 0)
            {
                return 0;
            }
            if (command === SC_CLOSE)
            {
                return send(record.hwnd, WM_CLOSE, 0, 0, thread);
            }
            if (command === SC_MOUSEMENU && (record.menu ?? 0) !== 0)
            {
                return menuTracking.press(record, pointOf(message.lParam), thread);
            }
            if (command === SC_KEYMENU)
            {
                const typed = message.lParam & 0xffff;
                if (typed === SPACE)
                {
                    host.divergence?.('DefWindowProc',
                        'SC_KEYMENU with a space: the window\'s own menu is not opened');
                    return 0;
                }
                // The bar is the top-level window's, whichever control has the keys.
                return menuTracking.keys(topLevelOf(record), typed === 0 ? ''
                    : guest[procReads(record) ? 'W' : 'A'].char(typed), thread);
            }
            // The window menu's size commands, as ShowWindow carries
            // them out (Wine's d3d9 test_wndproc: sc_restore_messages,
            // sc_minimize_messages, sc_maximize_messages).
            const show = command === SC_MINIMIZE ? SW_MINIMIZE
                : command === SC_MAXIMIZE ? SW_SHOWMAXIMIZED
                    : command === SC_RESTORE ? SW_RESTORE : 0;
            return show !== 0 ? andThen(showWindow(record, show, thread), ()=>0) : 0;
        });
    };

    /** What ends each window's default paint, made once a window.
     * @type {WeakMap<object, (started: { hdc: number }) => number>} */
    const paintEnds = new WeakMap();
    /** @param {any} record */
    const paintEndOf = record=>{
        const end = (/** @type {{ hdc: number }} */ { hdc })=>{
            paint.endPaint(record, hdc);
            return 0;
        };
        paintEnds.set(record, end);
        return end;
    };
    /** WM_PAINT's. @param {any} record */
    const validated = record=>
        andThen(paint.beginPaint(record), paintEnds.get(record) ?? paintEndOf(record));

    /**
     * WM_SETCURSOR's.
     *
     * @param {any} record @param {DispatchedMessage} message @param {unknown} [thread]
     */
    const cursorAsked = (record, message, thread)=>{
        // The parent decides first -- a dialog chooses for its
        // controls -- except on a sizing border, which is the
        // window's own. What a parent passes on names the window
        // under the cursor in wParam, and that window's class cursor
        // is the one set.
        const hit = (message.lParam << 16) >> 16;
        const parent = isChild(record) && (hit < HTSIZEFIRST || hit > HTSIZELAST)
            ? live(record.parent) : null;
        return andThen(parent ? send(parent.hwnd, WM_SETCURSOR, message.wParam,
            message.lParam, thread) : 0, handled=>((handled >>> 0) !== 0
            ? 1 : setCursorOver(windows.get(message.wParam >>> 0) ?? record, hit)));
    };

    /**
     * WM_WINDOWPOSCHANGED's.
     *
     * @param {any} record @param {DispatchedMessage} message @param {unknown} [thread]
     */
    const placedTold = (record, message, thread)=>{
        // What SetWindowPos did, told as the two messages a program
        // lays itself out by: the client area's corner -- on the
        // screen, or in the parent's client area for a child -- if it
        // moved, and its size if that or the window's state changed.
        const position = messageAddress(message);
        const flags = position === 0 ? 0 : guest.i32(position + L.WINDOWPOS.flags);
        const client = geometry.clientRect(record);
        const parent = isChild(record) ? live(record.parent) : null;
        const base = parent ? geometry.clientRect(parent) : { left: 0, top: 0 };
        const x = client.left - base.left;
        const y = client.top - base.top;
        const moved = (flags & SWP_NOCLIENTMOVE) !== 0 ? 0 : send(record.hwnd, WM_MOVE, 0,
            ((y & 0xffff) << 16 | x & 0xffff) >>> 0, thread);
        return andThen(moved, ()=>andThen((flags & SWP_NOCLIENTSIZE) !== 0
            && (flags & SWP_STATECHANGED) === 0 ? 0
            : send(record.hwnd, WM_SIZE, (record.style & WS_MINIMIZE) !== 0 ? SIZE_MINIMIZED
                : (record.style & WS_MAXIMIZE) !== 0 ? SIZE_MAXIMIZED : SIZE_RESTORED,
            (((client.bottom - client.top) & 0xffff) << 16
                | (client.right - client.left) & 0xffff) >>> 0, thread), ()=>0));
    };

    /**
     * The default window procedure, as every window procedure falls back on
     * it. The frame, the background, the hit test, the text, activation and
     * the close box live here; what a program's procedure does not handle,
     * this does.
     *
     * @param {any} record @param {DispatchedMessage} message @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const defWindowProc = (record, message, thread)=>{
        switch (message.message >>> 0){
            // TRUE, and it has to be: a procedure that does not handle
            // WM_NCCREATE passes it here, and answering FALSE would refuse
            // every window such a program tries to make.
            case WM_NCCREATE:
                return 1;
            // A common control asks its parent which spelling its
            // notifications are to be in; a parent that does not answer
            // itself is answered by what its procedure reads.
            case WM_NOTIFYFORMAT:
                return procReads(record) ? NFR_UNICODE : NFR_ANSI;
            case WM_NCCALCSIZE: {
                // The client area inside the frame the style describes.
                const at = messageAddress(message);
                if (at !== 0)
                {
                    const edges = geometry.styleFrame(record);
                    guest.set32s(at, [guest.i32(at) + edges.left, guest.i32(at + 4) + edges.top,
                        guest.i32(at + 8) - edges.right, guest.i32(at + 12) - edges.bottom]);
                }
                return 0;
            }
            case WM_WINDOWPOSCHANGED:
                return placedTold(record, message, thread);
            case WM_NCPAINT:
                paintFrame(record);
                return 0;
            case WM_PRINT:
                return printWindow(record, message, thread);
            case WM_ERASEBKGND: {
                // The class background: a brush the program made, or a
                // system colour plus one. No brush means no erasing, which
                // the program is told by the zero.
                const cls = classNamed(record.className);
                const brush = (cls?.background ?? 0) >>> 0;
                if (brush === 0 || !draw)
                {
                    return 0;
                }
                const size = geometry.clientSize(record);
                const area = { left: 0, top: 0, right: size.width, bottom: size.height };
                if (brush <= SYS_COLOR_BRUSH_LIMIT)
                {
                    draw.fill(message.wParam, area, sysColor(brush - 1));
                }
                else
                {
                    draw.fillWith(message.wParam, area, brush);
                }
                return 1;
            }
            case WM_CLOSE:
                return andThen(destroyAsked(record.hwnd, thread), ()=>0);
            // Validates the window: a procedure that hands WM_PAINT here has
            // nothing to draw, and the area has to be cleared or the same
            // paint is retrieved for ever. The frame and background still
            // go out, which is what BeginPaint does.
            case WM_PAINT:
                return validated(record);
            case WM_NCHITTEST: {
                const point = pointOf(message.lParam);
                return hitTest(record, point.x, point.y) >>> 0;
            }
            case WM_NCLBUTTONDOWN + DOUBLE_CLICK:
            case WM_NCLBUTTONDOWN: {
                const hit = message.wParam | 0;
                // A double click on the caption makes the window as large as the screen or back.
                if (message.message !== WM_NCLBUTTONDOWN && hit === HTCAPTION)
                {
                    return (record.style & WS_MAXIMIZEBOX) === 0 ? 0
                        : send(record.hwnd, WM_SYSCOMMAND, ((record.style & WS_MAXIMIZE) !== 0
                            ? SC_RESTORE : SC_MAXIMIZE) | HTCAPTION, message.lParam, thread);
                }
                if (hit === HTCLOSE)
                {
                    return !closes(record) ? 0 : send(record.hwnd, WM_SYSCOMMAND, SC_CLOSE,
                        message.lParam, thread);
                }
                if (hit === HTMENU)
                {
                    return send(record.hwnd, WM_SYSCOMMAND, SC_MOUSEMENU | HTMENU,
                        message.lParam, thread);
                }
                if (hit === HTVSCROLL || hit === HTHSCROLL)
                {
                    const point = pointOf(message.lParam);
                    return clickScrollBar(record, hit, point.x, point.y, thread);
                }
                return 0;
            }
            // Alt or F10 let go with nothing pressed since opens the menu, and Alt with a
            // letter the letter's: the top-level window's, by its command.
            case WM_KEYDOWN:
            case WM_SYSKEYDOWN:
                menuKey = MENU_KEYS.has(message.wParam & 0xff) ? message.wParam & 0xff : 0;
                // Alt+F4, the window menu's shortcut for Close, posted: behind what is queued.
                if (message.message === WM_SYSKEYDOWN && (message.wParam & 0xff) === VK_F4
                    && (message.lParam & ALT_HELD) !== 0)
                {
                    const top = topLevelOf(record);
                    if (closes(top))
                    {
                        host.queue.post({ hwnd: top.hwnd, message: WM_SYSCOMMAND,
                            wParam: SC_CLOSE, lParam: 0 });
                    }
                }
                // Shift+F10, the right button's click for a person without a mouse (msg.c
                // WmShiftF10Seq): of no place, and F10 let go is the menu's still.
                return message.message === WM_SYSKEYDOWN && (message.wParam & 0xff) === VK_F10
                    && keyDown(VK_SHIFT, thread)
                    ? andThen(send(record.hwnd, WM_CONTEXTMENU, record.hwnd, NO_PLACE, thread),
                        ()=>0) : 0;
            // The Menu key let go, posted as msg.c's WmVkAppsSeq has it.
            case WM_KEYUP:
                if ((message.wParam & 0xff) === VK_APPS)
                {
                    host.queue.post({ hwnd: record.hwnd, message: WM_CONTEXTMENU,
                        wParam: record.hwnd, lParam: NO_PLACE });
                }
                return 0;
            case WM_SYSKEYUP: {
                const alone = menuKey !== 0 && menuKey === (message.wParam & 0xff);
                menuKey = 0;
                return alone ? send(topLevelOf(record).hwnd, WM_SYSCOMMAND, SC_KEYMENU, 0, thread)
                    : 0;
            }
            case WM_SYSCHAR:
                return (message.wParam & 0xffff) < SPACE ? 0
                    : send(topLevelOf(record).hwnd, WM_SYSCOMMAND, SC_KEYMENU,
                        message.wParam & 0xffff, thread);
            // What was going on in the window by the mouse is given up: a menu, a drag.
            case WM_CANCELMODE:
                menuTracking.cancel(record.hwnd);
                return captured === record.hwnd ? andThen(releaseCapture(thread), ()=>0) : 0;
            case WM_SYSCOMMAND:
                return systemCommand(record, message, thread);
            case WM_SETCURSOR:
                return cursorAsked(record, message, thread);
            case WM_MOUSEACTIVATE:
                // A child asks its parent first, as the default procedure
                // does: a dialog decides for the controls in it.
                if (isChild(record) && live(record.parent))
                {
                    return andThen(send(record.parent, WM_MOUSEACTIVATE, message.wParam,
                        message.lParam, thread),
                    answer=>((answer >>> 0) !== 0 ? answer : MA_ACTIVATE));
                }
                return MA_ACTIVATE;
            case WM_RBUTTONUP: {
                // The right button let go over the client area asks for the
                // context menu, at the point on the screen.
                const origin = geometry.clientOrigin(record);
                const x = ((message.lParam & 0xffff) << 16 >> 16) + origin.x;
                const y = (message.lParam >> 16) + origin.y;
                return andThen(send(record.hwnd, WM_CONTEXTMENU, record.hwnd,
                    ((y & 0xffff) << 16 | x & 0xffff) >>> 0, thread), ()=>0);
            }
            case WM_CONTEXTMENU:
                // A child that has no menu of its own asks its parent.
                return isChild(record) && live(record.parent)
                    ? send(record.parent, WM_CONTEXTMENU, message.wParam, message.lParam, thread)
                    : 0;
            case WM_SETTEXT: {
                const address = messageAddress(message);
                record.title = address === 0 ? ''
                    : guest.text(address, message.unicode === true, 2 * MAX_WINDOW_TEXT);
                tell(record);
                // The caption is drawn again now, and no WM_PAINT is owed for it.
                if (geometry.frame(record).caption > 0 && shown(record))
                {
                    paintFrame(record);
                }
                return andThen(winEvent(EVENT_OBJECT_NAMECHANGE, record.hwnd, OBJID_WINDOW, thread),
                    ()=>1);
            }
            case WM_GETTEXT: {
                const room = message.wParam >>> 0;
                const out = messageAddress(message);
                if (room === 0 || out === 0)
                {
                    return 0;
                }
                return textAs(guest, message.unicode === true).write(out, record.title, room);
            }
            case WM_GETTEXTLENGTH:
                return textAs(guest, message.unicode === true).length(record.title);
            // The system's colours are set in the context and a brush of the
            // background answered: the window text, on the window colour for
            // an edit or a list box and on the 3D face for the rest (combo.c
            // test_combo_ctlcolor: every kind answers a brush by default).
            case WM_CTLCOLOR:
            case WM_CTLCOLORMSGBOX:
            case WM_CTLCOLORSTATIC:
            case WM_CTLCOLORBTN:
            case WM_CTLCOLORDLG:
            case WM_CTLCOLORSCROLLBAR:
            case WM_CTLCOLOREDIT:
            case WM_CTLCOLORLISTBOX:
                return controls.helpers.defaultControlColors(message.message,
                    message.wParam >>> 0);
            case WM_VSCROLL:
            case WM_HSCROLL:
                return scrollWindowBar(record, message);
            case WM_MOUSEWHEEL:
                // A wheel a child does not use goes up to its parent.
                return isChild(record) && live(record.parent)
                    ? send(record.parent, WM_MOUSEWHEEL, message.wParam, message.lParam, thread)
                    : 0;
            case WM_ACTIVATE:
                // A window being activated, and not minimized, takes the focus
                // -- if it is still the active one: another thread's window
                // hears its activation from its queue, possibly after the
                // activation moved on, and taking it back then would have
                // two threads hand it to each other for good.
                return (message.wParam & 0xffff) !== WA_INACTIVE
                    && (record.style & WS_MINIMIZE) === 0
                    && topLevelOf(record).hwnd === active
                    ? andThen(setFocus(record.hwnd, thread), ()=>0) : 0;
            case WM_NCACTIVATE:
            case WM_SHOWWINDOW:
            default:
                return 0;
        }
    };

    /**
     * The cursor the default procedure sets for a hit test on a window: its
     * class cursor over the client area, answering FALSE for a class that has
     * none, and the arrow anywhere else, answering what SetCursor answers.
     *
     * @param {any} record @param {number} hit
     */
    const setCursorOver = (record, hit)=>{
        if (hit !== HTCLIENT)
        {
            return table.SetCursor.handler([IDC_ARROW]);
        }
        const cursor = (classNamed(record.className)?.cursor ?? 0) >>> 0;
        if (cursor === 0)
        {
            return 0;
        }
        table.SetCursor.handler([cursor]);
        return 1;
    };

    /**
     * A window's own scroll bar was clicked and the program's procedure left
     * it to the default, which moves the position and repaints the bar. The
     * program that wanted to scroll its contents would have handled it.
     *
     * @param {any} record @param {DispatchedMessage} message
     */
    const scrollWindowBar = (record, message)=>{
        const vertical = message.message === WM_VSCROLL;
        const held = scrollOf(record, vertical ? SB_VERT : SB_HORZ);
        const code = message.wParam & 0xffff;
        const page = Math.max(1, held.page);
        const by = code === SB_LINEUP ? -1 : code === SB_LINEDOWN ? 1
            : code === SB_PAGEUP ? -page : code === SB_PAGEDOWN ? page : 0;
        const ceiling = Math.max(held.min, held.max - Math.max(held.page - 1, 0));
        held.pos = Math.min(Math.max(held.pos + by, held.min), ceiling);
        return 0;
    };

    /**
     * The thumb of a window's own scroll bar dragged, as DefWindowProc drags
     * it: the window holds the mouse, the pointer's moves are taken from the
     * queue here and never reach the window's procedure, each new position
     * is sent as SB_THUMBTRACK, and where the button is let go
     * SB_THUMBPOSITION and SB_ENDSCROLL (MSDN WM_VSCROLL).
     *
     * @param {any} record @param {boolean} vertical
     * @param {number} grab  How far into the thumb it was taken.
     * @param {unknown} [thread]
     * @returns {Promise<number>}
     */
    const trackThumb = async(record, vertical, grab, thread)=>{
        const scroll = vertical ? WM_VSCROLL : WM_HSCROLL;
        const held = scrollOf(record, vertical ? SB_VERT : SB_HORZ);
        let value = held.pos;
        await setCapture(record.hwnd, thread);
        try
        {
            while (live(record.hwnd) && captured === record.hwnd)
            {
                const entry = host.queue.peek({ hwnd: ANY_WINDOW, first: WM_MOUSEMOVE,
                    last: WM_MOUSELAST, remove: true, thread: threadIdOf(thread) });
                if (!entry)
                {
                    await host.idle();
                    await receiveSent(thread);
                    continue;
                }
                const kind = entry.message >>> 0;
                if ((kind !== WM_MOUSEMOVE && kind !== WM_LBUTTONUP)
                    || (entry.hwnd >>> 0) !== record.hwnd)
                {
                    continue;
                }
                // The pointer in the window holding the mouse, along the bar.
                const point = pointOf(entry.lParam);
                const origin = geometry.clientOrigin(record);
                const rect = geometry.windowRect(record);
                const bar = scrollBarRect(record, vertical);
                const along = vertical ? origin.y + point.y - rect.top - bar.top
                    : origin.x + point.x - rect.left - bar.left;
                const next = thumbValue(bar, vertical, held, along - grab);
                if (kind === WM_LBUTTONUP)
                {
                    await send(record.hwnd, scroll, (SB_THUMBPOSITION | next << 16) >>> 0, 0,
                        thread);
                    await send(record.hwnd, scroll, SB_ENDSCROLL, 0, thread);
                    break;
                }
                if (next !== value)
                {
                    value = next;
                    held.trackPos = next;
                    await send(record.hwnd, scroll, (SB_THUMBTRACK | next << 16) >>> 0, 0, thread);
                    paintFrame(record);
                    // What the scroll left to paint is painted as the thumb
                    // goes, as Windows' loop hands WM_PAINT on while it
                    // holds the thumb: the text follows it, not the release.
                    await paint.updateNow(record, true, thread);
                }
            }
        }
        finally
        {
            if (captured === record.hwnd)
            {
                await releaseCapture(thread);
            }
        }
        if (live(record.hwnd))
        {
            paintFrame(record);
        }
        return 0;
    };

    /**
     * What the frame's own hit test does with a click on a scroll bar: the
     * WM_VSCROLL or WM_HSCROLL the bar would send, sent to the window.
     *
     * @param {any} record @param {number} hit @param {number} x @param {number} y
     * @param {unknown} [thread]
     */
    const clickScrollBar = (record, hit, x, y, thread)=>{
        const vertical = hit === HTVSCROLL;
        const rect = geometry.windowRect(record);
        const bar = scrollBarRect(record, vertical);
        const held = scrollOf(record, vertical ? SB_VERT : SB_HORZ);
        const code = controls.helpers.scrollHit(bar, vertical, held, x - rect.left, y - rect.top);
        if (code === SB_ENDSCROLL)
        {
            return 0;
        }
        if (code === SB_THUMBTRACK)
        {
            const along = vertical ? y - rect.top - bar.top : x - rect.left - bar.left;
            return trackThumb(record, vertical,
                along - (thumbOf(bar, vertical, held).thumb?.start ?? 0), thread);
        }
        return andThen(send(record.hwnd, vertical ? WM_VSCROLL : WM_HSCROLL, code, 0, thread), ()=>{
            paintFrame(record);
            return 0;
        });
    };

    /**
     * The picture an icon or cursor handle stands for, for what draws one --
     * DrawIcon, a static showing an icon. system.js decodes it, and hands
     * over how once it is made (`pictures` below).
     *
     * @type {(handle: number) => import('./cursors.js').CursorPicture | null}
     */
    let pictureOf = ()=>null;
    /** SetWindowPos as system.js places a window, for a caller on this side naming its thread.
     * @type {(args: number[], thread?: unknown) => any} */
    let placeWindow = ()=>0;

    // The thread's caret, drawn into its window's client area and taken off
    // while the window paints.
    // Threads by their ids where the bridge gives them one: the same
    // thread may reach here as more than one object.
    const caret = createCaret({
        onThreadEnd: listener=>host.onThreadEnd?.(thread=>listener(threadIdOf(thread) ?? thread)),
        live,
        caller: ()=>{
            const thread = host.callerThread?.();
            return threadIdOf(thread) ?? thread;
        },
        threadOf: record=>threadIdOf(record.thread) ?? record.thread,
        contextOn: record=>paint.contextOn(record),
        release: (record, hdc)=>host.dc?.()?.release(record.hwnd, hdc),
        draw,
        painted,
        bitmapSize: host.bitmapSize,
        guest,
        setLastError: host.setLastError,
    });

    const paint = createPaintFunctions({
        // The drawing with the system colours on it, which FillRect needs
        // for a brush named as a colour index.
        host: Object.assign(Object.create(host), {
            draw,
            picture: (/** @type {number} */ handle)=>pictureOf(handle),
        }),
        live, WM_PAINT, geometry, send, invalidated, painted, shown,
        descendants: (/** @type {any} */ record)=>paintedDescendantsOf(record),
        children: (/** @type {any} */ record)=>childrenOf(record),
        parentOf: (/** @type {any} */ record)=>(isChild(record) ? live(record.parent) : null),
        frozen: (/** @type {any} */ record)=>frozen(record),
        desktop: ()=>desktopWindow().hwnd,
        covering: coveringOf,
        layoutRevision: ()=>layoutRevision,
        classOf: (/** @type {any} */ record)=>record.cls ?? classNamed(record.className),
        isWindow: (/** @type {number} */ hwnd)=>Boolean(live(hwnd)
            || directory.describe(hwnd, processId)),
        caret,
    });

    /**
     * What TranslateMessage does: a key press becomes the character the
     * host's own keyboard layout made of it, posted after the press. That is
     * where a layout, a dead key and an input method live, and none of them
     * can be worked out from a virtual key here; for a host that composes
     * nothing -- a recorded session, a test -- the character is the one
     * layout table's (`keys.js`), under the modifiers held as of the message:
     * the same answer ToUnicode gives for the same key state.
     *
     * @param {{ hwnd: number, message: number, wParam: number, lParam: number }} message
     * @returns {number} nonzero for any of the four key messages, whether or
     *     not a character came of it, as documented.
     */
    const translate = message=>{
        if (!KEY_MESSAGES.has(message.message))
        {
            return 0;
        }
        const isDown = message.message === WM_KEYDOWN || message.message === WM_SYSKEYDOWN;
        const character = isDown
            ? host.queue.takeComposed?.(message.lParam, message.wParam & 0xffff)
                ?? characterOf(message.wParam & 0xff, {
                    shift: keyDown(0x10),
                    capsLock: (keyStateOf(host, 0x14) & 0x0001) !== 0,
                    control: keyDown(0x11),
                    alt: keyDown(0x12),
                })
            : null;
        if (character !== null)
        {
            host.queue.post({
                hwnd: message.hwnd,
                message: message.message === WM_SYSKEYDOWN ? WM_SYSCHAR : WM_CHAR,
                wParam: character,
                lParam: message.lParam,
            });
        }
        return 1;
    };

    /** @param {any} record @param {number} hdc */
    const inFont = (record, hdc)=>{
        if (hdc !== 0 && record.font)
        {
            draw?.selectFont?.(hdc, record.font);
        }
    };

    /**
     * The clipboard the object half keeps, once it has been built beside the
     * controls that copy to it and paste from it.
     *
     * @type {import('./objects.js').ClipboardService | null}
     */
    let clipboardAccess = null;

    // The host the system classes and the common controls share: what a
    // procedure needs of the window manager around it, in one object, so a
    // control in comctl32 paints and tells its parent exactly as one here does.
    /** @type {import('./controls.js').ControlHost} */
    const controlHost = {
        clipboard: {
            text: ()=>clipboardAccess?.text() ?? null,
            copy: text=>clipboardAccess?.copy(text) ?? false,
        },
        guest,
        draw,
        picture: (/** @type {number} */ handle)=>pictureOf(handle),
        loadImage: (instance, name, type, text)=>(/** @type {any} */ (table))[
            text.wide ? 'LoadImageW' : 'LoadImageA'].handler([instance, name, type, 0, 0, 0]),
        setLastError: code=>host.setLastError?.(code),
        imageListSize: himl=>host.imageListSize?.(himl) ?? null,
        live,
        windowOf: hwnd=>windows.get(hwnd >>> 0) ?? null,
        clientSize: record=>geometry.clientSize(record),
        children: childrenOf,
        send,
        callProcedure,
        post: message=>host.queue.post(message),
        setTimer: (hwnd, id, time)=>{
            host.queue.setTimer(hwnd, id, time, 0);
        },
        killTimer: (hwnd, id)=>{
            host.queue.killTimer(hwnd, id);
        },
        defWindowProc,
        winEvent: (event, hwnd, object, child, thread)=>winEvents.notify(event, hwnd, object, child,
            thread),
        // A control paints and measures in the font it was given, as the
        // real ones select it before drawing; a fresh context carries the
        // system font, which is only right for a control given none.
        beginPaint: record=>andThen(paint.beginPaint(record), painting=>{
            inFont(record, painting.hdc);
            return painting;
        }),
        contextOn: record=>{
            const hdc = paint.contextOn(record);
            inFont(record, hdc);
            return { hdc, rect: paint.clientArea(record) };
        },
        endPaint: (record, hdc)=>paint.endPaint(record, hdc),
        shown,
        invalidate: record=>{
            const size = geometry.clientSize(record);
            paint.invalidate(record, { left: 0, top: 0, right: size.width, bottom: size.height },
                true);
        },
        // A control repainting itself as it handles a message -- its new
        // text, its new position -- is the control alone: Windows sends its
        // parent WM_CTLCOLOR* then (user32's WmSetTextButtonSeq), never
        // WM_PAINT. What the change left the parent to paint waits for the
        // parent's next look at its queue.
        update: (record, thread)=>(shown(record)
            ? paint.updateNow(record, true, thread) : 1),
        // A control's own scroll bar moved: its frame, where the bar is drawn.
        // Drawn now when shown; a hidden one is framed whole when it appears.
        frameChanged: record=>{
            if (shown(record))
            {
                paintFrame(record);
            }
        },
        move: (hwnd, x, y, width, height)=>/** @type {any} */ (table).MoveWindow
            .handler([hwnd, x, y, width, height, 1]),
        setParent: (hwnd, parent)=>/** @type {any} */ (table).SetParent.handler([hwnd, parent]),
        place: (hwnd, after, x, y, width, height, flags, thread)=>placeWindow([hwnd, after, x, y,
            width, height, flags], thread ?? host.callerThread?.()),
        clientOrigin: record=>geometry.clientOrigin(record),
        // A window of a system class a control makes for itself -- a combo
        // box's dropped list -- by name, as a program's CreateWindowEx
        // names one; the name lives in guest memory for the call.
        popup: (className, rect, owner, exStyle, style, thread, id = 0)=>{
            const name = (host.allocate?.(className.length + 1) ?? 0) >>> 0;
            if (name === 0)
            {
                return 0;
            }
            guest.setBytes(name, Uint8Array.from([...className].map(c=>c.charCodeAt(0))));
            guest.fill(name + className.length, 0, 1);
            const parent = owner === 0 && (style & (WS_CHILD | WS_POPUP)) === WS_CHILD
                ? desktopWindow().hwnd : owner;
            return andThen(createWindow([exStyle, name, 0, style, rect.x, rect.y, rect.width,
                rect.height, parent, id, 0, 0], false, thread), hwnd=>{
                host.release?.(name);
                return wholeAddress(hwnd);
            });
        },
        show: (hwnd, command)=>/** @type {any} */ (table).ShowWindow.handler([hwnd, command]),
        destroy: hwnd=>/** @type {any} */ (table).DestroyWindow.handler([hwnd]),
        comboBoxInfo: (hwnd, address)=>/** @type {any} */ (table).GetComboBoxInfo
            .handler([hwnd, address]),
        setFocus,
        focus: focusWindow,
        setCapture,
        capture: ()=>captured,
        releaseCapture,
        sysColor,
        keyDown,
        allocate: host.allocate,
        release: host.release,
        block: host.block,
        call: host.call,
        callerThread: host.callerThread,
        answering: host.answering,
        divergence: host.divergence,
        caret: caret.table,
        files: host.files,
    };
    const controls = createControlProcedures(controlHost);
    Object.assign(controlProcedures, controls.procedures);
    const menuTracking = createMenuTracking({ host, controls: controlHost,
        toolkit: controls.toolkit, live, deliver, translate, threadId: threadIdOf,
        menuOf: handle=>menus.menuOf(handle),
        submenuOf: item=>menus.submenuOf(item),
        lineHeight: ()=>/** @type {any} */ (table).GetDialogBaseUnits.handler([]) >>> 16,
        laidOut: (menu, layout)=>menus.laidOut(menu, layout),
        take: thread=>andThen(receiveSent(thread),
            ()=>takeThrough({ hwnd: ANY_WINDOW, first: 0, last: 0, remove: true }, thread)),
        // Each message is shown to the filter hooks as a MSG.
        filter: (message, code, thread)=>(!nextHook(WH_MSGFILTER, thread)
            && !nextHook(WH_SYSMSGFILTER, thread) ? 0
            : filtered(message, code, thread)),
        repaintBar: record=>barChanged(record),
        bar: record=>{
            const menu = menus.menuOf(record.menu);
            const frame = geometry.frame(record);
            const window = geometry.windowRect(record);
            return menu && frame.menu > 0 ? { x: window.left + frame.edge,
                y: window.top + frame.edge + frame.caption, layout: menus.layOut(record, menu) }
                : null;
        } });

    /**
     * Files a common-control class beside the user32 ones: a name a program
     * creates it by, a procedure on this side, and what a window of it
     * carries. The atom is only spacing for the address a build without a
     * bridge hands out; a program names these classes by string, never by
     * `#number`, so it is not registered as a spelling of the name.
     *
     * @param {{ name: string, procedure: any, atom?: number, windowExtra?: number,
     *     background?: number, library?: boolean, style?: number }} definition
     */
    const registerSystemClass = definition=>{
        systemClasses.set(foldName(definition.name), {
            ...VERSION_6_CLASSES.has(foldName(definition.name)) ? { since: 6 } : {},
            name: definition.name,
            atom: definition.atom ?? 0,
            style: definition.style ?? 0,
            wndProc: 0,
            classExtra: 0,
            windowExtra: definition.windowExtra ?? 0,
            instance: 0,
            icon: 0,
            cursor: IDC_ARROW,
            background: definition.background ?? 0,
            menuName: 0,
            className: 0,
            iconSm: 0,
            ...definition.library ? { library: true } : {},
        });
        controlProcedures[definition.name] = definition.procedure;
    };
    /**
     * A class another library registers - comctl32's, riched's - rather than
     * user32 itself: one unregistered is registered again the next time it is
     * asked for, as user32 asks its library to (RegisterClassNameW).
     *
     * @param {{ name: string, procedure: any, atom?: number, windowExtra?: number,
     *     background?: number }} definition
     */
    const registerLibraryClass = definition=>registerSystemClass({ ...definition, library: true });
    // The list a dropdown combo box drops, a popup of a class of its own.
    registerSystemClass({ name: 'ComboLBox', procedure: controls.procedures.ComboLBox,
        style: CS_SAVEBITS | CS_DBLCLKS });
    // The hidden window DirectInput 8 has raw input sent to while it holds the
    // mouse or the keyboard (`inputSink`), a class of that library's own.
    registerLibraryClass({ name: 'DIEmWin', procedure: (/** @type {any} */ record,
        /** @type {DispatchedMessage} */ message, /** @type {unknown} */ thread)=>
        defWindowProc(record, message, thread) });
    host.registerControls?.(controlHost, controls.toolkit, registerLibraryClass);
    // The rest of the classes Windows' own libraries register, which this build
    // has no control for: each is there all the same -- GetClassInfoEx finds
    // it, a window of it is made and can be subclassed -- answering as
    // DefWindowProc does, and saying so. A framework registers its own
    // subclass of every one at start-up, and one missing stopped it there.
    /**
     * @param {string} name
     * @returns {(record: any, message: DispatchedMessage, thread?: unknown)
     *     => number | Promise<number>}
     */
    const inertProcedure = name=>(record, message, thread)=>{
        if (message.message === WM_CREATE)
        {
            host.divergence?.(name, 'no control of this class is drawn or answers its '
                + 'messages: the window is DefWindowProc\'s');
        }
        return defWindowProc(record, message, thread);
    };
    // Named by their atoms, so `#32769` and the atom 0x8001 are one spelling.
    ATOM_CLASSES.forEach(definition=>{
        registerSystemClass({ ...definition, procedure: definition.name === POPUP_CLASS
            ? menuTracking.procedure : inertProcedure(definition.name) });
        atoms.set(definition.atom, definition.name);
    });
    for (const name of INERT_CLASSES)
    {
        if (!systemClasses.has(foldName(name)))
        {
            registerLibraryClass({ name, procedure: inertProcedure(name) });
        }
    }

    // The MDI client: a built-in class whose procedure keeps a frame's document
    // windows, through the window manager's own calls (mdi.js).
    /**
     * The windows' surfaces as they were last told, bottom to top: asked at every picture, and
     * made again only where one is another.
     *
     * @typedef {{ readonly hwnd: number, readonly rect: Rect, readonly shown: boolean,
     *     readonly shape: readonly Rect[] }} Surface
     * @type {Surface[]}
     */
    let surfacesNow = [];
    /** @type {WeakMap<object, Surface>} */
    const surfaceTold = new WeakMap();
    /** @type {readonly Rect[]} */
    const NO_SHAPE = Object.freeze([]);
    /** @param {any} record @returns {Surface} */
    const surfaceNow = record=>{
        const rect = geometry.windowRect(record);
        const visible = shown(record);
        const shape = visible ? geometry.shapeRects(record) : NO_SHAPE;
        const told = surfaceTold.get(record);
        if (told?.rect === rect && told.shown === visible && told.shape === shape)
        {
            return told;
        }
        const surface = Object.freeze({ hwnd: record.hwnd, rect, shown: visible, shape });
        surfaceTold.set(record, surface);
        return surface;
    };

    /**
     * DefWindowProc for a message, run on the thread a caller past an await
     * names; a wide message reaches it converted, as DefWindowProcW's does.
     *
     * @param {number[]} args  hwnd, message, wParam, lParam
     * @param {boolean} wide @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const defaultFor = (args, wide, thread)=>{
        const [hwnd, message] = args;
        const record = windows.get(hwnd >>> 0);
        if (!record)
        {
            return (message >>> 0) === WM_NCCREATE ? 1 : 0;
        }
        // An ANSI one is in the page already: a game has thousands.
        /** @type {DispatchedMessage} */
        const taken = { hwnd: hwnd >>> 0, message: message >>> 0, wParam: lowDword(args[2]),
            lParam: lowDword(args[3]) };
        const past = wideOf(args, 2, 3);
        if (past)
        {
            taken.wide = past;
        }
        return wide && carriesText(taken.message) ? defaultForWide(record, taken, thread)
            : defWindowProc(record, taken, thread);
    };
    /** `defaultFor` for a wide message, whose text comes to the page.
     * @param {any} record @param {DispatchedMessage} taken @param {unknown} thread */
    const defaultForWide = (record, taken, thread)=>{
        taken.unicode = true;
        // cold: a message that carries text
        return toOurs(host, taken, text=>defWindowProc(record, text, thread));
    };

    const mdi = createMdi({
        host,
        keyDown,
        call: (name, args)=>/** @type {any} */ (table)[name].handler(args),
        position: (args, thread)=>placeWindow(args, thread),
        send,
        create: (args, thread, unicode)=>createWindow(args, unicode === true, thread),
        show: (hwnd, cmdShow, thread)=>{
            const record = live(hwnd);
            return record ? showWindow(record, cmdShow, thread) : 0;
        },
        focus: setFocus,
        destroy: (hwnd, thread)=>destroyWindow(hwnd, thread),
        defWindowProc,
        sizeOf: hwnd=>{
            const record = live(hwnd);
            return record ? geometry.clientSize(record) : { width: 0, height: 0 };
        },
    });
    registerSystemClass({ name: 'MDIClient', procedure: mdi.procedure,
        background: COLOR_APPWORKSPACE + 1 });

    // The system classes: known under their names and their atoms, each
    // with a procedure on this side and, once wanted, an address a program
    // can hold.
    SYSTEM_CLASSES.forEach(definition=>{
        const cls = {
            name: definition.name,
            atom: definition.atom,
            style: definition.style,
            wndProc: 0,
            classExtra: 0,
            windowExtra: definition.windowExtra,
            instance: 0,
            icon: 0,
            cursor: definition.cursor ?? IDC_ARROW,
            ...definition.keepsEncoding ? { keepsEncoding: true } : {},
            background: definition.background,
            menuName: 0,
            className: 0,
            iconSm: 0,
        };
        systemClasses.set(foldName(definition.name), cls);
        systemClasses.set(`#${definition.atom}`, cls);
        atoms.set(definition.atom, definition.name);
    });

    // user32 is one table to the guest and five files only because the subjects
    // are: windows and classes here, painting and its device contexts next
    // door, what a program asks the system about itself after that, the things
    // a window owns, and dialogs. They share the window records rather than
    // each keeping a copy, which is why they are built here.
    // Where WM_PAINT comes from: a visible window with an area still to
    // paint, the one the filter names or the first found in paint order, so
    // a window is painted before what lies over it. Made up by the queue at
    // retrieval rather than posted, because that is what keeps a hundred
    // invalidations one paint. Nothing left to paint is the end of a pass,
    // and the moment the desktop is shown.
    host.queue.sendsFrom?.(thread=>(inbox.get(thread)?.length ?? 0) > 0
        || (answered.get(thread)?.length ?? 0) > 0);

    host.queue.ownersFrom?.(hwnd=>{
        const record = live(hwnd);
        return record ? creatorOf(record) : null;
    });

    /**
     * Whether the window, or a parent it hangs from, is being destroyed: hidden
     * on Windows from the moment DestroyWindow begins, and so owing no paint.
     *
     * @param {any} record
     */
    const dying = record=>{
        for (let at = record; at; at = isChild(at) ? live(at.parent) : null)
        {
            if (at.dying)
            {
                return true;
            }
        }
        return false;
    };

    host.queue.paintsFrom?.(filter=>{
        const asking = filter.thread ?? null;
        // Asked at every look into a queue -- a game's loop looks a hundred
        // thousand times a second -- and mostly no window this look may be
        // given owes a paint, though one may: a hidden window's controls
        // keep theirs for as long as it stays hidden. The order is only
        // worked out when it has two windows to choose between.
        let waiting = false;
        // The first window due, and a list only once a second one is.
        /** @type {any} */
        let first = null;
        /** @type {any[] | null} */
        let due = null;
        const records = windows.records();
        for (let at = 0; at < records.length; at++)
        {
            const record = records[at];
            if (!paint.owesPaint(record) || record.destroyed || dying(record))
            {
                continue;
            }
            waiting = true;
            if (inPaintOrder(record) && shown(record) && !frozen(record)
                && (filter.hwnd === ANY_WINDOW || filter.hwnd === record.hwnd)
                && (asking === null || creatorOf(record) === null || creatorOf(record) === asking))
            {
                if (first === null)
                {
                    first = record;
                }
                else
                {
                    (due ??= [first]).push(record);
                }
            }
        }
        if (first !== null && due === null)
        {
            return first.hwnd;
        }
        if (due !== null)
        {
            const choosable = new Set(due);
            const earliest = paintOrder().find(record=>choosable.has(record));
            if (earliest)
            {
                return earliest.hwnd;
            }
        }
        if (!waiting)
        {
            paintingSince = null;
        }
        presentIfPainted();
        return 0;
    }, hwnd=>{
        // An internal paint is handed out once (MSDN WM_PAINT).
        const record = live(hwnd);
        if (record)
        {
            record.internalPaint = false;
        }
    });

    const rawInput = createRawInput({
        host,
        isWindow: hwnd=>live(hwnd) !== null,
        focus: ()=>focusWindow() || activeWindow(),
        foreground: hwnd=>{
            const record = live(hwnd);
            return record !== null && topLevelOf(record).hwnd === activeWindow();
        },
    });

    /** HID_USAGE_PAGE_GENERIC: the page the mouse and the keyboard are on. */
    const GENERIC_DESKTOP = 1;
    /** The hidden window DirectInput 8 has raw input sent to, once made. */
    let sink = 0;
    /**
     * DirectInput 8's hidden window, class and title DIEmWin: a top-level
     * window never shown, made on the thread of the first Acquire that
     * needs it and kept while it lives.
     *
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const inputSink = thread=>{
        if (sink !== 0 && live(sink))
        {
            return sink;
        }
        const made = controlHost.popup?.('DIEmWin', { x: 0, y: 0, width: 0, height: 0 }, 0, 0,
            WS_POPUP, thread) ?? 0;
        return andThen(made, hwnd=>{
            const record = live(hwnd);
            if (record)
            {
                record.title = 'DIEmWin';
                sink = hwnd;
            }
            return record ? hwnd : 0;
        });
    };

    // Drawable lookups share a snapshot until a window or its placement changes.
    let listedRevision = -1;
    /** @type {ReturnType<WindowService['list']>} */
    let windowList = [];
    host.windowService?.({
        /**
         * Brings a device context a program holds up to where its window now
         * is and what of it now shows, before it draws.
         *
         * @param {number} hdc
         */
        refreshContext: hdc=>paint.refreshContext(hdc),

        /** The window GetForegroundWindow answers with, or zero. */
        active: ()=>activeWindow(),
        whenActivationMoves: listener=>{
            activationListeners.push(listener);
            listener(active);
        },
        deactivated: ()=>!applicationActive,
        deactivations: ()=>deactivations,

        modalLoop: (hwnd, { thread, first })=>(runModal
            ? runModal(hwnd >>> 0, thread, first) : 0),

        /**
         * A program drew on the screen, which is shown: at once, or where a window on it has had
         * an area to paint for less than PAINT_HOLD_MS, once the pass is over. A draw then is
         * the middle of a pass -- a frame painted before the window inside it, a page's controls
         * before the page. A window nobody paints for longer holds nothing back: a program
         * drawing through GetDC and never pumping its messages has its picture seen, the last
         * one too.
         */
        drawn(dc){
            presentFor = !presentPending || presentFor === dc ? dc : undefined;
            presentPending = true;
            showHeld();
        },

        /**
         * One event of the mouse or the keyboard as the device reported it,
         * for WM_INPUT: what a program that registered for raw input reads,
         * beside the messages it has always had.
         */
        rawInput: rawInput.deliver,

        /**
         * A device DirectInput 8 takes (`usage` of the generic desktop page:
         * 2 the mouse, 6 the keyboard), registered for raw input to its
         * hidden DIEmWin window with the flags its cooperative level means;
         * the window's handle, made on the caller's thread the first time.
         */
        claimRawInput: (usage, flags, thread)=>andThen(inputSink(thread), hwnd=>{
            if (hwnd !== 0)
            {
                rawInput.claim({ page: GENERIC_DESKTOP, usage, flags, hwnd });
            }
            return hwnd;
        }),
        /** The device let go of: its collection is registered no longer. */
        releaseRawInput: usage=>rawInput.release(GENERIC_DESKTOP, usage),

        /**
         * One window's client rectangle on the screen, or null for a handle
         * that names no window. Read by whoever has to answer a size a
         * program asked for as zero -- a back buffer's, which means exactly
         * this rectangle -- or place a picture inside the window.
         *
         * @param {number} hwnd
         */
        clientRect: hwnd=>{
            const record = live(hwnd);
            return record ? geometry.clientRect(record) : null;
        },
        /**
         * The top-level window whose surface a window's pixels are in, with
         * its rectangle on the screen; null for the desktop, the screen, or a
         * handle that names no window.
         *
         * @param {number} hwnd
         */
        /**
         * What COM's modal loop does for a thread waiting on a call it made
         * into another apartment: the messages other threads sent it run, and
         * its windows are painted; input and other posted messages stay in its
         * queue, as IMessageFilter's default (PENDINGMSG_WAITDEFPROCESS) leaves
         * them. Each window is handed one WM_PAINT a look, so a procedure that
         * never validates cannot hold the wait. Answers how many it ran.
         *
         * @param {unknown} thread
         * @returns {number | Promise<number>}
         */
        modalPump: thread=>{
            const id = threadIdOf(thread);
            if (id === null)
            {
                return 0;
            }
            /** @type {Set<number>} */
            const paintedNow = new Set();
            const paintNext = (/** @type {number} */ ran)=>{
                const message = host.queue.peek({ hwnd: ANY_WINDOW, first: WM_PAINT,
                    last: WM_PAINT, remove: true, thread: id });
                if (!message || paintedNow.has(message.hwnd))
                {
                    return ran;
                }
                paintedNow.add(message.hwnd);
                return andThen(deliver(message, thread), ()=>paintNext(ran + 1));
            };
            const before = inbox.get(id)?.length ?? 0;
            return andThen(receiveSent(thread), ()=>paintNext(before));
        },
        surfaceOf: hwnd=>{
            const record = windows.get(hwnd >>> 0);
            if (!record || record.destroyed)
            {
                return null;
            }
            const top = topLevelOf(record);
            return { hwnd: top.hwnd, rect: geometry.windowRect(top) };
        },
        /**
         * The top-level windows, bottom to top, for the screen to be composed
         * of: each with its rectangle and, shown, the parts of it its region
         * keeps, in screen coordinates.
         */
        surfaces: ()=>{
            let count = 0;
            let same = true;
            const records = windows.records();
            for (let at = 0; at < records.length; at++)
            {
                const record = records[at];
                if (!record.destroyed && !isChild(record))
                {
                    const surface = surfaceNow(record);
                    same = same && surfacesNow[count] === surface;
                    if (!same)
                    {
                        // The list before may be held by who asked for it.
                        surfacesNow = [...surfacesNow.slice(0, count), surface];
                    }
                    count++;
                }
            }
            return surfacesNow.length === count ? surfacesNow
                : surfacesNow = surfacesNow.slice(0, count);
        },
        windowExists: hwnd=>live(hwnd) !== null,
        shownWindow: hwnd=>{
            const record = live(hwnd);
            return record ? shown(record) : false;
        },
        list: ()=>{
            if (listedRevision !== layoutRevision)
            {
                windowList = windows.records().filter(record=>!record.destroyed)
                    .map(record=>Object.freeze({
                        hwnd: `0x${record.hwnd.toString(16)}`,
                        x: record.x, y: record.y, width: record.width, height: record.height,
                        // On the screen, frame and client apart: where a click lands.
                        rect: Object.freeze(geometry.windowRect(record)),
                        client: Object.freeze(geometry.clientRect(record)),
                        // In window coordinates: the part of it on the screen at all.
                        region: record.regionBox ?? null,
                        visible: (record.style & WS_VISIBLE) !== 0,
                        className: record.className,
                        title: record.title,
                        parent: record.parent || record.owner
                            ? `0x${(record.parent || record.owner).toString(16)}` : null,
                        // Inside its parent, as against owned by it: a top-level
                        // window with an owner is still over everything below it.
                        child: isChild(record),
                        id: record.id,
                        // The thread that made it: the only one that may destroy it.
                        thread: creatorOf(record),
                        // The styles that decide how it paints beside its siblings.
                        style: `0x${(record.style >>> 0).toString(16)}`,
                        exStyle: `0x${(record.exStyle >>> 0).toString(16)}`,
                    }));
                Object.freeze(windowList);
                listedRevision = layoutRevision;
            }
            return windowList;
        },
        /**
         * Places a window the way SetWindowPos does, and tells the program the
         * way DefWindowProc would: a move when it moved and a size when its
         * size changed, and nothing for a placement that changed neither. A
         * program of this era re-reads its rectangle on WM_SIZE and clips its
         * cursor to it, which is exactly what has to happen once the picture
         * is another size -- and one that resets its device on WM_SIZE would
         * be reset by the size its own reset placed it at, without end, if
         * the message came whether or not anything changed.
         *
         * `announce` says the size whether or not it changed: what a mode
         * switch does to the window it lands in, which the program hears
         * once its device exists and not before.
         *
         * @param {number} hwnd @param {number} x @param {number} y
         * @param {number} width @param {number} height
         * @param {{ announce?: boolean }} [how]
         */
        /**
         * Makes a window the one a full-screen device presents into: its
         * frame takes no room, so its client area is the whole of it, as the
         * picture is the whole mode. Nothing moves; the device places it.
         *
         * @param {number} hwnd
         */
        cover: hwnd=>{
            const record = live(hwnd);
            if (record && !record.frameless)
            {
                record.frameless = true;
                tell(record);
            }
        },
        place: (hwnd, x, y, width, height, how = {})=>{
            const record = live(hwnd);
            if (!record)
            {
                return false;
            }
            const before = geometry.clientRect(record);
            const moved = record.x !== (x | 0) || record.y !== (y | 0);
            record.x = x | 0;
            record.y = y | 0;
            record.width = width | 0;
            record.height = height | 0;
            // A window a device presents into covers the display: the frame
            // its style describes takes no room, so the client area is the
            // whole mode and a program's cursor arithmetic sees the picture.
            record.frameless = true;
            tell(record);
            const after = geometry.clientRect(record);
            if (moved)
            {
                host.queue.post({ hwnd: record.hwnd, message: WM_MOVE, wParam: 0,
                    lParam: ((y & 0xffff) << 16 | x & 0xffff) >>> 0 });
            }
            if (how.announce === true
                || after.right - after.left !== before.right - before.left
                || after.bottom - after.top !== before.bottom - before.top)
            {
                host.queue.post({ hwnd: record.hwnd, message: WM_SIZE, wParam: SIZE_RESTORED,
                    lParam: ((height & 0xffff) << 16 | width & 0xffff) >>> 0 });
            }
            return true;
        },
    });

    /**
     * Shows or hides a window as ShowWindow does, and answers what
     * ShowWindow answers: the state it found, not the one it set, because
     * code that toggles a window reads this back.
     *
     * @param {any} record @param {number} cmdShow
     * @param {unknown} [caller]  The thread whose call this answers, named by
     *     a caller that is past an await.
     */
    const showWindow = (record, cmdShow, caller = undefined)=>{
        // Named once, before anything is awaited: past the first message a
        // procedure answers, the thread on the processor is somebody else.
        const thread = caller ?? host.callerThread?.();
        const minimised = (record.style & WS_MINIMIZE) !== 0;
        const maximised = (record.style & WS_MAXIMIZE) !== 0;
        // Every minimising command is the hook's to hear, the window
        // minimised already or not (msg.c WmMinMax_1, _3, _4), every
        // restoring one of a minimised or maximised window, and maximising.
        if (MINIMISING.has(cmdShow) || (RESTORED_BY.has(cmdShow) && (minimised || maximised))
            || (cmdShow === SW_SHOWMAXIMIZED && !maximised))
        {
            // Minimising and restoring are a CBT hook's to forbid; the window
            // is still shown as asked, in the state it had.
            return andThen(askCbt(HCBT_MINMAX, record.hwnd, cmdShow, thread),
                refused=>showNow(record, cmdShow, (refused | 0) !== 0, thread));
        }
        return showNow(record, cmdShow, false, thread);
    };

    /**
     * What ShowWindow asks SetWindowPos for, by command: shown or hidden,
     * where it is and at its size, activated unless the command says not to
     * -- a child never is -- and the active window hidden handing the
     * activation on (msg.c test_ShowWindow, WmShowChildSeq, WmHideChildSeq).
     *
     * @param {any} record @param {number} cmdShow
     */
    const showFlags = (record, cmdShow)=>{
        const SWP_NOSIZE = 0x0001;
        const SWP_NOMOVE = 0x0002;
        const SWP_NOZORDER = 0x0004;
        const SWP_NOACTIVATE = 0x0010;
        const SWP_SHOWWINDOW = 0x0040;
        const SWP_HIDEWINDOW = 0x0080;
        const SW_SHOWMINIMIZED = 2;
        const placed = SWP_NOSIZE | SWP_NOMOVE;
        const child = isChild(record) ? SWP_NOACTIVATE : 0;
        if (cmdShow === SW_HIDE)
        {
            return SWP_HIDEWINDOW | placed | child
                | (activeWindow() === record.hwnd ? 0 : SWP_NOACTIVATE | SWP_NOZORDER);
        }
        if (MINIMISING.has(cmdShow))
        {
            return SWP_SHOWWINDOW | placed | child
                | (cmdShow === SW_SHOWMINIMIZED ? 0 : SWP_NOACTIVATE | SWP_NOZORDER);
        }
        return SWP_SHOWWINDOW | placed | child
            | (SHOW_WITHOUT_ACTIVATING.has(cmdShow) ? SWP_NOACTIVATE : 0);
    };

    /**
     * Where a window goes maximised: over its parent's client area -- the
     * screen for a top-level window -- with its sizing edges beyond it and
     * its caption inside, as WM_GETMINMAXINFO proposes and the procedure may
     * change. The edges are those of the style less its border line, which
     * leaves a caption out of them (MSDN MINMAXINFO; SM_CXMAXIMIZED).
     *
     * @param {any} record @param {unknown} thread
     * @returns {{ x: number, y: number, width: number, height: number }
     *     | Promise<{ x: number, y: number, width: number, height: number }>}
     */
    const maximisedPlace = (record, thread)=>{
        const proposed = maximisedProposal(record);
        return andThen(askMinMax(record, proposed, thread), info=>(info === null ? proposed
            : { width: info.maxSize.x, height: info.maxSize.y,
                x: info.maxPosition.x, y: info.maxPosition.y }));
    };

    /**
     * Where the system proposes a window go maximised, before its procedure
     * has a say (`maximisedPlace`).
     *
     * @param {any} record
     */
    const maximisedProposal = record=>{
        // A child's place is in its parent's client area, which starts at 0.
        const parent = isChild(record) ? live(record.parent) : null;
        const area = parent ? geometry.clientRect(parent)
            : { left: 0, top: 0, right: host.screen?.width ?? DEFAULT_WIDTH,
                bottom: host.screen?.height ?? DEFAULT_HEIGHT };
        const style = record.style;
        const edges = frameOf((style & WS_CAPTION) === WS_CAPTION ? style & ~WS_BORDER : style,
            record.exStyle, (style & WS_POPUP) !== 0 && (record.menu ?? 0) !== 0
                ? menus.barHeight(record) : 0);
        const proposed = { x: -edges.left, y: -edges.top,
            width: area.right - area.left + edges.left + edges.edge,
            height: area.bottom - area.top + edges.top + edges.edge };
        return proposed;
    };

    /**
     * CreateWindowEx's limits on a window's size: one with a sizing border,
     * or an overlapped one, is sent WM_GETMINMAXINFO before WM_NCCREATE and
     * made no larger than its largest tracking size and no smaller than its
     * smallest; a popup or a child without the border is made as asked.
     *
     * @param {any} record @param {unknown} thread
     * @returns {unknown}
     */
    const sizedWithin = (record, thread)=>{
        if ((record.style & WS_THICKFRAME) === 0 && (record.style & (WS_POPUP | WS_CHILD)) !== 0)
        {
            return undefined;
        }
        return andThen(askMinMax(record, maximisedProposal(record), thread), info=>{
            if (info === null)
            {
                return;
            }
            record.width = Math.max(Math.min(record.width, info.maxTrack.x), info.minTrack.x);
            record.height = Math.max(Math.min(record.height, info.maxTrack.y), info.minTrack.y);
        });
    };

    /**
     * @typedef {{ maxSize: { x: number, y: number }, maxPosition: { x: number, y: number },
     *     minTrack: { x: number, y: number }, maxTrack: { x: number, y: number } }} MinMax
     */

    /**
     * WM_GETMINMAXINFO: the system's proposal for where the window goes
     * maximised and how far it may be sized, handed to the procedure, which
     * may change any of it; what it leaves is the answer. Null where there is
     * no memory to ask in.
     *
     * @param {any} record
     * @param {{ x: number, y: number, width: number, height: number }} maximised
     * @param {unknown} thread
     * @returns {MinMax | null | Promise<MinMax | null>}
     */
    const askMinMax = (record, maximised, thread)=>{
        const MINMAXINFO_SIZE = 40;
        const at = host.allocate?.(MINMAXINFO_SIZE) ?? 0;
        if (at === 0)
        {
            return null;
        }
        // ptReserved, ptMaxSize, ptMaxPosition, ptMinTrackSize, ptMaxTrackSize.
        const metric = (/** @type {number} */ index)=>table.GetSystemMetrics.handler([index]);
        const [SM_CXMINTRACK, SM_CYMINTRACK, SM_CXMAXTRACK, SM_CYMAXTRACK] = [34, 35, 59, 60];
        guest.set32s(at, [record.x, record.y, maximised.width, maximised.height,
            maximised.x, maximised.y, metric(SM_CXMINTRACK), metric(SM_CYMINTRACK),
            metric(SM_CXMAXTRACK), metric(SM_CYMAXTRACK)]);
        return andThen(send(record.hwnd, WM_GETMINMAXINFO, 0, at, thread), ()=>{
            /** @param {number} offset */
            const point = offset=>({ x: guest.i32(at + 8 + offset),
                y: guest.i32(at + 12 + offset) });
            const asked = { maxSize: point(0), maxPosition: point(8), minTrack: point(16),
                maxTrack: point(24) };
            host.release?.(at);
            return asked;
        });
    };

    /**
     * The window next in line for the activation when the active one is
     * hidden: its owner, when that shows and takes input, else the topmost
     * other top-level window that does; none at all otherwise, and the
     * program is no longer the active one.
     *
     * @param {any} record @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const activateOther = (record, thread)=>{
        /** @param {any} each */
        const takes = each=>each && each !== record && !each.destroyed && !isChild(each)
            && shown(each) && (each.style & WS_DISABLED) === 0
            && (each.exStyle & WS_EX_TOOLWINDOW) === 0;
        const owner = live(record.owner ?? 0);
        const next = takes(owner) ? owner
            : [...windows.values()].reverse().find(takes) ?? null;
        return activate(next ? next.hwnd : 0, { thread });
    };

    /** @param {any} record */
    const placeOf = record=>({ x: record.x, y: record.y, width: record.width,
        height: record.height });

    /** A minimised top-level window's place: off the screen, the minimised metrics' size. */
    const iconPlace = ()=>{
        const SM_CXMINIMIZED = 57;
        const SM_CYMINIMIZED = 58;
        return { x: ICON_PLACE, y: ICON_PLACE,
            width: table.GetSystemMetrics.handler([SM_CXMINIMIZED]),
            height: table.GetSystemMetrics.handler([SM_CYMINIMIZED]) };
    };

    /**
     * ShowWindow past the hook: WM_SHOWWINDOW when the visibility changes,
     * then SetWindowPos with the command's flags -- which paints, activates
     * and tells WM_WINDOWPOSCHANGING and WM_WINDOWPOSCHANGED -- and, the
     * first time an overlapped window shows, the size and place it was not
     * told when it was made (msg.c WmShowOverlappedSeq). SW_SHOW on a window
     * already shown does nothing at all.
     *
     * @param {any} record @param {number} cmdShow
     * @param {boolean} keepState  Whether a hook forbade minimising or restoring.
     * @param {unknown} thread  The thread whose call this answers.
     * @returns {number | Promise<number>}
     */
    const showNow = (record, cmdShow, keepState, thread)=>{
        const wasVisible = (record.style & WS_VISIBLE) !== 0;
        const hide = cmdShow === SW_HIDE;
        const minimised = (record.style & WS_MINIMIZE) !== 0;
        const maximised = (record.style & WS_MAXIMIZE) !== 0;
        // A window minimised from maximised is maximised again where it was.
        const maximising = !keepState && cmdShow === SW_SHOWMAXIMIZED && !maximised
            && !(minimised && record.restoresMaximised);
        const unmaximising = !keepState && maximised && RESTORED_BY.has(cmdShow)
            && cmdShow !== SW_SHOWMAXIMIZED;
        const stateChanges = !keepState && (MINIMISING.has(cmdShow) ? !minimised
            : RESTORED_BY.has(cmdShow) && minimised) || maximising || unmaximising;
        // A command that finds the window as it asks does nothing at all, a
        // shown window not activated either; SW_SHOWNA places it whatever
        // it finds (msg.c test_ShowWindow, WmEmptySeq, WmShowNA_2).
        if (wasVisible === !hide && !stateChanges && cmdShow !== SW_SHOWNA)
        {
            return wasVisible ? 1 : 0;
        }
        // A change of state is a frame change, and WM_WINDOWPOSCHANGED says
        // so: the default procedure tells WM_SIZE with the new state from it
        // even where the client kept its size (win32u show_window).
        const flags = showFlags(record, cmdShow)
            | (stateChanges ? SWP_FRAMECHANGED | SWP_STATECHANGED : 0);
        const minimising = stateChanges && MINIMISING.has(cmdShow);
        const unminimising = stateChanges && minimised && !minimising;
        const backMaximised = unminimising && record.restoresMaximised;
        // Where a restore puts the window: kept while it is maximised or
        // minimised, its own place when it is neither.
        const normal = maximised || minimised
            ? record.normalPlace ?? placeOf(record) : placeOf(record);
        // Where the window goes, asked before it is told it is shown: a
        // top-level window minimised goes off the screen, where Windows
        // keeps its icons (WINDOWPLACEMENT ptMinPosition, -32000), a child
        // stays where it is; restored, it goes back where it was.
        const target = maximising || backMaximised ? maximisedPlace(record, thread)
            : minimising ? (isChild(record) ? placeOf(record) : iconPlace())
                : unmaximising || unminimising ? normal : null;
        // Sent, and then chained onto whatever follows it: a procedure the
        // bridge has to run answers with a promise, so returning this call's
        // own result before it has answered hands the host call back to the
        // guest while the guest's procedure is still pending -- and the guest
        // reuses its own stack under it. SW_SHOWNA tells it whatever it
        // found (WmSHOWNATopVisible).
        let told = andThen(target, place=>andThen(wasVisible === hide || cmdShow === SW_SHOWNA
            ? send(record.hwnd, WM_SHOWWINDOW, hide ? 0 : 1, 0, thread)
            : 0, ()=>{
            // Minimised is a state IsIconic reads back and a restore clears;
            // the window keeps its place in the picture, there being no
            // taskbar to shrink to.
            if (!keepState && MINIMISING.has(cmdShow))
            {
                record.restoresMaximised = maximised || (minimised && record.restoresMaximised);
                record.style = ((record.style | WS_MINIMIZE) & ~WS_MAXIMIZE) >>> 0;
            }
            else if (!keepState && RESTORED_BY.has(cmdShow))
            {
                const back = minimised && record.restoresMaximised;
                record.restoresMaximised = false;
                record.style = (back || cmdShow === SW_SHOWMAXIMIZED
                    ? (record.style & ~WS_MINIMIZE) | WS_MAXIMIZE
                    : record.style & ~(WS_MINIMIZE | WS_MAXIMIZE)) >>> 0;
            }
            if (!place)
            {
                return placeWindow([record.hwnd, 0, 0, 0, 0, 0, flags], thread);
            }
            const SWP_NOSIZE_NOMOVE = 0x0003;
            record.normalPlace = (record.style & (WS_MINIMIZE | WS_MAXIMIZE)) !== 0
                ? normal : null;
            // A top-level window minimised with the focus in it gives the
            // focus up before it moves (Wine's ddraw test_coop_level_mode_set:
            // WM_KILLFOCUS, then the minimising WM_WINDOWPOSCHANGING).
            // It is told with the rest of what the minimising sends, where
            // they are sent; the focus another thread's activation took from
            // it already is let go of here too, where the activation would
            // tell it later.
            const focus = minimising && !isChild(record)
                ? [focusWindow(), detached].map(live).find(each=>each && insideOf(each, record))
                : null;
            if (focus)
            {
                if (focusWindow() === focus.hwnd)
                {
                    holdFocus(0);
                }
                detached = detached === focus.hwnd ? 0 : detached;
            }
            return andThen(focus ? send(focus.hwnd, WM_KILLFOCUS, 0, 0, thread) : 0,
                ()=>placeWindow([record.hwnd, 0, place.x, place.y, place.width, place.height,
                    (flags & ~SWP_NOSIZE_NOMOVE) | SWP_FRAMECHANGED], thread));
        }));
        if (hide && isChild(record))
        {
            // A child hidden with the focus in it hands it to its parent.
            told = andThen(told, ()=>{
                const focus = live(focusWindow());
                return focus && insideOf(focus, record) ? setFocus(record.parent, thread) : 0;
            });
        }
        if (!hide && record.needsSize)
        {
            record.needsSize = false;
            told = andThen(told, ()=>{
                const client = geometry.clientRect(record);
                return andThen(send(record.hwnd, WM_SIZE, (record.style & WS_MINIMIZE) !== 0
                    ? SIZE_MINIMIZED : (record.style & WS_MAXIMIZE) !== 0 ? SIZE_MAXIMIZED
                        : SIZE_RESTORED,
                ((((client.bottom - client.top) & 0xffff) << 16)
                        | ((client.right - client.left) & 0xffff)) >>> 0, thread),
                ()=>send(record.hwnd, WM_MOVE, 0,
                    (((client.top & 0xffff) << 16) | (client.left & 0xffff)) >>> 0, thread));
            });
        }
        // The answer waits for the procedures that were sent to: returning it
        // before they have run is the stack the guest reuses under itself.
        return andThen(told, ()=>(wasVisible ? 1 : 0));
    };

    /**
     * The dialog manager's modal loop, once the dialog functions below have
     * made it.
     *
     * @type {((hwnd: number, thread: unknown, first?: import('./dialogs.js').ModalHook)
     *     => Promise<number>) | null}
     */
    let runModal = null;

    /**
     * BroadcastSystemMessage in either encoding: sent to each recipient in
     * turn, or posted to all; under BSF_QUERY the first that answers
     * BROADCAST_QUERY_DENY stops it and the answer is zero. Any answer else
     * is positive.
     *
     * @param {number[]} args @param {boolean} unicode
     * @param {(hwnd: number) => void} [denied]  told the window that refused a query
     * @returns {number | Promise<number>}
     */
    const broadcastSystem = ([flags, recipients, message, wParam, lParam], unicode, denied)=>{
        const BSF_QUERY = 0x0001;
        const BSF_IGNORECURRENTTASK = 0x0002;
        const BSF_POSTMESSAGE = 0x0010;
        const BSF_SENDNOTIFYMESSAGE = 0x0100;
        const BSM_APPLICATIONS = 0x0008;
        const BSM_ALLDESKTOPS = 0x0010;
        const BROADCAST_QUERY_DENY = 0x424d5144;
        // BSF_QUERY through BSF_LUID: a flag past them is no flag Windows knows.
        const BSF_KNOWN = 0x07ff;
        if ((flags & ~BSF_KNOWN) !== 0
            || ((flags & BSF_QUERY) !== 0
                && (flags & (BSF_POSTMESSAGE | BSF_SENDNOTIFYMESSAGE)) !== 0))
        {
            // A query is answered one recipient at a time; one that is not
            // waited for cannot answer it. And a flag Windows does not know is
            // refused, not ignored.
            host.setLastError?.(ERROR_INVALID_PARAMETER);
            return 0;
        }
        let asked = 0;
        if ((recipients >>> 0) !== 0)
        {
            asked = guest.u32(wholeAddress(recipients));
            guest.set32(wholeAddress(recipients), asked === 0 ? BSM_APPLICATIONS
                : asked & (BSM_APPLICATIONS | BSM_ALLDESKTOPS));
        }
        if (asked !== 0 && (asked & (BSM_APPLICATIONS | BSM_ALLDESKTOPS)) === 0)
        {
            return 1;
        }
        const ours = (flags & BSF_IGNORECURRENTTASK) !== 0;
        const targets = broadcastTargets().filter(hwnd=>!ours || !live(hwnd));
        if ((flags & BSF_POSTMESSAGE) !== 0)
        {
            for (const hwnd of targets)
            {
                postTo([hwnd, message, wParam, lParam], unicode);
            }
            return 1;
        }
        if ((flags & BSF_SENDNOTIFYMESSAGE) !== 0)
        {
            // SendNotifyMessage to each: a window of the caller's thread is
            // answered before the call returns, any other's is not waited for.
            /** @param {number} at @returns {number | Promise<number>} */
            const each = at=>(at >= targets.length ? 1
                : andThen(notify([targets[at], message, wParam, lParam], unicode),
                    ()=>each(at + 1)));
            return each(0);
        }
        const thread = host.callerThread?.();
        /** @param {number} at @returns {number | Promise<number>} */
        const next = at=>(at >= targets.length ? 1
            : andThen(sendAcross(targets[at], message, wParam, lParam, thread, unicode),
                answer=>{
                    if ((flags & BSF_QUERY) !== 0 && (answer >>> 0) === BROADCAST_QUERY_DENY)
                    {
                        denied?.(targets[at]);
                        return 0;
                    }
                    return next(at + 1);
                }));
        return next(0);
    };

    /**
     * BroadcastSystemMessageEx in either encoding: the broadcast, and under
     * BSF_RETURNHDESK the window that refused a query, with its thread's
     * desktop, in the BSMINFO.
     *
     * @param {number[]} args @param {boolean} unicode
     */
    const broadcastEx = (args, unicode)=>{
        const BSF_RETURNHDESK = 0x0200;
        const info = wholeAddress(args[5]);
        if ((args[0] & BSF_RETURNHDESK) === 0 || info === 0)
        {
            return broadcastSystem(args, unicode);
        }
        return broadcastSystem(args, unicode, hwnd=>{
            const thread = (/** @type {any} */ (table)).GetWindowThreadProcessId.handler([hwnd, 0]);
            const desk = (/** @type {any} */ (table)).GetThreadDesktop.handler([thread]);
            REFUSED.put(info, { hdesk: desk, hwnd });
        });
    };

    /**
     * PostMessage and SendNotifyMessage, in either encoding.
     *
     * @param {number[]} args  hWnd, Msg, wParam, lParam.
     * @param {boolean} unicode
     */
    const postTo = (args, unicode)=>{
        const [hwnd, message] = args;
        const wParam = lowDword(args[2]);
        const lParam = lowDword(args[3]);
        const wide = wideOf(args, 2, 3);
        const target = wholeAddress(hwnd);
        if (target === HWND_BROADCAST)
        {
            for (const each of broadcastTargets())
            {
                if (live(each))
                {
                    host.queue.post({ hwnd: each, message, wParam, lParam,
                        ...unicode ? { unicode } : {}, ...wide ? { wide } : {} });
                }
                else
                {
                    directory.post(processId, each, message, wParam, lParam, wide);
                }
            }
            return 1;
        }
        // A message for a window that no longer exists has nowhere to be
        // delivered, and the guest is told so rather than finding out
        // when it dispatches.
        if (target !== 0 && !live(target))
        {
            // Or it is another process's, which takes it into the queue of
            // the thread that made it.
            return directory.post(processId, target, message, wParam, lParam, wide) ? 1 : 0;
        }
        // No window is a message for the poster's own thread, as
        // PostThreadMessage to itself would post it.
        host.queue.post({ hwnd: target, message, wParam, lParam, unicode, wide,
            thread: target === 0 ? threadIdOf(host.callerThread?.()) : undefined });
        return 1;
    };

    /**
     * Another program's window became the run's foreground window: this
     * program's active window is told it is not active, the program that it
     * is not the active application, and the focus that it went -- each a
     * notification, delivered on the thread that made the window as a message
     * another process sends is, and waited on by nobody.
     *
     * @param {number} gained @param {number} gainedThread
     * @param {number} hadFocus  the window of this program that had the focus,
     *     which the run has moved already
     */
    const lostForeground = (gained, gainedThread, hadFocus)=>{
        const previous = activeWindow();
        const had = live(hadFocus) ? hadFocus : 0;
        foreignForeground = true;
        setActive(0);
        /** @param {number} hwnd @param {number} message @param {number} wParam @param {number} lParam */
        const notify = (hwnd, message, wParam, lParam)=>{
            if (live(hwnd))
            {
                receiveElsewhere(hwnd, { message, wParam, lParam, unicode: false, wait: false,
                    carried: null });
            }
        };
        if (previous !== 0)
        {
            notify(previous, WM_NCACTIVATE, 0, 0);
            notify(previous, WM_ACTIVATE, WA_INACTIVE, gained);
        }
        if (applicationActive)
        {
            applicationActive = false;
            deactivations++;
            for (const top of [...windows.values()]
                .filter(each=>!each.destroyed && !isChild(each)).reverse())
            {
                notify(top.hwnd, WM_ACTIVATEAPP, 0, gainedThread);
            }
        }
        if (had !== 0)
        {
            notify(had, WM_KILLFOCUS, gained, 0);
        }
    };

    // What this process answers about its windows to every other one, in
    // values: their windows are theirs to find, describe and post to.
    directory.attach(processId, {
        lostForeground,
        /**
         * Another program made one of this program's windows the foreground
         * window: activated on the thread that made it, as that thread
         * looks at its queue, raised first.
         *
         * @param {number} hwnd @param {number} fromHwnd @param {number} fromThread
         */
        activate: (hwnd, fromHwnd, fromThread)=>{
            const record = live(hwnd);
            const owner = record ? creatorOf(record) : null;
            if (!record || owner === null)
            {
                return false;
            }
            listOf(inbox, owner).push(/** @type {any} */ ({ run: (/** @type {unknown} */ thread)=>{
                if (!live(hwnd))
                {
                    return 0;
                }
                raise(record);
                return activate(hwnd, { thread, from: { hwnd: fromHwnd, thread: fromThread } });
            } }));
            host.queue.sent?.(owner);
            return true;
        },
        find: findOwn,
        describe: hwnd=>{
            const record = live(hwnd);
            return record ? { threadId: creatorOf(record) ?? 0,
                className: String(record.className), title: record.title,
                parent: record.parent ?? 0, owner: record.owner ?? 0,
                style: record.style >>> 0 } : null;
        },
        post: (hwnd, message, wParam, lParam, wide)=>{
            if (!live(hwnd))
            {
                return false;
            }
            host.queue.post({ hwnd, message, wParam, lParam, ...wide ? { wide } : {} });
            return true;
        },
        send: receiveElsewhere,
        answer: answerElsewhere,
        withdraw: settleElsewhere,
    });

    /**
     * SendNotifyMessage, in either encoding.
     *
     * @param {number[]} args  hWnd, Msg, wParam, lParam.
     * @param {boolean} unicode
     */
    const notify = (args, unicode)=>{
        const [hwnd, message, wParam, lParam] = args;
        const wide = wideOf(args, 2, 3);
        if ((hwnd >>> 0) !== HWND_BROADCAST && !live(hwnd)
            && !directory.describe(hwnd, processId))
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }
        return andThen(sendAcross(hwnd, message, wParam, lParam, host.callerThread?.(), unicode,
            { kind: ISMEX_NOTIFY, ...wide ? { wide } : {} }), ()=>1);
    };

    /**
     * SendMessageCallback, in either encoding.
     *
     * @param {number[]} args  hWnd, Msg, wParam, lParam, lpResultCallBack, dwData.
     * @param {boolean} unicode
     */
    const sendWithCallback = (args, unicode)=>{
        const [hwnd, message, wParam, lParam, callback, data] = args;
        const wide = wideOf(args, 2, 3);
        const record = live(hwnd);
        if (!record)
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }
        const thread = host.callerThread?.();
        const owner = creatorOf(record);
        const self = threadIdOf(thread);
        if (owner !== null && self !== null && owner !== self)
        {
            return sendAcross(hwnd, message, wParam, lParam, thread, unicode,
                { kind: ISMEX_CALLBACK, callback, data: data >>> 0,
                    ...wide ? { wide } : {} });
        }
        return andThen(send(hwnd, message, wParam, lParam, thread, unicode, wide), result=>
            andThen((callback >>> 0) !== 0 && host.call
                ? host.call(callback, [record.hwnd, message >>> 0, data >>> 0, result],
                    thread)
                : 0, ()=>1));
    };

    /** The sent message the caller's procedure is handling, innermost, or null. */
    const inSend = ()=>{
        const id = threadIdOf(host.callerThread?.());
        return id === null ? null : handling.get(id)?.at(-1) ?? null;
    };

    /**
     * PostThreadMessage, in either encoding.
     *
     * @param {number[]} args  idThread, Msg, wParam, lParam.
     * @param {boolean} unicode
     */
    const postToThread = (args, unicode)=>{
        const [thread, message, wParam, lParam] = args;
        const wide = wideOf(args, 2, 3);
        const id = wholeAddress(thread);
        const known = host.threadExists ? host.threadExists(id) : id !== 0;
        if (!known)
        {
            host.setLastError?.(ERROR_INVALID_THREAD_ID);
            return 0;
        }
        host.queue.post({ hwnd: 0, message, wParam, lParam, thread: id,
            ...unicode ? { unicode } : {}, ...wide ? { wide } : {} });
        return 1;
    };

    /**
     * A thread can look at an empty queue hundreds of thousands of times
     * per second. Its filter belongs to the current call until that call
     * settles, even if a hit test or a hook calls PeekMessage again.
     * @type {WeakMap<object, import('./messages.js').MessageFilter & { held: boolean }>}
     */
    const lookFilters = new WeakMap();

    /**
     * PeekMessage, in either encoding.
     *
     * @param {number[]} args  lpMsg, hWnd, wMsgFilterMin, wMsgFilterMax, wRemoveMsg.
     * @param {boolean} unicode
     */
    const peekMessage = (args, unicode)=>{
        const out = args[0];
        const thread = host.callerThread?.();
        hasQueue(thread);
        const owner = typeof thread === 'object' && thread !== null ? thread : null;
        let filter = owner === null ? undefined : lookFilters.get(owner);
        if (!filter || filter.held)
        {
            filter = { hwnd: 0, first: 0, last: 0, remove: false, thread: 0, program: true,
                held: false };
            if (owner !== null)
            {
                lookFilters.set(owner, filter);
            }
        }
        filter.hwnd = windowFilter(args[1]);
        filter.first = args[2] >>> 0;
        filter.last = args[3] >>> 0;
        filter.remove = (args[4] & PM_REMOVE) !== 0;
        filter.thread = threadIdOf(thread);
        // Dispatch sent messages before looking for posted ones. Either
        // step can reenter before it even returns a promise.
        filter.held = true;
        const sent = receiveSent(thread);
        const answer = promised(sent) ? peekAfter(sent, out, filter, thread, unicode)
            : peekQueued(out, filter, thread, unicode);
        if (promised(answer))
        {
            const pending = filter;
            const release = ()=>{
                pending.held = false;
            };
            answer.then(release, release);
        }
        else
        {
            filter.held = false;
        }
        return answer;
    };

    /**
     * The continuations that wait live apart from the steps that answer at
     * once: a function whose variables a closure takes keeps them in an
     * environment made at every call, whether or not the closure is.
     *
     * @param {Promise<any>} sent @param {number} out
     * @param {import('./messages.js').MessageFilter} filter
     * @param {unknown} thread @param {boolean} unicode
     */
    const peekAfter = (sent, out, filter, thread, unicode)=>andThen(sent,
        ()=>peekQueued(out, filter, thread, unicode));

    /**
     * PeekMessage past the sent messages: only a message taken activates,
     * so a look leaves the press, and the activation, for the call that
     * takes it.
     *
     * @param {number} out @param {import('./messages.js').MessageFilter} filter
     * @param {unknown} thread @param {boolean} unicode
     */
    const peekQueued = (out, filter, thread, unicode)=>{
        const entry = filter.remove ? takeThrough(filter, thread) : lookThrough(filter, thread);
        const whole = filter.hwnd === ANY_WINDOW && filter.first === 0 && filter.last === 0;
        const isResting = entry === null && whole && restNow(thread);
        host.queue.looked?.(entry !== null ? 'found' : !whole ? 'filtered'
            : isResting ? 'emptied' : 'timed');
        return promised(entry) ? answerLater(entry, out, filter, thread, unicode)
            : answerPeek(out, entry, filter.remove, thread, unicode);
    };

    /**
     * @param {Promise<any>} entry @param {number} out
     * @param {import('./messages.js').MessageFilter} filter
     * @param {unknown} thread @param {boolean} unicode
     */
    const answerLater = (entry, out, filter, thread, unicode)=>andThen(entry,
        (/** @type {any} */ taken)=>answerPeek(out, taken, filter.remove, thread, unicode));

    /**
     * The message a look that removes nothing finds, shown to the input hooks.
     *
     * @param {import('./messages.js').MessageFilter} filter @param {unknown} thread
     */
    const lookThrough = (filter, thread)=>{
        const placed = placeWaiting(filter, thread);
        return placed === null ? lookNext(filter, thread)
            : thenStep(placed, lookNext, filter, thread);
    };

    /** @param {import('./messages.js').MessageFilter} filter @param {unknown} thread */
    const lookNext = (filter, thread)=>{
        const seen = host.queue.peek(filter);
        return seen ? showLook(asClick(seen, false), thread) : seen;
    };

    /** A message looked at, shown to the input hooks. @param {any} seen @param {unknown} thread */
    const showLook = (seen, thread)=>{
        const answer = askInputHooks(seen, HC_NOREMOVE, thread);
        return promised(answer) ? afterHooks(answer, seen) : seen;
    };

    /** @param {any} answer @param {any} result */
    const afterHooks = (answer, result)=>answer.then(()=>result);

    /**
     * `step(filter, thread)` once `placed` settles.
     *
     * @param {Promise<any>} placed
     * @param {(filter: import('./messages.js').MessageFilter, thread: unknown) => any} step
     * @param {import('./messages.js').MessageFilter} filter @param {unknown} thread
     */
    const thenStep = (placed, step, filter, thread)=>placed.then(()=>step(filter, thread));

    /**
     * @param {number} out @param {any} taken @param {boolean} remove
     * @param {unknown} thread @param {boolean} unicode
     */
    const answerPeek = (out, taken, remove, thread, unicode)=>{
        if (!taken)
        {
            return 0;
        }
        // Taken all the same, with nowhere to put it (msg.c: "PeekMessage
        // (NULL) fails, but still removes the message").
        if (host.canWrite?.(out >>> 0, L.MSG.SIZE) === false)
        {
            host.setLastError?.(ERROR_NOACCESS);
            return 0;
        }
        writeMessage(guest, out, retrieved(taken, unicode), L);
        remove && restAfter(thread);
        const answer = showGotMessage(out, remove, thread);
        return promised(answer) ? afterHooks(answer, 1) : 1;
    };

    /** A message was taken: where it was the last, the look that follows, which most loops end
     * with, is the guest's to answer. What was drawn and not shown is that look's to show.
     * @param {unknown} thread */
    const restAfter = thread=>{
        if (userWords.usable && !presentPending
            && host.queue.waiting(threadIdOf(thread)) === 0)
        {
            restNow(thread);
        }
    };

    /** A thread's queue is empty, and the guest may say so till something stirs it or a timer is
     * due: false where one is. @param {unknown} thread */
    const restNow = thread=>{
        const until = host.queue.restsUntil?.(threadIdOf(thread)) ?? -Infinity;
        const isResting = until > (host.now?.() ?? 0);
        isResting && userWords.queueEmpty(thread, until);
        return isResting;
    };

    /** What kernel32 is asked of MsgWaitForMultipleObjects's handles, one list for all: it is
     * read before the wait begins. */
    const ofObjects = [0, 0, 0, 0];

    /** @param {number[]} args  MsgWaitForMultipleObjects's @param {number} milliseconds */
    const askObjects = (args, milliseconds)=>{
        if ((args[0] >>> 0) === 0)
        {
            return WAIT_TIMEOUT;
        }
        ofObjects[0] = args[0] >>> 0;
        ofObjects[1] = args[1];
        ofObjects[2] = args[2];
        ofObjects[3] = milliseconds;
        return host.waitForObjects ? host.waitForObjects(ofObjects) : WAIT_FAILED;
    };

    /**
     * What MsgWaitForMultipleObjects answers now, or null while it goes on.
     *
     * @param {number[]} args @param {number | null} waiter
     * @returns {any}
     */
    const messageOrObject = (args, waiter)=>{
        const total = args[0] >>> 0;
        const input = ((args[5] ? host.queue.waiting(waiter) : host.queue.news(waiter))
            & wholeAddress(args[4])) !== 0;
        if (args[2] !== 0 && total > 0)
        {
            const all = input ? askObjects(args, 0) : WAIT_TIMEOUT;
            return all === WAIT_TIMEOUT ? null : all;
        }
        const polled = askObjects(args, 0);
        return polled !== WAIT_TIMEOUT ? polled : input ? WAIT_OBJECT_0 + total : null;
    };

    /** The same asked every turn until it answers or its time is out.
     * @param {number[]} args @param {number | null} waiter @param {number} wait */
    const waitForMessage = async(args, waiter, wait)=>{
        const thread = host.callerThread?.();
        const deadline = wait === INFINITE ? Infinity : fromNow(wait);
        for (;;)
        {
            if ((host.now?.() ?? 0) >= deadline)
            {
                return WAIT_TIMEOUT;
            }
            await host.idle(thread, deadline);
            host.queue.slept?.(waiter);
            const answer = messageOrObject(args, waiter);
            if (answer !== null)
            {
                return answer;
            }
        }
    };

    /**
     * GetMessage, in either encoding.
     *
     * @param {number[]} args  lpMsg, hWnd, wMsgFilterMin, wMsgFilterMax.
     * @param {boolean} unicode
     */
    const getMessage = ([out, hwnd, filterMin, filterMax], unicode)=>{
        const filter = windowFilter(hwnd);
        // A window already destroyed counts as none: its record is kept for
        // a WM_DESTROY still queued, and waiting on a window that can never
        // receive another message is waiting for ever.
        if (filter !== ANY_WINDOW && filter !== 0 && !live(filter))
        {
            // The documented failure is -1, which is why a loop written
            // as `while (GetMessage(...))` spins forever on it.
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return -1;
        }
        const thread = host.callerThread?.();
        hasQueue(thread);
        const wanted = { hwnd: filter, first: filterMin >>> 0, last: filterMax >>> 0,
            remove: true, thread: threadIdOf(thread), program: true };
        const next = ()=>andThen(receiveSent(thread), ()=>takeThrough(wanted, thread));
        /** @param {any} entry */
        const answer = entry=>{
            writeMessage(guest, out, retrieved(entry, unicode), L);
            restAfter(thread);
            return andThen(showGotMessage(out, true, thread),
                ()=>(entry.message === WM_QUIT ? 0 : 1));
        };
        return andThen(next(), (/** @type {any} */ first)=>{
            if (first)
            {
                return answer(first);
            }
            // GetMessage waits; it does not report an empty queue. The
            // wait is the host's to hold, so the answer is a promise and
            // the bridge suspends the caller until something arrives.
            return (async()=>{
                let entry = null;
                while (!entry)
                {
                    await host.idle();
                    host.queue.slept?.(wanted.thread);
                    // Waited for only where it is a promise: one with nothing to take
                    // parks again at once, as the run loop tells it by (`parkedCallers`).
                    const taken = next();
                    entry = promised(taken) ? await taken : taken;
                }
                return answer(entry);
            })();
        });
    };

    // Named, because a message for a window with no procedure of its own is
    // handed to the default procedure in this table by `deliver` above.
    const table = paired(guest, {
        ...paint.table,
        ...caret.table,
        ...winEvents.table,
        // The focus, the capture and the geometry live with the windows, so
        // the system half answers from them through a view of the host that
        // carries them.
        ...createSystemFunctions({
            host: Object.assign(Object.create(host), {
                words: userWords, keepPlace,
                focusAnswered: (/** @type {number} */ hwnd)=>{
                    hwnd === directory.focus?.() && keepOwn(hwnd, userWords.focusKept);
                },
                activeAnswered: (/** @type {number} */ hwnd)=>{
                    hwnd === active && keepOwn(hwnd, userWords.activeKept);
                },
                focus: focusWindow, setFocus, active: activeWindow, activate,
                activeOfThread, activateInThread,
                capture: ()=>captured, setCapture, releaseCapture, colors: systemColors,
                menuTracked: menuTracking.holder,
                heldByCaller, lowLevelHook, winEvent, procAs, procBehind, entryReads, goOnIn,
                sendOn,
                send, sendAcross, callProcedure, geometry, windowFromPoint, askedFromPoint,
                isChild, repaint, comboInfo: controls.helpers.comboInfo,
                appear, beforeChange, afterChange, eraseShown, wholeOnScreen, moveBits, dragging,
                dragMove,
                /** @param {(handle: number) => any} decode */
                pictures: decode=>{
                    pictureOf = decode;
                },
                /** @param {(args: number[], thread?: unknown) => any} place */
                positions: place=>{
                    placeWindow = place;
                },
                activateOther,
                calcClient,
                shown, raise, restack, inPlace, tell, desktop: desktopWindow, showWindow,
                // What the run answers for every process's windows.
                runForeground: ()=>directory.foreground?.() ?? 0,
                /**
                 * SetForegroundWindow of another program's window: the run's
                 * foreground moves now, and that program activates it.
                 *
                 * @param {number} hwnd
                 */
                foregroundElsewhere: hwnd=>directory.foregroundElsewhere?.(hwnd >>> 0, processId)
                    ?? false,
                /** @param {number} x @param {number} y */
                foreignAt: (x, y)=>{
                    const hwnd = directory.fromPoint?.(x, y) ?? 0;
                    return hwnd !== 0 && directory.ownerOf(hwnd) !== processId ? hwnd : 0;
                },
                isDesktop: (/** @type {any} */ record)=>record !== null && record === desktop,
                sysColorBrush: (/** @type {number} */ index)=>(draw
                    ? draw.solidBrush(sysColor(index)) : 0),
                /**
                 * The window of a top-level window's owner chain that was
                 * active last, or the window itself: for one that is owned or
                 * is a child, and for a chain none of whose popups has been.
                 *
                 * @param {any} record
                 */
                lastActivePopup: record=>{
                    if (isChild(record) || live(record.owner ?? 0))
                    {
                        return record.hwnd;
                    }
                    return live(record.lastActivePopup ?? 0)?.hwnd ?? record.hwnd;
                },
            }),
            live, windows,
            elsewhere: (/** @type {number} */ hwnd)=>directory.describe(hwnd, processId),
            names: directory,
        }),
        ...createDesktopFunctions({ host,
            topLevel: ()=>[...windows.values()]
                .filter(record=>!record.destroyed && !isChild(record))
                .reverse()
                .map(record=>record.hwnd),
            windowOf: hwnd=>live(hwnd),
            toBottom: hwnd=>{
                const HWND_BOTTOM = 1;
                (/** @type {any} */ (table)).SetWindowPos.handler([hwnd, HWND_BOTTOM, 0, 0, 0, 0,
                    0x0001 | 0x0002 | 0x0010]);
            } }),
        ...createObjectFunctions({ host, live, send, capture: ()=>captured,
            pictureOf: handle=>pictureOf(handle),
            // The bar sits just above the client area, the frame's menu height
            // tall, and as wide as the window inside its edges.
            menuBar: record=>{
                const origin = geometry.clientOrigin(record);
                const window = geometry.windowRect(record);
                const inset = origin.x - window.left;
                return { x: origin.x, y: origin.y, width: window.right - window.left - 2 * inset,
                    height: geometry.frame(record).menu || MENU_HEIGHT };
            },
            clipboardService: service=>{
                clipboardAccess = service;
            },
            menus: made=>{
                menus = made;
            },
            menuChanged: (record, previous)=>{
                const now = record.menu;
                record.menu = previous;
                return barChanged(record, ()=>{
                    record.menu = now;
                });
            },
            barChanged: (record, change)=>barChanged(record, change),
            trackPopup: (handle, flags, x, y, hwnd)=>menuTracking.popup(handle, flags, x, y, hwnd,
                host.callerThread?.()),
            endMenu: menuTracking.end,
            openPopup: menuTracking.popupOf,
        }),
        ...createDialogFunctions({
            host: Object.assign(Object.create(host), {
                focus: focusWindow, setFocus, send, sendAcross, callProcedure, geometry,
                emptied, askText, children: childrenOf,
                defDlgProc: controls.helpers.dialogProc, markDefault: controls.helpers.markDefault,
                keyDown,
                show: (/** @type {number} */ hwnd, /** @type {unknown} */ thread)=>{
                    const record = live(hwnd);
                    return record ? showWindow(record, SW_SHOW, thread) : 0;
                },
                hide: (/** @type {number} */ hwnd, /** @type {unknown} */ thread)=>{
                    const record = live(hwnd);
                    return record ? showWindow(record, SW_HIDE, thread) : 0;
                },
                /** @param {number} hwnd @param {boolean} on @param {unknown} thread */
                enable: (hwnd, on, thread)=>{
                    const enable = ()=>(/** @type {any} */ (table)).EnableWindow.handler(
                        [hwnd, on ? 1 : 0]);
                    return thread !== undefined && host.answering
                        ? host.answering(thread, enable) : enable();
                },
                translate,
                releaseCapture,
                msgFilter: (/** @type {number} */ msg, /** @type {number} */ code,
                    /** @type {unknown} */ thread)=>msgFilter(msg, code, thread),
                // GetMessage, as the dialog manager's loop is: what other
                // threads sent is handled first, or a thread waiting on its
                // modal dialog never answers another thread's SendMessage --
                // a worker telling its progress bar, a box's button telling
                // the box -- and both threads wait for ever.
                take: (/** @type {unknown} */ thread)=>andThen(receiveSent(thread),
                    ()=>takeThrough({ hwnd: ANY_WINDOW, first: 0, last: 0, remove: true },
                        thread)),
            }),
            live, windows, makeWindow, destroyWindow, deliver, announce,
            loadMenu: (instance, key)=>menus.load(instance, key), classMenu,
            // A class the program registered, by the name a template spells it.
            classNamed: name=>(classes.find(name, 0, 'create') ? classNamed(name) : null),
            classKnown: name=>classNamed(/^#\d+$/.test(name)
                ? atoms.get(Number(name.slice(1))) ?? name : name) !== null,
            modalLoop: run=>{
                runModal = run;
            },
        }),
        ...rawInput.table,

        /**
         * The thread's WH_MSGFILTER hooks shown a message a modal loop of the
         * program's own is about to process; TRUE when one of them took it.
         */
        CallMsgFilter: {
            text: true,
            sig: 'BOOL CallMsgFilter(LPMSG lpMsg, int nCode)',
            handler: ([msg, code])=>msgFilter(wholeAddress(msg), code | 0, host.callerThread?.()),
        },

        /**
         * The same structure with wide strings in it, and a class whose
         * procedure reads wide text: every window of it is a Unicode one.
         */
        RegisterClass: {
            text: true,
            sig: 'ATOM RegisterClass(const WNDCLASSA/W *lpWndClass)',
            handler: ([wndClass], text)=>
                register(readWindowClass(guest, wndClass, L.WNDCLASSA), text),
        },

        RegisterClassEx: {
            text: true,
            sig: 'ATOM RegisterClassEx(const WNDCLASSEXA/W *lpWndClass)',
            // cbSize is the only thing that says which structure the guest
            // actually compiled; a mismatch means every offset below is wrong.
            handler: ([wndClassEx], text)=>(guest.u32(wndClassEx + L.WNDCLASSEXA.cbSize)
                !== L.WNDCLASSEXA.SIZE ? 0
                : register(readWindowClass(guest, wndClassEx, L.WNDCLASSEXA), text)),
        },

        UnregisterClass: {
            text: true,
            sig: 'BOOL UnregisterClass(LPCTSTR lpClassName, HINSTANCE hInstance)',
            handler: ([className, instance], text)=>unregister(className, text,
                wholeAddress(instance)),
        },

        /** The class's atom, which is what Windows answers for the BOOL. */
        GetClassInfo: {
            text: true,
            sig: 'BOOL GetClassInfo(HINSTANCE, LPCTSTR lpClassName, LPWNDCLASSA/W lpWndClass)',
            handler: ([instance, className, out], text)=>classInfo(instance, className, out, text,
                false),
        },

        /**
         * The extended form: the same fields four bytes further along, behind
         * cbSize, with the small icon after them. cbSize is the caller's and
         * is left as it was.
         */
        GetClassInfoEx: {
            text: true,
            sig: 'BOOL GetClassInfoEx(HINSTANCE, LPCTSTR lpClassName, LPWNDCLASSEXA/W)',
            handler: ([instance, className, out], text)=>classInfo(instance, className, out, text,
                true),
        },

        /**
         * Both names are optional and a null one matches anything, so all four
         * combinations are askable and the one with no names at all means "the
         * first window there is".
         *
         * The answer that matters most is the empty one. This is how a program
         * discovers a copy of itself already running and how an installer
         * refuses to run while what it installs is open, and both read "not
         * found" as permission to continue -- so a window that is not the one
         * asked for is a worse answer than no window at all. A class nobody
         * registered names nothing, which is the same reasoning.
         */
        FindWindowEx: {
            text: true,
            sig: 'HWND FindWindowEx(HWND hWndParent, HWND hWndChildAfter, LPCTSTR lpszClass, '
                + 'LPCTSTR lpszWindow)',
            handler: ([parent, after, className, windowName], text)=>
                findWindow(parent >>> 0, after >>> 0, wholeAddress(className),
                    wholeAddress(windowName), text),
        },

        /**
         * The same search over top-level windows, which is the spelling a
         * program of this era actually calls.
         */
        FindWindow: {
            text: true,
            sig: 'HWND FindWindow(LPCTSTR lpClassName, LPCTSTR lpWindowName)',
            handler: ([className, windowName], text)=>
                findWindow(0, 0, wholeAddress(className), wholeAddress(windowName), text),
        },

        /**
         * lpParam reaches the window procedure as the CREATESTRUCT's
         * lpCreateParams, with WM_NCCREATE and again with WM_CREATE.
         */
        CreateWindowEx: {
            text: true,
            sig: 'HWND CreateWindowEx(DWORD dwExStyle, LPCTSTR lpClassName, LPCTSTR lpWindowName, '
                + 'DWORD dwStyle, int X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU '
                + 'hMenu, HINSTANCE hInstance, LPVOID lpParam)',
            handler: (args, text)=>createWindow(args, text.wide),
        },

        /**
         * The same call without the extended style.
         *
         * The SDK makes this a macro over CreateWindowExA rather than an export,
         * so an import table will not name it; it costs one line to answer if
         * something does.
         */
        CreateWindow: {
            text: true,
            sig: 'HWND CreateWindow(LPCTSTR lpClassName, LPCTSTR lpWindowName, DWORD dwStyle, int '
                + 'X, int Y, int nWidth, int nHeight, HWND hWndParent, HMENU hMenu, HINSTANCE '
                + 'hInstance, LPVOID lpParam)',
            handler: (args, text)=>createWindow([0, ...args], text.wide),
        },

        /**
         * An MDI child of the client named, made as CreateWindowEx makes one
         * with WS_EX_MDICHILD.
         */
        CreateMDIWindow: {
            text: true,
            sig: 'HWND CreateMDIWindow(LPCTSTR lpClassName, LPCTSTR lpWindowName, DWORD dwStyle, '
                + 'int X, int Y, int nWidth, int nHeight, HWND hWndParent, HINSTANCE hInstance, '
                + 'LPARAM lParam)',
            handler: ([className, title, style, x, y, width, height, parent, instance, lParam],
                text)=>
                createWindow([WS_EX_MDICHILD, className, title, style, x, y, width, height,
                    parent, 0, instance, lParam], text.wide),
        },

        IsWindowUnicode: {
            sig: 'BOOL IsWindowUnicode(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(live(hwnd)?.unicode ? 1 : 0),
        },

        DestroyWindow: {
            sig: 'BOOL DestroyWindow(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>destroyAsked(hwnd),
        },

        ShowWindow: {
            sig: 'BOOL ShowWindow(HWND hWnd, int nCmdShow)',
            /** @param {number[]} args */
            handler: ([hwnd, cmdShow])=>{
                const record = live(hwnd);
                return record ? showWindow(record, cmdShow | 0) : 0;
            },
        },

        /**
         * Only asynchronous for a window another thread owns; every window
         * here is pumped by the one message loop that would run it, so it is
         * ShowWindow, answer included, as Windows gives for the caller's own.
         */
        ShowWindowAsync: {
            sig: 'BOOL ShowWindowAsync(HWND hWnd, int nCmdShow)',
            /** @param {number[]} args */
            handler: ([hwnd, cmdShow])=>{
                const record = live(hwnd);
                return record ? showWindow(record, cmdShow | 0) : 0;
            },
        },

        /**
         * Minimises, despite its name; a program that means to be rid of a
         * window destroys it.
         */
        CloseWindow: {
            sig: 'BOOL CloseWindow(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                showWindow(record, SW_MINIMIZE);
                return 1;
            },
        },

        /**
         * A minimised window restored and activated, as SW_SHOWNORMAL does;
         * FALSE for one that is not minimised.
         */
        OpenIcon: {
            sig: 'BOOL OpenIcon(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>{
                const SW_SHOWNORMAL = 1;
                const record = live(hwnd);
                if (!record || (record.style & WS_MINIMIZE) === 0)
                {
                    return 0;
                }
                return andThen(showWindow(record, SW_SHOWNORMAL), ()=>1);
            },
        },

        /**
         * The caption drawn the other way about -- active as inactive, or
         * back -- to catch the eye; FALSE puts it back as the activation
         * has it. Answers whether it was drawn active before the call. The
         * taskbar button a flash also lights is the host's, and not here.
         */
        FlashWindow: {
            sig: 'BOOL FlashWindow(HWND hWnd, BOOL bInvert)',
            /** @param {number[]} args */
            handler: ([hwnd, invert])=>{
                const record = live(hwnd);
                if (!record || record === desktop)
                {
                    host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
                    return 0;
                }
                const activeNow = topLevelOf(record).hwnd === activeWindow();
                const before = record.flash?.active === activeNow ? record.flash.shown : activeNow;
                record.flash = (invert >>> 0) !== 0 ? { active: activeNow, shown: !before } : null;
                const drawn = record.flash ? record.flash.shown : activeNow;
                if (drawn !== before && shown(record))
                {
                    paintFrame(record);
                    painted();
                }
                return before ? 1 : 0;
            },
        },

        /**
         * FLASHWINFO is cbSize, hwnd, dwFlags, uCount, dwTimeout. The
         * caption flashes as FlashWindow draws it, once: there is no timer
         * here to repeat it, and the tray part is the host's. FLASHW_STOP
         * puts the caption back. Answers as FlashWindow does.
         */
        FlashWindowEx: {
            sig: 'BOOL FlashWindowEx(PFLASHWINFO pfwi)',
            /** @param {number[]} args */
            handler: ([info])=>{
                const at = wholeAddress(info);
                if (at === 0 || FLASH.get(at, 'cbSize') !== FLASH.SIZE)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const caption = (FLASH.get(at, 'dwFlags') & FLASHW_CAPTION) !== 0;
                return table.FlashWindow.handler([FLASH.get(at, 'hwnd'), caption ? 1 : 0]);
            },
        },

        IsWindow: {
            sig: 'BOOL IsWindow(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(live(hwnd) || directory.describe(hwnd, processId) ? 1 : 0),
        },

        GetClientRect: userWords.inGuest('GetClientRect', {
            sig: 'BOOL GetClientRect(HWND hWnd, LPRECT lpRect)',
            /** @param {number[]} args */
            handler: ([hwnd, out])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                const size = geometry.clientSize(record);
                writeSides(guest, out, 0, 0, size.width, size.height);
                keepPlace(record);
                return 1;
            },
        }),

        GetWindowRect: userWords.inGuest('GetWindowRect', {
            sig: 'BOOL GetWindowRect(HWND hWnd, LPRECT lpRect)',
            /** @param {number[]} args */
            handler: ([hwnd, out])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                writeRect(guest, out, geometry.windowRect(record));
                keepPlace(record);
                return 1;
            },
        }),

        /**
         * A window's own vertical or horizontal bar (OBJID_VSCROLL,
         * OBJID_HSCROLL), or the bar a scroll bar control is (OBJID_CLIENT):
         * where it is on the screen, its arrows' length, where its thumb runs
         * along it, and the states of the bar, its arrows, its two page areas
         * and its thumb. A window without the style shows no bar, a range the
         * page covers no thumb.
         */
        GetScrollBarInfo: {
            sig: 'BOOL GetScrollBarInfo(HWND hwnd, LONG idObject, PSCROLLBARINFO psbi)',
            /** @param {number[]} args */
            handler: ([hwnd, object, out])=>{
                const record = live(hwnd);
                if (!record)
                {
                    host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
                    return 0;
                }
                const id = object | 0;
                const control = id === OBJID_CLIENT;
                if (wholeAddress(out) === 0 || guest.u32(out) !== SCROLLBARINFO_SIZE
                    || (!control && id !== OBJID_VSCROLL && id !== OBJID_HSCROLL)
                    || (control && String(record.className).toLowerCase() !== 'scrollbar'))
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const window = geometry.windowRect(record);
                const vertical = control ? (record.style & SBS_VERT_STYLE) !== 0
                    : id === OBJID_VSCROLL;
                const local = control
                    ? { left: 0, top: 0, right: record.width, bottom: record.height }
                    : scrollBarRect(record, vertical);
                const barShown = control
                    || (record.style & (vertical ? WS_VSCROLL_STYLE : WS_HSCROLL_STYLE)) !== 0;
                const held = scrollOf(record, control ? SB_CONTROL : vertical ? SB_VERT : SB_HORZ);
                const { arrow, thumb } = thumbOf(local, vertical, held);
                const arrows = held.arrows ?? 0;
                const off = (record.style & WS_DISABLED) !== 0 || arrows === ESB_DISABLE_BOTH;
                const states = [
                    (barShown ? 0 : STATE_SYSTEM_INVISIBLE) | (off ? STATE_SYSTEM_UNAVAILABLE : 0),
                    (arrows & ESB_DISABLE_LTUP) !== 0 ? STATE_SYSTEM_UNAVAILABLE : 0,
                    0,
                    thumb ? 0 : STATE_SYSTEM_INVISIBLE,
                    0,
                    (arrows & ESB_DISABLE_RTDN) !== 0 ? STATE_SYSTEM_UNAVAILABLE : 0,
                ];
                guest.set32s(out + 4, [window.left + local.left, window.top + local.top,
                    window.left + local.right, window.top + local.bottom, arrow,
                    thumb?.start ?? 0, thumb ? thumb.start + thumb.length : 0, 0, ...states]);
                return 1;
            },
        },

        /**
         * Sent, as Windows sends it: a control keeps its text through its own
         * procedure, and a program that subclassed one sees the message -- on
         * the thread that made the window, which is where a skin keeps what it
         * paints with. It answers TRUE whatever the procedure answered (a
         * dialog's procedure that handles it answers 0 through DWLP_MSGRESULT;
         * dialog.c test_aw_conversion_dlgproc); only a text that cannot be
         * converted, for want of a heap to put it in, fails.
         */
        SetWindowText: {
            text: true,
            sig: 'BOOL SetWindowText(HWND hWnd, LPCTSTR lpString)',
            handler: ([hwnd, string], text)=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                // A procedure on this side takes either, a dialog's hands it on.
                const own = procedures.get(record.wndProc);
                const readsWide = !own ? procReads(record)
                    : own === controlProcedures['#32770'] ? record.unicode === true : text.wide;
                if (readsWide !== text.wide && !host.allocate && wholeAddress(string) !== 0)
                {
                    return 0;
                }
                return andThen(sendAcross(record.hwnd, WM_SETTEXT, 0, wholeAddress(string),
                    host.callerThread?.(), text.wide), ()=>1);
            },
        },

        /**
         * WM_GETTEXT, as Windows sends it to a window of the calling process:
         * a procedure that keeps its own text answers with it, and what the
         * procedure answers is the length, terminated or not. The buffer is
         * emptied first, for a procedure that writes nothing; one that cannot
         * be written is no text, not a fault. A window of another thread is
         * read from its caption instead, and said: the message would wait for
         * that thread to look at its queue, and a thread that is waiting on
         * this one never does.
         */
        GetWindowText: {
            text: true,
            sig: 'int GetWindowText(HWND hWnd, LPTSTR lpString, int nMaxCount)',
            handler: ([hwnd, out, maxCount], text)=>{
                const record = live(hwnd);
                const room = maxCount | 0;
                const elsewhere = record ? null : directory.describe(hwnd, processId);
                // No buffer is no text, whatever count comes with it.
                if (!(record || elsewhere) || room <= 0 || !emptied(out, text.unit))
                {
                    return 0;
                }
                // Another process's window is read from its caption, as
                // Windows reads one without sending it anything.
                if (elsewhere || ownedElsewhere(record))
                {
                    return text.write(wholeAddress(out), (elsewhere ?? record).title, room);
                }
                return askText(record.hwnd, WM_GETTEXT, room, wholeAddress(out), text);
            },
        },

        /**
         * WM_GETTEXTLENGTH, by the rules of GetWindowText. Without the
         * terminator, unlike the buffer size that takes -- a caller allocates
         * this plus one.
         */
        GetWindowTextLength: {
            text: true,
            sig: 'int GetWindowTextLength(HWND hWnd)',
            handler: ([hwnd], text)=>{
                const record = live(hwnd);
                const read = !record ? directory.describe(hwnd, processId)
                    : ownedElsewhere(record) ? record : null;
                return read ? text.length(read.title)
                    : record ? askText(record.hwnd, WM_GETTEXTLENGTH, 0, 0, text) : 0;
            },
        },

        /**
         * The text the window manager keeps for the window, read without a
         * message.
         */
        InternalGetWindowText: {
            sig: 'int InternalGetWindowText(HWND hWnd, LPWSTR pString, int cchMaxCount)',
            /** @param {number[]} args */
            handler: ([hwnd, out, maxCount])=>{
                const record = live(hwnd);
                const room = maxCount | 0;
                if (!record || room <= 0 || wholeAddress(out) === 0)
                {
                    return 0;
                }
                return guest.W.write(wholeAddress(out), record.title, room);
            },
        },

        GetWindowLong: {
            text: true,
            sig: 'LONG GetWindowLong(HWND hWnd, int nIndex)',
            handler: ([hwnd, index], text)=>{
                const record = windowNamed(hwnd);
                return record && hasLong(record, index, 4)
                    ? windowLong(record, index, text.wide) : 0;
            },
        },

        SetWindowLong: {
            text: true,
            sig: 'LONG SetWindowLong(HWND hWnd, int nIndex, LONG dwNewLong)',
            handler: ([hwnd, index, value], text)=>{
                const record = windowNamed(hwnd);
                if (!record || !hasLong(record, index, 4))
                {
                    return 0;
                }
                const previous = windowLong(record, index, text.wide);
                return andThen(changeWindowLong(record, index, value, text.wide),
                    done=>(done === false ? 0 : previous));
            },
        },

        // The pointer-sized longs a 64-bit user32 has besides the LONG ones:
        // GetWindowLongPtr and SetWindowLongPtr are its own exports there,
        // and only macros over GetWindowLong and SetWindowLong at 32 bits.
        ...L.pointerSize === 8 ? paired(guest, {
            GetWindowLongPtr: {
                text: true,
                sig: 'LONG_PTR GetWindowLongPtr(HWND hWnd, int nIndex)',
                handler: ([hwnd, index], text)=>{
                    const record = windowNamed(hwnd);
                    return record && hasLong(record, index, 8)
                        ? windowLongPtr(record, index, text.wide) : 0n;
                },
            },
            SetWindowLongPtr: {
                text: true,
                sig: 'LONG_PTR SetWindowLongPtr(HWND hWnd, int nIndex, LONG_PTR dwNewLong)',
                handler: ([hwnd, index, value], text)=>
                    changeWindowLongPtr(hwnd, index, value, text.wide),
            },
        }) : {},

        /**
         * The attributes are recorded on the window and handed back whole:
         * nothing renders a layered window any differently here, so the value
         * only has to round-trip. LWA_COLORKEY and LWA_ALPHA name which of the
         * two the caller set, and the getter answers what the setter stored.
         */
        /**
         * BOOL RegisterTouchWindow(HWND hwnd, ULONG ulFlags), and the touch input
         * a registered window would be sent: there is no touch digitizer here
         * (GetSystemMetrics(SM_DIGITIZER) is zero), so a window registers and no
         * WM_TOUCH ever comes. GetTouchInputInfo is handed no handle Windows gave
         * and fails as it does for one: ERROR_INVALID_HANDLE.
         */
        RegisterTouchWindow: {
            sig: 'BOOL RegisterTouchWindow(HWND hwnd, ULONG ulFlags)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(live(hwnd) ? 1 : 0),
        },
        UnregisterTouchWindow: {
            sig: 'BOOL UnregisterTouchWindow(HWND hwnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>(live(hwnd) ? 1 : 0),
        },
        /** Never registered for touch that comes. */
        IsTouchWindow: {
            sig: 'BOOL IsTouchWindow(HWND hwnd, PULONG pulFlags)',
            handler: ()=>0,
        },
        GetTouchInputInfo: {
            sig: 'BOOL GetTouchInputInfo(HTOUCHINPUT hTouchInput, UINT cInputs, '
                + 'PTOUCHINPUT pInputs, int cbSize)',
            handler: ()=>{
                host.setLastError?.(ERROR_INVALID_HANDLE);
                return 0;
            },
        },
        CloseTouchInputHandle: {
            sig: 'BOOL CloseTouchInputHandle(HTOUCHINPUT hTouchInput)',
            handler: ()=>{
                host.setLastError?.(ERROR_INVALID_HANDLE);
                return 0;
            },
        },

        /**
         * BOOL SetWindowDisplayAffinity(HWND hWnd, DWORD dwAffinity) and its getter:
         * whether a capture of the screen may show the window. Nothing here
         * captures the screen; the affinity is kept on the window and answered.
         * WDA_NONE (0), WDA_MONITOR (1) and WDA_EXCLUDEFROMCAPTURE (0x11) are the values.
         */
        SetWindowDisplayAffinity: {
            sig: 'BOOL SetWindowDisplayAffinity(HWND hWnd, DWORD dwAffinity)',
            /** @param {number[]} args */
            handler: ([hwnd, affinity])=>{
                const record = live(hwnd);
                if (!record || ![0, 1, 0x11].includes(affinity >>> 0))
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                record.displayAffinity = affinity >>> 0;
                return 1;
            },
        },
        GetWindowDisplayAffinity: {
            sig: 'BOOL GetWindowDisplayAffinity(HWND hWnd, DWORD *pdwAffinity)',
            /** @param {number[]} args */
            handler: ([hwnd, out])=>{
                const record = live(hwnd);
                if (!record || (out >>> 0) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                guest.setBytes(wholeAddress(out),
                    new Uint8Array(Uint32Array.of(record.displayAffinity ?? 0).buffer));
                return 1;
            },
        },

        SetLayeredWindowAttributes: {
            sig: 'BOOL SetLayeredWindowAttributes(HWND hwnd, COLORREF crKey, BYTE bAlpha, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([hwnd, key, alpha, flags])=>{
                const record = live(hwnd);
                if (!record || (record.exStyle & WS_EX_LAYERED) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                record.layered = { key: key >>> 0, alpha: alpha & 0xff, flags: flags >>> 0 };
                const was = record.layeredBy;
                record.layeredBy = 'attributes';
                // From a picture of its own (or none) to the system drawing
                // it: the window and its children are painted again.
                return was === 'attributes' ? 1 : andThen(
                    (/** @type {any} */ (table)).RedrawWindow.handler([hwnd, 0, 0,
                        RDW_INVALIDATE | RDW_ERASE | RDW_FRAME | RDW_ALLCHILDREN]), ()=>1);
            },
        },

        GetLayeredWindowAttributes: {
            sig: 'BOOL GetLayeredWindowAttributes(HWND hwnd, COLORREF *pcrKey, BYTE *pbAlpha, '
                + 'DWORD *pdwFlags)',
            /** @param {number[]} args */
            handler: ([hwnd, key, alpha, flags])=>{
                const record = live(hwnd);
                // Only a layered window drawn by its attributes has any: one
                // not layered, not yet set, or given its picture by
                // UpdateLayeredWindow is refused.
                if (!record || (record.exStyle & WS_EX_LAYERED) === 0
                    || record.layeredBy !== 'attributes')
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const layered = record.layered;
                if ((key >>> 0) !== 0)
                {
                    const bytes = new Uint8Array(4);
                    new DataView(bytes.buffer).setUint32(0, layered?.key ?? 0, true);
                    guest.setBytes(wholeAddress(key), bytes);
                }
                if ((alpha >>> 0) !== 0)
                {
                    guest.setBytes(wholeAddress(alpha),
                        new Uint8Array([(layered?.alpha ?? 0) & 0xff]));
                }
                if ((flags >>> 0) !== 0)
                {
                    const bytes = new Uint8Array(4);
                    new DataView(bytes.buffer).setUint32(0, layered?.flags ?? 0, true);
                    guest.setBytes(wholeAddress(flags), bytes);
                }
                return 1;
            },
        },

        /**
         * A layered window placed at the point and the size given (each left
         * as it is when null), and its picture taken from the source context
         * at pptSrc (its corner when null). A window that is not layered is
         * refused with ERROR_INVALID_PARAMETER. The window's own surface has
         * no transparency to show: ULW_ALPHA's per-pixel and constant alpha
         * and ULW_COLORKEY's key are drawn opaque, said once.
         */
        UpdateLayeredWindow: {
            sig: 'BOOL UpdateLayeredWindow(HWND hWnd, HDC hdcDst, POINT *pptDst, SIZE *psize, '
                + 'HDC hdcSrc, POINT *pptSrc, COLORREF crKey, BLENDFUNCTION *pblend, '
                + 'DWORD dwFlags)',
            /** @param {number[]} args */
            handler: ([hwnd, , at, size, source, from, , , flags])=>{
                const [ULW_COLORKEY, ULW_ALPHA] = [0x1, 0x2];
                const [SWP_NOSIZE, SWP_NOMOVE] = [0x1, 0x2];
                const [SWP_NOZORDER, SWP_NOACTIVATE] = [0x4, 0x10];
                const ULW_OPAQUE = 0x4;
                const record = live(hwnd);
                // Not layered, drawn by its attributes already, or a flag
                // past the three (ULW_EX_NORESIZE is UpdateLayeredWindowIndirect's).
                if (!record || (record.exStyle & WS_EX_LAYERED) === 0
                    || record.layeredBy === 'attributes'
                    || (flags & ~(ULW_COLORKEY | ULW_ALPHA | ULW_OPAQUE)) !== 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                record.layeredBy = 'update';
                if ((flags & (ULW_ALPHA | ULW_COLORKEY)) !== 0 && !layeredBlendSaid)
                {
                    layeredBlendSaid = true;
                    host.divergence?.('UpdateLayeredWindow', 'a layered window\'s alpha and colour'
                        + ' key are drawn opaque: its surface shows nothing behind it');
                }
                const [x, y] = wholeAddress(at) === 0 ? [0, 0]
                    : [guest.u32(at) | 0, guest.u32(at + 4) | 0];
                const [width, height] = wholeAddress(size) === 0 ? [0, 0]
                    : [guest.u32(size) | 0, guest.u32(size + 4) | 0];
                const keep = (wholeAddress(at) === 0 ? SWP_NOMOVE : 0)
                    | (wholeAddress(size) === 0 ? SWP_NOSIZE : 0);
                const placed = keep === (SWP_NOMOVE | SWP_NOSIZE) ? 1 : /** @type {any} */ (table)
                    .SetWindowPos.handler([hwnd, 0, x, y, width, height,
                        keep | SWP_NOZORDER | SWP_NOACTIVATE]);
                return andThen(placed, ()=>{
                    if ((source >>> 0) === 0)
                    {
                        return 1;
                    }
                    const [sx, sy] = wholeAddress(from) === 0 ? [0, 0]
                        : [guest.u32(from) | 0, guest.u32(from + 4) | 0];
                    const box = geometry.windowRect(record);
                    const t = /** @type {any} */ (table);
                    const hdc = t.GetWindowDC.handler([hwnd]);
                    const drawn = hdc !== 0 && host.draw?.copy?.(hdc, 0, 0, box.right - box.left,
                        box.bottom - box.top, source, sx, sy) === true;
                    if (hdc !== 0)
                    {
                        t.ReleaseDC.handler([hwnd, hdc]);
                    }
                    return drawn ? 1 : 0;
                });
            },
        },

        /**
         * The 16-bit view of the same extra bytes. A control written for
         * Windows 3.x keeps its state this way, and there is no word-sized
         * built-in field: the documented ones are all longs.
         */
        GetWindowWord: {
            sig: 'WORD GetWindowWord(HWND hWnd, int nIndex)',
            /** @param {number[]} args */
            handler: ([hwnd, index])=>{
                const record = windowNamed(hwnd);
                const at = index | 0;
                return !record || !hasLong(record, at, 2) ? 0
                    : at < 0 ? record.userData & 0xffff : record.extra.getUint16(at, true);
            },
        },

        SetWindowWord: {
            sig: 'WORD SetWindowWord(HWND hWnd, int nIndex, WORD wNewWord)',
            /** @param {number[]} args */
            handler: ([hwnd, index, value])=>{
                const record = windowNamed(hwnd);
                const at = index | 0;
                if (!record || !hasLong(record, at, 2))
                {
                    return 0;
                }
                if (at < 0)
                {
                    const held = record.userData >>> 0;
                    storeWindowLong(record, at, (held & 0xffff0000) | (value & 0xffff));
                    return held & 0xffff;
                }
                const previous = record.extra.getUint16(at, true);
                record.extra.setUint16(at, value & 0xffff, true);
                return previous;
            },
        },

        /**
         * Every type is accepted, because a program installs its hooks at
         * start-up and treats a refusal as fatal; a CBT, a keyboard, a mouse,
         * a GetMessage hook and the two low-level ones (for the input a
         * program puts in itself) are called, and the others say so once
         * rather than failing silently.
         *
         * What Windows refuses whatever the type is refused here too: a type
         * that is none (ERROR_INVALID_HOOK_FILTER), no procedure
         * (ERROR_INVALID_FILTER_PROC), a hook for every thread whose procedure
         * is in no module (ERROR_HOOK_NEEDS_HMOD; a low-level hook is called
         * in the installer's own process, and needs none), and a thread named
         * for a type that hears every thread or none (ERROR_GLOBAL_ONLY_HOOK).
         */
        SetWindowsHookEx: {
            text: true,
            sig: 'HHOOK SetWindowsHookEx(int idHook, HOOKPROC lpfn, HINSTANCE hmod, '
                + 'DWORD dwThreadId)',
            handler: ([type, proc, module, thread])=>{
                const kind = type | 0;
                if (kind < WH_MIN || kind > WH_MAX)
                {
                    host.setLastError?.(ERROR_INVALID_HOOK_FILTER);
                    return 0;
                }
                if (wholeAddress(proc) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_FILTER_PROC);
                    return 0;
                }
                if ((thread >>> 0) === 0 && wholeAddress(module) === 0 && kind !== WH_KEYBOARD_LL
                    && kind !== WH_MOUSE_LL)
                {
                    host.setLastError?.(ERROR_HOOK_NEEDS_HMOD);
                    return 0;
                }
                if ((thread >>> 0) !== 0 && GLOBAL_ONLY_HOOKS.includes(kind))
                {
                    host.setLastError?.(ERROR_GLOBAL_ONLY_HOOK);
                    return 0;
                }
                const hook = { handle: 0, type: type | 0, proc: wholeAddress(proc),
                    thread: thread >>> 0,
                    owner: threadIdOf(host.callerThread?.()) };
                hook.handle = host.handles.open('hook', hook);
                hooks.push(hook);
                if (hook.type !== WH_CBT && hook.type !== WH_KEYBOARD && hook.type !== WH_MOUSE
                    && hook.type !== WH_GETMESSAGE && hook.type !== WH_KEYBOARD_LL
                    && hook.type !== WH_MOUSE_LL)
                {
                    host.divergence?.('SetWindowsHookEx',
                        `hook type ${hook.type} is installed but never called`);
                }
                return hook.handle;
            },
        },

        /**
         * The form from before SetWindowsHookEx: a hook for the calling
         * thread alone.
         */
        SetWindowsHook: {
            text: true,
            sig: 'HHOOK SetWindowsHook(int nFilterType, HOOKPROC pfnFilterProc)',
            handler: ([type, proc])=>table.SetWindowsHookExA.handler(
                [type, proc, 0, threadIdOf(host.callerThread?.()) ?? 0]),
        },

        /**
         * Removes the calling thread's newest hook of that type and procedure;
         * FALSE when it has none.
         */
        UnhookWindowsHook: {
            sig: 'BOOL UnhookWindowsHook(int nCode, HOOKPROC pfnFilterProc)',
            /** @param {number[]} args */
            handler: ([type, proc])=>{
                const id = threadIdOf(host.callerThread?.());
                const hook = [...hooks].reverse().find(each=>each.type === (type | 0)
                    && each.proc === wholeAddress(proc) && (id === null || each.thread === id));
                return hook ? table.UnhookWindowsHookEx.handler([hook.handle]) : 0;
            },
        },

        /** ERROR_INVALID_HOOK_HANDLE for one not installed. */
        UnhookWindowsHookEx: {
            sig: 'BOOL UnhookWindowsHookEx(HHOOK hhk)',
            /** @param {number[]} args */
            handler: ([handle])=>{
                const at = hooks.findIndex(hook=>hook.handle === (handle >>> 0));
                if (at < 0)
                {
                    host.setLastError?.(ERROR_INVALID_HOOK_HANDLE);
                    return 0;
                }
                hooks.splice(at, 1);
                host.handles.close(handle >>> 0);
                return 1;
            },
        },

        /**
         * The hook older than the one calling, of the same type; the last in
         * the chain gets zero, which is "nothing objected".
         */
        CallNextHookEx: {
            sig: 'LRESULT CallNextHookEx(HHOOK hhk, int nCode, WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [handle, code] = args;
                const hook = hooks.find(each=>each.handle === (handle >>> 0));
                if (!hook)
                {
                    return 0;
                }
                // The next hook is handed what this one passed on, whole: at
                // 64 bits an LPARAM that names a structure past 2 GiB is not
                // its dword widened by sign (decision A63 is the dword's case).
                const passed = /** @type {number[]} */ (
                    [code, forwarded(args, 2), forwarded(args, 3, true)]);
                return callHook(hook.type, hook.handle, passed, host.callerThread?.());
            },
        },

        /**
         * Joins two threads' input state, or parts them: joined, each reads
         * the other's active window and focus (`heldByCaller`). A thread
         * attached to itself, one that does not exist, or one that has no
         * message queue yet -- no window made, no look at a queue -- is
         * ERROR_INVALID_PARAMETER. The calling thread has one by calling,
         * as any call into user32 gives a thread its queue (input.c
         * test_AttachThreadInput_thread attaches before it makes a window).
         */
        AttachThreadInput: {
            sig: 'BOOL AttachThreadInput(DWORD idAttach, DWORD idAttachTo, BOOL fAttach)',
            /** @param {number[]} args */
            handler: ([from, to, attach])=>{
                hasQueue(host.callerThread?.());
                const one = from >>> 0;
                const other = to >>> 0;
                const exists = (/** @type {number} */ id)=>(host.threadExists
                    ? host.threadExists(id) : id !== 0);
                if (one === other || !exists(one) || !exists(other)
                    || !queueing.has(one) || !queueing.has(other))
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                for (const [a, b] of [[one, other], [other, one]])
                {
                    const joined = attachedInput.get(a) ?? new Set();
                    if (attach !== 0)
                    {
                        joined.add(b);
                    }
                    else
                    {
                        joined.delete(b);
                    }
                    attachedInput.set(a, joined);
                }
                return 1;
            },
        },

        /**
         * A posted character is kept with the encoding it was posted in, and
         * the retrieving call converts it to its own.
         */
        PostMessage: {
            text: true,
            sig: 'BOOL PostMessage(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>postTo(args, text.wide),
        },

        /**
         * A message to every top-level window, this process's and the
         * others'. Only applications are here to receive it: drivers and
         * network drivers asked for alone receive nothing, and the
         * recipients written back say who did.
         */
        BroadcastSystemMessage: {
            text: true,
            bare: 'A',
            sig: 'long BroadcastSystemMessage(DWORD flags, LPDWORD lpdwRecipients, UINT '
                + 'uiMessage, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>broadcastSystem(args, text.wide),
        },
        /**
         * BroadcastSystemMessage with a BSMINFO (cbSize, hdesk, hwnd, luid) to
         * learn who refused a query: under BSF_RETURNHDESK the refusing
         * window and its desktop are written there.
         */
        BroadcastSystemMessageEx: {
            text: true,
            sig: 'long BroadcastSystemMessageEx(DWORD flags, LPDWORD lpdwRecipients, UINT '
                + 'uiMessage, WPARAM wParam, LPARAM lParam, PBSMINFO pbsmInfo)',
            handler: (args, text)=>broadcastEx(args, text.wide),
        },

        /**
         * SendMessage to a window of the caller's own thread, whose procedure
         * has answered by the time this returns; to another thread's, a sent
         * message that thread takes on its next look at its queue, without
         * the caller waiting for the answer.
         */
        SendNotifyMessage: {
            text: true,
            sig: 'BOOL SendNotifyMessage(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>notify(args, text.wide),
        },

        /**
         * A send that does not wait: the callback is handed the answer --
         * at once for a window of the caller's own thread, and for another
         * thread's once it has answered and the caller next looks at its
         * own queue.
         */
        SendMessageCallback: {
            text: true,
            sig: 'BOOL SendMessageCallback(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam, '
                + 'SENDASYNCPROC lpResultCallBack, ULONG_PTR dwData)',
            handler: (args, text)=>sendWithCallback(args, text.wide),
        },

        /**
         * Whether the procedure running is handling a message another thread
         * sent, as against one this thread sent itself or took from its
         * queue.
         */
        InSendMessage: {
            sig: 'BOOL InSendMessage(void)',
            handler: ()=>(inSend() ? 1 : 0),
        },

        /**
         * How that message was sent -- ISMEX_SEND, ISMEX_NOTIFY or
         * ISMEX_CALLBACK, with ISMEX_REPLIED once ReplyMessage has answered
         * it -- or ISMEX_NOSEND.
         */
        InSendMessageEx: {
            sig: 'DWORD InSendMessageEx(LPVOID lpReserved)',
            handler: ()=>{
                const sent = inSend();
                if (!sent)
                {
                    return ISMEX_NOSEND;
                }
                return sent.kind | (sent.replied && sent.kind !== ISMEX_NOTIFY ? ISMEX_REPLIED : 0);
            },
        },

        /**
         * Answers a message another thread sent before its procedure has
         * finished, so the sender goes on. FALSE when the procedure is not
         * handling one; a notification has nobody waiting, and is not marked
         * as answered.
         */
        ReplyMessage: {
            sig: 'BOOL ReplyMessage(LRESULT lResult)',
            /** @param {number[]} args */
            handler: ([result])=>{
                const sent = inSend();
                if (!sent)
                {
                    return 0;
                }
                if (sent.kind !== ISMEX_NOTIFY)
                {
                    reply(sent, result);
                }
                return 1;
            },
        },

        /**
         * A message with no window, which only the thread's own GetMessage or
         * PeekMessage can take -- and only when it asked for every window,
         * because a retrieval naming one skips thread messages. That is how a
         * program breaks its own modal loop out of a wait from another thread.
         *
         * There is one queue here and it belongs to whichever thread is
         * pumping, so the identifier is checked for naming a live thread and
         * otherwise ignored: posting to a thread that never pumps would leave
         * the message where nobody looks, and reporting failure for a thread
         * that does not exist is the answer a caller can act on.
         */
        PostThreadMessage: {
            text: true,
            sig: 'BOOL PostThreadMessage(DWORD idThread, UINT Msg, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>postToThread(args, text.wide),
        },

        /**
         * Two answers in one word, and a program relies on both: the high half
         * is every class of message waiting now, the low half only what has
         * arrived since the last look. A playback loop asks this to find out
         * whether the player has pressed anything without pumping the queue
         * first, and a loop that is told "nothing" plays the film to its end
         * whatever the player does.
         *
         * Both halves are masked by what was asked for, so a caller that asked
         * about input alone is never told about a timer.
         */
        GetQueueStatus: {
            sig: 'DWORD GetQueueStatus(UINT flags)',
            /** @param {number[]} args */
            handler: ([flags])=>{
                const mask = flags >>> 0;
                hasQueue(host.callerThread?.());
                const { inQueue, changed } = host.queue.status(
                    threadIdOf(host.callerThread?.()), mask);
                return (((inQueue & mask) << 16) | (changed & mask)) >>> 0;
            },
        },

        /**
         * Whether a key or mouse button message is waiting in the caller's
         * queue: a game's frame loop asks it to decide whether to pump at all.
         * It is not a look, so GetQueueStatus's news is left as it was.
         */
        GetInputState: {
            sig: 'BOOL GetInputState(void)',
            handler: ()=>{
                hasQueue(host.callerThread?.());
                return (host.queue.waiting(threadIdOf(host.callerThread?.()))
                    & (QS_KEY | QS_MOUSEBUTTON)) !== 0 ? 1 : 0;
            },
        },

        PostQuitMessage: {
            sig: 'VOID PostQuitMessage(int nExitCode)',
            /** @param {number[]} args */
            handler: ([code])=>{
                host.queue.postQuit(code | 0, threadIdOf(host.callerThread?.()));
                return 0; // void: the guest reads nothing back
            },
        },

        PeekMessage: {
            text: true,
            sig: 'BOOL PeekMessage(LPMSG, HWND, UINT wMsgFilterMin, UINT wMsgFilterMax, UINT '
                + 'wRemoveMsg)',
            handler: (args, text)=>peekMessage(args, text.wide),
        },

        /**
         * One window's hover or leaving, or both, reported by message:
         * WM_MOUSEHOVER once the pointer has rested in a small square for the
         * hover time, WM_MOUSELEAVE once it leaves the client area -- the NC
         * pair for the frame with TME_NONCLIENT. Each message ends what it
         * reports; a TME_QUERY answers what is still being tracked.
         */
        TrackMouseEvent: {
            sig: 'BOOL TrackMouseEvent(LPTRACKMOUSEEVENT lpEventTrack)',
            /** @param {number[]} args */
            handler: ([request])=>trackMouseEvent(request),
        },

        /**
         * A wait on handles that also ends when input of the kinds the wake
         * mask names arrives, answered with the count of handles when it is
         * the input that ended it. Input is what arrived since the queue was
         * last looked at: a message a PeekMessage has already seen does not
         * end the wait, whether or not it was taken. With fWaitAll, the
         * handles and the input together end it, and the handles are taken
         * only then.
         *
         * The handles are kernel32's business and are asked of it; the queue
         * is looked at here, and the two are asked in that order because a
         * handle and input both ready is answered with the handle. A wait
         * that has to be held is a poll of both on every turn the host
         * gives, as a wait on the queue alone always was -- but only for
         * handles a poll can answer for any thread: an event, a semaphore, a
         * waitable timer, a thread. A process or a mutex, whose answer
         * depends on who is waiting or whose wait hands the machine to
         * another process, is kernel32's to hold. A non-alertable wait
         * for any also queues the thread's input event as its final object.
         *
         * A sixth and a seventh element, which no program's call carries, are
         * MsgWaitForMultipleObjectsEx's flags: MWMO_INPUTAVAILABLE, input
         * already waiting ending the wait too, seen or not; and
         * MWMO_ALERTABLE, which leaves a wait on handles to kernel32, whose
         * wait an APC can end.
         */
        MsgWaitForMultipleObjects: {
            sig: 'DWORD MsgWaitForMultipleObjects(DWORD nCount, const HANDLE *pHandles, '
                + 'BOOL fWaitAll, DWORD dwMilliseconds, DWORD dwWakeMask)',
            noRoom: -1,
            /** @param {number[]} args */
            handler: args=>{
                const [count, handles, waitAll, timeout, , , alertable] = args;
                const total = count >>> 0;
                const wait = wholeAddress(timeout);
                const waiter = threadIdOf(host.callerThread?.());
                hasQueue(host.callerThread?.());
                const settled = messageOrObject(args, waiter);
                if (settled !== null)
                {
                    return settled;
                }
                if (wait === 0)
                {
                    return WAIT_TIMEOUT;
                }
                if (total > 0 && (alertable || !pollable(wholeAddress(handles), total)))
                {
                    // Kernel32's to hold. Waiting for any, input to the thread
                    // ends it too: a message another process sends while this
                    // thread waits for that process to end (Wine's opengl32
                    // test_other_process_parent) left both waiting.
                    if (!alertable && waitAll === 0 && host.waitForObjectsOrInput
                        && waiter !== null && total < MAXIMUM_WAIT_OBJECTS)
                    {
                        let slot = kernelWaits.get(waiter);
                        if (!slot)
                        {
                            slot = { mask: 0 };
                            kernelWaits.set(waiter, slot);
                        }
                        slot.mask = wholeAddress(args[4]);
                        return host.waitForObjectsOrInput([total, handles, wait], waiter, slot);
                    }
                    return askObjects(args, wait);
                }
                return waitForMessage(args, waiter, wait);
            },
        },

        GetMessage: {
            text: true,
            sig: 'BOOL GetMessage(LPMSG, HWND, UINT wMsgFilterMin, UINT wMsgFilterMax)',
            handler: (args, text)=>getMessage(args, text.wide),
        },

        /**
         * Yields until the queue has something to retrieve -- a posted
         * message, a window to paint, a due timer, a quit, a message another
         * thread sent -- and answers without taking it. A pump written as
         * peek-then-wait spins without this, which from outside is a program
         * at full speed doing nothing.
         */
        WaitMessage: {
            sig: 'BOOL WaitMessage(void)',
            handler: ()=>{
                const waiter = threadIdOf(host.callerThread?.());
                hasQueue(host.callerThread?.());
                const look = ()=>(waiter !== null && (inbox.get(waiter)?.length ?? 0) > 0)
                    || host.queue.peek({
                        hwnd: ANY_WINDOW, first: 0, last: 0, remove: false, thread: waiter,
                    });
                if (look())
                {
                    return 1;
                }
                return (async()=>{
                    while (!look())
                    {
                        await host.idle();
                    }
                    return 1;
                })();
            },
        },

        TranslateMessage: {
            sig: 'BOOL TranslateMessage(const MSG *lpMsg)',
            /** @param {number[]} args */
            handler: ([msg])=>{
                // Most messages are no key's: those are told by their number, none read.
                const at = wholeAddress(msg);
                return KEY_MESSAGES.has(guest.u32(at + L.MSG.message))
                    ? translate(readMessage(guest, msg, L)) : 0;
            },
        },

        /**
         * Every descendant, not only the immediate children -- that is what
         * the documentation says and what a program setting a font on every
         * control of a dialog relies on -- each handed to the callback until
         * one answers FALSE. The list is taken first, so a callback that
         * destroys or creates windows does not move the walk under itself.
         * The thread is read before the first await, because after it the
         * processor belongs to whoever the scheduler chose.
         */
        EnumChildWindows: {
            sig: 'BOOL EnumChildWindows(HWND hWndParent, WNDENUMPROC lpEnumFunc, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [parent, callback] = args;
                // The context is the program's alone: whole to its routine.
                // (a bigint among a callback's arguments is the bridge's to widen)
                const lParam = /** @type {number} */ (forwarded(args, 2, true));
                const call = host.call;
                if (!call || (callback >>> 0) === 0)
                {
                    return 0;
                }
                const thread = host.callerThread?.();
                /** @param {number} of @returns {number[]} */
                const descendants = of=>[...windows.values()]
                    .filter(record=>!record.destroyed && record.parent === of)
                    .flatMap(record=>[record.hwnd, ...descendants(record.hwnd)]);
                const listed = descendants(parent >>> 0);
                return (async()=>{
                    for (const hwnd of listed)
                    {
                        if ((await call(callback, [hwnd, lParam], thread) | 0) === 0)
                        {
                            break;
                        }
                    }
                    return 1;
                })();
            },
        },

        /**
         * Every top-level window, hidden ones too, topmost first -- the
         * order they are kept in, reversed -- each handed to the callback
         * until one answers FALSE, which the call then answers too. The list
         * is taken first, as EnumChildWindows takes its own.
         */
        EnumWindows: {
            sig: 'BOOL EnumWindows(WNDENUMPROC lpEnumFunc, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [callback] = args;
                // The context is the program's alone: whole to its routine.
                // (a bigint among a callback's arguments is the bridge's to widen)
                const lParam = /** @type {number} */ (forwarded(args, 1, true));
                const call = host.call;
                if (!call || (callback >>> 0) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const thread = host.callerThread?.();
                // Every process's, in the run's order, where the run keeps one.
                const listed = directory.topLevel?.().map(state=>state.hwnd)
                    ?? [...windows.values()]
                        .filter(record=>!record.destroyed && !isChild(record))
                        .reverse()
                        .map(record=>record.hwnd);
                return (async()=>{
                    for (const hwnd of listed)
                    {
                        if ((await call(callback, [hwnd, lParam], thread) | 0) === 0)
                        {
                            return 0;
                        }
                    }
                    return 1;
                })();
            },
        },

        /**
         * The client area's pixels within prcScroll -- the whole client by
         * default -- moved by dx, dy, only what lands inside prcClip, the
         * whole client by default, changing. What they leave is the update
         * area; a part of it waiting to be painted moves with them and is
         * still owed where it was. Both are handed back in the region and
         * the rectangle and, with SW_INVALIDATE, left to be painted (erased
         * first with SW_ERASE). SW_SCROLLCHILDREN takes the children along,
         * their pixels with them: the move goes over them as if the window
         * did not clip them (win.c test_scrollvalidate). Answers what kind
         * of region the update area is.
         */
        ScrollWindowEx: {
            sig: 'int ScrollWindowEx(HWND hWnd, int dx, int dy, const RECT *prcScroll, '
                + 'const RECT *prcClip, HRGN hrgnUpdate, LPRECT prcUpdate, UINT flags)',
            /** @param {number[]} args */
            handler: ([hwnd, dx, dy, scrollRect, clipRect, region, updateRect, flags])=>{
                const SW_SCROLLCHILDREN = 0x0001;
                const SW_INVALIDATE = 0x0002;
                const SW_ERASE = 0x0004;
                const record = live(hwnd);
                if (!record)
                {
                    return REGION_ERROR;
                }
                const children = (flags & SW_SCROLLCHILDREN) !== 0;
                const size = geometry.clientSize(record);
                const client = { left: 0, top: 0, right: size.width, bottom: size.height };
                const scroll = wholeAddress(scrollRect) === 0 ? client
                    : readRect(guest, scrollRect);
                const clip = wholeAddress(clipRect) === 0 ? client : readRect(guest, clipRect);
                const origin = geometry.clientRect(record);
                const shownPart = geometry.visibleClientRect(record);
                const visible = !shown(record) || frozen(record) || isEmpty(shownPart) ? []
                    : offsetArea(subtractAreas([shownPart], coveringOf(record, !children)),
                        -origin.left, -origin.top);
                // The cache's context, whatever the class keeps: what the
                // scroll does to its clip is not the program's.
                const DCX_CACHE = 0x2;
                const hdc = paint.contextOn(record, false, DCX_CACHE);
                if (hdc !== 0 && children)
                {
                    draw?.clip?.(hdc, visible);
                }
                const { changed, uncovered } = scrollPixels(hdc, visible, scroll, clip,
                    dx | 0, dy | 0);
                paint.endPaint(record, hdc);
                const owed = intersectAreas(paint.updateOf(record), changed);
                const carried = intersectAreas(offsetArea(owed, dx | 0, dy | 0), [clip]);
                if (carried.length > 0)
                {
                    paint.invalidate(record, carried, record.erase === true, 'none');
                }
                const thread = host.callerThread?.();
                const taken = children ? childrenOf(record).filter(child=>child.x < scroll.right
                    && child.x + child.width > scroll.left && child.y < scroll.bottom
                    && child.y + child.height > scroll.top) : [];
                // One at a time, each move answered before the next starts:
                // a child's procedure hears WM_WINDOWPOSCHANGING, and two guest
                // calls started from one host call would run over each
                // other's stack. Its pixels moved with the window's; nothing
                // of it is to be redrawn but what the scroll left.
                /** @param {number} at @returns {number | Promise<number>} */
                const move = at=>(at >= taken.length ? 0
                    : andThen(placeWindow([taken[at].hwnd, 0, taken[at].x + (dx | 0),
                        taken[at].y + (dy | 0), 0, 0, 0x0001 | 0x0004 | 0x0008 | 0x0010 | 0x0100],
                    thread), ()=>move(at + 1)));
                return andThen(move(0), ()=>{
                    if ((flags & SW_INVALIDATE) !== 0 && uncovered.length > 0)
                    {
                        paint.invalidate(record, uncovered, (flags & SW_ERASE) !== 0,
                            children ? 'all' : 'auto');
                    }
                    return handScrollBack([...uncovered, ...owed, ...carried], region, updateRect);
                });
            },
        },

        /**
         * ScrollWindowEx invalidating and erasing what is uncovered, and
         * taking the children along when the whole client area scrolls.
         */
        ScrollWindow: {
            sig: 'BOOL ScrollWindow(HWND hWnd, int XAmount, int YAmount, const RECT *lpRect, '
                + 'const RECT *lpClipRect)',
            /** @param {number[]} args */
            handler: ([hwnd, dx, dy, scrollRect, clipRect])=>
                andThen((/** @type {any} */ (table)).ScrollWindowEx.handler([hwnd, dx, dy,
                    scrollRect, clipRect, 0, 0,
                    0x0002 | 0x0004 | (wholeAddress(scrollRect) === 0 ? 0x0001 : 0)]),
                (/** @type {number} */ kind)=>(kind !== REGION_ERROR ? 1 : 0)),
        },

        /**
         * The same move on a context the caller holds, within what it draws
         * in -- its window's visible part and the clip selected into it --
         * the scroll and the clip each all of that when not given. The
         * update area is handed back and nothing is invalidated.
         */
        ScrollDC: {
            sig: 'BOOL ScrollDC(HDC hDC, int dx, int dy, const RECT *lprcScroll, '
                + 'const RECT *lprcClip, HRGN hrgnUpdate, LPRECT lprcUpdate)',
            /** @param {number[]} args */
            handler: ([hdc, dx, dy, scrollRect, clipRect, region, updateRect])=>{
                if ((hdc >>> 0) === 0)
                {
                    return 0;
                }
                const visible = draw?.area?.(hdc >>> 0) ?? [];
                const all = boundsOf(visible);
                const scroll = wholeAddress(scrollRect) === 0 ? all : readRect(guest, scrollRect);
                const clip = wholeAddress(clipRect) === 0 ? all : readRect(guest, clipRect);
                const { uncovered } = scrollPixels(hdc >>> 0, visible, scroll, clip,
                    dx | 0, dy | 0);
                handScrollBack(uncovered, region, updateRect);
                return 1;
            },
        },

        /**
         * The top-level windows the thread made, topmost first, each handed to
         * the callback until one answers FALSE, which the call then answers;
         * TRUE otherwise, a thread with none included. A window made where no
         * thread was named belongs to the one asking, as
         * GetWindowThreadProcessId says.
         */
        EnumThreadWindows: {
            sig: 'BOOL EnumThreadWindows(DWORD dwThreadId, WNDENUMPROC lpfn, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [threadId, callback] = args;
                // The context is the program's alone: whole to its routine.
                // (a bigint among a callback's arguments is the bridge's to widen)
                const lParam = /** @type {number} */ (forwarded(args, 2, true));
                const call = host.call;
                if (!call || (callback >>> 0) === 0)
                {
                    host.setLastError?.(ERROR_INVALID_PARAMETER);
                    return 0;
                }
                const thread = host.callerThread?.();
                const asking = threadIdOf(thread) ?? 1;
                const listed = [...windows.values()]
                    .filter(record=>!record.destroyed && !isChild(record)
                        && (threadIdOf(record.thread) ?? asking) === (threadId >>> 0))
                    .reverse()
                    .map(record=>record.hwnd);
                return (async()=>{
                    for (const hwnd of listed)
                    {
                        if ((await call(callback, [hwnd, lParam], thread) | 0) === 0)
                        {
                            return 0;
                        }
                    }
                    return 1;
                })();
            },
        },

        /**
         * A copy of the icon the window's class shows -- the small one for
         * ICON_SMALL and ICON_SMALL2, the big one standing in when it has
         * none -- for the caller to destroy; with none at all, the system's
         * application icon.
         */
        InternalGetWindowIcon: {
            sig: 'HICON InternalGetWindowIcon(HWND hwnd, UINT iconType)',
            /** @param {number[]} args */
            handler: ([hwnd, type])=>{
                const ICON_BIG = 1;
                const IMAGE_ICON = 1;
                const IDI_APPLICATION = 32512;
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                const cls = classNamed(String(record.className));
                const icon = ((type >>> 0) === ICON_BIG ? cls?.icon
                    : cls?.iconSm || cls?.icon) ?? 0;
                const copy = icon !== 0
                    ? (/** @type {any} */ (table)).CopyImage.handler([icon, IMAGE_ICON, 0, 0, 0]) : 0;
                return copy !== 0 ? copy
                    : (/** @type {any} */ (table)).LoadIconA.handler([0, IDI_APPLICATION]);
            },
        },

        /**
         * The message as the caller of its width retrieved it: a wide one's character is a
         * UTF-16 unit, and reaches an ANSI procedure as the page's byte.
         */
        DispatchMessage: {
            text: true,
            sig: 'LRESULT DispatchMessage(const MSG *lpMsg)',
            handler: (args, text)=>{
                const message = readMessage(guest, args[0], L, text);
                return deliverOn(args, message)
                    ?? (host.pointerSize === 8 ? deliverWhole(message) : deliver(message));
            },
        },

        /**
         * WM_DESTROY is deliberately not handled, and that is the whole of
         * it: Windows' default procedure does nothing with it. Ending the
         * message loop is the program's own decision, made by calling
         * PostQuitMessage from the window procedure of the one window it
         * considers its main one.
         *
         * Posting a quit here instead looks harmless and is not. A program of
         * any size destroys windows all the time -- a dialog, a tooltip, a
         * splash screen -- and passes their WM_DESTROY to the default
         * procedure because it has nothing to add. Every one of those then
         * ends the process: a real title was measured closing an auxiliary
         * window after loading its textures, and shutting itself down cleanly
         * and inexplicably a moment later.
         *
         * It reads the ANSI page, so a wide message reaches it converted and what it writes
         * back -- WM_GETTEXT's text -- comes back wide.
         */
        DefWindowProc: {
            text: true,
            sig: 'LRESULT DefWindowProc(HWND hWnd, UINT Msg, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>defaultFor(args, text.wide, host.callerThread?.()),
        },

        /**
         * The default procedure of an MDI frame: what concerns its client --
         * a child chosen from the Window menu, a new size, the focus -- the
         * client answers (mdi.js), the rest DefWindowProc.
         */
        DefFrameProc: {
            text: true,
            sig: 'LRESULT DefFrameProc(HWND hWnd, HWND hWndMDIClient, UINT uMsg, WPARAM wParam, '
                + 'LPARAM lParam)',
            handler: (args, text)=>mdi.defFrame(args, host.callerThread?.())
                ?? defaultFor(passedOn([0, 0, 0, 0], args, { 0: 0, 1: 2, 2: 3, 3: 4 }), text.wide,
                    host.callerThread?.()),
        },

        /**
         * The default procedure of an MDI child: activation, the focus,
         * closing and the system menu's commands go to its client (mdi.js),
         * the rest to DefWindowProc.
         */
        DefMDIChildProc: {
            text: true,
            sig: 'LRESULT DefMDIChildProc(HWND hWnd, UINT uMsg, WPARAM wParam, LPARAM lParam)',
            handler: (args, text)=>{
                // DefWindowProc may run past the client's answer, on this thread.
                const thread = host.callerThread?.();
                return andThen(mdi.defChild(args, thread), answer=>answer
                    ?? defaultFor(args, text.wide, thread));
            },
        },

        TranslateMDISysAccel: {
            sig: 'BOOL TranslateMDISysAccel(HWND hWndClient, LPMSG lpMsg)',
            /** @param {number[]} args */
            handler: ([client, msg])=>mdi.translateAccelerator(client, msg,
                host.callerThread?.()),
        },
    });
    /**
     * One of the table's own calls, made as a program makes it: from
     * `thread` when named, since past an await the thread on the processor
     * is another.
     *
     * @param {string} name @param {number[]} args @param {unknown} [thread]
     */
    const callOwn = (name, args, thread)=>{
        const run = ()=>/** @type {any} */ (table)[name].handler(args);
        return thread !== undefined && host.answering ? host.answering(thread, run) : run();
    };
    // The directory list a dialog fills is made of the list box's messages.
    Object.assign(table, createDirectoryListFunctions({ host, call: callOwn }));
    // A message box is a dialog user32 makes out of its own calls, so it is
    // built over the finished table.
    let messageBoxProcedures = 0;
    // Each width's own entry, made: one guest routine asks for either.
    for (const name of /** @type {const} */ (['PeekMessageA', 'PeekMessageW']))
    {
        table[name] = userWords.inGuest(name, table[name], 'PeekMessage');
    }

    return Object.assign(table, createMessageBoxFunctions({
        host,
        call: callOwn,
        procedure: (name, handler)=>{
            messageBoxProcedures++;
            /** @type {number} */
            const address = host.registerProcedure
                ? host.registerProcedure(`<${name}>`,
                    message=>callProcedure(address, message, host.callerThread?.()))
                : HOST_PROCEDURE_BASE - messageBoxProcedures * 16;
            procedures.set(address, handler);
            return address;
        },
        measure: (hwnd, text, width)=>{
            const record = live(hwnd);
            if (!record)
            {
                return { width: 0, height: 0 };
            }
            const hdc = paint.contextOn(record);
            inFont(record, hdc);
            const cell = paint.cellOf(hdc);
            const widthOf = cell.width
                ?? ((/** @type {string} */ piece)=>piece.length * cell.cellWidth);
            const lines = layoutText(text, { left: 0, top: 0, right: width, bottom: 0x7fff },
                DT_WORDBREAK | DT_NOPREFIX, cell);
            if (hdc !== 0)
            {
                paint.table.ReleaseDC.handler([hwnd, hdc]);
            }
            return {
                width: lines.reduce((most, line)=>Math.max(most, widthOf(line.text)), 0),
                height: Math.max(lines.length, 1) * cell.cellHeight,
            };
        },
        frame: hwnd=>{
            const record = live(hwnd);
            if (!record)
            {
                return { width: 0, height: 0 };
            }
            const outer = geometry.windowRect(record);
            const inner = geometry.clientSize(record);
            return { width: outer.right - outer.left - inner.width,
                height: outer.bottom - outer.top - inner.height };
        },
    }));
}
