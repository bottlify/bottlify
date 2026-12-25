/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pager, `SysPager`.
 *
 * A window that shows part of one child, scrolled along one axis: across
 * with PGS_HORZ, down otherwise. PGM_SETCHILD names the child; the pager
 * asks its parent how long the child is (PGN_CALCSIZE, the child's own size
 * the default) and puts the child at minus the scroll position, as tall
 * (or wide) as the pager, at once, with SetWindowPos (A267 is withdrawn).
 * PGM_SETPOS scrolls, within the child's length.
 *
 * What the child tells its parent goes through the pager to the pager's
 * parent. The pager asks its parent at creation whether it wants Unicode
 * notifications (WM_NOTIFYFORMAT) and always tells its child it does; to an
 * ANSI parent it hands each notification that carries text in the A form -
 * the A code, the text converted, and what the parent wrote converted back
 * - as Wine's pager test (test_wm_notify) sees Windows do, field by field.
 *
 * What is not here: the scroll buttons, their hot tracking and
 * PGS_AUTOSCROLL.
 */

import { messageAddress } from '../common/pointers.js';
import { WM_CREATE, WM_PAINT, WM_PRINTCLIENT, COLOR_3DFACE } from '../user32/controls.js';
import { encodeAnsi } from '../kernel32/locale.js';
import { NMHDR, notifyWindow, sendNotify } from './notify.js';
import { readText, textPointer, LPSTR_TEXTCALLBACK } from './strings.js';
import {
    HDITEM, HDTEXTFILTER, NMCBEDRAGBEGINA, NMCBEDRAGBEGINW, NMCBEENDEDITA, NMCBEENDEDITW,
    NMCOMBOBOXEX, NMDATETIMEFORMAT, NMDATETIMEFORMATQUERY, NMDATETIMESTRING, NMDATETIMEWMKEYDOWN,
    NMHDDISPINFO, NMHEADER, NMLVDISPINFO, NMLVFINDITEM, NMLVGETINFOTIP, NMPGCALCSIZE,
    NMTBGETINFOTIP, NMTOOLBAR, NMTREEVIEW, NMTTDISPINFOA, NMTTDISPINFOW, NMTVDISPINFO,
    NMTVGETINFOTIP, fieldsIn,
} from './structs.js';
import { fieldOf, fieldsOf } from '../../../system/layout.js';
import { utf16 } from '../common/utf16.js';
import { afterWait } from '../after-wait.js';

/** The class name a program creates the control by. */
export const PAGER_CLASS = 'SysPager';

/** The atom spacing a build without a bridge gives the class's procedure. */
export const PAGER_ATOM = 0x801c;

/** Styles. */
export const PGS_HORZ = 0x0001;

/** Messages, off PGM_FIRST. */
const PGM_FIRST = 0x1400;
const SWP_NOSIZE = 0x0001;
const SWP_NOMOVE = 0x0002;
const SWP_NOZORDER = 0x0004;
const SWP_NOACTIVATE = 0x0010;
const SWP_FRAMECHANGED = 0x0020;
export const PGM_SETCHILD = PGM_FIRST + 1;
const PGM_RECALCSIZE = PGM_FIRST + 2;
const PGM_FORWARDMOUSE = PGM_FIRST + 3;
const PGM_SETBKCOLOR = PGM_FIRST + 4;
const PGM_GETBKCOLOR = PGM_FIRST + 5;
const PGM_SETBORDER = PGM_FIRST + 6;
const PGM_GETBORDER = PGM_FIRST + 7;
export const PGM_SETPOS = PGM_FIRST + 8;
export const PGM_GETPOS = PGM_FIRST + 9;
const PGM_SETBUTTONSIZE = PGM_FIRST + 10;
const PGM_GETBUTTONSIZE = PGM_FIRST + 11;
const PGM_GETBUTTONSTATE = PGM_FIRST + 12;
/**
 * The pager's own message, posted to itself: place the child. Past the
 * pager messages Windows numbers.
 */

/** What the pager tells its parent. */
export const PGN_CALCSIZE = -902;
const PGF_CALCWIDTH = 1;
const PGF_CALCHEIGHT = 2;
/** PGM_GETBUTTONSTATE's answer for a button not shown. */
const PGF_INVISIBLE = 0;

export const WM_NOTIFY = 0x004e;
export const WM_NOTIFYFORMAT = 0x0055;
export const NF_QUERY = 3;
export const NF_REQUERY = 4;
export const NFR_ANSI = 1;
export const NFR_UNICODE = 2;

const WM_SIZE = 0x0005;
const WM_SETFONT = 0x0030;
const WM_GETFONT = 0x0031;
const WM_NCCALCSIZE = 0x0083;
const CLR_DEFAULT = 0xff000000;
/** The scroll buttons' default size: what PGM_GETBUTTONSIZE answers until it is set. */
const BUTTON_SIZE = 12;

/** How a notification's text crosses to an ANSI parent. */
/** Converted to an A copy on the way there. */
const SEND = 0x01;
/** What the parent left converted back into the program's buffer. */
const RECEIVE = 0x02;
/** A null text pointer handed over as an empty string. */
const EMPTY_IF_NULL = 0x04;
/** With the mask's text bit clear, the pointer handed over (and left) null. */
const NULL_IF_NO_MASK = 0x08;
/** An empty buffer of the text's length handed over, whatever the text was. */
const ZERO = 0x10;
/** An item's label being edited or set: both ways, and only with its mask bit. */
const EDITED = SEND | RECEIVE | NULL_IF_NO_MASK;

/**
 * A text of a notification: the structure in it that holds the text, none for the notification
 * itself; its pointer, its buffer's length in characters, and the field and bit that say the
 * text is there; and how it crosses.
 *
 * @typedef {Object} TextField
 * @property {string} [in]
 * @property {string} text @property {string} [max]
 * @property {[string, number]} [said]
 * @property {number} flags
 *
 * @typedef {{ ansi: number, layout: import('../../../system/layout.js').Layout,
 *     fields: TextField[] }} TextNotification
 */

/** An item's text, as TVITEM, LVITEM and COMBOBOXEXITEM alike name it. */
const itemText = (/** @type {string} */ item, /** @type {number} */ flags)=>({ in: item,
    text: 'pszText', max: 'cchTextMax', said: /** @type {[string, number]} */ (['mask', 1]), flags });
/** A tip's text, in the notification itself. */
const tipText = (/** @type {number} */ flags)=>({ text: 'pszText', max: 'cchTextMax', flags });

/**
 * The notifications with text an ANSI parent is given in the A form, by the Unicode code. How
 * each field crosses on Windows is Wine's pager test, test_wm_notify.
 *
 * @type {Map<number, TextNotification>}
 */
const TEXT_NOTIFICATIONS = new Map([
    // CBEN_GETDISPINFO.
    [-807, { ansi: -800, layout: NMCOMBOBOXEX,
        fields: [itemText('ceItem', ZERO | NULL_IF_NO_MASK | RECEIVE)] }],
    // DTN_FORMATQUERY, DTN_WMKEYDOWN and DTN_USERSTRING: a format or a string.
    [-742, { ansi: -755, layout: NMDATETIMEFORMATQUERY,
        fields: [{ text: 'pszFormat', flags: SEND }] }],
    [-744, { ansi: -757, layout: NMDATETIMEWMKEYDOWN,
        fields: [{ text: 'pszFormat', flags: SEND }] }],
    [-745, { ansi: -758, layout: NMDATETIMESTRING,
        fields: [{ text: 'pszUserString', flags: SEND }] }],
    // HDN_GETDISPINFO.
    [-329, { ansi: -309, layout: NMHDDISPINFO, fields: [
        { ...tipText(EMPTY_IF_NULL | SEND | RECEIVE), said: ['mask', 0x0002] }] }],
    // LVN_INCREMENTALSEARCH and LVN_ODFINDITEM.
    [-163, { ansi: -162, layout: NMLVFINDITEM,
        fields: [{ in: 'lvfi', text: 'psz', said: ['flags', 0x0002], flags: SEND }] }],
    [-179, { ansi: -152, layout: NMLVFINDITEM,
        fields: [{ in: 'lvfi', text: 'psz', said: ['flags', 0x0004], flags: SEND }] }],
    // LVN_BEGINLABELEDIT, _ENDLABELEDIT, _GETDISPINFO, _SETDISPINFO.
    ...[[-175, -105, EDITED], [-176, -106, EDITED], [-177, -150, RECEIVE], [-178, -151, EDITED]]
        .map(([code, ansi, flags])=>/** @type {[number, TextNotification]} */ ([code,
            { ansi, layout: NMLVDISPINFO, fields: [itemText('item', flags)] }])),
    // LVN_GETINFOTIP, TBN_GETINFOTIP, TVN_GETINFOTIP.
    [-158, { ansi: -157, layout: NMLVGETINFOTIP, fields: [tipText(SEND | RECEIVE)] }],
    [-719, { ansi: -718, layout: NMTBGETINFOTIP, fields: [tipText(RECEIVE)] }],
    [-414, { ansi: -413, layout: NMTVGETINFOTIP, fields: [tipText(RECEIVE)] }],
    // TBN_GETBUTTONINFO.
    [-720, { ansi: -700, layout: NMTOOLBAR, fields: [
        { text: 'pszText', max: 'cchText', flags: EMPTY_IF_NULL | SEND | RECEIVE }] }],
    // TVN_BEGINLABELEDIT, _ENDLABELEDIT, _GETDISPINFO, _SETDISPINFO.
    ...[[-459, -410, EDITED], [-460, -411, EDITED], [-452, -403, ZERO | RECEIVE],
        [-453, -404, EDITED]]
        .map(([code, ansi, flags])=>/** @type {[number, TextNotification]} */ ([code,
            { ansi, layout: NMTVDISPINFO, fields: [itemText('item', flags)] }])),
    // NMTREEVIEW's two items.
    ...[[-456, -407, 0, SEND], [-457, -408, 0, SEND], [-455, -406, 0, SEND],
        [-454, -405, 0, SEND], [-458, -409, SEND, 0], [-450, -401, SEND, SEND],
        [-451, -402, SEND, SEND]]
        .map(([code, ansi, old, now])=>/** @type {[number, TextNotification]} */ ([code,
            { ansi, layout: NMTREEVIEW, fields: [itemText('itemOld', old),
                itemText('itemNew', now)] }])),
]);

/** The header's notifications whose item is handed over in the A form. */
const HEADER_ITEM_NOTIFICATIONS = new Map([[-326, -306], [-325, -305], [-327, -307],
    [-321, -301], [-320, -300], [-322, -302], [-323, -303], [-328, -308]]);

const CBEN_DRAGBEGINW = -809;
const CBEN_ENDEDITW = -806;
const DTN_FORMATW = -743;
const TTN_GETDISPINFOW = -530;

/**
 * @typedef {import('../user32/controls.js').ControlHost} ControlHost
 * @typedef {import('../user32/controls.js').ControlMessage} ControlMessage
 */

/**
 * Builds the window procedure of a pager.
 *
 * @param {ControlHost} host
 * @param {any} tk  The drawing helpers the system classes share.
 * @returns {(record: any, message: ControlMessage, thread?: unknown)
 *     => number | Promise<number>}
 */
export function createPagerProcedure(host, tk){
    const after = afterWait(host);
    const { guest } = host;
    const { get, put } = fieldsIn(guest);
    const [HEADER, ITEM_NOTE, ITEM, FILTER, ASKED, GIVEN, FORMAT, CALC] = [NMHDR, NMHEADER, HDITEM,
        HDTEXTFILTER, NMTTDISPINFOW, NMTTDISPINFOA, NMDATETIMEFORMAT, NMPGCALCSIZE]
        .map(each=>each.at(guest.pointerSize));

    /**
     * @param {any} record
     * @returns {{ child: number, pos: number, border: number, button: number,
     *     background: number, ansiParent: boolean, extent: number }}
     */
    const state = record=>{
        const held = tk.stateOf(record);
        held.child ??= 0;
        held.pos ??= 0;
        held.border ??= 0;
        held.button ??= BUTTON_SIZE;
        held.background ??= CLR_DEFAULT;
        held.ansiParent ??= false;
        held.extent ??= 0;
        return held;
    };

    /** Whether a text's pointer names one: not NULL and not LPSTR_TEXTCALLBACK. */
    const named = (/** @type {number} */ text)=>text !== 0 && text !== LPSTR_TEXTCALLBACK;

    /** Guest memory, zeroed. @param {number} bytes */
    const block = bytes=>{
        const address = host.allocate?.(Math.max(1, bytes)) ?? 0;
        if (address !== 0)
        {
            guest.fill(address, 0, Math.max(1, bytes));
        }
        return address;
    };

    /** An A copy of a text, in a buffer of at least `room` bytes. @param {string} text */
    const ansiCopy = (text, room = 0)=>{
        const bytes = encodeAnsi(text);
        const address = block(Math.max(bytes.length + 1, room));
        if (address !== 0)
        {
            guest.setBytes(address, bytes);
        }
        return address;
    };

    /**
     * A text converted into a Unicode buffer of `room` characters as
     * MultiByteToWideChar converts it: as much as fits, its terminator only
     * if there is room for it.
     *
     * @param {number} address @param {string} text @param {number} room
     */
    const convertWide = (address, text, room)=>{
        const clipped = text.slice(0, Math.max(0, room));
        const units = clipped.length < room ? `${clipped}\0` : clipped;
        guest.setBytes(address, utf16(units));
    };

    /** A Unicode copy of a text, left for the program to keep. @param {string} text */
    const wideCopy = text=>{
        const address = block((text.length + 1) * 2);
        if (address !== 0)
        {
            convertWide(address, text, text.length + 1);
        }
        return address;
    };

    /** Where the pager's notifications go. @param {any} record */
    const parentOf = record=>notifyWindow(record);

    /**
     * A text field of a notification on its way to an ANSI parent, and back.
     * Returns what undoes it after the parent answered.
     *
     * @param {number} note  the notification @param {TextNotification['layout']} layout
     * @param {TextField} field
     * @returns {() => void}
     */
    const crossText = (note, layout, field)=>{
        const whole = layout.at(guest.pointerSize);
        const part = field.in ? fieldOf(whole, field.in) : null;
        const address = note + (part?.offset ?? 0);
        const table = part?.of?.at(guest.pointerSize) ?? whole;
        const textOf = ()=>textPointer(get(address, table, field.text));
        const setText = (/** @type {number} */ text)=>put(address, table, field.text, text);
        const masked = !field.said
            || (get(address, table, field.said[0]) & field.said[1]) !== 0;
        if (!masked)
        {
            if ((field.flags & NULL_IF_NO_MASK) !== 0)
            {
                setText(0);
            }
            return ()=>{};
        }
        const original = textOf();
        const room = field.max ? get(address, table, field.max) : 0;
        const textual = named(original);
        /** @type {number[]} */
        const made = [];
        let handed = original;
        if (!textual)
        {
            if (original === 0 && (field.flags & EMPTY_IF_NULL) !== 0)
            {
                handed = block(Math.max(1, room));
                made.push(handed);
            }
        }
        else if ((field.flags & ZERO) !== 0)
        {
            handed = block(Math.max(1, room));
            made.push(handed);
        }
        else if ((field.flags & SEND) !== 0)
        {
            handed = ansiCopy(readText(host, original, true), room);
            made.push(handed);
        }
        if (handed !== original)
        {
            setText(handed);
        }
        return ()=>{
            const now = textOf();
            if ((field.flags & RECEIVE) !== 0 && textual && named(now))
            {
                // What the parent left - in the buffer it was given, or a
                // string of its own - in the program's buffer.
                const text = guest.cstr(now, 0x10000);
                convertWide(original, text, room > 0 ? room : text.length + 1);
                setText(original);
            }
            else if (textual && handed !== original && now === handed)
            {
                setText(original);
            }
            made.forEach(at=>host.release?.(at));
        };
    };

    /**
     * NMHEADER's item in the A form, its text and its text filter, while the
     * parent reads it.
     *
     * @param {number} address
     * @returns {() => void}
     */
    const crossHeaderItem = address=>{
        const item = get(address, ITEM_NOTE, 'pitem');
        if (item === 0)
        {
            return ()=>{};
        }
        const copy = block(ITEM.SIZE);
        if (copy === 0)
        {
            return ()=>{};
        }
        guest.copy(copy, item, ITEM.SIZE);
        const mask = get(copy, ITEM, 'mask');
        /** @type {number[]} */
        const made = [copy];
        const text = textPointer(get(copy, ITEM, 'pszText'));
        if ((mask & 0x0002) !== 0 && named(text))
        {
            const ansi = ansiCopy(readText(host, text, true));
            made.push(ansi);
            put(copy, ITEM, 'pszText', ansi);
        }
        const filter = get(copy, ITEM, 'pvFilter');
        const type = get(copy, ITEM, 'type');
        if ((mask & 0x0100) !== 0 && filter !== 0 && (type & 0xf) === 0)
        {
            const filterCopy = block(FILTER.SIZE);
            guest.copy(filterCopy, filter, FILTER.SIZE);
            const filterText = get(filterCopy, FILTER, 'pszText');
            if (filterText !== 0)
            {
                const ansi = ansiCopy(readText(host, filterText, true));
                made.push(ansi);
                put(filterCopy, FILTER, 'pszText', ansi);
            }
            made.push(filterCopy);
            put(copy, ITEM, 'pvFilter', filterCopy);
        }
        put(address, ITEM_NOTE, 'pitem', copy);
        return ()=>{
            put(address, ITEM_NOTE, 'pitem', item);
            made.forEach(at=>host.release?.(at));
        };
    };

    /**
     * A notification with its text inside it, given to the parent as an A copy; the program's
     * own is left as it was.
     *
     * @param {number} address @param {number} ansi
     * @param {import('../../../system/layout.js').Layout[]} layouts  the W form and the A form
     */
    const ansiStructure = (address, ansi, layouts)=>{
        const [from, to] = layouts.map(each=>each.at(guest.pointerSize));
        const copy = block(to.SIZE);
        if (copy === 0)
        {
            return 0;
        }
        guest.copy(copy, address, HEADER.SIZE);
        put(copy, HEADER, 'code', ansi);
        fieldsOf(to).filter(({ kind, count })=>kind !== 'struct' && count === 1)
            .forEach(({ name })=>put(copy, to, name, get(address, from, name)));
        const { count } = /** @type {{ count: number }} */ (fieldOf(to, 'szText'));
        guest.setBytes(copy + to.szText,
            encodeAnsi(readText(host, address + from.szText, true, count)).subarray(0, count - 1));
        return copy;
    };

    /**
     * TTN_GETDISPINFO to an ANSI parent: an NMTTDISPINFOA of its own, its
     * text converted there and what the parent answered converted back -
     * a text the parent pointed at fills szText as far as it holds and is
     * kept whole beside it, a resource id is handed back as it is.
     *
     * @param {any} record @param {number} address @param {unknown} thread
     */
    const tooltipText = (record, address, thread)=>{
        const copy = block(GIVEN.SIZE);
        if (copy === 0)
        {
            return 0;
        }
        /** What follows szText, the same in both. */
        const rest = /** @type {const} */ (['hinst', 'uFlags', 'lParam']);
        guest.copy(copy, address, HEADER.SIZE);
        put(copy, HEADER, 'code', -520);
        guest.setBytes(copy + GIVEN.szText, encodeAnsi(readText(host, address + ASKED.szText, true,
            80)).subarray(0, 79));
        put(copy, GIVEN, 'lpszText', copy + GIVEN.szText);
        rest.forEach(name=>put(copy, GIVEN, name, get(address, ASKED, name)));
        return after(host.send(parentOf(record), WM_NOTIFY, get(address, HEADER, 'idFrom'), copy,
            thread),
        answer=>{
            const text = textPointer(get(copy, GIVEN, 'lpszText'));
            rest.forEach(name=>put(address, ASKED, name, get(copy, GIVEN, name)));
            if (text === copy + GIVEN.szText)
            {
                convertWide(address + ASKED.szText, guest.cstr(text, 80), 80);
                put(address, ASKED, 'lpszText', address + ASKED.szText);
            }
            else if (text !== 0 && text < 0x10000)
            {
                put(address, ASKED, 'lpszText', text);
            }
            else if (text !== 0)
            {
                const whole = guest.cstr(text, 0x10000);
                convertWide(address + ASKED.szText, whole, 80);
                put(address, ASKED, 'lpszText', wideCopy(whole));
            }
            host.release?.(copy);
            return answer;
        });
    };

    /**
     * DTN_FORMAT to an ANSI parent, in its own structure: the format
     * converted, pszDisplay pointed at szDisplay, and afterwards szDisplay
     * converted in place - or, when the parent pointed elsewhere, a Unicode
     * copy of what it pointed at.
     *
     * @param {any} record @param {number} address @param {unknown} thread
     */
    const dateFormat = (record, address, thread)=>{
        const display = address + FORMAT.SIZE;
        const format = get(address, FORMAT, 'pszFormat');
        const ansiFormat = format !== 0 ? ansiCopy(readText(host, format, true)) : 0;
        put(address, HEADER, 'code', -756);
        put(address, FORMAT, 'pszFormat', ansiFormat);
        put(address, FORMAT, 'pszDisplay', display);
        return after(host.send(parentOf(record), WM_NOTIFY, get(address, HEADER, 'idFrom'),
            address, thread), answer=>{
            put(address, FORMAT, 'pszFormat', format);
            host.release?.(ansiFormat);
            const shown = get(address, FORMAT, 'pszDisplay');
            if (shown === display)
            {
                convertWide(display, guest.cstr(display, 64), 64);
            }
            else if (shown !== 0)
            {
                put(address, FORMAT, 'pszDisplay', wideCopy(guest.cstr(shown, 0x10000)));
            }
            return answer;
        });
    };

    /**
     * A child's notification on to the pager's parent: as it is to a parent
     * that takes Unicode or for a code that carries no text, else in the A
     * form.
     *
     * @param {any} record @param {number} wParam @param {number} address @param {unknown} thread
     */
    const forward = (record, wParam, address, thread)=>{
        const held = state(record);
        const to = parentOf(record);
        if (to === 0)
        {
            return 0;
        }
        const code = address !== 0 ? get(address, HEADER, 'code') : 0;
        if (!held.ansiParent || address === 0)
        {
            return host.send(to, WM_NOTIFY, wParam, address, thread);
        }
        if (code === TTN_GETDISPINFOW)
        {
            return tooltipText(record, address, thread);
        }
        if (code === DTN_FORMATW)
        {
            return dateFormat(record, address, thread);
        }
        if (code === CBEN_DRAGBEGINW || code === CBEN_ENDEDITW)
        {
            const drag = code === CBEN_DRAGBEGINW;
            const copy = ansiStructure(address, drag ? -808 : -805, drag
                ? [NMCBEDRAGBEGINW, NMCBEDRAGBEGINA] : [NMCBEENDEDITW, NMCBEENDEDITA]);
            return copy === 0 ? 0 : after(host.send(to, WM_NOTIFY, wParam, copy, thread),
                answer=>{
                    host.release?.(copy);
                    return answer;
                });
        }
        const header = HEADER_ITEM_NOTIFICATIONS.get(code);
        if (header !== undefined)
        {
            put(address, HEADER, 'code', header);
            const undo = crossHeaderItem(address);
            return after(host.send(to, WM_NOTIFY, wParam, address, thread), answer=>{
                undo();
                return answer;
            });
        }
        const spec = TEXT_NOTIFICATIONS.get(code);
        if (!spec)
        {
            return host.send(to, WM_NOTIFY, wParam, address, thread);
        }
        put(address, HEADER, 'code', spec.ansi);
        const undo = spec.fields.map(field=>crossText(address, spec.layout, field));
        return after(host.send(to, WM_NOTIFY, wParam, address, thread), answer=>{
            undo.forEach(step=>step());
            return answer;
        });
    };

    /**
     * PGN_CALCSIZE: the parent asked how long the child is, the child's own
     * size the default; the answer is the length the pager scrolls over.
     *
     * @param {any} record @param {unknown} thread
     */
    const calcSize = (record, thread)=>{
        const held = state(record);
        const child = held.child !== 0 ? host.live(held.child) : null;
        if (!child)
        {
            return 0;
        }
        const across = (record.style & PGS_HORZ) !== 0;
        return after(sendNotify(host, record, parentOf(record), PGN_CALCSIZE, CALC.SIZE, thread,
            address=>{
                put(address, CALC, 'dwFlag', across ? PGF_CALCWIDTH : PGF_CALCHEIGHT);
                put(address, CALC, 'iWidth', child.width);
                put(address, CALC, 'iHeight', child.height);
            }, address=>{
                held.extent = get(address, CALC, across ? 'iWidth' : 'iHeight');
            }), ()=>0);
    };

    /**
     * Lays the pager out again, as Windows' does: its frame recalculated
     * with SWP_FRAMECHANGED - WM_NCCALCSIZE, where it asks its parent for
     * the child's length - then the child placed (Wine's pager test,
     * set_child_seq).
     *
     * @param {any} record @param {unknown} [thread]
     */
    const layout = (record, thread)=>{
        const held = state(record);
        if (held.child === 0 || !host.place)
        {
            return 0;
        }
        return after(host.place(record.hwnd, 0, 0, 0, 0, 0, SWP_NOSIZE | SWP_NOMOVE
            | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED, thread),
        ()=>placeChild(record, thread));
    };

    /**
     * The child at minus the scroll position, as thick as the pager and as
     * long as its parent said, or the pager when that is longer.
     *
     * A child moved without SWP_NOACTIVATE, which tells it WM_CHILDACTIVATE.
     *
     * @param {any} record @param {unknown} [thread]
     */
    const placeChild = (record, thread)=>{
        const held = state(record);
        const child = held.child !== 0 ? host.live(held.child) : null;
        if (!child || !host.place)
        {
            return 0;
        }
        const across = (record.style & PGS_HORZ) !== 0;
        const client = host.clientSize(record);
        const room = across ? client.width : client.height;
        held.pos = Math.max(0, Math.min(held.pos, held.extent - room));
        return host.place(held.child, 0, across ? -held.pos : 0, across ? 0 : -held.pos,
            across ? Math.max(held.extent, room) : client.width,
            across ? client.height : Math.max(held.extent, room), SWP_NOZORDER, thread);
    };

    /**
     * @param {any} record @param {ControlMessage} message @param {unknown} [thread]
     */
    return (record, message, thread)=>{
        const held = state(record);
        const id = message.message >>> 0;
        const wParam = message.wParam >>> 0;
        const lParam = messageAddress(message);
        switch (id){
            case WM_CREATE: {
                const to = parentOf(record);
                return after(to !== 0 ? host.send(to, WM_NOTIFYFORMAT, record.hwnd, NF_QUERY,
                    thread) : NFR_UNICODE, format=>{
                    held.ansiParent = format === NFR_ANSI;
                    return tk.common(record, message, thread);
                });
            }
            case WM_NOTIFYFORMAT:
                // The child is always asked for Unicode; a requery asks the
                // pager's own parent again, whoever sent it.
                if (lParam !== NF_REQUERY)
                {
                    return NFR_UNICODE;
                }
                return after(parentOf(record) !== 0 ? host.send(parentOf(record),
                    WM_NOTIFYFORMAT, record.hwnd, NF_QUERY, thread) : 0, format=>{
                    held.ansiParent = format === NFR_ANSI;
                    return format;
                });
            case WM_NOTIFY:
                return forward(record, wParam, lParam, thread);
            case WM_NCCALCSIZE:
                return after(tk.common(record, message, thread), answer=>after(
                    calcSize(record, thread), ()=>answer));
            case WM_PAINT:
            case WM_PRINTCLIENT:
                return tk.painting(record, message, (/** @type {number} */ hdc)=>{
                    /** @type {any} */ (host.draw)?.fill(hdc, tk.clientRect(record),
                        held.background === CLR_DEFAULT ? tk.color(COLOR_3DFACE)
                            : held.background);
                    return 0;
                });
            case PGM_SETCHILD:
                held.child = lParam;
                held.pos = 0;
                return after(layout(record, thread), ()=>0);
            case PGM_RECALCSIZE:
                return after(layout(record, thread), ()=>0);
            case WM_SIZE:
                return after(placeChild(record, thread), ()=>0);
            case PGM_SETPOS: {
                const pos = Math.max(0, lParam | 0);
                if (pos === held.pos)
                {
                    return 0;
                }
                held.pos = pos;
                return after(layout(record, thread), ()=>0);
            }
            case PGM_GETPOS:
                return held.pos;
            case PGM_SETBORDER: {
                const previous = held.border;
                held.border = Math.max(0, lParam | 0);
                return previous;
            }
            case PGM_GETBORDER:
                return held.border;
            case PGM_SETBUTTONSIZE: {
                const previous = held.button;
                held.button = Math.max(0, lParam | 0);
                return previous;
            }
            case PGM_GETBUTTONSIZE:
                return held.button;
            case PGM_SETBKCOLOR: {
                const previous = held.background;
                held.background = lParam;
                host.invalidate(record);
                return previous === CLR_DEFAULT ? tk.color(COLOR_3DFACE) : previous;
            }
            case PGM_GETBKCOLOR:
                return held.background === CLR_DEFAULT ? tk.color(COLOR_3DFACE) : held.background;
            case PGM_GETBUTTONSTATE:
                return PGF_INVISIBLE;
            case PGM_FORWARDMOUSE:
                return 0;
            // A pager keeps no font: WM_GETFONT answers none whatever it was
            // given (Wine's comctl32 misc test, test_WM_SETFONT).
            case WM_SETFONT:
            case WM_GETFONT:
                return host.defWindowProc(record, message, thread);
            default:
                return tk.common(record, message, thread);
        }
    };
}
