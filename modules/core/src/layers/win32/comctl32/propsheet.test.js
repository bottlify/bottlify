/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMessageQueue } from '../user32/messages.js';
import { createWindowFunctions } from '../user32/windows.js';
import { createGdiFunctions } from '../gdi32/functions.js';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import { createSurface, surfaceForDibSection, viewOf } from '../../graphics/gdi/surface.js';
import { createCommonControls } from './controls.js';
import { createComctlFunctions } from './functions.js';
import { decodeAnsi } from '../kernel32/locale.js';
import {
    PSP_USETITLE, PSP_USECALLBACK, PSP_PREMATURE, PSPCB_ADDREF, PSPCB_RELEASE,
    PSPCB_CREATE, PSH_MODELESS, PSH_USECALLBACK, PSH_PROPSHEETPAGE, PSH_WIZARD,
    PSH_NOAPPLYNOW, PSCB_INITIALIZED, PSCB_PRECREATE,
    PSN_SETACTIVE, PSN_KILLACTIVE, PSN_APPLY, PSN_RESET, PSN_QUERYCANCEL,
    PSN_QUERYINITIALFOCUS, PSN_WIZNEXT, PSN_WIZBACK, PSN_WIZFINISH, PSM_SETTITLEA, PSM_SETTITLEW,
    PSM_SETWIZBUTTONS, PSWIZB_BACK, PSWIZB_NEXT, PSWIZB_FINISH, PSBTN_FINISH,
    PSM_SETCURSEL, PSM_REMOVEPAGE, PSM_ADDPAGE, PSM_CHANGED, PSM_UNCHANGED, PSM_QUERYSIBLINGS,
    PSM_PRESSBUTTON, PSM_GETTABCONTROL, PSM_GETCURRENTPAGEHWND, PSM_INSERTPAGE,
    PSM_HWNDTOINDEX, PSM_INDEXTOHWND, PSM_PAGETOINDEX, PSM_INDEXTOPAGE, PSM_IDTOINDEX,
    PSM_INDEXTOID, PSM_ISDIALOGMESSAGE, PSBTN_NEXT, PSBTN_BACK, PSBTN_OK, PSBTN_CANCEL,
    PSBTN_APPLYNOW, PSM_RESTARTWINDOWS, PSM_REBOOTSYSTEM, ID_PSRESTARTWINDOWS, ID_PSREBOOTSYSTEM,
    IDOK, IDCANCEL, IDHELP, IDC_APPLY_BUTTON, IDC_NEXT_BUTTON, IDC_BACK_BUTTON,
    IDC_HEADER_TITLE, IDC_HEADER_SUBTITLE, IDC_SUNKEN_LINEHEADER,
    createPropertySheetFunctions,
} from './propsheet.js';
import { guestOver, recordingGuest } from '../common/guest.fixture.js';
import { testHold } from '../../cache/testing.fixture.js';
import * as structs from './structs.js';
import { testDirectory } from '../user32/directory.fixture.js';

const [PSP, PSH] = [structs.PROPSHEETPAGE.at(4), structs.PROPSHEETHEADER.at(4)];
/** A page's and a sheet's description in their first versions. */
const [PAGE_1, SHEET_1] = [PSP.pszHeaderTitle, PSH.hbmWatermark];

/**
 * The window manager over the real drawing engine with the common controls
 * registered, comctl32 built on its exports, and a program made of
 * procedures on this side: the dispatcher runs whichever one an address
 * names, as the bridge runs the program's. The expectations are those of
 * Wine's comctl32 property sheet tests, which run the same calls against
 * Windows.
 */

const MSG_BUFFER = 0x13000;
const STRINGS = 0x14000;
const PAGES = 0x15000;
const HEADER = 0x16000;
const HANDLES = 0x16100;
const HEAP = 0x20000;
const MODULE = 0x60000;
const HINSTANCE = 0x400000;
const PROCEDURES = 0x700000;
const THREAD = { name: 'main' };

const SCREEN = { width: 1024, height: 768, bitsPerPixel: 32 };

const WM_NCDESTROY = 0x0082;
const WM_INITDIALOG = 0x0110;
const WM_NOTIFY = 0x004e;
const WM_LBUTTONDOWN = 0x0201;
const WM_KEYDOWN = 0x0100;
const VK_TAB = 0x09;
const VK_SHIFT = 0x10;
const VK_CONTROL = 0x11;
const VK_PRIOR = 0x21;
const VK_NEXT = 0x22;
const WM_QUIT = 0x0012;
const DM_GETDEFID = 0x0400;
const DC_HASDEFID = 0x534b;
const DWLP_MSGRESULT = 0;
const GWL_STYLE = -16;
const PM_REMOVE = 1;
const TCM_GETITEMCOUNT = 0x1304;
const TCM_GETITEMRECT = 0x130a;
const TCM_GETCURSEL = 0x130b;

const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CLIPSIBLINGS = 0x04000000;
const WS_CAPTION = 0x00c00000;
const WS_SYSMENU = 0x00080000;
const WS_TABSTOP = 0x00010000;
const DS_3DLOOK = 0x0004;
const DS_SETFONT = 0x0040;
const DS_MODALFRAME = 0x0080;
const DS_CONTEXTHELP = 0x2000;
const ES_MULTILINE = 0x0004;

const EDIT = 0x81;
const STATIC = 0x82;
const IDC_PS_EDIT1 = 1000;
const IDC_PS_EDIT2 = 1001;

/** Page templates by resource id, as Wine's tests name theirs. */
const IDD_PROP_PAGE_INTRO = 100;
const IDD_PROP_PAGE_EDIT = 101;
const IDD_PROP_PAGE_EXIT = 102;
const IDD_PROP_PAGE_BAD_CONTROL = 103;

function fakeMemory(size = 0x80000){
    const bytes = new Uint8Array(size);
    return {
        bytes,
        /** The handlers' guest, over the same bytes. */
        guest: guestOver(bytes),
        /** @param {number} address @param {number} length */
        readMemory: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writeMemory: (address, data)=>bytes.set(data, address),
        /** @param {number} address @param {number} maxLength */
        readCString(address, maxLength){
            let end = address;
            while (end < bytes.length && end - address < maxLength && bytes[end] !== 0)
            {
                end++;
            }
            return decodeAnsi(bytes.subarray(address, end));
        },
        /** @param {number} address @param {string} text */
        putString(address, text){
            for (let index = 0; index < text.length; index++)
            {
                bytes[address + index] = text.charCodeAt(index) & 0xff;
            }
            bytes[address + text.length] = 0;
            return address;
        },
        /** @param {number} address */
        u32: address=>(bytes[address] | bytes[address + 1] << 8 | bytes[address + 2] << 16
            | bytes[address + 3] << 24) >>> 0,
        /** @param {number} address */
        i32: address=>(bytes[address] | bytes[address + 1] << 8 | bytes[address + 2] << 16
            | bytes[address + 3] << 24) | 0,
        /** @param {number} address @param {number} value */
        put32(address, value){
            bytes[address] = value & 0xff;
            bytes[address + 1] = value >>> 8 & 0xff;
            bytes[address + 2] = value >>> 16 & 0xff;
            bytes[address + 3] = value >>> 24 & 0xff;
        },
    };
}

function fakeHandles(){
    /** @type {Map<number, { type: string, object: any }>} */
    const entries = new Map();
    let next = 4;
    return {
        /** @param {string} type @param {any} object */
        open(type, object){
            const handle = next;
            next += 4;
            entries.set(handle, { type, object });
            return handle;
        },
        /** @param {number} handle */
        close(handle){
            entries.delete(handle);
        },
    };
}

/**
 * A dialog template in the old layout, as a resource compiler writes one.
 *
 * @param {{ style: number, cx: number, cy: number, title?: string,
 *     controls?: { atom: number | string, id: number, style: number, x: number, y: number,
 *         cx: number, cy: number }[] }} shape
 *     A control's class is an atom, or a name.
 */
function dialogTemplate(shape){
    /** @type {number[]} */
    const words = [];
    const word = (/** @type {number} */ value)=>words.push(value & 0xffff);
    const dword = (/** @type {number} */ value)=>{
        word(value);
        word(value >>> 16);
    };
    const text = (/** @type {string} */ value)=>{
        [...value].forEach(unit=>word(unit.charCodeAt(0)));
        word(0);
    };
    const controls = shape.controls ?? [];
    dword((shape.style | DS_SETFONT) >>> 0);
    dword(0);
    word(controls.length);
    [0, 0, shape.cx, shape.cy].forEach(value=>word(value));
    word(0);
    word(0);
    text(shape.title ?? '');
    word(8);
    text('MS Shell Dlg');
    for (const control of controls)
    {
        if (words.length % 2 !== 0)
        {
            word(0);
        }
        dword((WS_CHILD | WS_VISIBLE | control.style) >>> 0);
        dword(0);
        [control.x, control.y, control.cx, control.cy, control.id].forEach(value=>word(value));
        if (typeof control.atom === 'string')
        {
            text(control.atom);
        }
        else
        {
            word(0xffff);
            word(control.atom);
        }
        word(0);
        word(0);
    }
    const bytes = new Uint8Array(words.length * 2);
    words.forEach((value, index)=>{
        bytes[index * 2] = value & 0xff;
        bytes[index * 2 + 1] = value >>> 8;
    });
    return bytes;
}

const PAGE_STYLE = WS_POPUP | WS_CAPTION | WS_CLIPSIBLINGS | WS_VISIBLE;

/** The templates the pages below are made from, by resource id. */
const TEMPLATES = new Map([
    [IDD_PROP_PAGE_INTRO, dialogTemplate({ style: PAGE_STYLE, cx: 227, cy: 215,
        title: 'Edit Control Page',
        controls: [{ atom: STATIC, id: 0xffff, style: 0, x: 10, y: 6, cx: 100, cy: 8 }] })],
    [IDD_PROP_PAGE_EDIT, dialogTemplate({ style: PAGE_STYLE, cx: 227, cy: 215,
        title: 'Edit Control Page',
        controls: [
            { atom: EDIT, id: IDC_PS_EDIT1, style: WS_TABSTOP | ES_MULTILINE,
                x: 5, y: 5, cx: 150, cy: 140 },
            { atom: EDIT, id: IDC_PS_EDIT2, style: WS_TABSTOP | ES_MULTILINE,
                x: 5, y: 160, cx: 150, cy: 28 },
        ] })],
    [IDD_PROP_PAGE_EXIT, dialogTemplate({ style: PAGE_STYLE, cx: 227, cy: 215,
        title: 'Exit Page',
        controls: [{ atom: STATIC, id: 0xffff, style: 0, x: 10, y: 6, cx: 170, cy: 8 }] })],
    [IDD_PROP_PAGE_BAD_CONTROL, dialogTemplate({ style: PAGE_STYLE, cx: 100, cy: 100,
        controls: [{ atom: 'invalid class', id: 0xffff, style: 0, x: 0, y: 0, cx: 0, cy: 0 }] })],
]);

/**
 * @typedef {(args: number[]) => number | Promise<number>} Procedure
 */

/**
 * @param {{ modal?: boolean, guest?: boolean }} [options]  With `guest`, the
 *     program's procedures run as the machine runs them: on the one thread,
 *     once the host code that called has let go of it, so each answers
 *     later. A call made while an earlier one has still to begin, or an
 *     answer given while a call made inside it has, is one the machine
 *     cannot follow -- the thread is sent to the newer place and the older
 *     is never run -- and is recorded in `overlaps`.
 */
function setup({ modal = false, guest = false } = {}){
    /** @type {string[]} */
    const overlaps = [];
    /** @type {{ what: string } | null} */
    let waiting = null;
    /** @param {Procedure} procedure @param {number[]} args @returns {any} */
    const run = (procedure, args)=>{
        if (!guest)
        {
            return procedure(args);
        }
        const call = { what: `0x${(args[1] >>> 0).toString(16)} to ${args[0] >>> 0}` };
        if (waiting)
        {
            overlaps.push(`${call.what} made while ${waiting.what} had not begun`);
        }
        waiting = call;
        return new Promise((resolve, reject)=>setImmediate(()=>{
            if (waiting === call)
            {
                waiting = null;
            }
            Promise.resolve(procedure(args)).then(answer=>{
                if (waiting)
                {
                    overlaps.push(`${call.what} answered while ${waiting.what} had not begun`);
                }
                resolve(answer);
            }, reject);
        }));
    };
    const memory = fakeMemory();
    const handles = fakeHandles();
    /** The keys held down, as GetKeyState reads them. @type {Set<number>} */
    const keysDown = new Set();
    // The queue's thread state starts from the keys as they are, as user32's does.
    const queue = createMessageQueue({ keyState: key=>(keysDown.has(key) ? 0x8000 : 0) });
    const desktop = createSurface({ width: SCREEN.width, height: SCREEN.height });
    /** Every procedure and callback the program has, by address. @type {Map<number, Procedure>} */
    const procedures = new Map();
    let nextProcedure = PROCEDURES;
    let heapNext = HEAP;
    let stringNext = STRINGS;
    /** What the window manager hands the machine, a modal loop among it. @type {any} */
    let windowService = null;
    /** @param {number} bytes */
    const allocate = bytes=>{
        const at = heapNext;
        heapNext += (bytes + 15) & ~15;
        return at;
    };
    /** Where each template sits in the module, by resource id. @type {Map<number, number>} */
    const resources = new Map();
    let at = MODULE + 0x100;
    for (const [id, bytes] of TEMPLATES)
    {
        memory.writeMemory(at, bytes);
        resources.set(id, at - MODULE);
        at += (bytes.length + 15) & ~15;
    }

    const gdi = createGdiFunctions({ hold: testHold,
        guest: memory.guest,
        handles,
        surfaces: { allocate, free: ()=>{} },
        screen: SCREEN,
        graphics: {
            createDrawing: options=>createGdiDrawing(options),
            surfaceFor: (dc, bitmap)=>{
                if (dc.kind !== 'memory')
                {
                    return viewOf(desktop, dc.bounds
                        ?? { left: 0, top: 0, right: SCREEN.width, bottom: SCREEN.height });
                }
                return bitmap.bits ? surfaceForDibSection(bitmap, memory.bytes, 0) : null;
            },
        },
    });

    const fns = createWindowFunctions({ directory: testDirectory(),
        guest: memory.guest,
        handles,
        queue,
        screen: SCREEN,
        dispatch: (wndProc, message)=>{
            const procedure = procedures.get(wndProc >>> 0);
            if (procedure)
            {
                return run(procedure, [message.hwnd, message.message, message.wParam,
                    message.lParam]);
            }
            return table.DefWindowProcA.handler(
                [message.hwnd, message.message, message.wParam, message.lParam]);
        },
        callerThread: ()=>THREAD,
        park: ()=>({ parked: true }),
        idle: modal ? ()=>new Promise(resolve=>setImmediate(resolve)) : ()=>new Promise(()=>{}),
        keyState: key=>(keysDown.has(key) ? 0x8000 : 0),
        windowService: service=>{
            windowService = service;
        },
        dc: ()=>({
            /** @param {number} hwnd @param {any} bounds */
            get: (hwnd, bounds = null)=>gdi.windowContext(hwnd, bounds),
            /** @param {number} hwnd @param {number} hdc */
            release: (hwnd, hdc)=>gdi.table.ReleaseDC.handler([hwnd, hdc]),
        }),
        draw: gdi.draw,
        present: ()=>{},
        allocate,
        release: ()=>{},
        registerControls: (controlHost, toolkit, register)=>{
            for (const definition of createCommonControls(controlHost, toolkit))
            {
                register(definition);
            }
        },
    });
    const table = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => any }>} */ (/** @type {unknown} */ (fns));

    const functions = createComctlFunctions({
        guest: memory.guest,
        user32: name=>table[name],
        allocate,
        release: ()=>{},
        call: (entry, args)=>{
            const procedure = procedures.get(entry >>> 0);
            if (!procedure)
            {
                throw new Error(`no callback at 0x${entry.toString(16)}`);
            }
            return run(procedure, /** @type {number[]} */ (args));
        },
        callerThread: ()=>THREAD,
        procedure: (name, handler)=>register(handler),
        modal: (hwnd, options)=>windowService.modalLoop(hwnd, options),
        findResource: (instance, type, name)=>{
            const rva = type === 5 && instance === HINSTANCE && typeof name === 'number'
                ? resources.get(name) : undefined;
            return rva === undefined ? null : { rva };
        },
        moduleBase: instance=>(instance === HINSTANCE ? MODULE : 0),
        loadString: ()=>null,
    });
    const comctl = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => any }>} */ (/** @type {unknown} */ (functions));

    /** A procedure of the program's, at an address of its own. @param {Procedure} handler */
    const register = handler=>{
        const address = nextProcedure;
        nextProcedure += 16;
        procedures.set(address, handler);
        return address;
    };

    /** @param {string} text */
    const string = text=>{
        const address = stringNext;
        stringNext += (text.length + 16) & ~15;
        return memory.putString(address, text);
    };

    /** @param {number[]} args @returns {any} */
    const send = args=>table.SendMessageA.handler(args);

    /** The DWLP_MSGRESULT a dialog procedure answers through. @param {number} hwnd @param {number} value */
    const result = (hwnd, value)=>{
        table.SetWindowLongA.handler([hwnd, DWLP_MSGRESULT, value >>> 0]);
        return 1;
    };

    /**
     * What each page procedure heard, as [page, message or notification].
     * @type {[string, number][]}
     */
    const heard = [];

    /**
     * A page's dialog procedure, which records what it hears and answers a
     * notification with what `answers` says for its code.
     *
     * @param {string} name
     * @param {Record<number, (hwnd: number, notify: number) => number>} [answers]
     * @param {(args: number[]) => void} [also]
     */
    const pageProc = (name, answers = {}, also = ()=>{})=>register(args=>{
        const [hwnd, message, , lParam] = args;
        also(args);
        if (message === WM_NOTIFY)
        {
            const code = memory.i32(lParam + 8);
            heard.push([name, code]);
            const answer = answers[code];
            return answer ? result(hwnd, answer(hwnd, lParam)) : 0;
        }
        if (message === WM_INITDIALOG)
        {
            heard.push([name, message]);
            return 1;
        }
        return 0;
    });

    let descriptionNext = PAGES;
    /**
     * A PROPSHEETPAGEA in memory.
     *
     * @param {{ size?: number, flags?: number, template?: number, title?: string,
     *     proc?: number, lParam?: number, callback?: number, extra?: number[] }} fields
     */
    const description = fields=>{
        const address = descriptionNext;
        descriptionNext += 0x80;
        memory.bytes.fill(0, address, address + 0x80);
        memory.put32(address + PSP.dwSize, fields.size ?? PAGE_1);
        memory.put32(address + PSP.dwFlags, fields.flags ?? 0);
        memory.put32(address + PSP.hInstance, HINSTANCE);
        memory.put32(address + PSP.pszTemplate, fields.template ?? IDD_PROP_PAGE_EDIT);
        memory.put32(address + PSP.pszTitle, fields.title ? string(fields.title) : 0);
        memory.put32(address + PSP.pfnDlgProc, fields.proc ?? 0);
        memory.put32(address + PSP.lParam, fields.lParam ?? 0);
        memory.put32(address + PSP.pfnCallback, fields.callback ?? 0);
        (fields.extra ?? []).forEach((value, index)=>
            memory.put32(address + PAGE_1 + index * 4, value));
        return address;
    };

    /**
     * Descriptions copied end to end, as PSH_PROPSHEETPAGE hands them over.
     *
     * @param {number[]} list
     */
    const descriptions = list=>{
        const base = descriptionNext;
        descriptionNext += 0x400;
        list.forEach((address, index)=>memory.writeMemory(base + index * PAGE_1,
            memory.readMemory(address, PAGE_1)));
        return base;
    };

    /**
     * A PROPSHEETHEADERA in memory, over handles or, with PSH_PROPSHEETPAGE,
     * over descriptions laid end to end.
     *
     * @param {{ flags?: number, parent?: number, caption?: string, pages: number[],
     *     start?: number, callback?: number, descriptions?: number }} fields
     *     `descriptions` is where the descriptions are, and `pages` then only
     *     counts them.
     */
    const header = fields=>{
        memory.bytes.fill(0, HEADER, HEADER + 0x40);
        memory.put32(HEADER + PSH.dwSize, SHEET_1);
        memory.put32(HEADER + PSH.dwFlags, fields.flags ?? 0);
        memory.put32(HEADER + PSH.hwndParent, fields.parent ?? 0);
        memory.put32(HEADER + PSH.hInstance, HINSTANCE);
        memory.put32(HEADER + PSH.pszCaption, string(fields.caption ?? 'test caption'));
        memory.put32(HEADER + PSH.nPages, fields.pages.length);
        memory.put32(HEADER + PSH.nStartPage, fields.start ?? 0);
        memory.put32(HEADER + PSH.pfnCallback, fields.callback ?? 0);
        if (fields.descriptions)
        {
            memory.put32(HEADER + PSH.phpage, fields.descriptions);
        }
        else
        {
            fields.pages.forEach((page, index)=>memory.put32(HANDLES + index * 4, page));
            memory.put32(HEADER + PSH.phpage, HANDLES);
        }
        return HEADER;
    };

    /** @param {number} address @returns {Promise<number>} */
    const createPage = async address=>
        (await comctl.CreatePropertySheetPageA.handler([address])) >>> 0;

    const pump = async()=>{
        for (let guard = 0; guard < 1000; guard++)
        {
            if (table.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 0)
            {
                return;
            }
            table.TranslateMessage.handler([MSG_BUFFER]);
            await table.DispatchMessageA.handler([MSG_BUFFER]);
        }
        throw new Error('the queue never emptied');
    };

    /** @param {number} hwnd */
    const windowRect = hwnd=>{
        const RECT = STRINGS - 0x40;
        table.GetWindowRect.handler([hwnd, RECT]);
        return { left: memory.i32(RECT), top: memory.i32(RECT + 4),
            right: memory.i32(RECT + 8), bottom: memory.i32(RECT + 12) };
    };

    /** @param {number} hwnd */
    const textOf = hwnd=>{
        const BUFFER = STRINGS - 0x200;
        table.GetWindowTextA.handler([hwnd, BUFFER, 256]);
        return memory.readCString(BUFFER, 256);
    };

    /** A top-level window of the program's own, to own a sheet. */
    const makeOwner = async()=>{
        const name = string('owner');
        const CLASS = STRINGS - 0x100;
        [0, register(args=>table.DefWindowProcA.handler(args)), 0, 0, HINSTANCE, 0, 0, 0, 0,
            name].forEach((value, index)=>memory.put32(CLASS + index * 4, value));
        table.RegisterClassA.handler([CLASS]);
        const owner = await table.CreateWindowExA.handler([0, name, name,
            WS_POPUP | WS_CAPTION | WS_VISIBLE, 0, 0, 300, 200, 0, 0, HINSTANCE, 0]);
        await pump();
        return owner;
    };

    /**
     * A key press for a window, handed to the dialog manager the way a
     * modeless sheet's loop hands it: IsDialogMessage, or PSM_ISDIALOGMESSAGE
     * with `sheet`. The keys named are held while it is.
     *
     * @param {number} dialog @param {number} key @param {number[]} [held]
     * @param {boolean} [sheet]
     * @returns {Promise<number>} whether the message was taken
     */
    const press = async(dialog, key, held = [], sheet = false)=>{
        const target = table.GetFocus.handler([]) || dialog;
        [target, WM_KEYDOWN, key, 1].forEach((value, index)=>
            memory.put32(MSG_BUFFER + index * 4, value));
        held.forEach(each=>keysDown.add(each));
        try
        {
            return sheet ? await send([dialog, PSM_ISDIALOGMESSAGE, 0, MSG_BUFFER])
                : await table.IsDialogMessageA.handler([dialog, MSG_BUFFER]);
        }
        finally
        {
            keysDown.clear();
        }
    };

    return { memory, desktop, fns: table, comctl, send, pump, heard, register, pageProc,
        description, descriptions, header, createPage, result, string, windowRect, textOf,
        makeOwner, press, keysDown, overlaps };
}

test('CreatePropertySheetPage copies the description, refuses one older than the first '
    + 'size, and adds a reference only past it; DestroyPropertySheetPage releases it once',
async()=>{
    const context = setup();
    const { memory } = context;
    /** @type {{ hwnd: number, message: number, copy: number }[]} */
    const calls = [];
    const callback = context.register(([hwnd, message, copy])=>{
        calls.push({ hwnd, message, copy });
        return 1;
    });
    const original = context.description({ flags: PSP_USECALLBACK, callback, title: 'Title',
        lParam: 0x1234, extra: [0x4321] });
    for (let size = PAGE_1 - 1; size <= PAGE_1 + 4; size++)
    {
        memory.put32(original + PSP.dwSize, size);
        calls.length = 0;
        const handle = await context.createPage(original);
        if (size < PAGE_1)
        {
            assert.equal(handle, 0, `size ${size} is refused`);
            continue;
        }
        assert.notEqual(handle, 0);
        assert.notEqual(handle, original, 'the handle is a copy');
        assert.deepEqual(calls.map(call=>call.message),
            size > PAGE_1 ? [PSPCB_ADDREF] : [], `size ${size}`);
        if (size === PAGE_1 + 4)
        {
            assert.equal(calls[0].hwnd, 0, 'never with a window');
            assert.equal(calls[0].copy, handle);
            assert.equal(memory.u32(handle + PSP.lParam), 0x1234);
            assert.equal(memory.u32(handle + PAGE_1), 0x4321, 'what follows is kept');
            assert.equal(memory.u32(handle + PSP.pszTitle),
                memory.u32(original + PSP.pszTitle), 'a title not in use stays where it was');
        }
        calls.length = 0;
        assert.equal(await context.comctl.DestroyPropertySheetPage.handler([handle]), 1);
        assert.deepEqual(calls.map(call=>call.message), [PSPCB_RELEASE]);
        assert.equal(await context.comctl.DestroyPropertySheetPage.handler([handle]), 0,
            'and once only');
    }

    memory.put32(original + PSP.dwSize, PAGE_1);
    memory.put32(original + PSP.dwFlags, PSP_USECALLBACK | PSP_USETITLE);
    const titled = await context.createPage(original);
    const title = memory.u32(titled + PSP.pszTitle);
    assert.notEqual(title, memory.u32(original + PSP.pszTitle), 'a title in use is copied');
    assert.equal(memory.readCString(title, 16), 'Title');
});

test('a modeless sheet is its window: the callback hears PSCB_PRECREATE then '
    + 'PSCB_INITIALIZED with the caption set, and the start page is made its child',
async()=>{
    const context = setup();
    /** @type {[number, number, string][]} */
    const told = [];
    let sheetSeen = 0;
    const callback = context.register(([hwnd, message])=>{
        told.push([hwnd, message, hwnd !== 0 ? context.textOf(hwnd) : '']);
        sheetSeen = message === PSCB_INITIALIZED ? hwnd : sheetSeen;
        return 0;
    });
    /** @type {{ parent: number, caption: string, lParam: number }[]} */
    const initial = [];
    const proc = context.pageProc('page', {}, ([hwnd, message, , lParam])=>{
        if (message === WM_INITDIALOG)
        {
            const parent = context.fns.GetParent.handler([hwnd]);
            initial.push({ parent, caption: context.textOf(parent), lParam });
        }
    });
    const page = await context.createPage(context.description({ flags: PSP_USETITLE,
        title: 'page title', proc }));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS | PSH_USECALLBACK, pages: [page], callback })]);
    assert.ok(hwnd > 0, 'the sheet');
    assert.deepEqual(told.map(([, message])=>message), [PSCB_PRECREATE, PSCB_INITIALIZED]);
    assert.equal(told[0][0], 0, 'before there is a window');
    assert.equal(sheetSeen, hwnd);
    assert.equal(told[1][2], 'test caption');
    const style = context.fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0;
    assert.equal(style, (WS_POPUP | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CAPTION | WS_SYSMENU
        | DS_CONTEXTHELP | DS_MODALFRAME | DS_SETFONT | DS_3DLOOK) >>> 0);
    assert.deepEqual(initial, [{ parent: hwnd, caption: 'test caption', lParam: page }],
        'the page is handed its description');
    const current = context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]);
    assert.notEqual(current, 0);
    assert.equal(context.send([hwnd, PSM_HWNDTOINDEX, current, 0]), 0);
    assert.equal(context.send([hwnd, PSM_INDEXTOPAGE, 0, 0]), page);
    assert.equal(context.send([hwnd, PSM_PAGETOINDEX, 0, page]), 0);
    assert.equal(context.send([hwnd, PSM_IDTOINDEX, 0, IDD_PROP_PAGE_EDIT]), 0);
    assert.equal(context.send([hwnd, PSM_INDEXTOID, 0, 0]), IDD_PROP_PAGE_EDIT);
    assert.deepEqual(context.heard.filter(([, code])=>code !== WM_INITDIALOG),
        [['page', PSN_SETACTIVE], ['page', PSN_QUERYINITIALFOCUS]]);
    await context.pump();
});

test('the buttons stand in a row under the tabs, OK, Cancel, Apply and Help from the left',
    async()=>{
        const context = setup();
        const page = await context.createPage(context.description({}));
        const hwnd = await context.comctl.PropertySheetA.handler([context.header({
            flags: PSH_MODELESS, pages: [page] })]);
        const rects = [IDOK, IDCANCEL, IDC_APPLY_BUTTON, IDHELP].map(id=>
            context.windowRect(context.fns.GetDlgItem.handler([hwnd, id])));
        rects.forEach(rect=>assert.equal(rect.top, rects[0].top));
        rects.slice(1).forEach((rect, index)=>assert.ok(rect.left > rects[index].right));
        const tab = context.send([hwnd, PSM_GETTABCONTROL, 0, 0]);
        assert.ok(context.windowRect(tab).bottom <= rects[0].top, 'under the tabs');
        const sheet = context.windowRect(hwnd);
        assert.ok(rects[2].right <= sheet.right, 'Apply within the sheet');
        // The page fits in the tab control's pane.
        const pageRect = context.windowRect(context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]));
        const tabRect = context.windowRect(tab);
        assert.ok(pageRect.left > tabRect.left && pageRect.right < tabRect.right
            && pageRect.bottom < tabRect.bottom);
        assert.equal(context.fns.IsWindowEnabled.handler(
            [context.fns.GetDlgItem.handler([hwnd, IDC_APPLY_BUTTON])]), 0,
        'Apply waits for a change');
    });

test('PSM_ADDPAGE and PSM_INSERTPAGE add a tab for a page, refuse nothing and a handle '
    + 'that is none, and a page that cannot be made is dropped when chosen', async()=>{
    const context = setup();
    const proc = context.pageProc('page');
    const pages = [];
    for (let index = 0; index < 3; index++)
    {
        pages.push(await context.createPage(context.description({ proc })));
    }
    // A template that is nowhere, made when shown and made at once, and a
    // page whose callback will not have it made.
    const missing = await context.createPage(context.description({ proc, template: 999 }));
    const premature = await context.createPage(context.description({ proc,
        flags: PSP_PREMATURE, template: 999 }));
    const refuse = context.register(([, message])=>(message === PSPCB_CREATE ? 0 : 1));
    const refused = await context.createPage(context.description({ proc,
        flags: PSP_USECALLBACK, callback: refuse }));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [pages[0]] })]);
    const tab = context.send([hwnd, PSM_GETTABCONTROL, 0, 0]);
    assert.equal(await context.send([hwnd, PSM_ADDPAGE, 0, pages[1]]), 1);
    assert.equal(await context.send([hwnd, PSM_ADDPAGE, 0, 0]), 0);
    assert.equal(context.send([tab, TCM_GETITEMCOUNT, 0, 0]), 2);
    assert.equal(await context.send([hwnd, PSM_INSERTPAGE, -1, pages[2]]), 0,
        'after a page that is not one');
    assert.equal(await context.send([hwnd, PSM_INSERTPAGE, pages[1], pages[2]]), 1);
    assert.equal(context.send([hwnd, PSM_PAGETOINDEX, 0, pages[2]]), 2);
    // A description found nowhere cannot be sized, and is refused.
    assert.equal(await context.send([hwnd, PSM_INSERTPAGE, 1, missing]), 0);
    assert.equal(context.send([tab, TCM_GETITEMCOUNT, 0, 0]), 3);
    assert.equal(await context.send([hwnd, PSM_ADDPAGE, 0, premature]), 0);
    assert.equal(context.send([tab, TCM_GETITEMCOUNT, 0, 0]), 3);
    assert.equal(await context.comctl.DestroyPropertySheetPage.handler([premature]), 1,
        'a page refused is still the program\'s');

    // Only the page on show has been made.
    assert.notEqual(context.send([hwnd, PSM_INDEXTOHWND, 0, 0]), 0);
    assert.equal(context.send([hwnd, PSM_INDEXTOHWND, 1, 0]), 0);
    assert.equal(context.send([hwnd, PSM_INDEXTOHWND, 400, 0]), 0);
    assert.equal(await context.send([hwnd, PSM_SETCURSEL, 2, 0]), 1);
    assert.equal(context.send([hwnd, PSM_HWNDTOINDEX,
        context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]), 0]), 2);
    assert.equal(context.send([tab, TCM_GETCURSEL, 0, 0]), 2, 'the tab follows');

    // Chosen, the page that cannot be made is dropped, and the sheet stays.
    assert.equal(await context.send([hwnd, PSM_ADDPAGE, 0, refused]), 1);
    assert.equal(context.send([tab, TCM_GETITEMCOUNT, 0, 0]), 4);
    assert.equal(await context.send([hwnd, PSM_SETCURSEL, 3, 1]), 1);
    assert.equal(context.send([tab, TCM_GETITEMCOUNT, 0, 0]), 3);
    assert.equal(context.send([hwnd, PSM_HWNDTOINDEX,
        context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]), 0]), 2);
    assert.equal(context.send([tab, TCM_GETCURSEL, 0, 0]), 2);
});

test('pages marked PSP_PREMATURE are made with the sheet, the others when first shown',
    async()=>{
        const context = setup();
        const proc = context.pageProc('page');
        const pages = [];
        for (const flags of [PSP_PREMATURE, PSP_PREMATURE, 0])
        {
            pages.push(context.description({ flags: flags | PSP_USETITLE, proc,
                title: 'page title' }));
        }
        const hwnd = await context.comctl.PropertySheetA.handler([context.header({
            flags: PSH_PROPSHEETPAGE | PSH_MODELESS, pages: pages.map(()=>0),
            descriptions: context.descriptions(pages) })]);
        const made = [0, 1, 2].map(index=>context.send([hwnd, PSM_INDEXTOHWND, index, 0]) !== 0);
        assert.deepEqual(made, [true, true, false]);
    });

test('removing the only page leaves no page on show', async()=>{
    const context = setup();
    const page = await context.createPage(context.description({}));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [page] })]);
    await context.send([hwnd, PSM_REMOVEPAGE, 0, 0]);
    const current = context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]);
    assert.equal(current, 0);
    assert.equal(context.send([hwnd, PSM_HWNDTOINDEX, current, 0]) | 0, -1);
    await context.pump();
});

test('a click on a tab asks the page on show to let go, shows the other, and puts the '
    + 'focus where it answers PSN_QUERYINITIALFOCUS, else on its first tab stop', async()=>{
    const context = setup();
    let focusSecond = true;
    const answers = {
        [PSN_QUERYINITIALFOCUS]: (/** @type {number} */ hwnd)=>(focusSecond
            ? context.fns.GetDlgItem.handler([hwnd, IDC_PS_EDIT2]) : 0),
    };
    const pages = [
        context.description({ flags: PSP_USETITLE, title: 'Page1',
            proc: context.pageProc('one', answers) }),
        context.description({ flags: PSP_USETITLE, title: 'Page2',
            proc: context.pageProc('two', answers) }),
    ];
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_PROPSHEETPAGE | PSH_MODELESS, pages: pages.map(()=>0),
        descriptions: context.descriptions(pages) })]);
    const focusId = ()=>context.fns.GetDlgCtrlID.handler([context.fns.GetFocus.handler([])]);
    assert.equal(focusId(), IDC_PS_EDIT2, 'where the page asked');

    focusSecond = false;
    context.heard.length = 0;
    const tab = context.send([hwnd, PSM_GETTABCONTROL, 0, 0]);
    const RECT = 0x13800;
    context.send([tab, TCM_GETITEMRECT, 1, RECT]);
    const x = (context.memory.i32(RECT) + context.memory.i32(RECT + 8)) >> 1;
    const y = (context.memory.i32(RECT + 4) + context.memory.i32(RECT + 12)) >> 1;
    await context.send([tab, WM_LBUTTONDOWN, 1, (y << 16 | x) >>> 0]);
    assert.deepEqual(context.heard.filter(([, code])=>code !== WM_INITDIALOG), [
        ['one', PSN_KILLACTIVE], ['two', PSN_SETACTIVE], ['two', PSN_QUERYINITIALFOCUS]]);
    assert.equal(focusId(), IDC_PS_EDIT1, 'the first tab stop');
    assert.equal(context.send([hwnd, PSM_HWNDTOINDEX,
        context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]), 0]), 1);

    // Apply puts the focus back where the page says.
    focusSecond = true;
    context.heard.length = 0;
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_APPLYNOW, 0]);
    assert.deepEqual(context.heard, [['two', PSN_KILLACTIVE], ['one', PSN_APPLY],
        ['two', PSN_APPLY], ['two', PSN_QUERYINITIALFOCUS]]);
    assert.equal(focusId(), IDC_PS_EDIT2);
});

test('a page that will not let go keeps its tab', async()=>{
    const context = setup();
    const pages = [
        context.description({ proc: context.pageProc('one', { [PSN_KILLACTIVE]: ()=>1 }) }),
        context.description({ proc: context.pageProc('two') }),
    ];
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_PROPSHEETPAGE | PSH_MODELESS, pages: pages.map(()=>0),
        descriptions: context.descriptions(pages) })]);
    const tab = context.send([hwnd, PSM_GETTABCONTROL, 0, 0]);
    const RECT = 0x13800;
    context.send([tab, TCM_GETITEMRECT, 1, RECT]);
    const x = (context.memory.i32(RECT) + context.memory.i32(RECT + 8)) >> 1;
    const y = (context.memory.i32(RECT + 4) + context.memory.i32(RECT + 12)) >> 1;
    await context.send([tab, WM_LBUTTONDOWN, 1, (y << 16 | x) >>> 0]);
    assert.equal(context.send([tab, TCM_GETCURSEL, 0, 0]), 0);
    assert.equal(context.send([hwnd, PSM_INDEXTOHWND, 1, 0]), 0, 'never made');
    assert.equal(await context.send([hwnd, PSM_SETCURSEL, 1, 0]), 0, 'nor by the program');
});

test('PSM_CHANGED enables Apply until the pages are applied or PSM_UNCHANGED, and '
    + 'PSM_QUERYSIBLINGS stops at the first page that answers', async()=>{
    const context = setup();
    const pages = [
        context.description({ proc: context.pageProc('one', {}, ()=>{}) }),
        context.description({ flags: PSP_PREMATURE, proc: context.register(([hwnd, message])=>
            (message === PSM_QUERYSIBLINGS ? context.result(hwnd, 0x77) : 0)) }),
    ];
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_PROPSHEETPAGE | PSH_MODELESS, pages: pages.map(()=>0),
        descriptions: context.descriptions(pages) })]);
    const apply = context.fns.GetDlgItem.handler([hwnd, IDC_APPLY_BUTTON]);
    const page = context.send([hwnd, PSM_INDEXTOHWND, 0, 0]);
    context.send([hwnd, PSM_CHANGED, page, 0]);
    assert.equal(context.fns.IsWindowEnabled.handler([apply]), 1);
    context.send([hwnd, PSM_UNCHANGED, page, 0]);
    assert.equal(context.fns.IsWindowEnabled.handler([apply]), 0);
    context.send([hwnd, PSM_CHANGED, page, 0]);
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_APPLYNOW, 0]);
    assert.equal(context.fns.IsWindowEnabled.handler([apply]), 0, 'applied');
    assert.equal(await context.send([hwnd, PSM_QUERYSIBLINGS, 1, 2]), 0x77);
});

test('a modal sheet disables its owner while it is up and answers 1 once OK has applied '
    + 'the pages', async()=>{
    const context = setup({ modal: true });
    const owner = await context.makeOwner();
    let ownerEnabled = -1;
    const callback = context.register(([hwnd, message])=>{
        if (message === PSCB_INITIALIZED)
        {
            ownerEnabled = context.fns.IsWindowEnabled.handler([owner]);
            context.fns.PostMessageA.handler([hwnd, PSM_PRESSBUTTON, PSBTN_OK, 0]);
        }
        return 0;
    });
    const pages = [
        context.description({ proc: context.pageProc('one') }),
        context.description({ flags: PSP_PREMATURE, proc: context.pageProc('two') }),
        context.description({ proc: context.pageProc('three') }),
    ];
    const answer = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_PROPSHEETPAGE | PSH_USECALLBACK, parent: owner, pages: pages.map(()=>0),
        descriptions: context.descriptions(pages),
        callback })]);
    assert.equal(ownerEnabled, 0, 'disabled before the callback hears');
    assert.equal(answer, 1);
    assert.equal(context.fns.IsWindowEnabled.handler([owner]), 1, 'and enabled after');
    assert.deepEqual(context.heard.filter(([, code])=>code !== WM_INITDIALOG
        && code !== PSN_QUERYINITIALFOCUS), [
        ['one', PSN_SETACTIVE], ['one', PSN_KILLACTIVE], ['one', PSN_APPLY],
        ['two', PSN_APPLY]]);
});

test('Cancel asks the page, then resets every page made, and a modal sheet answers 0',
    async()=>{
        const context = setup({ modal: true });
        const callback = context.register(([hwnd, message])=>{
            if (message === PSCB_INITIALIZED)
            {
                context.fns.PostMessageA.handler([hwnd, PSM_PRESSBUTTON, PSBTN_CANCEL, 0]);
            }
            return 0;
        });
        const pages = [
            context.description({ proc: context.pageProc('one') }),
            context.description({ flags: PSP_PREMATURE, proc: context.pageProc('two') }),
        ];
        const answer = await context.comctl.PropertySheetA.handler([context.header({
            flags: PSH_PROPSHEETPAGE | PSH_USECALLBACK, pages: pages.map(()=>0),
            descriptions: context.descriptions(pages),
            callback })]);
        assert.equal(answer, 0);
        assert.deepEqual(context.heard.filter(([, code])=>code === PSN_QUERYCANCEL
            || code === PSN_RESET), [['one', PSN_QUERYCANCEL], ['one', PSN_RESET],
            ['two', PSN_RESET]]);
    });

test('a WM_QUIT while a modal sheet is up ends it with 0 and gives its owner back', async()=>{
    const context = setup({ modal: true });
    const owner = await context.makeOwner();
    const callback = context.register(([hwnd, message])=>{
        if (message === PSCB_INITIALIZED)
        {
            context.fns.PostQuitMessage.handler([0]);
        }
        return hwnd & 0;
    });
    const page = await context.createPage(context.description({}));
    const answer = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_USECALLBACK, parent: owner, pages: [page], callback })]);
    assert.equal(answer, 0);
    assert.equal(context.fns.IsWindowEnabled.handler([owner]), 1);
    assert.equal(context.fns.PeekMessageA.handler([MSG_BUFFER, 0, WM_QUIT, WM_QUIT, PM_REMOVE]),
        1, 'the quit is put back');
});

test('a wizard walks its pages with Back and Next, the pressed button the default, and a '
    + 'page that will not let go keeps the wizard where it is', async()=>{
    const context = setup();
    let active = -1;
    /** @param {number} index */
    const proc = index=>context.pageProc(`page${index}`, {
        [PSN_SETACTIVE]: (hwnd, notify)=>{
            active = context.send([context.memory.u32(notify), PSM_HWNDTOINDEX, hwnd, 0]);
            return 0;
        },
        [PSN_KILLACTIVE]: ()=>(active === 3 ? 1 : 0),
    });
    const templates = [IDD_PROP_PAGE_INTRO, IDD_PROP_PAGE_EDIT, IDD_PROP_PAGE_EDIT,
        IDD_PROP_PAGE_EXIT];
    const pages = [];
    for (const [index, template] of templates.entries())
    {
        pages.push(await context.createPage(context.description({ template,
            proc: proc(index) })));
    }
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS | PSH_WIZARD, caption: 'A Wizard', pages })]);
    const focusId = ()=>context.fns.GetDlgCtrlID.handler([context.fns.GetFocus.handler([])]);
    const defaultId = ()=>{
        const answer = context.send([hwnd, DM_GETDEFID, 0, 0]) >>> 0;
        assert.equal(answer >>> 16, DC_HASDEFID);
        return answer & 0xffff;
    };
    assert.equal(active, 0);
    const style = context.fns.GetWindowLongA.handler([hwnd, GWL_STYLE])
        & ~(DS_CONTEXTHELP | WS_SYSMENU);
    assert.equal(style >>> 0, (WS_POPUP | WS_VISIBLE | WS_CLIPSIBLINGS | WS_CAPTION
        | DS_MODALFRAME | DS_SETFONT | DS_3DLOOK) >>> 0);
    assert.equal(focusId(), IDC_NEXT_BUTTON, 'a page with no tab stop leaves it on Next');

    context.heard.length = 0;
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
    assert.equal(active, 1);
    assert.deepEqual(context.heard.slice(0, 3), [['page0', PSN_WIZNEXT],
        ['page0', PSN_KILLACTIVE], ['page1', WM_INITDIALOG]]);
    assert.equal(focusId(), IDC_PS_EDIT1);
    assert.equal(defaultId(), IDC_NEXT_BUTTON);

    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
    assert.equal(active, 2);
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_BACK, 0]);
    assert.equal(active, 1);
    assert.equal(focusId(), IDC_PS_EDIT1);
    assert.equal(defaultId(), IDC_BACK_BUTTON);

    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
    assert.equal(active, 3);
    assert.equal(focusId(), IDC_NEXT_BUTTON);
    context.heard.length = 0;
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_BACK, 0]);
    assert.equal(active, 3, 'the last page would not let go');
    assert.deepEqual(context.heard, [['page3', PSN_WIZBACK], ['page3', PSN_KILLACTIVE]]);
    assert.equal(defaultId(), IDC_NEXT_BUTTON);
    assert.notEqual(context.fns.GetDlgItem.handler([hwnd, IDC_BACK_BUTTON]), 0);
});

test('destroying a sheet releases the pages it was given, and a page asking it anything '
    + 'as it goes is still answered', async()=>{
    const context = setup();
    /** @type {number[]} */
    const released = [];
    const callback = context.register(([, message, copy])=>{
        if (message === PSPCB_RELEASE)
        {
            released.push(copy);
        }
        return 1;
    });
    /** @type {number[]} */
    const asked = [];
    let sheet = 0;
    const proc = context.register(([hwnd, message])=>{
        if (message === WM_NCDESTROY)
        {
            asked.push(context.send([sheet, PSM_INDEXTOHWND, 400, 0]));
        }
        return hwnd & 0;
    });
    const page = await context.createPage(context.description({ flags: PSP_USECALLBACK,
        callback, proc }));
    sheet = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [page] })]);
    await context.fns.DestroyWindow.handler([sheet]);
    assert.deepEqual(released, [page]);
    assert.deepEqual(asked, [0]);
    assert.equal(context.fns.IsWindow.handler([sheet]), 0);
});

test('a description handed where a page belongs is made a page of its own', async()=>{
    const context = setup();
    const description = context.description({});
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [description] })]);
    const made = context.send([hwnd, PSM_INDEXTOPAGE, 0, 0]);
    assert.notEqual(made, 0);
    assert.notEqual(made, description, 'not the program\'s own memory');
});

test('without Apply, the row is OK and Cancel, and the sheet is painted', async()=>{
    const context = setup();
    const page = await context.createPage(context.description({}));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS | PSH_NOAPPLYNOW, pages: [page] })]);
    await context.pump();
    const sheet = context.windowRect(hwnd);
    const cancel = context.windowRect(context.fns.GetDlgItem.handler([hwnd, IDCANCEL]));
    const apply = context.fns.GetDlgItem.handler([hwnd, IDC_APPLY_BUTTON]);
    assert.equal(context.fns.IsWindowVisible.handler([apply]), 0);
    assert.ok(sheet.right - cancel.right < 20, 'Cancel ends the row at the right margin');
    // The face under the buttons is the dialog's.
    assert.equal(context.desktop.read(sheet.left + 8, cancel.bottom + 2), 0x00c0c0c0);
});

test('Tab walks from the sheet into the page on show and through its controls, and '
    + 'Shift+Tab walks back out', async()=>{
    // user32's dialog tests (test_GetNextDlgItem): the dialog manager searches
    // through a child with WS_EX_CONTROLPARENT, which a page is made, as if
    // its controls were the sheet's own.
    const context = setup();
    const page = await context.createPage(context.description({
        proc: context.pageProc('page') }));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [page] })]);
    const current = context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]);
    const edit = (/** @type {number} */ id)=>context.fns.GetDlgItem.handler([current, id]);
    const focus = ()=>context.fns.GetFocus.handler([]);
    const parentOf = (/** @type {number} */ child)=>context.fns.GetParent.handler([child]);
    assert.equal(focus(), edit(IDC_PS_EDIT1), 'the page\'s first tab stop');

    assert.equal(await context.press(hwnd, VK_TAB), 1);
    assert.equal(focus(), edit(IDC_PS_EDIT2), 'to the page\'s next');
    assert.equal(await context.press(hwnd, VK_TAB), 1);
    assert.equal(parentOf(focus()), hwnd, 'past the page\'s last, to a control of the sheet');
    /** @type {number[]} */
    const walked = [];
    for (let guard = 0; guard < 8 && focus() !== edit(IDC_PS_EDIT1); guard++)
    {
        walked.push(focus());
        await context.press(hwnd, VK_TAB);
    }
    assert.equal(focus(), edit(IDC_PS_EDIT1), 'and round into the page again');
    await context.press(hwnd, VK_TAB, [VK_SHIFT]);
    assert.equal(focus(), walked.at(-1), 'Shift+Tab back to the sheet\'s control before it');
});

test('PSM_ISDIALOGMESSAGE takes Ctrl+PgDn and Ctrl+Tab to the next page, Ctrl+PgUp and '
    + 'Ctrl+Shift+Tab to the one before, and hands anything else to the dialog manager',
async()=>{
    // comctl32's property sheet tests (test_hotkey_navigation): the keys move
    // a wizard of two pages from the first to the second and back, twice.
    const context = setup();
    const pages = [];
    for (const name of ['one', 'two'])
    {
        pages.push(await context.createPage(context.description({
            proc: context.pageProc(name) })));
    }
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS | PSH_WIZARD, caption: 'A Wizard', pages })]);
    const active = ()=>context.send([hwnd, PSM_HWNDTOINDEX,
        context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]), 0]);
    assert.equal(active(), 0);
    /** @type {[number, number[], number][]} the key, the keys held with it, the page after */
    const steps = [[VK_NEXT, [VK_CONTROL], 1], [VK_PRIOR, [VK_CONTROL], 0],
        [VK_TAB, [VK_CONTROL], 1], [VK_TAB, [VK_CONTROL, VK_SHIFT], 0]];
    for (const [key, held, page] of steps)
    {
        // The focus off the page's multi-line edit, which wants every key
        // itself (DLGC_WANTALLKEYS): with it focused, the sheet leaves the key
        // to it.
        context.fns.SetFocus.handler([context.fns.GetDlgItem.handler([hwnd, IDCANCEL])]);
        context.heard.length = 0;
        assert.equal(await context.press(hwnd, key, held, true), 1, `key ${key} taken`);
        assert.equal(active(), page, `key ${key} with ${held}`);
        assert.deepEqual(context.heard.filter(([, code])=>code === PSN_KILLACTIVE
            || code === PSN_SETACTIVE).map(([, code])=>code), [PSN_KILLACTIVE, PSN_SETACTIVE],
        'the page on show is asked to let go, as a click on a tab asks it');
    }

    const focused = context.fns.GetFocus.handler([]);
    assert.equal(await context.press(hwnd, VK_TAB, [], true), 1, 'a plain Tab');
    assert.notEqual(context.fns.GetFocus.handler([]), focused, 'moves the focus');
    assert.equal(active(), 0, 'and not the page');
    // PgDn alone is not the sheet's: the dialog manager has it, and
    // dispatches it as it dispatches any message for a window in the sheet.
    assert.equal(await context.press(hwnd, VK_NEXT, [], true), 1,
        'PgDn alone is the dialog manager\'s to dispatch');
    assert.equal(active(), 0, 'and does not change the page');
});

test('a sheet whose only page names a control of a class nobody has cannot show it: a modal '
    + 'one answers 0, a modeless one is still its window', { timeout: 10000 }, async()=>{
    // comctl32's property sheet tests (test_bad_control_class), over user32's
    // dialog manager failing a dialog of such a template.
    const modal = setup({ modal: true });
    const bad = ()=>modal.createPage(modal.description({ template: IDD_PROP_PAGE_BAD_CONTROL,
        proc: modal.pageProc('page') }));
    assert.notEqual(await bad(), 0);
    assert.equal(await modal.comctl.PropertySheetA.handler([modal.header({
        pages: [await bad()] })]), 0);
    const modeless = await modal.comctl.PropertySheetA.handler([modal.header({
        flags: PSH_MODELESS, pages: [await bad()] })]);
    assert.notEqual(modeless, 0);
    assert.equal(modal.send([modeless, PSM_GETCURRENTPAGEHWND, 0, 0]), 0, 'with no page');
});

test('a modal sheet closed by OK answers ID_PSRESTARTWINDOWS or ID_PSREBOOTSYSTEM when a page '
    + 'asked for one, and closed otherwise, whether a page applied', { timeout: 10000 },
async()=>{
    // PropertySheet is documented to answer 1 or more when changes were
    // saved and 0 when none were; PSM_RESTARTWINDOWS and PSM_REBOOTSYSTEM
    // make it answer ID_PSRESTARTWINDOWS or ID_PSREBOOTSYSTEM, but only when
    // OK closes the sheet, and the reboot supersedes a restart before or
    // after it.
    /**
     * A modal sheet of one page that asks the sheet for `asks` as it
     * applies, pressed through `buttons` in turn.
     *
     * @param {number[]} asks @param {number[]} buttons
     */
    const run = async(asks, buttons)=>{
        const context = setup({ modal: true });
        const callback = context.register(([hwnd, message])=>{
            if (message === PSCB_INITIALIZED)
            {
                buttons.forEach(button=>context.fns.PostMessageA.handler([hwnd,
                    PSM_PRESSBUTTON, button, 0]));
            }
            return 0;
        });
        const proc = context.pageProc('page', { [PSN_APPLY]: (hwnd, notify)=>{
            asks.forEach(message=>context.send([context.memory.u32(notify), message, 0, 0]));
            return 0;
        } });
        const page = await context.createPage(context.description({ proc }));
        return context.comctl.PropertySheetA.handler([context.header({
            flags: PSH_USECALLBACK, pages: [page], callback })]);
    };
    assert.equal(await run([], [PSBTN_OK]), 1);
    assert.equal(await run([PSM_RESTARTWINDOWS], [PSBTN_OK]), ID_PSRESTARTWINDOWS);
    assert.equal(await run([PSM_REBOOTSYSTEM, PSM_RESTARTWINDOWS], [PSBTN_OK]),
        ID_PSREBOOTSYSTEM);
    assert.equal(await run([PSM_RESTARTWINDOWS], [PSBTN_APPLYNOW, PSBTN_CANCEL]), 1,
        'applied, then cancelled: changes were saved, and no restart');
    assert.equal(await run([PSM_RESTARTWINDOWS], [PSBTN_CANCEL]), 0);
});

test('a Wizard97 sheet is a wizard: an interior page shows its header title and subtitle '
    + 'in a band over it, an exterior page hides the band, and the caption is the page\'s',
async()=>{
    // The wizard documentation: PSH_WIZARD97 alone makes a Wizard97 wizard,
    // whose pszCaption is ignored for the caption of the page's template; an
    // interior page's template is 317x143 units against an exterior one's
    // 317x193, the header taking the difference, and PSP_USEHEADERTITLE and
    // PSP_USEHEADERSUBTITLE put pszHeaderTitle and pszHeaderSubTitle in it
    // unless PSP_HIDEHEADER hides it; PSM_SETHEADERTITLE changes a page's
    // title, repainted at once on the page on show.
    const PSH_WIZARD97 = 0x01000000;
    const PSP_HIDEHEADER = 0x0800;
    const PSP_USEHEADERTITLE = 0x1000;
    const PSP_USEHEADERSUBTITLE = 0x2000;
    const PSM_SETHEADERTITLEA = 0x047d;
    const PSP_V2_SIZE = 48;
    const WHITE = 0x00ffffff;
    const context = setup();
    const { fns } = context;
    const exterior = await context.createPage(context.description({ size: PSP_V2_SIZE,
        template: IDD_PROP_PAGE_INTRO, flags: PSP_HIDEHEADER }));
    const interior = await context.createPage(context.description({ size: PSP_V2_SIZE,
        template: IDD_PROP_PAGE_EXIT, flags: PSP_USEHEADERTITLE | PSP_USEHEADERSUBTITLE,
        extra: [context.string('Choose a folder'), context.string('Where the files go.')] }));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS | PSH_WIZARD97, pages: [exterior, interior] })]);
    const item = (/** @type {number} */ id)=>fns.GetDlgItem.handler([hwnd, id]);
    const shown = (/** @type {number} */ id)=>fns.IsWindowVisible.handler([item(id)]);
    const page = ()=>context.windowRect(context.send([hwnd, PSM_GETCURRENTPAGEHWND, 0, 0]));
    assert.equal(shown(IDC_NEXT_BUTTON), 1, 'Back and Next, as a wizard has');
    assert.equal(item(IDOK), 0);
    assert.equal(context.textOf(hwnd), 'Edit Control Page', 'the caption of the page\'s template');
    assert.equal(shown(IDC_HEADER_TITLE), 0, 'an exterior page hides the header');
    const top = page().top;

    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
    assert.equal(context.textOf(hwnd), 'Exit Page');
    assert.equal(shown(IDC_HEADER_TITLE), 1);
    assert.equal(shown(IDC_HEADER_SUBTITLE), 1);
    assert.equal(context.textOf(item(IDC_HEADER_TITLE)), 'Choose a folder');
    assert.equal(context.textOf(item(IDC_HEADER_SUBTITLE)), 'Where the files go.');
    const line = context.windowRect(item(IDC_SUNKEN_LINEHEADER));
    assert.ok(line.top > top && page().top >= line.bottom, 'the page under the header');
    await context.pump();
    const band = context.windowRect(item(IDC_HEADER_TITLE));
    assert.equal(context.desktop.read(band.right - 1, band.bottom - 1), WHITE,
        'the header is drawn in the window colour');

    context.send([hwnd, PSM_SETHEADERTITLEA, 1, context.string('Another folder')]);
    assert.equal(context.textOf(item(IDC_HEADER_TITLE)), 'Another folder');
    await context.send([hwnd, PSM_PRESSBUTTON, PSBTN_BACK, 0]);
    assert.equal(shown(IDC_HEADER_TITLE), 0);
    assert.equal(page().top, top, 'the exterior page where the header was');
});

test('a modal sheet turns its pages from the keyboard in its own loop, Ctrl+PgDn and Ctrl+Tab '
    + 'forward and Ctrl+PgUp back', { timeout: 10000 }, async()=>{
    // comctl32's property sheet tests (test_hotkey_navigation) press the keys
    // at a modal wizard of two pages: its loop hands each message to the
    // sheet before the dialog manager, which would take Ctrl+Tab for Tab.
    const context = setup({ modal: true });
    const callback = context.register(([hwnd, message])=>{
        if (message === PSCB_INITIALIZED)
        {
            for (const key of [VK_NEXT, VK_PRIOR, VK_TAB])
            {
                context.fns.PostMessageA.handler([hwnd, WM_KEYDOWN, key, 1]);
            }
            context.fns.PostMessageA.handler([hwnd, PSM_PRESSBUTTON, PSBTN_CANCEL, 0]);
        }
        return 0;
    });
    const pages = [];
    for (const name of ['one', 'two'])
    {
        pages.push(await context.createPage(context.description({
            proc: context.pageProc(name) })));
    }
    context.keysDown.add(VK_CONTROL);
    const answer = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_WIZARD | PSH_USECALLBACK, pages, callback })]);
    context.keysDown.clear();
    assert.equal(answer, 0);
    assert.deepEqual(context.heard.filter(([, code])=>code === PSN_SETACTIVE)
        .map(([name])=>name), ['one', 'two', 'one', 'two']);
});

test('a sheet waits for the answer to each message it sends before it goes on, as a program\'s '
    + 'procedures on the one thread need', { timeout: 10000 }, async()=>{
    // A modal Wizard97 sheet over a window of the program's: the owner is
    // disabled and enabled again, the caption of each page's template is
    // sent to the sheet, the page left is hidden, and the sheet asks itself
    // for its default button for a page with no tab stop. Each page asks
    // for a title and for its buttons, which the sheet answers by sending
    // itself its default.
    const PSH_WIZARD97 = 0x01000000;
    const context = setup({ modal: true, guest: true });
    const { memory, send, heard } = context;
    const owner = await context.makeOwner();
    /** @param {string} name @param {number} buttons */
    const proc = (name, buttons)=>context.register(async([hwnd, message, , lParam])=>{
        if (message === WM_INITDIALOG)
        {
            heard.push([name, message]);
            return 1;
        }
        if (message !== WM_NOTIFY)
        {
            return 0;
        }
        const code = memory.i32(lParam + 8);
        heard.push([name, code]);
        if (code === PSN_SETACTIVE)
        {
            const sheet = memory.u32(lParam);
            await send([sheet, PSM_SETTITLEA, 0, context.string(name)]);
            await send([sheet, PSM_SETWIZBUTTONS, 0, buttons]);
        }
        return context.result(hwnd, 0);
    });
    const callback = context.register(([hwnd, message])=>{
        if (message === PSCB_INITIALIZED)
        {
            context.fns.PostMessageA.handler([hwnd, PSM_PRESSBUTTON, PSBTN_NEXT, 0]);
            context.fns.PostMessageA.handler([hwnd, PSM_PRESSBUTTON, PSBTN_FINISH, 0]);
        }
        return 0;
    });
    const pages = [
        await context.createPage(context.description({ template: IDD_PROP_PAGE_INTRO,
            proc: proc('first', PSWIZB_NEXT) })),
        await context.createPage(context.description({ template: IDD_PROP_PAGE_EXIT,
            proc: proc('last', PSWIZB_BACK | PSWIZB_FINISH) })),
    ];
    const answer = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_WIZARD97 | PSH_USECALLBACK, parent: owner, pages, callback })]);
    assert.deepEqual(context.overlaps, []);
    assert.equal(answer, 1, 'Finish ends it');
    assert.deepEqual(heard.filter(([, code])=>code === PSN_SETACTIVE || code === PSN_WIZNEXT
        || code === PSN_WIZFINISH), [['first', PSN_SETACTIVE], ['first', PSN_WIZNEXT],
        ['last', PSN_SETACTIVE], ['last', PSN_WIZFINISH]]);
    assert.equal(context.fns.IsWindowEnabled.handler([owner]), 1, 'the owner is given back');
});

test('a caption reaches the sheet in the ANSI page: a wide one converted as a wide call\'s '
    + 'text is for an ANSI window, an ANSI one byte for byte', async()=>{
    // The windows here are ANSI ones, so what a wide sheet or PSM_SETTITLEW
    // names reaches the caption as WideCharToMultiByte(CP_ACP) writes it: the
    // euro sign is 0x80 in the page, and a character the page does not hold
    // is the default character. An ANSI caption is the program's own bytes.
    const context = setup();
    const page = await context.createPage(context.description({}));
    const hwnd = await context.comctl.PropertySheetA.handler([context.header({
        flags: PSH_MODELESS, pages: [page] })]);
    /** @param {string} text */
    const wide = text=>{
        const address = context.string(' '.repeat(text.length * 2 + 2));
        for (let index = 0; index <= text.length; index++)
        {
            const unit = index < text.length ? text.charCodeAt(index) : 0;
            context.memory.bytes[address + index * 2] = unit & 0xff;
            context.memory.bytes[address + index * 2 + 1] = unit >>> 8;
        }
        return address;
    };

    /** The caption's bytes, as GetWindowTextA hands them back. */
    const caption = ()=>{
        const out = context.string(' '.repeat(32));
        const length = context.fns.GetWindowTextA.handler([hwnd, out, 32]);
        return [...context.memory.bytes.subarray(out, out + length)];
    };

    await context.send([hwnd, PSM_SETTITLEW, 0, wide('\u20ac und \u5b89')]);
    assert.deepEqual(caption(), [0x80, 0x20, 0x75, 0x6e, 0x64, 0x20, 0x3f]);

    const ansi = context.string(' '.repeat(8));
    context.memory.bytes.set([0x99, 0x20, 0x97, 0xe9, 0], ansi);
    await context.send([hwnd, PSM_SETTITLEA, 0, ansi]);
    assert.deepEqual(caption(), [0x99, 0x20, 0x97, 0xe9], 'the ANSI bytes as they were');
    await context.pump();
});

test('a 64-bit page is copied, titled and told of at its width', ()=>{
    // prsht.h under _WIN64: hInstance at 8, pszTemplate 16, pszTitle 32, lParam 48, pfnCallback
    // 56; 72 bytes in the first version, 88 with a header's title and subtitle.
    const [AT, TITLE, CALLBACK] = [0x1000, 0x1ff00, 0x12340000];
    const { guest } = recordingGuest({ pointerSize: 8 });
    /** @type {number[][]} */
    const told = [];
    let next = 0x20000;
    const fns = createPropertySheetFunctions({
        guest, allocate: bytes=>(next += bytes + 15 & ~15) - (bytes + 15 & ~15), release: ()=>{},
        call: (entry, args)=>(told.push([entry, ...args]), 1),
    });
    guest.set32(AT, 88);
    guest.set32(AT + 4, PSP_USETITLE | PSP_USECALLBACK);
    guest.setPtr(AT + 8, HINSTANCE);
    guest.setPtr(AT + 32, TITLE);
    guest.writeWide(TITLE, 'General');
    guest.setPtr(AT + 48, 0x1_4000_0010);
    guest.setPtr(AT + 56, CALLBACK);
    const page = Number(fns.CreatePropertySheetPageW.handler([AT]));
    assert.notEqual(page, 0);
    assert.deepEqual(told.splice(0), [[CALLBACK, 0, PSPCB_ADDREF, page]]);
    assert.equal(guest.ptr(page + 48), 0x1_4000_0010, 'the lParam whole');
    assert.notEqual(guest.ptr(page + 32), TITLE, 'its title is a copy');
    assert.equal(guest.wstr(guest.ptr(page + 32), 40), 'General');
    guest.set32(AT, 71);
    assert.equal(fns.CreatePropertySheetPageW.handler([AT]), 0, 'shorter than the first version');
});
