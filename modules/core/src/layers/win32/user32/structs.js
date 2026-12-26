/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The user32 structures, declared once as winuser.h and windef.h declare
 * them (`system/layout.js`): their offsets and sizes at either pointer width
 * are derived from the declaration, so a field read from the wrong place - a
 * plausible-looking value rather than an error - is not a typo in a table.
 *
 * Reading and writing them lives here too, so that the layouts and the code
 * that uses them cannot drift apart.
 */
import { carried, wideParams } from '../common/pointers.js';
import { verifyGuestRange } from '../../../system/port.js';
import {
    POINT, RECT as RECT_LAYOUT, WNDCLASSA as WNDCLASSA_LAYOUT, WNDCLASS_FIELDS, fieldOf, highOf,
    struct, union, read, write,
} from '../../../system/layout.js';

/** @typedef {import('../../../system/layout.js').Table} Table */

/**
 * WNDCLASSEXA. Not WNDCLASSA with two fields bolted on: cbSize comes first, so
 * at 32 bits every other field sits four bytes further along than its classic
 * twin.
 */
const WNDCLASSEXA_LAYOUT = struct([['cbSize', 'u32'], ...WNDCLASS_FIELDS, ['hIconSm', 'handle']]);
/** MSG. Its `pt` member is a POINT inlined at the end, hence two fields here. */
const MSG_LAYOUT = struct([['hwnd', 'handle'], ['message', 'u32'], ['wParam', 'ptr'],
    ['lParam', 'handle'], ['time', 'u32'], ['ptX', 'i32'], ['ptY', 'i32']]);
/**
 * PAINTSTRUCT. The trailing reserved bytes are part of the size a guest
 * allocated, so they are named here even though nothing writes them.
 */
const PAINTSTRUCT_LAYOUT = struct([['hdc', 'handle'], ['fErase', 'i32'],
    ['rcPaint', RECT_LAYOUT], ['fRestore', 'i32'], ['fIncUpdate', 'i32'],
    ['rgbReserved', 'u8', 32]]);
const CREATESTRUCTA_LAYOUT = struct([['lpCreateParams', 'ptr'], ['hInstance', 'ptr'],
    ['hMenu', 'handle'], ['hwndParent', 'handle'], ['cy', 'i32'], ['cx', 'i32'], ['y', 'i32'],
    ['x', 'i32'], ['style', 'i32'], ['lpszName', 'ptr'], ['lpszClass', 'ptr'],
    ['dwExStyle', 'u32']]);
const MDICREATESTRUCT_LAYOUT = struct([['szClass', 'ptr'], ['szTitle', 'ptr'], ['hOwner', 'ptr'],
    ['x', 'i32'], ['y', 'i32'], ['cx', 'i32'], ['cy', 'i32'], ['style', 'u32'], ['lParam', 'ptr']]);
const CLIENTCREATESTRUCT_LAYOUT = struct([['hWindowMenu', 'handle'], ['idFirstChild', 'u32']]);
const CBT_CREATEWNDA_LAYOUT = struct([['lpcs', 'ptr'], ['hwndInsertAfter', 'handle']]);
const WINDOWPOS_LAYOUT = struct([['hwnd', 'handle'], ['hwndInsertAfter', 'handle'],
    ['x', 'i32'], ['y', 'i32'], ['cx', 'i32'], ['cy', 'i32'], ['flags', 'u32']]);
/** CBTACTIVATESTRUCT: whether a click did it, and the window active until now. */
const CBTACTIVATESTRUCT_LAYOUT = struct([['fMouse', 'i32'], ['hWndActive', 'handle']]);
/** MOUSEHOOKSTRUCT: the point on the screen, the window, the hit, the extra word. */
const MOUSEHOOKSTRUCT_LAYOUT = struct([['ptX', 'i32'], ['ptY', 'i32'], ['hwnd', 'handle'],
    ['wHitTestCode', 'u32'], ['dwExtraInfo', 'ptr']]);
/**
 * INPUT, as SendInput reads it: the type, then the union of MOUSEINPUT,
 * KEYBDINPUT and HARDWAREINPUT, whose dwExtraInfo puts it on an eight-byte
 * boundary at 64 bits. The members' fields are named in the INPUT itself, the
 * keyboard's dwFlags and each member's dwExtraInfo by their member.
 */
const INPUT_LAYOUT = struct([['type', 'u32'], [null, union([
    [['dx', 'i32'], ['dy', 'i32'], ['mouseData', 'u32'], ['dwFlags', 'u32'], [null, 'u32'],
        ['mouseExtra', 'ptr']],
    [['wVk', 'u16'], ['wScan', 'u16'], ['keyFlags', 'u32'], [null, 'u32'], ['keyExtra', 'ptr']],
    [[null, 'u32'], [null, 'u16'], [null, 'u16']],
])]]);
/** NCCALCSIZE_PARAMS: three RECTs, then the WINDOWPOS's address. */
const NCCALCSIZE_PARAMS_LAYOUT = struct([['rgrc', RECT_LAYOUT, 3], ['lppos', 'ptr']]);

/** WNDCLASSA at 32 bits (`userLayouts` for a process's width). */
export const WNDCLASSA = WNDCLASSA_LAYOUT.at(4);
/** WNDCLASSEXA at 32 bits. */
export const WNDCLASSEXA = WNDCLASSEXA_LAYOUT.at(4);
/** MSG at 32 bits. */
export const MSG = MSG_LAYOUT.at(4);
/** RECT, in the order a guest reads it back. */
export const RECT = RECT_LAYOUT.at(4);
/** PAINTSTRUCT at 32 bits. */
export const PAINTSTRUCT = PAINTSTRUCT_LAYOUT.at(4);

/**
 * @typedef {Object} UserLayouts
 * @property {4 | 8} pointerSize
 * @property {Table} WNDCLASSA
 * @property {Table} WNDCLASSEXA
 * @property {Table} MSG
 * @property {Table} PAINTSTRUCT
 * @property {Table} CREATESTRUCTA
 * @property {Table} MDICREATESTRUCT
 * @property {Table} CLIENTCREATESTRUCT
 * @property {Table} CBT_CREATEWNDA
 * @property {Table} WINDOWPOS
 * @property {Table} NCCALCSIZE_PARAMS
 * @property {Table} CBTACTIVATESTRUCT
 * @property {Table} MOUSEHOOKSTRUCT
 * @property {Table} INPUT
 */

/** @type {Map<number, UserLayouts>} */
const LAYOUTS = new Map();

/**
 * The structures at a process's pointer width.
 *
 * @param {number} [pointerSize]  4 or 8; 4 by default
 * @returns {UserLayouts}
 */
export function userLayouts(pointerSize = 4){
    const width = pointerSize === 8 ? 8 : 4;
    let layouts = LAYOUTS.get(width);
    if (!layouts)
    {
        layouts = Object.freeze({
            pointerSize: width,
            WNDCLASSA: WNDCLASSA_LAYOUT.at(width),
            WNDCLASSEXA: WNDCLASSEXA_LAYOUT.at(width),
            MSG: MSG_LAYOUT.at(width),
            PAINTSTRUCT: PAINTSTRUCT_LAYOUT.at(width),
            CREATESTRUCTA: CREATESTRUCTA_LAYOUT.at(width),
            MDICREATESTRUCT: MDICREATESTRUCT_LAYOUT.at(width),
            CLIENTCREATESTRUCT: CLIENTCREATESTRUCT_LAYOUT.at(width),
            CBT_CREATEWNDA: CBT_CREATEWNDA_LAYOUT.at(width),
            WINDOWPOS: WINDOWPOS_LAYOUT.at(width),
            NCCALCSIZE_PARAMS: NCCALCSIZE_PARAMS_LAYOUT.at(width),
            CBTACTIVATESTRUCT: CBTACTIVATESTRUCT_LAYOUT.at(width),
            MOUSEHOOKSTRUCT: MOUSEHOOKSTRUCT_LAYOUT.at(width),
            INPUT: INPUT_LAYOUT.at(width),
        });
        LAYOUTS.set(width, layouts);
    }
    return layouts;
}

/**
 * Whether a field is pointer-sized at the table's width: eight bytes at 64
 * bits, its high dword the kind's (`highOf`).
 *
 * @param {Table} layout @param {string} name
 */
const wideField = (layout, name)=>fieldOf(layout, name)?.size === 8;

/**
 * Lays named fields of a structure into `view` at `base`: every one a DWORD
 * as the engine holds it, and a pointer-sized field at 64 bits its high dword
 * after - an address's zero, or its own past 4 GiB, a handle's or an LPARAM's
 * sign, so HWND_TOPMOST is -1 whole.
 *
 * @param {DataView} view @param {number} base
 * @param {Table} layout @param {Record<string, number>} values
 */
export function putFields(view, base, layout, values){
    for (const name in values)
    {
        if (!Object.hasOwn(values, name))
        {
            continue;
        }
        const value = values[name];
        const at = base + layout[name];
        view.setUint32(at, value >>> 0, true);
        if (wideField(layout, name))
        {
            view.setUint32(at + 4, highOf(value,
                /** @type {'ptr' | 'handle'} */ (fieldOf(layout, name)?.kind)), true);
        }
    }
}

/**
 * Writes named fields of a structure in guest memory, each in place: the
 * fields not named are left as they were.
 *
 * @param {StructMemory} memory @param {number} address
 * @param {Table} layout @param {Record<string, number>} values
 */
export function writeFields(memory, address, layout, values){
    for (const name in values)
    {
        if (!Object.hasOwn(values, name))
        {
            continue;
        }
        const value = values[name];
        const at = address + layout[name];
        if (typeof value === 'bigint')
        {
            memory.setIptr(at, value);
            continue;
        }
        memory.set32(at, value);
        if (wideField(layout, name))
        {
            memory.set32(at + 4, highOf(value,
                /** @type {'ptr' | 'handle'} */ (fieldOf(layout, name)?.kind)));
        }
    }
}

/**
 * An MSLLHOOKSTRUCT or KBDLLHOOKSTRUCT put together before its process's width is known: its
 * dwords, then dwExtraInfo in eight bytes (`lowLevelLayout`, windows.js, lays it out).
 *
 * @param {number[]} dwords @param {number | bigint} [extra]
 */
export function lowLevelBytes(dwords, extra = 0){
    const bytes = new Uint8Array(dwords.length * 4 + 8);
    const view = new DataView(bytes.buffer);
    dwords.forEach((value, at)=>view.setUint32(at * 4, value, true));
    view.setBigUint64(dwords.length * 4, BigInt.asUintN(64, BigInt(extra)), true);
    return bytes;
}

/** @typedef {import('../../../system/port.js').Port} StructMemory */

/**
 * @typedef {Object} WindowClassFields
 * @property {number} style
 * @property {number} wndProc
 * @property {number} classExtra
 * @property {number} windowExtra
 * @property {number} instance
 * @property {number} icon
 * @property {number} cursor
 * @property {number} background
 * @property {number} menuName    Pointer, or an ordinal; never dereferenced here.
 * @property {number} className   Pointer to the name the class registers under.
 * @property {number} iconSm      Zero for the classic form, which has no such field.
 */

/**
 * Reads either form of the class structure. The layout decides which fields
 * exist; everything past that is the same set of values, which is why the two
 * registration entry points differ by one argument and nothing else.
 *
 * @param {StructMemory} memory
 * @param {number} address
 * @param {Table} layout  A WNDCLASS or WNDCLASSEX at either width.
 * @returns {WindowClassFields}
 */
export function readWindowClass(memory, address, layout){
    /** @param {number} offset */
    const field = offset=>memory.u32(address + offset);
    /**
     * An address field, whole in a 64-bit structure: a procedure or a name in
     * an image past 4 GiB is not its low dword.
     *
     * @param {string} name
     */
    const address64 = name=>(wideField(layout, name)
        ? field(layout[name]) + memory.u32(address + layout[name] + 4) * 2 ** 32
        : field(layout[name]));
    return {
        style: field(layout.style),
        wndProc: address64('lpfnWndProc'),
        classExtra: field(layout.cbClsExtra) | 0,
        windowExtra: field(layout.cbWndExtra) | 0,
        instance: address64('hInstance'),
        icon: field(layout.hIcon),
        cursor: field(layout.hCursor),
        background: field(layout.hbrBackground),
        menuName: address64('lpszMenuName'),
        className: address64('lpszClassName'),
        iconSm: 'hIconSm' in layout ? field(layout.hIconSm) : 0,
    };
}

/**
 * Fills in a WNDCLASS or a WNDCLASSEX for GetClassInfo(Ex), the layout saying
 * which; cbSize is the caller's and is left as it was. The name pointer it
 * reports back is the one the class was registered with: the guest owns that
 * string, and handing back a pointer into a buffer of ours would outlive
 * nothing it can see.
 *
 * @param {StructMemory} memory
 * @param {number} address
 * @param {WindowClassFields} fields
 * @param {UserLayouts} [layouts]  The process's width; a 32-bit one's by default.
 * @param {Table} [layout]  WNDCLASSA by default.
 */
export function writeWindowClass(memory, address, fields, layouts = userLayouts(4),
    layout = layouts.WNDCLASSA)
{
    writeFields(memory, address, layout, {
        style: fields.style,
        lpfnWndProc: fields.wndProc,
        cbClsExtra: fields.classExtra,
        cbWndExtra: fields.windowExtra,
        hInstance: fields.instance,
        hIcon: fields.icon,
        hCursor: fields.cursor,
        hbrBackground: fields.background,
        lpszMenuName: fields.menuName,
        lpszClassName: fields.className,
        ...'hIconSm' in layout ? { hIconSm: fields.iconSm ?? 0 } : {},
    });
}

/**
 * The window losing activation and whether a click caused the change.
 * @param {StructMemory} memory @param {number} address @param {UserLayouts} layouts
 * @param {boolean} mouse @param {number} active
 */
export function writeActivation(memory, address, layouts, mouse, active){
    const layout = layouts.CBTACTIVATESTRUCT;
    verifyGuestRange(memory, address, layout.SIZE, 'write');
    memory.set32(address + layout.fMouse, mouse ? 1 : 0);
    if (layouts.pointerSize === 8)
    {
        memory.set32(address + layout.fMouse + 4, 0);
    }
    write(memory, address, layout, 'hWndActive', active);
}

/**
 * A WH_MOUSE hook reads the point and the hit in its own process.
 * @param {StructMemory} memory @param {number} address @param {UserLayouts} layouts
 * @param {{ x: number, y: number, hwnd: number }} entry @param {number} hit
 */
export function writeMouseHook(memory, address, layouts, entry, hit){
    const layout = layouts.MOUSEHOOKSTRUCT;
    verifyGuestRange(memory, address, layout.SIZE, 'write');
    memory.set32(address + layout.ptX, entry.x | 0);
    memory.set32(address + layout.ptY, entry.y | 0);
    write(memory, address, layout, 'hwnd', entry.hwnd >>> 0);
    memory.set32(address + layout.wHitTestCode, hit);
    if (layouts.pointerSize === 8)
    {
        memory.set32(address + layout.wHitTestCode + 4, 0);
    }
    write(memory, address, layout, 'dwExtraInfo', 0);
}

/**
 * @typedef {Object} MessageFields
 * @property {number} hwnd
 * @property {number} message
 * @property {number} wParam
 * @property {number} lParam
 * @property {number} time
 * @property {number} x
 * @property {number} y
 * @property {import('../common/pointers.js').WideParams} [wide]
 */

/**
 * @param {StructMemory} memory
 * @param {number} address
 * @param {MessageFields} message
 * @param {UserLayouts} [layouts]  The process's width; a 32-bit one's by default.
 */
export function writeMessage(memory, address, message, layouts = userLayouts(4)){
    const layout = layouts.MSG;
    // Check the destination before the first store. Clear the alignment gap
    // after message at 64 bits. The system owns lPrivate after ptY.
    verifyGuestRange(memory, address, layout.ptY + 4, 'write');
    const wide = layouts.pointerSize === 8;
    write(memory, address, layout, 'hwnd', message.hwnd);
    memory.set32(address + layout.message, message.message);
    if (wide)
    {
        memory.set32(address + layout.message + 4, 0);
    }
    write(memory, address, layout, 'wParam', wide
        ? carried(message.wParam, message.wide?.w) ?? message.wParam : message.wParam);
    // A carried LPARAM supplies both words, even a zero high word for
    // an address above 2 GiB. Only a lone dword widens like a handle.
    const whole = wide ? carried(message.lParam, message.wide?.l) : undefined;
    if (whole !== undefined)
    {
        memory.set64(address + layout.lParam, whole);
    }
    else
    {
        write(memory, address, layout, 'lParam', message.lParam);
    }
    memory.set32(address + layout.time, message.time);
    memory.set32(address + layout.ptX, message.x);
    memory.set32(address + layout.ptY, message.y);
}

/**
 * Reads back the part of a MSG that TranslateMessage and DispatchMessageA act
 * on: the four fields a window procedure takes, and the timestamp, which is
 * what a TIMERPROC takes in their place. The cursor position is the queue's
 * own bookkeeping and nothing here decides anything by it.
 *
 * A field of a 64-bit MSG is read by its low half; a WPARAM or an LPARAM whose
 * high half says more than the dword does is carried beside it (`wide`).
 *
 * @param {StructMemory} memory
 * @param {number} address
 * @param {UserLayouts} [layouts]  The process's width; a 32-bit one's by default.
 * @param {import('../common/text.js').Text} [text]  The caller's: a wide one's message says so.
 * @returns {{ hwnd: number, message: number, wParam: number, lParam: number, unicode?: true,
 *             time: number, wide?: import('../common/pointers.js').WideParams }}
 */
export function readMessage(memory, address, layouts = userLayouts(4), text = undefined){
    const layout = layouts.MSG;
    const wParam = memory.u32(address + layout.wParam);
    const lParam = memory.u32(address + layout.lParam);
    const wide = layouts.pointerSize === 8 ? wideParams(wParam,
        memory.u32(address + layout.wParam + 4), lParam,
        memory.u32(address + layout.lParam + 4)) : undefined;
    /** @type {ReturnType<typeof readMessage>} */
    const found = {
        hwnd: memory.u32(address + layout.hwnd),
        message: memory.u32(address + layout.message),
        wParam,
        lParam,
        // What a TIMERPROC is handed as its tick count when DispatchMessage
        // calls it.
        time: memory.u32(address + layout.time),
    };
    if (wide)
    {
        found.wide = wide;
    }
    if (text?.wide)
    {
        found.unicode = true;
    }
    return found;
}

/**
 * @param {StructMemory} memory
 * @param {number} address
 * @param {{ left: number, top: number, right: number, bottom: number }} rect
 */
export function writeRect(memory, address, rect){
    writeSides(memory, address, rect.left, rect.top, rect.right, rect.bottom);
}

/**
 * A RECT by its sides, no object of them made. @param {StructMemory} memory
 * @param {number} address @param {number} left @param {number} top @param {number} right
 * @param {number} bottom
 */
export function writeSides(memory, address, left, top, right, bottom){
    memory.set32(address, left);
    memory.set32(address + 4, top);
    memory.set32(address + 8, right);
    memory.set32(address + 12, bottom);
}

/** A POINT. @param {StructMemory} memory @param {number} address @param {number} x
 * @param {number} y */
export function writePoint(memory, address, x, y){
    memory.set32(address, x);
    memory.set32(address + 4, y);
}

/** MONITORINFO. cbSize is written by the caller and tells us which it wants. */
const MONITORINFO_FIELDS = /** @type {const} */ ([['cbSize', 'u32'], ['rcMonitor', RECT_LAYOUT],
    ['rcWork', RECT_LAYOUT], ['dwFlags', 'u32']]);
export const MONITORINFO = struct(MONITORINFO_FIELDS).at(4);

/** MONITORINFOEX is MONITORINFO plus a device name. */
export const MONITORINFOEX = struct([...MONITORINFO_FIELDS, ['szDevice', 'tchar', 32]]);

/**
 * DISPLAY_DEVICE. The size the caller declares says which of the two forms it built.
 */
export const DISPLAY_DEVICE = struct([['cb', 'u32'], ['DeviceName', 'tchar', 32],
    ['DeviceString', 'tchar', 128], ['StateFlags', 'u32'], ['DeviceID', 'tchar', 128],
    ['DeviceKey', 'tchar', 128]]);

/**
 * WINDOWINFO. The last two members are WORDs, which is why the structure ends
 * at 60 rather than at a multiple of four fields.
 */
export const WINDOWINFO = struct([['cbSize', 'u32'], ['rcWindow', RECT_LAYOUT],
    ['rcClient', RECT_LAYOUT], ['dwStyle', 'u32'], ['dwExStyle', 'u32'],
    ['dwWindowStatus', 'u32'], ['cxWindowBorders', 'u32'], ['cyWindowBorders', 'u32'],
    ['atomWindowType', 'u16'], ['wCreatorVersion', 'u16']]).at(4);

/** WINDOWPLACEMENT. */
export const WINDOWPLACEMENT = struct([['length', 'u32'], ['flags', 'u32'], ['showCmd', 'u32'],
    ['ptMinPosition', POINT], ['ptMaxPosition', POINT], ['rcNormalPosition', RECT_LAYOUT]]).at(4);

/**
 * DEVMODE. Only the members a display-mode enumeration touches are named: the
 * printer members and the union at 44 are room, and naming a field this layer
 * never reads or writes would suggest it means something here.
 */
export const DEVMODE = struct([['dmDeviceName', 'tchar', 32], ['dmSpecVersion', 'u16'],
    ['dmDriverVersion', 'u16'], ['dmSize', 'u16'], ['dmDriverExtra', 'u16'], ['dmFields', 'u32'],
    // The printer's eight shorts, or the display's dmPosition, then its orientation.
    [null, union([[[null, 'i16', 8]], [[null, 'i32', 2], ['dmDisplayOrientation', 'u32'],
        [null, 'u32']]])],
    // dmColor, dmDuplex, dmYResolution, dmTTOption, dmCollate, dmFormName, dmLogPixels.
    [null, 'i16', 5], [null, 'tchar', 32], [null, 'u16'],
    ['dmBitsPerPel', 'u32'], ['dmPelsWidth', 'u32'], ['dmPelsHeight', 'u32'],
    ['dmDisplayFlags', 'u32'], ['dmDisplayFrequency', 'u32'],
    // dmICMMethod to dmPanningHeight.
    [null, 'u32', 8]]);

/** The dmFields bits this layer fills in. */
export const DM_BITSPERPEL = 0x00040000;
export const DM_PELSWIDTH = 0x00080000;
export const DM_PELSHEIGHT = 0x00100000;
export const DM_DISPLAYFREQUENCY = 0x00400000;

/**
 * @param {StructMemory} memory
 * @param {number} address
 * @returns {{ left: number, top: number, right: number, bottom: number }}
 */
export function readRect(memory, address){
    return {
        left: memory.i32(address + RECT.left),
        top: memory.i32(address + RECT.top),
        right: memory.i32(address + RECT.right),
        bottom: memory.i32(address + RECT.bottom),
    };
}

/** MSGBOXPARAMS in either spelling: its text and caption are pointers, or string ids. */
export const MSGBOXPARAMS = struct([['cbSize', 'u32'], ['hwndOwner', 'handle'],
    ['hInstance', 'handle'], ['lpszText', 'ptr'], ['lpszCaption', 'ptr'], ['dwStyle', 'u32'],
    ['lpszIcon', 'ptr'], ['dwContextHelpId', 'ptr'], ['lpfnMsgBoxCallback', 'ptr'],
    ['dwLanguageId', 'u32']]);
/** ICONINFO, what GetIconInfo fills: the two bitmaps are handles at the process's width. */
export const ICONINFO = struct([['fIcon', 'i32'], ['xHotspot', 'u32'], ['yHotspot', 'u32'],
    ['hbmMask', 'handle'], ['hbmColor', 'handle']]);

/** MENUITEMINFO in either spelling; a program compiled before hbmpItem ends there. */
export const MENUITEMINFO = struct([['cbSize', 'u32'], ['fMask', 'u32'], ['fType', 'u32'],
    ['fState', 'u32'], ['wID', 'u32'], ['hSubMenu', 'handle'], ['hbmpChecked', 'handle'],
    ['hbmpUnchecked', 'handle'], ['dwItemData', 'iptr'], ['dwTypeData', 'ptr'], ['cch', 'u32'],
    ['hbmpItem', 'handle']]);
/** MENUBARINFO, whose last member is two bits: the bar and an item of it have the focus. */
export const MENUBARINFO = struct([['cbSize', 'u32'], ['rcBar', RECT_LAYOUT],
    ['hMenu', 'handle'], ['hwndMenu', 'handle'], ['focused', 'u32']]);
export const TRACKMOUSEEVENT = struct([['cbSize', 'u32'], ['dwFlags', 'u32'],
    ['hwndTrack', 'handle'], ['dwHoverTime', 'u32']]);
export const CURSORINFO = struct([['cbSize', 'u32'], ['flags', 'u32'], ['hCursor', 'handle'],
    ['ptScreenPos', POINT]]);
export const HIGHCONTRAST = struct([['cbSize', 'u32'], ['dwFlags', 'u32'],
    ['lpszDefaultScheme', 'ptr']]);
export const FLASHWINFO = struct([['cbSize', 'u32'], ['hwnd', 'handle'], ['dwFlags', 'u32'],
    ['uCount', 'u32'], ['dwTimeout', 'u32']]);
export const COPYDATASTRUCT = struct([['dwData', 'iptr'], ['cbData', 'u32'], ['lpData', 'ptr']]);
export const BSMINFO = struct([['cbSize', 'u32'], ['hdesk', 'handle'], ['hwnd', 'handle'],
    ['luid', 'u32', 2]]);
export const RAWINPUTDEVICE = struct([['usUsagePage', 'u16'], ['usUsage', 'u16'],
    ['dwFlags', 'u32'], ['hwndTarget', 'handle']]);
export const RAWINPUTHEADER = struct([['dwType', 'u32'], ['dwSize', 'u32'], ['hDevice', 'handle'],
    ['wParam', 'ptr']]);
export const RAWINPUTDEVICELIST = struct([['hDevice', 'handle'], ['dwType', 'u32']]);

/**
 * A structure's fields in guest memory by name, laid out at the process's width. An `iptr` past
 * 2^53 is a bigint, the program's own word, which is kept and handed back and never counted with.
 *
 * @param {StructMemory} memory @param {import('../../../system/layout.js').Layout} layout
 * @returns {{ readonly at: Table, readonly SIZE: number,
 *     get: (address: number, name: string) => number,
 *     put: (address: number, values: Record<string, number>) => void }}  `at`: each field's offset.
 */
export const structIn = (memory, layout)=>{
    const table = layout.at(memory.pointerSize);
    return {
        at: table,
        SIZE: table.SIZE,
        /** @param {number} address @param {string} name @returns {number} */
        get: (address, name)=>/** @type {number} */ (read(memory, address, table, name)),
        /** @param {number} address @param {Record<string, number>} values */
        put: (address, values)=>Object.entries(values)
            .forEach(([name, value])=>write(memory, address, table, name, value)),
    };
};
