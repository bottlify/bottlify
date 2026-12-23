/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Dialogs: the template a program hands over, and the windows that come of it.
 *
 * A dialog is a window and a control is a child window with an identifier, so
 * everything that already works for windows works for these -- DestroyWindow
 * destroys them, GetWindowTextA reads their text, the message queue delivers to
 * them. That is the whole design, and it is what makes GetDlgItem answer with a
 * handle rather than with a number that stands for nothing.
 *
 * What is here and what is not, stated plainly because the difference matters:
 *
 * - **The template is walked for real.** Its variable-length parts -- the menu,
 *   class and title of the dialog, then of every control -- are counted
 *   strings, not terminated ones, and each control begins on a four-byte
 *   boundary. Reading any of that wrong yields a plausible number of controls
 *   at plausible positions, which is why it is walked rather than guessed at.
 * - **Coordinates are dialog units, not pixels.** Four horizontal units to a
 *   character width and eight vertical to a character height. Treating them as
 *   pixels puts every control in the top-left eighth of the dialog, which looks
 *   like a layout bug in the program.
 * - **A dialog is a window of the dialog class**, whose procedure hands every
 *   message to the program's dialog procedure first and to DefDlgProc when
 *   that answers FALSE; the controls are windows of the system classes, with
 *   the procedures those classes have.
 * - **The modal loop pumps, delivers, and knows the dialog keys.** DialogBox
 *   retrieves every message for the thread and hands each to its procedure
 *   until EndDialog, which is the loop a program would have written itself.
 *   Enter, Escape and Tab are the dialog manager's: Enter is a click on the
 *   default button, or IDOK when there is none, Escape is IDCANCEL, each
 *   reaching the dialog procedure as the WM_COMMAND a button would have sent,
 *   and Tab moves the focus between the controls that stop it. That is what
 *   IsDialogMessage does too, and it translates and dispatches every other
 *   message for the dialog or a window inside it itself, answering TRUE;
 *   only a message for another window is left to the caller.
 * - **WM_INITDIALOG is sent, not posted.** The dialog procedure runs during
 *   `CreateDialogParam`/`DialogBoxParam`, after every control exists and has
 *   set itself up, and before a template's WS_VISIBLE shows the window -- so a
 *   program that creates a dialog and then reads a control the procedure was
 *   to fill in finds it filled.
 */

import { ANY_WINDOW, WM_QUIT, threadIdOf } from './messages.js';
import { readMessage, readRect, userLayouts, writeMessage, writeRect } from './structs.js';
import { MENU_HEIGHT, WS_CAPTION, WS_VISIBLE, frameOf } from './frame.js';
import { createTabWalk } from './tabwalk.js';
import { readText, writeText } from './unicode.js';
import { WHOLE } from '../common/guest.js';
import { after } from '../common/after.js';
import {
    DLGC_BUTTON, DLGC_DEFPUSHBUTTON, DLGC_HASSETSEL, DLGC_WANTALLKEYS,
    DLGC_WANTTAB, DLGWINDOWEXTRA, dialogLongs, IDCANCEL, IDOK, WM_GETDLGCODE, WM_SETFONT,
    WM_SETTEXT,
} from './controls.js';
import {
    lParamOf, lowDword, messageOf, pointerWidth, wholeAddress, wholeAnswer, wholeNumber, wideOf,
} from '../common/pointers.js';

/** DLGTEMPLATE, the fixed part before the variable-length names. */
const DLGTEMPLATE = Object.freeze({
    style: 0,
    dwExtendedStyle: 4,
    cdit: 8,
    x: 10,
    y: 12,
    cx: 14,
    cy: 16,
    SIZE: 18,
});

/** DLGITEMTEMPLATE, likewise. */
const DLGITEMTEMPLATE = Object.freeze({
    style: 0,
    dwExtendedStyle: 4,
    x: 8,
    y: 10,
    cx: 12,
    cy: 14,
    id: 16,
    SIZE: 18,
});

/** The template says a font follows; without this bit there is none to skip. */
const DS_SETFONT = 0x0040;
/** The dialog is made even when one of its controls cannot be, without that one. */
const DS_NOFAILCREATE = 0x0010;
/** What a dialog that names a class nobody has leaves in GetLastError. */
const ERROR_CANNOT_FIND_WND_CLASS = 1407;
const ERROR_INVALID_WINDOW_HANDLE = 1400;

/**
 * The classes Windows' own libraries register besides user32's, lower-case:
 * a template naming one that this build has no procedure for still gets its
 * control -- a window answering nothing -- where a class that exists nowhere
 * fails the dialog.
 */
const STANDARD_CLASSES = new Set([
    'mdiclient', 'combolbox', 'sysheader32', 'toolbarwindow32', 'rebarwindow32',
    'tooltips_class32', 'msctls_statusbar32', 'msctls_trackbar32', 'msctls_updown32',
    'msctls_progress32', 'msctls_hotkey32', 'syslistview32', 'systreeview32',
    'comboboxex32', 'systabcontrol32', 'sysanimate32', 'sysmonthcal32', 'sysdatetimepick32',
    'sysipaddress32', 'syspager', 'nativefontctl', 'syslink',
    'richedit', 'richedit20a', 'richedit20w', 'richedit50w',
]);

/**
 * The point size that means "the shell's dialog font" rather than a size,
 * and the font it means: what a DS_SHELLFONT template is compiled to.
 */
const SHELL_FONT_SIZE = 0x7fff;
const SHELL_FONT_POINTS = 8;
const SHELL_FONT_FACE = 'MS Shell Dlg';

/**
 * The font a template names, as the block after the title carries it.
 *
 * @typedef {Object} DialogFont
 * @property {number} pointSize
 * @property {string} faceName
 * @property {number} weight   Zero in the old layout, which carries none.
 * @property {number} italic
 * @property {number} charSet
 */

/**
 * Asked first of each message a modal loop takes, before the dialog manager:
 * true when it took the message, which goes no further. It sends through the
 * `send` it is handed, which names the loop's own thread.
 *
 * @typedef {(message: { hwnd: number, message: number, wParam: number, lParam: number,
 *     time?: number, x?: number, y?: number },
 *     send: (hwnd: number, message: number, wParam: number, lParam: number)
 *         => number | Promise<number>) => boolean | Promise<boolean>} ModalHook
 */

/** The style bits a dialog's own window carries. */
const WS_CHILD = 0x40000000;
const WS_DISABLED = 0x08000000;
const WS_POPUP = 0x80000000;
const WS_BORDER = 0x00800000;
/** What the dialog manager adds to every control it makes. */
const WS_EX_NOPARENTNOTIFY = 0x00000004;
const WS_EX_CLIENTEDGE = 0x00000200;
/** The dialog styles that decide where it goes and what frame it has. */
const DS_MODALFRAME = 0x0080;
const DS_CENTER = 0x0800;
const WS_EX_DLGMODALFRAME = 0x00000001;
/** What the dialog manager makes of a template's styles. */
const DS_3DLOOK = 0x0004;
const DS_NOIDLEMSG = 0x0100;
const DS_CONTROL = 0x0400;
const WS_SYSMENU = 0x00080000;
const WS_EX_CONTROLPARENT = 0x00010000;
/** Sent to a modal dialog's owner each time the dialog's queue runs dry. */
const WM_ENTERIDLE = 0x0121;
const MSGF_DIALOGBOX = 0;

/**
 * A DLGTEMPLATEEX begins with a version of 1 and a signature of 0xffff, where
 * an ordinary template has a style DWORD. Every field after that differs, so
 * the two have their own layouts and one read as the other is nonsense.
 */
const DLGVER_EX = 1;
const SIGNATURE_EX = 0xffff;

/** DLGTEMPLATEEX, the fixed part. */
const DLGTEMPLATEEX = Object.freeze({
    helpID: 4,
    exStyle: 8,
    style: 12,
    cDlgItems: 16,
    x: 18,
    y: 20,
    cx: 22,
    cy: 24,
    SIZE: 26,
});

/** DLGITEMTEMPLATEEX, likewise; the id is a DWORD here where it was a WORD. */
const DLGITEMTEMPLATEEX = Object.freeze({
    helpID: 0,
    exStyle: 4,
    style: 8,
    x: 12,
    y: 14,
    cx: 16,
    cy: 18,
    id: 20,
    SIZE: 24,
});

/** The extended font block: point size, weight, italic and charset before the face. */
const FONT_EX_FIXED = 6;

/** What an ordinal, rather than a name, looks like in a counted string. */
const ORDINAL_MARKER = 0xffff;

/**
 * Dialog units are relative to the dialog font: four across to a character
 * width, eight down to a character height. The character cell is the system
 * font's as the font engine measures it, and without an engine the same
 * estimate the rest of this layer measures text with, so a dialog laid out
 * against it is consistent with the text drawn into it either way.
 */
const CHAR_WIDTH = 8;
const CHAR_HEIGHT = 16;
const DLU_PER_CHAR_X = 4;
const DLU_PER_CHAR_Y = 8;

/** How a button is told its check state, and the two states a radio has. */
const BM_GETCHECK = 0x00f0;
const BM_SETCHECK = 0x00f1;
const BST_UNCHECKED = 0;
const BST_CHECKED = 1;

/** Messages a dialog answers. */
const WM_INITDIALOG = 0x0110;
const WM_COMMAND = 0x0111;
const WM_KEYDOWN = 0x0100;
const WM_CHAR = 0x0102;
const DM_GETDEFID = 0x0400;
/** How many times an unattended modal loop presses Enter before it leaves the dialog be. */
const UNATTENDED_PRESSES = 8;
const DC_HASDEFID = 0x534b;

/** The keys the dialog manager acts on, and what a click is called. */
const VK_TAB = 0x09;
const VK_RETURN = 0x0d;
const VK_SHIFT = 0x10;
const VK_ESCAPE = 0x1b;
const BN_CLICKED = 0;
const BM_CLICK = 0x00f5;
const EM_SETSEL = 0x00b1;

/** A button's kind is the low four bits of its style. */
const BS_TYPEMASK = 0x0f;
const BS_DEFPUSHBUTTON = 0x01;

/** A static's kind, and the two that show a picture rather than text. */
const SS_TYPEMASK = 0x1f;
const SS_ICON = 0x03;
const SS_BITMAP = 0x0e;
const STM_SETIMAGE = 0x0172;
const IMAGE_BITMAP = 0;
const IMAGE_ICON = 1;

/** What DialogBox answers when the dialog could not be made. */
const DIALOG_FAILED = -1;

/**
 * GetDlgItemInt's reading of a control's text, null when it holds no number
 * in range.
 *
 * @param {string} text @param {boolean} signed
 * @returns {number | null} the value, as the UINT the call answers
 */
function dialogInteger(text, signed){
    const found = (signed ? /^ *(-?)(\d+)/ : /^ *()(\d+)/).exec(text);
    if (!found)
    {
        return null;
    }
    // Digits past what a double holds exactly are already far out of range.
    const value = (found[1] === '-' ? -1 : 1) * Number(found[2]);
    const fits = signed ? value >= -0x80000000 && value <= 0x7fffffff : value <= 0xffffffff;
    return fits ? value >>> 0 : null;
}

/** RT_DIALOG: the resource type a dialog template is filed under. */
const RT_DIALOG = 5;
/** A resource name below this is an integer id, not a pointer to text. */
const MAX_INTEGER_RESOURCE = 0x10000;
/** The longest resource name read out of guest memory. */
const MAX_RESOURCE_NAME = 256;

/** @typedef {import('../common/pointers.js').WideParams} WideParams */

/**
 * @typedef {Object} DialogHost
 * @property {number} [pointerSize]  8 in a 64-bit process, whose structures
 *     have their pointers, handles and message parameters eight bytes wide.
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ open: (type: string, object: any) => number,
 *              close: (handle: number) => any }} handles
 * @property {ReturnType<typeof import('./messages.js').createMessageQueue>} queue
 * @property {{ width: number, height: number, bitsPerPixel: number }} [screen]
 * @property {(hwnd: number, message: number, wParam: number, lParam: number,
 *     thread?: unknown, unicode?: boolean, wide?: WideParams) => number | Promise<number>} send
 * @property {(hwnd: number, message: number, wParam: number, lParam: number,
 *     thread?: unknown, unicode?: boolean, how?: { wide?: WideParams })
 *     => number | Promise<number | null>} [sendAcross]
 *           SendMessage as a program calls it: to another thread's window it
 *           waits for that thread to take it.
 * @property {(record: any, message: { hwnd: number, message: number, wParam: number,
 *     lParam: number, unicode?: boolean }, thread?: unknown)
 *     => number | Promise<number>} defDlgProc
 *           The dialog class's procedure: DWLP_DLGPROC first, then the default;
 *           the message in the encoding its text is in.
 * @property {() => number} focus
 * @property {(hwnd: number, thread?: unknown) => number | Promise<number>} setFocus
 * @property {(hwnd: number, thread?: unknown) => number | Promise<number>} [show]
 *           Shows a window as ShowWindow(SW_SHOW) would, answering once the
 *           procedures it sent to have. `thread` is whose call it answers:
 *           past an await the thread on the processor is another, and what
 *           the show sends would be built on that one's stack.
 * @property {(hwnd: number, thread?: unknown) => number | Promise<number>} [hide]
 *           And hides one.
 * @property {(hwnd: number, enable: boolean, thread?: unknown) => number | Promise<number>}
 *     [enable]  EnableWindow, as the program would call it.
 * @property {(instance: number, name: number, type: number) => number | Promise<number>
 *     } [loadImage]  LoadImage of a module's resource, by ordinal or by a
 *     UTF-16 name in guest memory.
 * @property {(message: { hwnd: number, message: number, wParam: number, lParam: number })
 *     => number} [translate]  What TranslateMessage does with a key message.
 * @property {() => void} [releaseCapture]  ReleaseCapture, as a modal loop starting does.
 * @property {(msg: number, code: number, thread?: unknown) => number | Promise<number>}
 *     [msgFilter]  CallMsgFilter: the thread's WH_MSGFILTER hooks shown the MSG at `msg`;
 *     nonzero when one of them took it.
 * @property {(record: any) => any[]} children
 * @property {(dialog: any, focused: number) => void} [markDefault]
 *           Styles the push button Enter would press as the default, as the
 *           dialog manager does when it moves the focus.
 * @property {(key: number) => boolean} keyDown
 * @property {{ clientOrigin: (record: any) => { x: number, y: number } }} geometry
 * @property {{ baseUnits?: () => { width: number, height: number } | null,
 *     fontUnits?: (font: number) => { width: number, height: number } | null,
 *     createFont?: (fields: DialogFont) => number }} [draw]
 *           The window manager's drawing, for the cell the system font --
 *           or a dialog's own -- measures as, and the font a template
 *           names. Absent, or answering null, without a font engine.
 * @property {() => unknown} [callerThread]
 * @property {(thread: unknown) => any} [take]
 *           The next message for the thread, taken as GetMessage takes it:
 *           a mouse message placed where the program's procedures say it
 *           goes, a press having activated its window and the window under
 *           the pointer asked for its cursor. A promise when that runs the
 *           program; null when there is nothing.
 * @property {(code: number) => void} [setLastError]
 * @property {(hwnd: number) => void} [created]
 * @property {() => Promise<void>} idle
 * @property {boolean} [unattended]  Nobody at the screen: a modal loop waiting for
 *     input has it answered rather than wait.
 * @property {(dialog: UnattendedDialog) => number | Promise<number>} [answer]
 *     Who answers it, and without one the default button.
 * @property {(instance: number, type: number, name: number | string) => unknown} [findResource]
 * @property {(instance: number) => number} [moduleBase]
 * @property {(bytes: number) => number} [allocate]
 *           Guest memory for a text this side makes and a message carries.
 * @property {(address: number) => void} [release]
 */

/**
 * A modal dialog or message box put to whoever answers for an unattended run.
 *
 * @typedef {Object} UnattendedDialog
 * @property {'dialog' | 'messagebox'} kind
 * @property {string} title
 * @property {string} text  A message box's text; a dialog's static texts, one a line.
 * @property {{ id: number, label: string, default: boolean }[]} buttons
 */

/**
 * @param {Object} options
 * @param {DialogHost} options.host
 * @param {(hwnd: number) => any | null} options.live
 * @param {Map<number, any>} options.windows
 * @param {(fields: any) => any} options.makeWindow
 * @param {(hwnd: number, thread?: unknown) => number | Promise<number>} options.destroyWindow
 * @param {(message: import('./structs.js').MessageFields, thread?: unknown)
 *     => number | Promise<number>} options.deliver  Hands a retrieved message to its procedure.
 * @param {(name: string, instance?: number) => ({ name: string, wndProc: number,
 *     windowExtra: number } | null)} options.classNamed
 *     A class the program registered, by the name a template spells it.
 * @param {(name: string) => boolean} [options.classKnown]
 *     Whether a class of that name, or `#atom`, is the program's or the system's.
 * @param {(record: any, args: number[], unicode?: boolean, caller?: unknown)
 *     => number | Promise<number>} options.announce
 *     Tells a new window's procedure that it exists, as CreateWindowEx does.
 * @param {(instance: number, key: number | string) => number} [options.loadMenu]
 *     A menu out of a module's resources, or zero.
 * @param {(cls: any, instance: number) => number} [options.classMenu]
 *     The menu a class names, for a dialog whose template names none.
 * @param {(run: (hwnd: number, thread: unknown, first?: ModalHook) => Promise<number>)
 *     => void} [options.modalLoop]  Handed the modal loop, for a dialog another
 *     library made to be run the way DialogBox runs one.
 */
export function createDialogFunctions(options){
    const {
        host, live, windows, makeWindow, destroyWindow, deliver, classNamed, classKnown, announce,
        loadMenu = ()=>0, classMenu = ()=>0,
    } = options;
    const { guest } = host;
    const pointers = pointerWidth(guest.pointerSize);
    const DWLP = dialogLongs.at(guest.pointerSize);
    /** @param {string} name */
    const classExists = name=>(classKnown ? classKnown(name) : classNamed(name) !== null)
        || STANDARD_CLASSES.has(name.toLowerCase());
    /**
     * A cursor over the template, so that every read advances it. The parts are
     * variable-length and consecutive, so an offset carried by hand is an
     * offset that eventually drifts.
     *
     * @param {number} base
     */
    const reader = base=>{
        let at = 0;
        return {
            get at(){
                return at;
            },
            set at(value){
                at = value;
            },
            /** @param {number} offset */
            u16: offset=>guest.u16(base + offset),
            /** @param {number} offset */
            i16: offset=>guest.i16(base + offset),
            /** @param {number} offset */
            u32: offset=>guest.u32(base + offset),
            /** Four-byte alignment, which every item template begins on. */
            align(){
                at = (at + 3) & ~3;
            },
            /**
             * A name, an ordinal, or nothing -- and it advances past whichever
             * it found. The string is UTF-16 and terminated, and the ordinal
             * form is two words rather than one.
             *
             * @returns {{ name: string | null, ordinal: number | null }}
             */
            nameOrOrdinal(){
                const first = guest.u16(base + at);
                if (first === 0)
                {
                    at += 2;
                    return { name: '', ordinal: null };
                }
                if (first === ORDINAL_MARKER)
                {
                    const ordinal = guest.u16(base + at + 2);
                    at += 4;
                    return { name: null, ordinal };
                }
                const text = guest.wstr(base + at, WHOLE);
                at += text.length * 2 + 2;
                return { name: text, ordinal: null };
            },
        };
    };

    /** @returns {{ width: number, height: number }} */
    const baseUnits = ()=>host.draw?.baseUnits?.() ?? { width: CHAR_WIDTH, height: CHAR_HEIGHT };
    /**
     * The cell a dialog is laid out against: its own font's when the
     * template set one and the engine can measure it, else the system's.
     *
     * @param {number} font  A font handle, or zero.
     * @returns {{ width: number, height: number }}
     */
    const unitsFor = font=>(font !== 0 ? host.draw?.fontUnits?.(font) : null) ?? baseUnits();
    /** @param {number} units @param {{ width: number, height: number }} cell */
    const acrossFor = (units, cell)=>Math.round(units * cell.width / DLU_PER_CHAR_X);
    /** @param {number} units @param {{ width: number, height: number }} cell */
    const downFor = (units, cell)=>Math.round(units * cell.height / DLU_PER_CHAR_Y);

    /**
     * Walks a template into the dialog and the controls it describes, with
     * positions and sizes still in dialog units: the cell they scale by is
     * the font's, which is made once the template has been read.
     *
     * @param {number} address
     * @returns {any | null} null when the template is one this cannot read
     */
    const parseTemplate = address=>{
        const template = reader(address);
        // The two layouts, told apart by the signature. A resource compiler
        // writes the extended one for any dialog with a help id or a font
        // weight, which is most dialogs of the era.
        const extended = template.u16(DLGTEMPLATE.style) === DLGVER_EX
            && template.u16(DLGTEMPLATE.style + 2) === SIGNATURE_EX;
        const head = extended
            ? { style: DLGTEMPLATEEX.style, exStyle: DLGTEMPLATEEX.exStyle,
                count: DLGTEMPLATEEX.cDlgItems, x: DLGTEMPLATEEX.x, y: DLGTEMPLATEEX.y,
                cx: DLGTEMPLATEEX.cx, cy: DLGTEMPLATEEX.cy, size: DLGTEMPLATEEX.SIZE }
            : { style: DLGTEMPLATE.style, exStyle: DLGTEMPLATE.dwExtendedStyle,
                count: DLGTEMPLATE.cdit, x: DLGTEMPLATE.x, y: DLGTEMPLATE.y,
                cx: DLGTEMPLATE.cx, cy: DLGTEMPLATE.cy, size: DLGTEMPLATE.SIZE };
        const item = extended
            ? { style: DLGITEMTEMPLATEEX.style, exStyle: DLGITEMTEMPLATEEX.exStyle,
                x: DLGITEMTEMPLATEEX.x, y: DLGITEMTEMPLATEEX.y, cx: DLGITEMTEMPLATEEX.cx,
                cy: DLGITEMTEMPLATEEX.cy, id: DLGITEMTEMPLATEEX.id, size: DLGITEMTEMPLATEEX.SIZE }
            : { style: DLGITEMTEMPLATE.style, exStyle: DLGITEMTEMPLATE.dwExtendedStyle,
                x: DLGITEMTEMPLATE.x, y: DLGITEMTEMPLATE.y, cx: DLGITEMTEMPLATE.cx,
                cy: DLGITEMTEMPLATE.cy, id: DLGITEMTEMPLATE.id, size: DLGITEMTEMPLATE.SIZE };

        const style = template.u32(head.style);
        const dialog = {
            style,
            exStyle: template.u32(head.exStyle),
            x: template.i16(head.x),
            y: template.i16(head.y),
            width: template.i16(head.cx),
            height: template.i16(head.cy),
            title: '',
            /** The menu it names, by id or name; empty for none. @type {number | string} */
            menu: '',
            /** The class it is made of, null for the dialog class. @type {string | null} */
            className: null,
            /** @type {DialogFont | null} */
            font: null,
            /** @type {any[]} */
            controls: [],
        };
        const count = template.u16(head.count);

        template.at = head.size;
        const menu = template.nameOrOrdinal();
        dialog.menu = menu.ordinal ?? menu.name ?? '';
        const named = template.nameOrOrdinal();
        dialog.className = named.name || (named.ordinal === null ? null : `#${named.ordinal}`);
        dialog.title = template.nameOrOrdinal().name ?? '';
        if ((style & DS_SETFONT) !== 0)
        {
            // The point size; the extended form adds a weight, an italic
            // flag and a charset before the face name.
            const pointSize = template.u16(template.at);
            const font = extended
                ? { pointSize, weight: template.u16(template.at + 2),
                    italic: template.u16(template.at + 4) & 0xff,
                    charSet: template.u16(template.at + 4) >>> 8 }
                : { pointSize, weight: 0, italic: 0, charSet: 0 };
            template.at += extended ? FONT_EX_FIXED : 2;
            const face = template.nameOrOrdinal().name ?? '';
            // The size that asks for the shell's own dialog font, which is
            // what a template compiled with DS_SHELLFONT carries.
            dialog.font = pointSize === SHELL_FONT_SIZE
                ? { ...font, pointSize: SHELL_FONT_POINTS, faceName: SHELL_FONT_FACE }
                : { ...font, faceName: face };
        }

        for (let index = 0; index < count; index++)
        {
            template.align();
            const at = template.at;
            const control = {
                style: template.u32(at + item.style),
                exStyle: template.u32(at + item.exStyle),
                x: template.i16(at + item.x),
                y: template.i16(at + item.y),
                width: template.i16(at + item.cx),
                height: template.i16(at + item.cy),
                // A WORD in the old layout and a DWORD in the new, kept whole:
                // an extended template's -1 is the id GetDlgItem(-1) and
                // GetWindowLong(GWLP_ID) answer (dialog.c test_GetDlgItem).
                id: extended ? template.u32(at + item.id) : template.u16(at + item.id),
                className: '',
                title: '',
                createName: '',
                image: 0,
                data: 0,
            };
            template.at = at + item.size;
            const cls = template.nameOrOrdinal();
            control.className = cls.name ?? `#${cls.ordinal}`;
            const titleAt = (address + template.at) >>> 0;
            const title = template.nameOrOrdinal();
            control.title = title.name ?? '';
            // What the control's CREATESTRUCT names it: an ordinal title is
            // passed as "#id", the spelling FindResource and LoadImage read as
            // that ordinal.
            control.createName = title.ordinal !== null ? `#${title.ordinal}` : control.title;
            // What a static showing a picture loads it by: the ordinal, or the
            // name where it lies in the template.
            control.image = title.ordinal ?? (title.name ? titleAt : 0);

            // The creation data begins with its size in bytes. In the old
            // layout that word counts itself, so a zero means there is only
            // the word; in the extended one it counts what follows it. The
            // control's WM_CREATE is handed the data, size word first, as
            // lpCreateParams, and NULL when there is none.
            const extra = template.u16(template.at);
            control.data = extra === 0 ? 0 : (address + template.at) >>> 0;
            template.at += extended ? 2 + extra : (extra === 0 ? 2 : extra);
            dialog.controls.push(control);
        }
        return dialog;
    };

    /**
     * A message a program's own call sends, as SendMessage sends it: to a
     * control of another thread's dialog it waits for that thread to run the
     * control's procedure -- a skinned control keeps what it paints with on
     * the thread that made it.
     *
     * @param {number} hwnd @param {number} message @param {number} wParam
     * @param {number} lParam
     * @returns {number | Promise<number | null>}
     */
    const programSend = (hwnd, message, wParam, lParam)=>(host.sendAcross ?? host.send)(hwnd,
        message, wParam, lParam, host.callerThread?.());

    /**
     * A control by identifier: the first immediate child of that id, in
     * the order the children stand - never a grandchild, not even under a
     * WS_EX_CONTROLPARENT child (dialog.c test_GetDlgItem).
     *
     * @param {number} hwnd @param {number} id @returns {any | null}
     */
    const controlOf = (hwnd, id)=>{
        const dialog = live(hwnd);
        return dialog ? host.children(dialog).find(child=>child.id === (id >>> 0)) ?? null : null;
    };

    /**
     * SendDlgItemMessage in either encoding.
     *
     * @param {number[]} args  hDlg, nIDDlgItem, Msg, wParam, lParam.
     * @param {boolean} unicode
     */
    const sendToItem = (args, unicode)=>{
        const control = controlOf(args[0], args[1]);
        if (!control)
        {
            return 0;
        }
        const { wParam, lParam } = messageOf(args, 3, 4);
        const wide = wideOf(args, 3, 4, true);
        const thread = host.callerThread?.();
        return after(host.sendAcross
            ? host.sendAcross(control.hwnd, args[2] >>> 0, wParam, lParam, thread, unicode,
                wide ? { wide } : {})
            : host.send(control.hwnd, args[2] >>> 0, wParam, lParam, thread, unicode, wide),
        (/** @type {number | null} */ answer)=>wholeAnswer(answer, wide));
    };

    /**
     * A dialog from a template already in memory, shared by the two ways a
     * program hands one over: pointed at directly, or named in its resources.
     *
     * @param {number} instance @param {number} template @param {number} parent
     * @param {number} dialogFunc @param {number} initParam
     * @param {boolean} [unicode]  Made through a wide call: the dialog is a
     *     Unicode window, and its procedure reads wide text.
     * @param {unknown} [caller]  Whose call makes it, and so whose windows the
     *     dialog and its controls are: named by a caller that awaited before
     *     making it -- DialogBox waits on its owner's thread to take
     *     WM_ENABLE -- or the windows are the thread's then on the processor,
     *     and the modal loop never takes their messages.
     * @param {boolean} [modal]  DialogBox's: shown by its modal loop, not here.
     */
    const createDialog = (instance, template, parent, dialogFunc, initParam, unicode = false,
        caller = undefined, modal = false)=>
    {
        // WM_INITDIALOG's lParam and the CREATESTRUCT's lpCreateParams, whole in a 64-bit process.
        const long = host.guest.pointerSize === 8;
        const param = long ? lParamOf(initParam) : { lParam: lowDword(initParam), wide: undefined };
        const createParam = long ? BigInt.asUintN(64, BigInt(initParam)) : param.lParam;
        const thread = caller ?? host.callerThread?.();
        const described = template === 0
            ? null
            : parseTemplate(wholeAddress(template));
        if (!described)
        {
            return 0;
        }
        // A control whose class exists nowhere fails the dialog, unless the
        // template asked to be made without whatever cannot be: checked
        // before anything is made, so a procedure never hears of it.
        const makeable = described.controls.filter((/** @type {any} */ control)=>
            classExists(control.className));
        if (makeable.length < described.controls.length
            && (described.style & DS_NOFAILCREATE) === 0)
        {
            host.setLastError?.(ERROR_CANNOT_FIND_WND_CLASS);
            return 0;
        }
        // A class the template names is the program's own dialog class: its
        // procedure, which hands on to DefDlgProc, and its extra bytes, the
        // program's own after the dialog's.
        const ownClass = described.className === null ? null
            : classNamed(described.className, wholeAddress(instance));
        if (described.className !== null && !ownClass)
        {
            host.setLastError?.(ERROR_CANNOT_FIND_WND_CLASS);
            return 0;
        }
        // The font the template names is the dialog's for as long as it
        // lives: the cell its units scale by, and what every control is
        // handed to paint in.
        const font = described.font ? host.draw?.createFont?.(described.font) ?? 0 : 0;
        const cell = unitsFor(font);
        // The template's size is the client area; the window is that plus
        // the frame its styles give it. DS_MODALFRAME is the extended style
        // of the same name, as the resource compiler means it.
        // Every dialog has the 3-D look; a DS_CONTROL one is a page inside
        // another, without a caption or a system menu of its own; and both it
        // and any dialog that is not a child let the tab walk into its
        // children.
        const page = (described.style & DS_CONTROL) !== 0;
        const dialogStyle = ((described.style | DS_3DLOOK)
            & ~(page ? WS_CAPTION | WS_SYSMENU : 0)) >>> 0;
        const exStyle = (described.exStyle
            | ((described.style & DS_MODALFRAME) !== 0 ? WS_EX_DLGMODALFRAME : 0)
            | (page || (dialogStyle & WS_CHILD) === 0 ? WS_EX_CONTROLPARENT : 0)) >>> 0;
        const menu = (dialogStyle & (WS_CHILD | WS_POPUP)) === WS_CHILD ? 0 : (described.menu
            ? loadMenu(instance, described.menu) : classMenu(ownClass, wholeAddress(instance)));
        const frame = frameOf(dialogStyle, exStyle, menu !== 0 ? MENU_HEIGHT : 0);
        const width = acrossFor(described.width, cell) + frame.edge * 2;
        const height = downFor(described.height, cell) + frame.edge * 2 + frame.caption
            + frame.menu;
        // Placed relative to the owner's client area, or centred on the
        // screen when the template asks; a child dialog is placed by its
        // parent like any other child.
        const owner = live(parent);
        const screen = host.screen ?? { width: 640, height: 480 };
        const origin = owner && (described.style & WS_CHILD) === 0
            ? host.geometry.clientOrigin(owner) : { x: 0, y: 0 };
        const centred = (described.style & DS_CENTER) !== 0;
        const asked = {
            x: centred
                ? Math.floor((screen.width - width) / 2) : origin.x + acrossFor(described.x, cell),
            y: centred
                ? Math.floor((screen.height - height) / 2) : origin.y + downFor(described.y, cell),
        };
        // A dialog of its own on the desktop is moved wholly onto the screen,
        // as the dialog manager does whatever the template and the owner said:
        // a setup whose owner window was zero pixels tall at the top of the
        // screen had its box placed above it, caption and all.
        /** @param {number} at @param {number} size @param {number} room */
        const onScreen = (at, size, room)=>Math.max(0, Math.min(at, room - size));
        const topLevel = (described.style & WS_CHILD) === 0;
        const x = topLevel ? onScreen(asked.x, width, screen.width) : asked.x;
        const y = topLevel ? onScreen(asked.y, height, screen.height) : asked.y;
        // The dialog class is a system class: its procedure hands every
        // message to the dialog procedure kept in the extra bytes, which is
        // where GetWindowLong(DWLP_DLGPROC) reads it from.
        // Written once the window exists, as CreateDialog sets it after
        // CreateWindowEx returns: the procedure never hears the dialog's own
        // WM_NCCREATE and WM_CREATE.
        const extra = new DataView(new ArrayBuffer(
            Math.max(ownClass?.windowExtra ?? 0, DLGWINDOWEXTRA)));
        // A template that says WS_VISIBLE is shown only after WM_INITDIALOG
        // has reached the procedure; until then the window is created without
        // the bit, as Windows creates it, so a procedure that looks at its
        // own window from there sees what Windows would show it.
        const wantsVisible = (described.style & WS_VISIBLE) !== 0;
        const dialog = makeWindow({
            className: ownClass?.name ?? '#32770',
            thread,
            unicode,
            ...ownClass ? { cls: ownClass } : {},
            title: described.title,
            style: (dialogStyle & ~WS_VISIBLE) >>> 0,
            exStyle,
            parent: parent >>> 0,
            instance: instance >>> 0,
            menu,
            wndProc: ownClass?.wndProc ?? 0,
            extra,
            x,
            y,
            width,
            height,
        });
        // Answered to WM_GETFONT on the dialog, and deleted with it: the
        // handle is the dialog's own, not the program's.
        dialog.font = font;
        dialog.dialogFont = font;
        // The dialog is a window made the way CreateWindowEx makes one, before
        // any control: a CBT hook hears of it, and a framework that attaches
        // its object there and subclasses the procedure has done so before
        // the first message and the dialog's first control.
        const build = ()=>{
            pointers.set(dialog.extra, DWLP.DLGPROC, wholeAddress(dialogFunc));
            // Of the encoding of the call that made the dialog, which
            // Get/SetWindowLong(DWLP_DLGPROC) read and change as a window
            // procedure's.
            dialog.dlgProcUnicode = unicode === true;
            // Whether the template asked to be shown: the window itself is
            // made hidden until WM_INITDIALOG has run, and a hidden DS_CONTROL
            // page takes no focus from it.
            dialog.templateVisible = wantsVisible;
            /** @type {any[]} */
            const controls = [];
            /**
             * Makes the controls one at a time, as the dialog manager calls
             * CreateWindowEx for each: a control's WM_CREATE has run before the
             * next exists. Two made at once would each run the program's code
             * from the one call, and the second would wait on the first.
             *
             * @param {number} index
             * @returns {any}
             */
            const createFrom = index=>{
                if (index >= makeable.length)
                {
                    return 0;
                }
                const control = makeable[index];
                // A class the program registered is the program's, procedure and
                // all: a template names its own controls this way, and one of
                // them keeps its state in the extra bytes and sets it up in
                // WM_CREATE like a window made any other way. A system class's
                // procedure is the window manager's, and is told WM_CREATE the
                // same way.
                const cls = classNamed(control.className);
                // A control is a child of the dialog whatever its template
                // says, told nothing of its parent's creation, and a border
                // is drawn as a sunken edge.
                const style = ((control.style | WS_CHILD) & ~(WS_POPUP | WS_BORDER)) >>> 0;
                const extended = (control.exStyle | WS_EX_NOPARENTNOTIFY
                    | ((control.style & WS_BORDER) !== 0 ? WS_EX_CLIENTEDGE : 0)) >>> 0;
                const placed = {
                    x: acrossFor(control.x, cell),
                    y: downFor(control.y, cell),
                    width: acrossFor(control.width, cell),
                    height: downFor(control.height, cell),
                };
                const record = makeWindow({
                    className: control.className,
                    thread,
                    title: control.title,
                    style,
                    exStyle: extended,
                    parent: dialog.hwnd,
                    instance: instance >>> 0,
                    id: control.id,
                    wndProc: cls ? cls.wndProc : 0,
                    ...placed,
                    ...(cls
                        ? { extra: new DataView(new ArrayBuffer(Math.max(cls.windowExtra, 0))) }
                        : {}),
                });
                // The template's default push button is the dialog's default id
                // until DM_SETDEFID names another.
                if (record.className === 'Button'
                    && (record.style & BS_TYPEMASK) === BS_DEFPUSHBUTTON)
                {
                    dialog.defaultId = control.id & 0xffff;
                }
                controls.push(record);
                // The class is in the template, not in guest memory, so the
                // CREATESTRUCT does not name it: a procedure that reads it
                // there finds NULL. The ceiling on this.
                return after(record.wndProc !== 0 ? announce(record, [extended, 0,
                    control.createName, style, placed.x, placed.y, placed.width, placed.height,
                    dialog.hwnd, control.id, instance >>> 0, control.data], false, thread) : 0,
                ()=>after(picture(record, control, instance >>> 0, thread),
                    ()=>createFrom(index + 1)));
            };
            // Every control is told the dialog's font once it exists and has
            // set itself up, as the dialog manager tells it: before
            // WM_INITDIALOG, and after the program's own WM_CREATE.
            // One control at a time, for the reason they are made one at a time.
            /** @param {number} index @returns {any} */
            const setFonts = (index = 0)=>(font === 0 || index >= controls.length ? 0
                : after(host.send(controls[index].hwnd, WM_SETFONT, font, 0, thread),
                    ()=>setFonts(index + 1)));
            const initialise = ()=>{
                host.created?.(dialog.hwnd);
                // Sent, not posted: a program that creates a dialog and then reads
                // a control its procedure was to fill in is entitled to find it
                // filled, so the call does not return until the procedure has run.
                const answered = host.send(dialog.hwnd, WM_INITDIALOG,
                    // The control that takes the focus unless the procedure says
                    // otherwise: the first that stops the Tab key.
                    nextTabStop(dialog, 0, true)?.hwnd ?? 0, param.lParam, thread, false,
                    param.wide);
                return after(answered, ()=>{
                    // A template that said WS_VISIBLE is shown only now, after the
                    // procedure has had its say. A procedure that ended the dialog
                    // from WM_INITDIALOG has left nothing to show.
                    const standing = live(dialog.hwnd);
                    if (wantsVisible && !modal && standing && !standing.dialogEnded)
                    {
                        return after(host.show?.(dialog.hwnd, thread) ?? 0, ()=>dialog.hwnd);
                    }
                    return dialog.hwnd;
                });
            };
            // WM_INITDIALOG comes after every control exists and has been told
            // so; a procedure that talks to a control from there expects the
            // control to have set itself up.
            return after(after(createFrom(0), ()=>setFonts()), initialise);
        };
        return after(announce(dialog, [exStyle, 0, 0, dialog.style, x, y, width, height,
            parent >>> 0, 0, instance >>> 0, createParam], false, thread),
        (/** @type {number} */ made)=>(made === 0 ? 0 : build()));
    };

    /**
     * @param {number | Promise<number>} created
     * @param {(hwnd: number) => any} then
     */
    const once = (created, then)=>(typeof (/** @type {any} */ (created))?.then === 'function'
        ? /** @type {Promise<number>} */ (created).then(then)
        : then(/** @type {number} */ (created)));

    const { nextTabStop, nextGroupItem } = createTabWalk({ children: host.children,
        recordOf: hwnd=>windows.get(hwnd) });

    /** @param {number} hwnd @param {number} dialog  Whether hwnd is the dialog or inside it. */
    const within = (hwnd, dialog)=>{
        for (let at = windows.get(hwnd); at; at = windows.get(at.parent))
        {
            if (at.hwnd === dialog)
            {
                return true;
            }
        }
        return false;
    };

    /**
     * What Enter means: the id DM_SETDEFID chose, else the default push
     * button's, else IDOK.
     *
     * @param {number} dialog @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const defaultButton = (dialog, thread)=>after(host.send(dialog, DM_GETDEFID, 0, 0, thread),
        answer=>{
            if ((answer >>> 16) === DC_HASDEFID)
            {
                return answer & 0xffff;
            }
            const marked = host.children(live(dialog)).find(record=>
                record.className === 'Button'
                && (record.style & BS_TYPEMASK) === BS_DEFPUSHBUTTON);
            return marked ? marked.id : IDOK;
        });

    /**
     * Sends the dialog the command a button would have sent on a click.
     *
     * @param {number} dialog @param {number} id @param {unknown} [thread]
     */
    const command = (dialog, id, thread)=>host.send(dialog, WM_COMMAND,
        (BN_CLICKED << 16 | id & 0xffff) >>> 0, controlOf(dialog, id)?.hwnd ?? 0, thread);

    /**
     * The keyboard half of the dialog manager, as IsDialogMessage does it:
     * Enter clicks the default button -- or the push button with the focus
     * -- Escape is IDCANCEL, Tab moves the focus, unless the control with
     * the focus asked to see the key itself.
     *
     * @param {number} dialog
     * @param {{ hwnd: number, message: number, wParam: number, lParam: number,
     *     time?: number, x?: number, y?: number }} message
     * @param {unknown} [thread]
     * @returns {number | Promise<number> | null}  null when the message is not
     *     the dialog manager's; otherwise what was done with it.
     */
    const dialogKey = (dialog, message, thread)=>{
        const record = live(dialog);
        if (!record || !within(message.hwnd, dialog))
        {
            return null;
        }
        if (message.message !== WM_KEYDOWN && message.message !== WM_CHAR)
        {
            return null;
        }
        const key = message.wParam >>> 0;
        if (key !== VK_RETURN && key !== VK_ESCAPE && key !== VK_TAB)
        {
            return null;
        }
        const focused = host.focus();
        // The control is asked with the message itself, as Windows asks it:
        // a control that answers its own keys in a dialog (a multi-line edit)
        // learns from that lParam that it is in one.
        const layouts = userLayouts(host.pointerSize);
        const lent = focused !== 0 && within(focused, dialog)
            ? host.allocate?.(layouts.MSG.SIZE) ?? 0 : 0;
        if (lent !== 0)
        {
            writeMessage(guest, lent, { x: 0, y: 0, time: 0, ...message }, layouts);
        }
        const asked = focused !== 0 && within(focused, dialog)
            ? after(host.send(focused, WM_GETDLGCODE, key, lent, thread), code=>{
                if (lent !== 0)
                {
                    host.release?.(lent);
                }
                return code;
            })
            : 0;
        return after(asked, code=>{
            const wants = code >>> 0;
            if ((wants & DLGC_WANTALLKEYS) !== 0
                || (key === VK_TAB && (wants & DLGC_WANTTAB) !== 0))
            {
                return null;
            }
            // The character that follows a key the manager took is taken too,
            // or an edit with the focus would type a tab.
            if (message.message === WM_CHAR)
            {
                return 1;
            }
            if (key === VK_TAB)
            {
                const next = nextTabStop(record, focused, !host.keyDown(VK_SHIFT));
                if (!next)
                {
                    return 1;
                }
                // Tabbing into an edit selects its text, which is what the
                // control asks for with DLGC_HASSETSEL; tabbing onto a push
                // button makes it the one Enter presses.
                return after(host.setFocus(next.hwnd, thread), ()=>{
                    host.markDefault?.(record, next.hwnd);
                    return after(host.send(next.hwnd, WM_GETDLGCODE, 0, 0, thread), asks=>after(
                        ((asks >>> 0) & DLGC_HASSETSEL) !== 0
                            ? host.send(next.hwnd, EM_SETSEL, 0, -1 >>> 0, thread) : 0,
                        ()=>1));
                });
            }
            if (key === VK_ESCAPE)
            {
                return after(command(dialog, IDCANCEL, thread), ()=>1);
            }
            // Enter: the push button with the focus when it is the default --
            // tabbing onto one makes it so -- and the default id otherwise.
            if ((wants & DLGC_BUTTON) !== 0 && (wants & DLGC_DEFPUSHBUTTON) !== 0)
            {
                return after(host.send(focused, BM_CLICK, 0, 0, thread), ()=>1);
            }
            // A default button that is disabled presses nothing (dialog.c
            // test_DisabledDialogTest: Enter with the OK button disabled does
            // not end the dialog).
            return after(defaultButton(dialog, thread), id=>{
                const button = controlOf(dialog, id);
                return button && (button.style & WS_DISABLED) !== 0 ? 1
                    : after(command(dialog, id, thread), ()=>1);
            });
        });
    };

    /**
     * IsDialogMessage in either encoding.
     *
     * @param {number} dialog
     * @param {{ hwnd: number, message: number, wParam: number, lParam: number, time: number,
     *     unicode?: boolean }} message
     * @param {number} [msg]  where the program's MSG is, for the message filter hooks
     * @returns {number | Promise<number>}
     */
    const isDialogMessage = (dialog, message, msg = 0)=>{
        const thread = host.callerThread?.();
        // The message filter hooks hear the message first, for a dialog that
        // is a window, whichever window the message is for, and one that
        // takes it has it processed (Wine's dialog.c test_IsDialogMessage).
        const filtered = msg === 0 || !live(dialog) ? 0
            : host.msgFilter?.(msg, MSGF_DIALOGBOX, thread) ?? 0;
        return after(filtered, hooked=>(hooked !== 0 ? 1 : isDialogMessageOf(dialog, message,
            thread)));
    };

    /**
     * IsDialogMessage past the message filter hooks.
     *
     * @param {number} dialog @param {any} message @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const isDialogMessageOf = (dialog, message, thread)=>{
        if (!live(dialog) || !within(message.hwnd, dialog))
        {
            return 0;
        }
        return after(dialogKey(dialog, message, thread), taken=>{
            if (taken !== null)
            {
                return 1;
            }
            host.translate?.(message);
            return after(deliver({ x: 0, y: 0, ...message }, thread), ()=>1);
        });
    };

    /**
     * A static that shows a picture loads it from the module whose template
     * made it, by the name the template gives as its title -- as the static's
     * own WM_CREATE does on Windows, where that name is the window's text.
     *
     * @param {any} record @param {{ image: number }} control @param {number} instance
     * @param {unknown} thread
     * @returns {number | Promise<number>}
     */
    const picture = (record, control, instance, thread)=>{
        const kind = record.style & SS_TYPEMASK;
        if (record.className !== 'Static' || (kind !== SS_BITMAP && kind !== SS_ICON)
            || control.image === 0 || !host.loadImage)
        {
            return 0;
        }
        const type = kind === SS_BITMAP ? IMAGE_BITMAP : IMAGE_ICON;
        return after(host.loadImage(instance, control.image, type), image=>(image === 0 ? 0
            : host.send(record.hwnd, STM_SETIMAGE, type, image, thread)));
    };

    /**
     * The modal loop: the dialog's thread pumps until EndDialog ends the
     * dialog, which the loop then destroys, and what EndDialog was given is
     * the answer.
     *
     * A WM_QUIT retrieved here ends the dialog and is put back, because the
     * quit belongs to the loop outside this one, which has not seen it yet.
     *
     * @param {number} hwnd
     * @param {unknown} thread  Whose loop it is, read when its call was made:
     *     afterwards the thread on the processor may be another, and every
     *     delivery below has to name this one.
     * @param {ModalHook} [first]
     * @param {number} [owner]  Told WM_ENTERIDLE each time the queue runs dry.
     * @returns {Promise<number>}
     */
    const runModal = async(hwnd, thread, first, owner = 0)=>{
        const record = windows.get(hwnd);
        if (!record)
        {
            return 0;
        }
        // Destroyed while it was being made, and not by EndDialog: there is
        // no dialog to run, as though it could not be made.
        if (record.destroyed && record.dialogResult === undefined)
        {
            return DIALOG_FAILED;
        }
        // A modal dialog is shown by its loop whether or not its template
        // says WS_VISIBLE - most templates leave the bit off and rely on this -
        // and only once the queue first runs dry: what WM_INITDIALOG posted
        // finds it still hidden (dialog.c test_focus). One its WM_INITDIALOG
        // already ended is not shown at all.
        let shown = (record.style & WS_VISIBLE) !== 0;
        // The mouse capture is let go of as the modal loop starts, whichever
        // window held it: what WM_INITDIALOG still saw held is free by the
        // first message the loop takes (Wine's dialog.c test_capture_release;
        // a modeless dialog leaves it).
        host.releaseCapture?.();
        // Unattended, a dialog waiting for input is put to whoever answers for
        // the run, and the button chosen is pressed as a click presses it; one
        // that stays up after a few presses is left.
        let presses = 0;
        let idleTold = false;
        while (!record.destroyed && !record.dialogEnded)
        {
            // The program's own loop would have been GetMessage, and what
            // that does as it takes a message the dialog's loop does too.
            // Looked at without waiting until the dialog is shown.
            const entry = shown && host.take ? await host.take(thread)
                : host.queue.peek({ hwnd: ANY_WINDOW, first: 0, last: 0, remove: true,
                    thread: threadIdOf(thread) });
            if (!entry && !shown)
            {
                shown = true;
                await host.show?.(hwnd, thread);
                continue;
            }
            if (!entry)
            {
                // Once each time the queue runs dry: the owner may end the
                // dialog from there.
                if (!idleTold && (record.style & DS_NOIDLEMSG) === 0 && live(owner))
                {
                    idleTold = true;
                    await host.send(owner, WM_ENTERIDLE, MSGF_DIALOGBOX, hwnd, thread);
                    continue;
                }
                const children = host.children(record);
                const pushButtons = children.filter(child=>child.className === 'Button'
                    && (child.style & BS_TYPEMASK) <= BS_DEFPUSHBUTTON);
                // A dialog that offers no way on but Cancel - a "please
                // wait" or a progress dialog - is waiting on its own work,
                // which ends it, and not on a person: a person watching
                // would let it be.
                const waitsOnItself = pushButtons.every(child=>(child.id & 0xffff) === IDCANCEL);
                if (host.unattended && presses < UNATTENDED_PRESSES && !waitsOnItself)
                {
                    presses++;
                    const id = await defaultButton(hwnd, thread);
                    const buttons = pushButtons.map(child=>({ id: child.id & 0xffff,
                        label: String(child.title).replace('&', ''),
                        default: child.id === id }));
                    const chosen = await (host.answer?.({
                        kind: 'dialog',
                        title: record.title,
                        text: children.filter(child=>child.className === 'Static' && child.title)
                            .map(child=>child.title).join('\n'),
                        buttons: buttons.length > 0
                            ? buttons : [{ id, label: 'OK', default: true }],
                    }) ?? id);
                    await command(hwnd, chosen, thread);
                    continue;
                }
                await host.idle();
                continue;
            }
            idleTold = false;
            if (entry.message === WM_QUIT)
            {
                host.queue.postQuit(entry.wParam | 0, threadIdOf(thread));
                await destroyWindow(hwnd, thread);
                break;
            }
            if (first && await first(entry, (target, message, wParam, lParam)=>
                host.send(target, message, wParam, lParam, thread)))
            {
                continue;
            }
            const taken = dialogKey(hwnd, entry, thread);
            if (taken !== null)
            {
                await taken;
            }
            else
            {
                // The loop is the program's message loop for as long as the
                // dialog is up, so it translates as one does: a key press the
                // dialog manager left alone becomes the character an edit
                // types.
                host.translate?.(entry);
                await deliver(entry, thread);
            }
            // Destroyed by a message it was handed rather than ended, the
            // dialog has no answer.
            if (record.destroyed && !record.dialogEnded)
            {
                return 0;
            }
        }
        // The owner is not enabled here: EndDialog enables it, and a dialog
        // ended any other way -- a WM_QUIT, DestroyWindow from the owner's
        // WM_ENTERIDLE -- leaves it as it is, and answers IDOK.
        if (!record.destroyed)
        {
            await destroyWindow(hwnd, thread);
        }
        return record.dialogResult ?? IDOK;
    };

    /**
     * Whom a modal dialog takes input away from: the window it was given or,
     * for a child, the first window above it that is not one, as only such a
     * window can own another. Named once, by the call: WM_ENTERIDLE keeps
     * going to it however the dialog is moved meanwhile.
     *
     * @param {number} parent
     */
    const modalOwner = parent=>{
        let owner = live(parent);
        while (owner && (owner.style & (WS_CHILD | WS_POPUP)) === WS_CHILD)
        {
            const above = live(owner.parent);
            if (!above)
            {
                break;
            }
            owner = above;
        }
        return owner;
    };

    /**
     * DialogBox, however the template came: the owner is disabled before the
     * dialog exists -- its WM_INITDIALOG finds it so -- and the dialog is
     * made the owner's, a child one included. Only EndDialog enables the
     * owner again, or the dialog failing to be made.
     *
     * @param {number} instance @param {number} template @param {number} parent
     * @param {number} dialogFunc @param {number} initParam @param {boolean} [unicode]
     * @returns {number | Promise<number>}
     */
    const dialogBox = (instance, template, parent, dialogFunc, initParam, unicode = false)=>{
        // "If the function fails because the hWndParent parameter is
        // invalid, the return value is zero" (DialogBoxParam's documentation).
        if ((parent >>> 0) !== 0 && !live(parent >>> 0))
        {
            host.setLastError?.(ERROR_INVALID_WINDOW_HANDLE);
            return 0;
        }
        const thread = host.callerThread?.();
        const owner = modalOwner(parent);
        const disabled = owner && (owner.style & WS_DISABLED) === 0 ? owner.hwnd : 0;
        /** @param {boolean} on */
        const enable = on=>(disabled !== 0 ? host.enable?.(disabled, on, thread) ?? 0 : 0);
        return once(after(enable(false), ()=>createDialog(instance, template,
            owner ? owner.hwnd : parent, dialogFunc, initParam, unicode, thread, true)),
        hwnd=>(hwnd === 0 ? after(enable(true), ()=>DIALOG_FAILED)
            : runModal(hwnd, thread, undefined, owner?.hwnd ?? 0)));
    };

    options.modalLoop?.(runModal);

    /**
     * The address of a dialog template named in a module's resources, or zero.
     * The bytes are where the loader mapped them, so nothing is copied.
     *
     * @param {number} instance @param {number} name
     */
    const templateAddress = (instance, name, wide = false)=>{
        const raw = wholeAddress(name);
        const key = raw < MAX_INTEGER_RESOURCE ? raw : readText(host, raw, wide, MAX_RESOURCE_NAME);
        const found = /** @type {{ rva: number } | null} */ (
            host.findResource?.(instance >>> 0, RT_DIALOG, key) ?? null);
        const base = host.moduleBase?.(instance >>> 0) ?? 0;
        return found && base !== 0 ? base + found.rva : 0;
    };

    return {
        CreateDialogIndirectParamA: {
            sig: 'HWND CreateDialogIndirectParamA(HINSTANCE hInstance, '
                + 'LPCDLGTEMPLATEA lpTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
                + 'LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam])=>
                createDialog(instance, template, parent, dialogFunc, initParam),
        },

        /**
         * The same dialog, named in the module's resources rather than
         * pointed at: the template is found where the image was mapped and
         * read in place.
         */
        CreateDialogParamA: {
            sig: 'HWND CreateDialogParamA(HINSTANCE hInstance, LPCSTR lpTemplateName, '
                + 'HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, name, parent, dialogFunc, initParam])=>
                createDialog(instance, templateAddress(instance, name), parent, dialogFunc,
                    initParam),
        },

        /**
         * The modal form: the same dialog, and this call does not return until
         * the dialog has ended.
         */
        DialogBoxIndirectParamA: {
            sig: 'INT_PTR DialogBoxIndirectParamA(HINSTANCE hInstance, '
                + 'LPCDLGTEMPLATEA hDialogTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
                + 'LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam])=>
                dialogBox(instance, template, parent, dialogFunc, initParam),
        },

        DialogBoxParamA: {
            sig: 'INT_PTR DialogBoxParamA(HINSTANCE hInstance, LPCSTR lpTemplateName, '
                + 'HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, name, parent, dialogFunc, initParam])=>
                dialogBox(instance, templateAddress(instance, name), parent, dialogFunc,
                    initParam),
        },

        /**
         * The two calls the A and W forms are made of: a flags of zero is
         * the Unicode dialog, any other (DLG_ISANSI) the ANSI one -- which
         * decides what its procedure is handed, not how the template reads.
         */
        CreateDialogIndirectParamAorW: {
            sig: 'HWND CreateDialogIndirectParamAorW(HINSTANCE hInstance, LPCVOID lpTemplate, '
                + 'HWND hWndParent, DLGPROC lpDialogFunc, LPARAM dwInitParam, DWORD flags)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam, flags])=>
                createDialog(instance, template, parent, dialogFunc, initParam,
                    (flags >>> 0) === 0),
        },
        DialogBoxIndirectParamAorW: {
            sig: 'INT_PTR DialogBoxIndirectParamAorW(HINSTANCE hInstance, '
                + 'LPCDLGTEMPLATE hDialogTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
                + 'LPARAM lParamInit, DWORD flags)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam, flags])=>
                dialogBox(instance, template, parent, dialogFunc, initParam, (flags >>> 0) === 0),
        },

        /** HWND CreateDialogIndirectParamW(...), a Unicode dialog. */
        CreateDialogIndirectParamW: {
            sig: 'HWND CreateDialogIndirectParamW(HINSTANCE hInstance, '
                + 'LPCDLGTEMPLATEW lpTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
                + 'LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam])=>
                createDialog(instance, template, parent, dialogFunc, initParam, true),
        },

        CreateDialogParamW: {
            sig: 'HWND CreateDialogParamW(HINSTANCE, LPCWSTR lpTemplateName, HWND, DLGPROC, '
                + 'LPARAM)',
            /** @param {number[]} args */
            handler: ([instance, name, parent, dialogFunc, initParam])=>
                createDialog(instance, templateAddress(instance, name, true), parent, dialogFunc,
                    initParam, true),
        },

        /** INT_PTR DialogBoxIndirectParamW(...), modal and Unicode. */
        DialogBoxIndirectParamW: {
            sig: 'INT_PTR DialogBoxIndirectParamW(HINSTANCE hInstance, '
                + 'LPCDLGTEMPLATEW hDialogTemplate, HWND hWndParent, DLGPROC lpDialogFunc, '
                + 'LPARAM dwInitParam)',
            /** @param {number[]} args */
            handler: ([instance, template, parent, dialogFunc, initParam])=>
                dialogBox(instance, template, parent, dialogFunc, initParam, true),
        },

        DialogBoxParamW: {
            sig: 'INT_PTR DialogBoxParamW(HINSTANCE, LPCWSTR lpTemplateName, HWND, DLGPROC, '
                + 'LPARAM)',
            /** @param {number[]} args */
            handler: ([instance, name, parent, dialogFunc, initParam])=>
                dialogBox(instance, templateAddress(instance, name, true), parent, dialogFunc,
                    initParam, true),
        },

        /**
         * The dialog class's own procedure, which a program's own dialog
         * class is built on: the message goes to the dialog procedure in
         * DWLP_DLGPROC first, and what that answers FALSE gets the default --
         * the background, the default button, the focus passed to a control,
         * WM_CLOSE as Cancel.
         */
        DefDlgProcA: {
            sig: 'LRESULT DefDlgProcA(HWND hDlg, UINT Msg, WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [hwnd, message] = args;
                const record = windows.get(hwnd >>> 0);
                if (!record)
                {
                    return 0;
                }
                return host.defDlgProc(record, {
                    hwnd: hwnd >>> 0, message: message >>> 0, ...messageOf(args, 2, 3),
                }, host.callerThread?.());
            },
        },

        /**
         * The dialog procedure hears the message as it was given, whatever
         * it reads; the default after it reads the ANSI page, so a wide text
         * reaches it converted and one it fills comes back wide.
         */
        DefDlgProcW: {
            sig: 'LRESULT DefDlgProcW(HWND hDlg, UINT Msg, WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>{
                const [hwnd, message] = args;
                const record = windows.get(hwnd >>> 0);
                if (!record)
                {
                    return 0;
                }
                return host.defDlgProc(record, {
                    hwnd: hwnd >>> 0, message: message >>> 0, ...messageOf(args, 2, 3),
                    unicode: true,
                }, host.callerThread?.());
            },
        },

        /**
         * Nothing is destroyed here, as Windows destroys nothing here: the
         * answer is noted and the dialog hidden, and the loop running it
         * destroys it when it next looks. The procedure that called this is
         * still running when it returns -- often from inside a framework's own
         * procedure for the window, which a destruction underneath it would
         * pull out of its hands.
         */
        EndDialog: {
            sig: 'BOOL EndDialog(HWND hDlg, INT_PTR nResult)',
            /** @param {number[]} args */
            handler: ([hwnd, result])=>{
                const record = live(hwnd);
                if (!record)
                {
                    return 0;
                }
                record.dialogResult = host.guest.pointerSize === 8 ? wholeNumber(result)
                    : lowDword(result) | 0;
                record.dialogEnded = true;
                // The window it belongs to -- its parent, or the owner of one
                // on the desktop -- is enabled, whoever disabled it.
                const above = record.parent !== 0 ? record.parent : record.owner ?? 0;
                const thread = host.callerThread?.();
                return after(live(above) ? host.enable?.(above, true, thread) ?? 0 : 0,
                    ()=>after(host.hide?.(hwnd >>> 0, thread) ?? 0, ()=>1));
            },
        },

        GetDlgItem: {
            sig: 'HWND GetDlgItem(HWND hDlg, int nIDDlgItem)',
            /** @param {number[]} args */
            handler: ([hwnd, id])=>controlOf(hwnd, id)?.hwnd ?? 0,
        },

        /**
         * BM_SETCHECK to the one control, which is all Windows does here. The
         * state is passed through rather than reduced to a boolean, because
         * BST_INDETERMINATE is a third value a three-state button keeps and a
         * program reads back.
         */
        CheckDlgButton: {
            sig: 'BOOL CheckDlgButton(HWND hDlg, int nIDButton, UINT uCheck)',
            /** @param {number[]} args */
            handler: ([hwnd, id, check])=>{
                const control = controlOf(hwnd, id);
                if (!control)
                {
                    return 0;
                }
                return after(programSend(control.hwnd, BM_SETCHECK, check >>> 0, 0), ()=>1);
            },
        },

        /**
         * BM_GETCHECK to the one control, its answer as it is: a three-state
         * button's third state is a value of its own.
         */
        IsDlgButtonChecked: {
            sig: 'UINT IsDlgButtonChecked(HWND hDlg, int nIDButton)',
            /** @param {number[]} args */
            handler: ([hwnd, id])=>{
                const control = controlOf(hwnd, id);
                if (!control)
                {
                    return 0;
                }
                return after(programSend(control.hwnd, BM_GETCHECK, 0, 0),
                    state=>Number(state) >>> 0);
            },
        },

        /**
         * What Windows does, literally: BM_SETCHECK to every control whose
         * identifier is in the range, checked for the one named and cleared
         * for the rest.
         */
        CheckRadioButton: {
            sig: 'BOOL CheckRadioButton(HWND hDlg, int nIDFirstButton, int nIDLastButton, '
                + 'int nIDCheckButton)',
            /** @param {number[]} args */
            handler: ([hwnd, first, last, check])=>{
                const dialog = live(hwnd);
                if (!dialog)
                {
                    return 0;
                }
                const told = host.children(dialog)
                    .filter(record=>(record.id | 0) >= (first | 0) && (record.id | 0) <= (last | 0))
                    .map(record=>programSend(record.hwnd, BM_SETCHECK,
                        (record.id | 0) === (check | 0) ? BST_CHECKED : BST_UNCHECKED, 0));
                return told.some(answer=>typeof answer !== 'number')
                    ? Promise.all(told).then(()=>1)
                    : 1;
            },
        },

        /**
         * The character cell dialogs are laid out against, width in the low
         * word and height in the high: the same cell the templates here are
         * scaled by, so a program doing the arithmetic itself lands where
         * the template did.
         */
        GetDialogBaseUnits: {
            sig: 'LONG GetDialogBaseUnits(void)',
            handler: ()=>{
                const units = baseUnits();
                return ((units.height << 16) | units.width) >>> 0;
            },
        },

        MapDialogRect: {
            sig: 'BOOL MapDialogRect(HWND hDlg, LPRECT lpRect)',
            /** @param {number[]} args */
            handler: ([hwnd, rect])=>{
                const dialog = live(hwnd);
                if (!dialog || wholeAddress(rect) === 0)
                {
                    return 0;
                }
                // The dialog's own font's cell, as its template was scaled
                // by: a program placing a control by hand lands where the
                // template would have put it.
                const cell = unitsFor(dialog.dialogFont ?? 0);
                const units = readRect(guest, wholeAddress(rect));
                writeRect(guest, wholeAddress(rect), {
                    left: acrossFor(units.left, cell),
                    top: downFor(units.top, cell),
                    right: acrossFor(units.right, cell),
                    bottom: downFor(units.bottom, cell),
                });
                return 1;
            },
        },

        GetDlgCtrlID: {
            sig: 'int GetDlgCtrlID(HWND hWnd)',
            /** @param {number[]} args */
            handler: ([hwnd])=>live(hwnd)?.id ?? 0,
        },

        SetDlgItemTextA: {
            sig: 'BOOL SetDlgItemTextA(HWND hDlg, int nIDDlgItem, LPCSTR lpString)',
            /** @param {number[]} args */
            handler: ([hwnd, id, text])=>{
                const control = controlOf(hwnd, id);
                if (!control)
                {
                    return 0;
                }
                return after(programSend(control.hwnd, WM_SETTEXT, 0, wholeAddress(text)), ()=>1);
            },
        },

        /**
         * The buffer is terminated even when there is no control, because the
         * documented failure is a length of zero and a caller that then reads
         * the buffer must find an empty string rather than what was there.
         */
        GetDlgItemTextA: {
            sig: 'UINT GetDlgItemTextA(HWND hDlg, int nIDDlgItem, LPSTR lpString, int cchMax)',
            /** @param {number[]} args */
            handler: ([hwnd, id, out, max])=>{
                const room = max | 0;
                if (wholeAddress(out) === 0 || room <= 0)
                {
                    return 0;
                }
                const control = controlOf(hwnd, id);
                return guest.writeAnsi(wholeAddress(out), control?.title ?? '', room);
            },
        },

        GetDlgItemTextW: {
            sig: 'UINT GetDlgItemTextW(HWND hDlg, int nIDDlgItem, LPWSTR lpString, int cchMax)',
            /** @param {number[]} args */
            handler: ([hwnd, id, out, max])=>{
                const room = max | 0;
                if (wholeAddress(out) === 0 || room <= 0)
                {
                    return 0;
                }
                return writeText(host, wholeAddress(out), controlOf(hwnd, id)?.title ?? '', room,
                    true);
            },
        },

        /**
         * The control's text read as a decimal number: spaces before it are
         * skipped, a minus sign is one only when bSigned says so, and the
         * number ends at the first character that is not a digit. Text with
         * no digits where the number should start, or a number past what an
         * int (signed) or a UINT holds, is the documented failure -- zero,
         * and FALSE in lpTranslated -- so a caller can tell a real zero from
         * none.
         */
        GetDlgItemInt: {
            sig: 'UINT GetDlgItemInt(HWND hDlg, int nIDDlgItem, BOOL *lpTranslated, BOOL bSigned)',
            /** @param {number[]} args */
            handler: ([hwnd, id, translatedOut, signed])=>{
                const control = controlOf(hwnd, id);
                const value = control ? dialogInteger(String(control.title ?? ''), signed !== 0)
                    : null;
                if (wholeAddress(translatedOut) !== 0)
                {
                    guest.setBytes(wholeAddress(translatedOut),
                        Uint8Array.of(value === null ? 0 : 1,
                            0, 0, 0));
                }
                return value ?? 0;
            },
        },

        /**
         * The number as decimal text, a minus sign before it when bSigned
         * reads the value as an int, set as SetDlgItemText sets it: through
         * WM_SETTEXT, so a control that keeps its own text is told.
         */
        SetDlgItemInt: {
            sig: 'BOOL SetDlgItemInt(HWND hDlg, int nIDDlgItem, UINT uValue, BOOL bSigned)',
            /** @param {number[]} args */
            handler: ([hwnd, id, value, signed])=>{
                const control = controlOf(hwnd, id);
                if (!control || !host.allocate)
                {
                    return 0;
                }
                const text = String(signed !== 0 ? value | 0 : value >>> 0);
                const address = host.allocate(text.length + 1);
                if (address === 0)
                {
                    return 0;
                }
                guest.writeAnsi(address, text);
                return after(programSend(control.hwnd, WM_SETTEXT, 0, address), ()=>{
                    host.release?.(address);
                    return 1;
                });
            },
        },

        /**
         * SendMessage to the control with that id; nothing for an id no
         * control has, which is what a control that ignored the message
         * would have answered.
         */
        SendDlgItemMessageA: {
            sig: 'LRESULT SendDlgItemMessageA(HWND hDlg, int nIDDlgItem, UINT Msg, '
                + 'WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>sendToItem(args, false),
        },

        /** With wide text in the message. */
        SendDlgItemMessageW: {
            sig: 'LRESULT SendDlgItemMessageW(HWND hDlg, int nIDDlgItem, UINT Msg, '
                + 'WPARAM wParam, LPARAM lParam)',
            /** @param {number[]} args */
            handler: args=>sendToItem(args, true),
        },

        /**
         * The control Tab would move to from the one named -- the next with
         * WS_TABSTOP, shown and enabled, wrapping round, inside the children
         * it searches through -- or the first from nothing or the dialog
         * itself, before which there is none.
         */
        GetNextDlgTabItem: {
            sig: 'HWND GetNextDlgTabItem(HWND hDlg, HWND hCtl, BOOL bPrevious)',
            /** @param {number[]} args */
            handler: ([hwnd, from, previous])=>{
                const dialog = live(hwnd);
                const start = (from >>> 0) === (hwnd >>> 0) ? 0 : from >>> 0;
                if (!dialog || (start === 0 && (previous >>> 0) !== 0))
                {
                    return 0;
                }
                return nextTabStop(dialog, start, (previous >>> 0) === 0)?.hwnd ?? 0;
            },
        },

        /**
         * The next control in the same group, which is what the arrow keys
         * move between -- inside the children the walk searches through --
         * or the first from nothing or the dialog itself, before which there
         * is none.
         */
        GetNextDlgGroupItem: {
            sig: 'HWND GetNextDlgGroupItem(HWND hDlg, HWND hCtl, BOOL bPrevious)',
            /** @param {number[]} args */
            handler: ([hwnd, from, previous])=>{
                const dialog = live(hwnd);
                const start = (from >>> 0) === (hwnd >>> 0) ? 0 : from >>> 0;
                if (!dialog || (start === 0 && (previous >>> 0) !== 0))
                {
                    return 0;
                }
                return nextGroupItem(dialog, start, (previous >>> 0) === 0)?.hwnd ?? 0;
            },
        },

        /**
         * Enter, Escape and Tab are the dialog manager's; any other message
         * for the dialog or a window inside it is translated and dispatched
         * here, and the answer is TRUE either way -- a caller that goes on to
         * dispatch what it was told was processed would deliver it twice. A
         * message for any other window is FALSE and left to the caller.
         */
        IsDialogMessageA: {
            sig: 'BOOL IsDialogMessageA(HWND hDlg, LPMSG lpMsg)',
            /** @param {number[]} args */
            handler: ([dialog, msg])=>isDialogMessage(dialog >>> 0,
                readMessage(guest, wholeAddress(msg),
                    userLayouts(host.pointerSize)), wholeAddress(msg)),
        },

        /** BOOL IsDialogMessageW(HWND hDlg, LPMSG lpMsg), a wide caller's message. */
        IsDialogMessageW: {
            sig: 'BOOL IsDialogMessageW(HWND hDlg, LPMSG lpMsg)',
            /** @param {number[]} args */
            handler: ([dialog, msg])=>isDialogMessage(dialog >>> 0,
                { ...readMessage(guest, wholeAddress(msg), userLayouts(host.pointerSize)),
                    unicode: true },
                wholeAddress(msg)),
        },
    };
}

/** The layouts a test asserts against, so a change to one is visible. */
export const DIALOG_LAYOUT = Object.freeze({
    DLGTEMPLATE,
    DLGITEMTEMPLATE,
    DS_SETFONT,
    WS_VISIBLE,
    CHAR_WIDTH,
    CHAR_HEIGHT,
    DLU_PER_CHAR_X,
    DLU_PER_CHAR_Y,
    WM_INITDIALOG,
});
