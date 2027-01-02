/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { createMessageQueue } from './messages.js';
import { createWindowFunctions } from './windows.js';
import { MSG } from './structs.js';
import { createGdiFunctions } from '../gdi32/functions.js';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import { surfaceForDdb, surfaceForDibSection } from '../../graphics/gdi/surface.js';
import { createScreen } from '../../graphics/gdi/screen.js';
import { createCommonControls } from '../comctl32/controls.js';
import { createRichEditControls } from '../riched/richedit.js';
import { imagePlace } from './controls.js';
import { PBM_SETRANGE, PBM_SETPOS } from '../comctl32/progress.js';
import {
    TVM_INSERTITEMA, TVM_EXPAND, TVM_SELECTITEM, TVS_HASBUTTONS, TVS_HASLINES,
    TVS_LINESATROOT, TVS_CHECKBOXES, TVS_SHOWSELALWAYS,
    TVIF_TEXT, TVIF_STATE, TVIF_CHILDREN, TVIS_STATEIMAGEMASK,
} from '../comctl32/treeview.js';
import * as structs from '../comctl32/structs.js';
import { decodePng, encodePng } from './png.fixture.js';
import { decodeAnsi } from '../kernel32/locale.js';
import { guestOver } from '../common/guest.fixture.js';
import { testHold } from '../../cache/testing.fixture.js';
import { testDirectory } from './directory.fixture.js';
import { pixelMemory } from '../../../system/pixels.fixture.js';

/**
 * These tests assemble the window manager over the real drawing engine: a
 * desktop surface in test memory, gdi32's contexts over it, and user32's
 * windows and controls on top. What a control paints is compared byte for
 * byte with a stored image; what it does is read off the messages it sends.
 */

const REFERENCE = new URL('./controls.reference.png', import.meta.url);

/** Guest addresses the fixtures use: above the atom range, so none reads as one. */
const TEMPLATE = 0x12000;
const MSG_BUFFER = 0x13000;
const TEXT = 0x13100;
const OUT = 0x13200;
/** The class the fixture registers to keep a frame of its own. */
const INSET_CLASS = 'InsetProbe';
const HEAP = 0x18000;
const HINSTANCE = 0x400000;
const DIALOGPROC = 0x401000;
const GUEST_PROC = 0x402000;
const THREAD = { name: 'main' };

const SCREEN = { width: 240, height: 320, bitsPerPixel: 32 };

const WM_CREATE = 0x0001;
const WM_NCCALCSIZE = 0x0083;
const WM_PAINT = 0x000f;
const WM_CLOSE = 0x0010;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_CHAR = 0x0102;
const WM_GETFONT = 0x0031;
const WM_INITDIALOG = 0x0110;
const WM_COMMAND = 0x0111;
const WM_VSCROLL = 0x0115;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_MOUSEMOVE = 0x0200;
const WM_NCLBUTTONDOWN = 0x00a1;
const WM_NCHITTEST = 0x0084;
const WM_CTLCOLORSTATIC = 0x0138;
/** SetBkMode's two modes, and the stock brush of the classic 3D face's grey. */
const TRANSPARENT = 1;
const OPAQUE = 2;
const LTGRAY_BRUSH = 1;
const BM_GETCHECK = 0x00f0;
const BM_SETCHECK = 0x00f1;
const BN_CLICKED = 0;
const EM_GETSEL = 0x00b0;
const EM_SETSEL = 0x00b1;
const EM_REPLACESEL = 0x00c2;
const EM_LIMITTEXT = 0x00c5;
const EM_GETLINECOUNT = 0x00ba;
const EM_GETFIRSTVISIBLELINE = 0x00ce;
const EN_SETFOCUS = 0x0100;
const EN_CHANGE = 0x0300;
const LB_ADDSTRING = 0x0180;
const LB_GETCOUNT = 0x018b;
const LB_GETCURSEL = 0x0188;
const LB_SETCURSEL = 0x0186;
const LB_GETTEXT = 0x0189;
const LB_GETTEXTLEN = 0x018a;
const LBN_SELCHANGE = 1;
const CB_ADDSTRING = 0x0143;
const CB_GETCOUNT = 0x0146;
const CB_GETCURSEL = 0x0147;
const CB_SETCURSEL = 0x014e;
const CB_GETLBTEXT = 0x0148;
const CB_GETEDITSEL = 0x0140;
const CB_SETEDITSEL = 0x0142;
const CB_LIMITTEXT = 0x0141;
const CBN_SELCHANGE = 1;
const CBN_EDITUPDATE = 5;
const CBN_EDITCHANGE = 6;
const SBM_SETRANGE = 0x00e2;
const SBM_SETPOS = 0x00e0;
const SBM_GETPOS = 0x00e1;
const SB_LINEDOWN = 1;
const DM_GETDEFID = 0x0400;
const DM_SETDEFID = 0x0401;
const HTCLIENT = 1;
const HTTRANSPARENT = -1;
const IDCANCEL = 2;

const VK_TAB = 0x09;
const VK_RETURN = 0x0d;
const VK_SHIFT = 0x10;
const VK_ESCAPE = 0x1b;
const VK_SPACE = 0x20;
const VK_LEFT = 0x25;
const VK_DOWN = 0x28;
const VK_NEXT = 0x22;

const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CAPTION = 0x00c00000;
const WS_VSCROLL = 0x00200000;
const WS_TABSTOP = 0x00010000;
const WS_EX_CLIENTEDGE = 0x00000200;
const DS_SETFONT = 0x0040;
const DS_MODALFRAME = 0x0080;
const BS_DEFPUSHBUTTON = 0x0001;
const BS_AUTOCHECKBOX = 0x0003;
const BS_AUTORADIOBUTTON = 0x0009;
const BS_GROUPBOX = 0x0007;
const SS_NOTIFY = 0x0100;
const ES_MULTILINE = 0x0004;
const ES_READONLY = 0x0800;
const LBS_NOTIFY = 0x0001;
const SBS_VERT = 0x0001;
const GWL_WNDPROC = -4;
const PM_REMOVE = 1;

/** Guest memory as a flat array, with helpers to put fixtures in it. */
function fakeMemory(size = 0x20000){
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
            if (end - address >= maxLength)
            {
                throw new Error(`No NUL within ${maxLength} bytes of 0x${address.toString(16)}`);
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
 * A dialog template as a resource compiler writes one: everything
 * little-endian, names as terminated UTF-16, each item on a four-byte edge.
 *
 * @param {ReturnType<typeof fakeMemory>} memory
 * @param {{ style: number, title: string, x?: number, y?: number, cx: number, cy: number,
 *     font?: { pointSize: number, face: string },
 *     controls: { id: number, className: string, title: string, style: number,
 *         x: number, y: number, cx: number, cy: number, exStyle?: number }[] }} dialog
 */
function putTemplate(memory, dialog){
    let at = TEMPLATE;
    /** @param {number} value */
    const u16 = value=>{
        memory.bytes[at] = value & 0xff;
        memory.bytes[at + 1] = (value >>> 8) & 0xff;
        at += 2;
    };
    /** @param {number} value */
    const u32 = value=>{
        u16(value & 0xffff);
        u16(value >>> 16);
    };
    /** @param {string} text */
    const sz = text=>{
        for (const character of text)
        {
            u16(character.charCodeAt(0));
        }
        u16(0);
    };
    u32(dialog.style);
    u32(0);
    u16(dialog.controls.length);
    u16(dialog.x ?? 0);
    u16(dialog.y ?? 0);
    u16(dialog.cx);
    u16(dialog.cy);
    sz('');
    sz('');
    sz(dialog.title);
    if (dialog.font)
    {
        u16(dialog.font.pointSize);
        sz(dialog.font.face);
    }
    for (const control of dialog.controls)
    {
        at = (at + 3) & ~3;
        u32(control.style);
        u32(control.exStyle ?? 0);
        u16(control.x);
        u16(control.y);
        u16(control.cx);
        u16(control.cy);
        u16(control.id);
        sz(control.className);
        sz(control.title);
        u16(0);
    }
    return TEMPLATE;
}

/**
 * What the test engine draws a string as: each character its average width,
 * a pixel less or more by its code.
 *
 * @param {string} text @param {number} average
 */
const textWidth = (text, average)=>[...text]
    .reduce((sum, character)=>sum + average + character.charCodeAt(0) % 3 - 1, 0);

/**
 * @param {Object} [options]
 * @param {(message: { hwnd: number, message: number, wParam: number, lParam: number })
 *     => number} [options.reply]  What a guest window procedure answers.
 * @param {boolean} [options.engine]
 *     A font engine of sorts: every face measures as a cell of half its
 *     character height across and two more than it down, so a dialog set in
 *     a smaller font lays out smaller, and the face asked for is recorded.
 *     Its glyphs are proportional -- a pixel either side of the average by
 *     the character code -- and average out exactly over the alphabet.
 * @param {{ width: number, height: number, bits: Uint8Array } | null} [options.desktopPicture]
 *     What the desktop shows in place of its colour.
 */
function setup({ reply = ()=>0, engine = false, desktopPicture = null } = {}){
    const memory = fakeMemory();
    const handles = fakeHandles();
    /** The client area each InsetProbe window found at WM_CREATE. @type {any[]} */
    const insetCreated = [];
    /** The queue's clock, which a test moves on to have what is due later happen. */
    const clock = { now: 0 };
    const queue = createMessageQueue({ now: ()=>clock.now });
    /** The window manager, once it has said: what the screen is composed of. @type {any} */
    let windowService = null;
    // The screen as the engine composes it, its surfaces in memory of their own.
    const screen = createScreen({
        ...pixelMemory(),
        size: ()=>SCREEN,
        surfaceOf: hwnd=>windowService?.surfaceOf(hwnd) ?? null,
        windows: ()=>windowService?.surfaces() ?? [],
    });
    /** The screen as it shows now, a pixel at a time. */
    const desktop = {
        width: SCREEN.width,
        height: SCREEN.height,
        /** @param {number} x @param {number} y */
        read: (x, y)=>screen.compose()?.surface.read(x, y) ?? 0,
        /** @param {number} x @param {number} y @param {number} pixel */
        write: (x, y, pixel)=>screen.compose()?.surface.write(x, y, pixel),
    };
    /** @type {{ wndProc: number, hwnd: number, message: number, wParam: number,
     *     lParam: number }[]} */
    const dispatched = [];
    let presents = 0;
    let heapNext = HEAP;
    /** The process heap's blocks as the fake gives them, by address: their sizes. */
    /** @type {Map<number, number>} */
    const blockSizes = new Map();
    /** @param {number} bytes */
    const allocate = bytes=>{
        const at = heapNext;
        heapNext += (bytes + 15) & ~15;
        blockSizes.set(at, bytes);
        return at;
    };
    /** @type {string[]} */
    const faces = [];
    /** @param {{ height: number, faceName: string }} font */
    const metricsOf = font=>{
        faces.push(font.faceName);
        const em = Math.abs(font.height) || 16;
        return { height: em + 2, ascent: em, descent: 2, internalLeading: 2, externalLeading: 0,
            aveCharWidth: Math.ceil(em / 2), maxCharWidth: em };
    };

    const gdi = createGdiFunctions({ hold: testHold,
        guest: memory.guest,
        handles,
        surfaces: {
            allocate: bytes=>{
                const at = heapNext;
                heapNext += (bytes + 15) & ~15;
                return at;
            },
            free: ()=>{},
        },
        screen: SCREEN,
        graphics: {
            createDrawing: options=>createGdiDrawing(options),
            presentDesktop: dc=>screen.drawnOn(dc),
            surfaceFor: (dc, bitmap)=>{
                if (dc.kind !== 'memory')
                {
                    return screen.surfaceFor(dc);
                }
                return bitmap.pixels ? surfaceForDdb(bitmap)
                    : bitmap.bits ? surfaceForDibSection(bitmap, memory.bytes, 0) : null;
            },
            ...(engine ? {
                fontMetrics: metricsOf,
                /** @param {{ height: number, faceName: string }} font @param {string} text */
                textWidth: (font, text)=>textWidth(text, metricsOf(font).aveCharWidth),
            } : {}),
        },
    });

    const fns = createWindowFunctions({ directory: testDirectory(),
        guest: memory.guest,
        handles,
        queue,
        screen: SCREEN,
        desktopPicture,
        dispatch: (wndProc, message)=>{
            dispatched.push({ wndProc, ...message });
            return reply(message);
        },
        callerThread: ()=>THREAD,
        park: ()=>({ parked: true }),
        idle: ()=>new Promise(()=>{}),
        dc: ()=>({
            /** @param {number} hwnd @param {any} bounds */
            get: (hwnd, bounds = null)=>gdi.windowContext(hwnd, bounds),
            background: ()=>gdi.windowContext(0, null, true),
            /** @param {number} hwnd @param {number} hdc */
            release: (hwnd, hdc)=>gdi.table.ReleaseDC.handler([hwnd, hdc]),
        }),
        draw: gdi.draw,
        bitmapSize: bitmap=>gdi.bitmapSize(bitmap),
        windowService: service=>{
            windowService = service;
        },
        present: ()=>{
            screen.invalidate();
            presents++;
        },
        allocate,
        release: (/** @type {number} */ at)=>{
            blockSizes.delete(at);
        },
        block: (/** @type {number} */ at)=>{
            const size = blockSizes.get(at);
            return size === undefined ? null : { size, capacity: (size + 15) & ~15 };
        },
        registerControls: (controlHost, toolkit, register)=>{
            for (const definition of [...createCommonControls(controlHost, toolkit),
                ...createRichEditControls(controlHost, toolkit)])
            {
                register(definition);
            }
            // A class of the library kind keeping a frame of its own, three
            // pixels all round, and noting the client area WM_CREATE finds.
            /** @param {any} record @param {any} message @param {unknown} thread */
            const inset = (record, message, thread)=>{
                if (message.message === WM_NCCALCSIZE)
                {
                    const rect = new Int32Array(memory.readMemory(message.lParam, 16).slice()
                        .buffer);
                    memory.writeMemory(message.lParam, new Uint8Array(Int32Array.from(rect,
                        (value, index)=>value + (index < 2 ? 3 : -3)).buffer));
                    return 0;
                }
                if (message.message === WM_CREATE)
                {
                    insetCreated.push(controlHost.clientSize(record));
                }
                return toolkit.common(record, message, thread);
            };
            register({ name: INSET_CLASS, procedure: inset });
        },
    });
    const table = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => any }>} */ (/** @type {unknown} */ (fns));

    /**
     * Pumps the queue the way a program's loop does, until it is empty:
     * the dialog keys first, then translate and dispatch.
     *
     * @param {number} [dialog]
     */
    const pump = async(dialog = 0)=>{
        for (let guard = 0; guard < 1000; guard++)
        {
            if (table.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]) === 0)
            {
                return;
            }
            if (dialog !== 0 && await table.IsDialogMessageA.handler([dialog, MSG_BUFFER]) !== 0)
            {
                continue;
            }
            table.TranslateMessage.handler([MSG_BUFFER]);
            await table.DispatchMessageA.handler([MSG_BUFFER]);
        }
        throw new Error('the queue never emptied');
    };

    /** A message from the input layer: named by the pointer's position, not a window. */
    const mouse = (/** @type {number} */ message, /** @type {number} */ x,
        /** @type {number} */ y)=>queue.post({
        hwnd: 0, message, wParam: 0, lParam: ((y & 0xffff) << 16 | x & 0xffff) >>> 0,
        time: 0, x, y,
    });
    const key = (/** @type {number} */ message, /** @type {number} */ code)=>queue.post({
        hwnd: 0, message, wParam: code, lParam: 0, time: 0, x: 0, y: 0,
    });
    /** A click: down and up at one point. */
    const click = (/** @type {number} */ x, /** @type {number} */ y)=>{
        mouse(WM_LBUTTONDOWN, x, y);
        mouse(WM_LBUTTONUP, x, y);
    };
    /** The WM_COMMANDs the dialog procedure was handed, as [id, code, lParam]. */
    const commands = ()=>dispatched
        .filter(one=>one.wndProc === DIALOGPROC && one.message === WM_COMMAND)
        .map(one=>[one.wParam & 0xffff, one.wParam >>> 16, one.lParam]);
    /** Centre of a window on the screen. @param {number} hwnd */
    const centre = hwnd=>{
        table.GetWindowRect.handler([hwnd, OUT]);
        return {
            x: Math.floor((memory.u32(OUT) + memory.u32(OUT + 8)) / 2),
            y: Math.floor((memory.u32(OUT + 4) + memory.u32(OUT + 12)) / 2),
        };
    };

    return {
        memory, queue, desktop, gdi, fns: table, dispatched, pump, mouse, key, click,
        commands, centre, faces, presents: ()=>presents, clock, allocate, insetCreated,
    };
}

test('a built-in class is asked WM_NCCALCSIZE before WM_CREATE, and keeps the frame it answers',
    async()=>{
        // MSDN, WM_NCCALCSIZE: sent when the size and position of a window's
        // client area must be calculated; CreateWindowEx sends it between
        // WM_NCCREATE and WM_CREATE (msg.c WmCreateOverlappedSeq). A class
        // the window manager runs itself answers it as a program's does: a
        // rebar with WS_BORDER has a frame two pixels wide from the start.
        const context = setup();
        context.memory.putString(TEXT, INSET_CLASS);
        const hwnd = await context.fns.CreateWindowExA.handler([0, TEXT, 0, WS_POPUP, 10, 20,
            100, 50, 0, 0, HINSTANCE, 0]);
        assert.notEqual(hwnd, 0);
        assert.deepEqual(context.insetCreated, [{ width: 94, height: 44 }],
            'WM_CREATE finds the client area inside the frame it answered');
        context.fns.GetClientRect.handler([hwnd, OUT]);
        assert.deepEqual([0, 4, 8, 12].map(at=>context.memory.u32(OUT + at)), [0, 0, 94, 44]);
    });

/** The dialog every test starts from: a push button, a static, a check box. */
const WIZARD_PAGE = Object.freeze({
    style: WS_POPUP | WS_CAPTION | WS_VISIBLE | DS_MODALFRAME,
    title: 'Setup',
    x: 4, y: 4, cx: 100, cy: 60,
    controls: [
        { id: 3, className: 'Button', title: '&Next >', x: 56, y: 40, cx: 40, cy: 14,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON },
        { id: 100, className: 'Static', title: 'Welcome to the setup wizard', x: 4, y: 4,
            cx: 92, cy: 16, style: WS_CHILD | WS_VISIBLE },
        { id: 101, className: 'Button', title: '&Verify files', x: 4, y: 24, cx: 60, cy: 10,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_AUTOCHECKBOX },
    ],
});

/**
 * @param {ReturnType<typeof setup>} context
 * @param {Parameters<typeof putTemplate>[1]} [page]
 */
async function openDialog(context, page = WIZARD_PAGE){
    putTemplate(context.memory, page);
    const dialog = context.fns.CreateDialogIndirectParamA.handler(
        [HINSTANCE, TEMPLATE, 0, DIALOGPROC, 0]);
    assert.notEqual(dialog, 0);
    await context.pump(dialog);
    return dialog;
}

test('byte-exact: a dialog with a push button, a static and a check box paints as stored',
    async()=>{
        // What the classic controls look like, pinned pixel for pixel. The
        // reference beside this file is written once with WRITE_REFERENCE=1
        // and looked at; from then on any change to the painting is a change
        // to the picture, and has to be a deliberate one.
        const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
        // With a system menu, so its caption has the close box in the picture.
        const dialog = await openDialog(context, { ...WIZARD_PAGE,
            style: WIZARD_PAGE.style | 0x00080000 });
        context.fns.SendDlgItemMessageA.handler([dialog, 101, BM_SETCHECK, 1, 0]);
        await context.pump(dialog);

        // The common controls, in the band the dialog leaves empty below it:
        // a progress bar three fifths of the way along its range. Its region
        // of the reference is new; everything above it is the dialog's and
        // must come out exactly as it did before the bar existed.
        context.memory.putString(TEXT, 'msctls_progress32');
        const progress = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_POPUP | WS_VISIBLE, 8, 164, 200, 22, 0, 0, HINSTANCE, 0]);
        assert.notEqual(progress, 0);
        context.fns.SendMessageA.handler([progress, PBM_SETRANGE, 0, (100 << 16) | 0]);
        context.fns.SendMessageA.handler([progress, PBM_SETPOS, 60, 0]);
        await context.pump(dialog);

        // A tree view under the bar: a two-level component list with lines,
        // [+] buttons and check boxes, one item checked and one selected, so
        // the whole of the classic look is in the picture. Its region is new
        // too; the dialog's and the bar's are not.
        const INS2 = 0x15000;
        /** @param {number} at @param {number} value */
        const put32 = (at, value)=>context.memory.writeMemory(at, new Uint8Array([
            value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff,
        ]));
        context.memory.putString(TEXT, 'SysTreeView32');
        const tree = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_POPUP | WS_VISIBLE | TVS_HASBUTTONS | TVS_HASLINES | TVS_LINESATROOT
            | TVS_CHECKBOXES | TVS_SHOWSELALWAYS, 8, 200, 200, 110, 0, 0, HINSTANCE, 0]);
        assert.notEqual(tree, 0);
        /** @param {number} parent @param {string} text @param {any} [opts] */
        const insertTree = (parent, text, opts = {})=>{
            const [TVITEM, TVINSERTSTRUCT] = [structs.TVITEM.at(4), structs.TVINSERTSTRUCT.at(4)];
            put32(INS2 + TVINSERTSTRUCT.hParent, parent);
            put32(INS2 + TVINSERTSTRUCT.hInsertAfter, 0xffff0002);
            const item = INS2 + TVINSERTSTRUCT.item;
            put32(item + TVITEM.mask, TVIF_TEXT
                | (opts.state !== undefined ? TVIF_STATE : 0)
                | (opts.children ? TVIF_CHILDREN : 0));
            context.memory.putString(TEXT + 0x200, text);
            put32(item + TVITEM.pszText, TEXT + 0x200);
            if (opts.state !== undefined)
            {
                put32(item + TVITEM.state, opts.state);
                put32(item + TVITEM.stateMask, TVIS_STATEIMAGEMASK);
            }
            if (opts.children)
            {
                put32(item + TVITEM.cChildren, 1);
            }
            return context.fns.SendMessageA.handler([tree, TVM_INSERTITEMA, 0, INS2]);
        };
        const root = insertTree(0xffff0000, 'Components',
            { children: true, state: 2 << 12 });
        const child = insertTree(root, 'Game files');
        insertTree(root, 'Movies');
        insertTree(0xffff0000, 'Shortcuts');
        context.fns.SendMessageA.handler([tree, TVM_EXPAND, 2, root]);
        context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, 9, child]);
        await context.pump(dialog);

        if (process.env.WRITE_REFERENCE)
        {
            writeFileSync(REFERENCE, encodePng(context.desktop));
        }
        const stored = decodePng(new Uint8Array(readFileSync(REFERENCE)));
        assert.equal(stored.width, SCREEN.width);
        assert.equal(stored.height, SCREEN.height);
        let differing = 0;
        for (let y = 0; y < stored.height; y++)
        {
            for (let x = 0; x < stored.width; x++)
            {
                if (context.desktop.read(x, y) !== stored.pixels[y * stored.width + x])
                {
                    differing++;
                }
            }
        }
        assert.equal(differing, 0, 'every pixel is as stored');
        assert.equal(context.presents(), 4, 'one presentation per paint pass, four pumps');
    });

test('a click at the button\'s screen coordinates reaches the dialog as BN_CLICKED', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const button = context.fns.GetDlgItem.handler([dialog, 3]);
    const at = context.centre(button);

    context.click(at.x, at.y);
    await context.pump(dialog);
    assert.deepEqual(context.commands(), [[3, BN_CLICKED, button]],
        'WM_COMMAND(BN_CLICKED, 3) with the button as lParam');
    assert.equal(context.fns.GetFocus.handler([]), button, 'the click took the focus');

    // Pressed and released outside is not a click.
    context.mouse(WM_LBUTTONDOWN, at.x, at.y);
    context.mouse(WM_LBUTTONUP, 1, 1);
    await context.pump(dialog);
    assert.equal(context.commands().length, 1);
});

test('a shown static given new text paints it at once, with no message pumped', async()=>{
    // As the real static does: a setup labels each file it copies from a
    // loop that never looks at its queue, and the label changes on the screen.
    const context = setup();
    const dialog = await openDialog(context);
    const label = context.fns.GetDlgItem.handler([dialog, 100]);
    context.memory.putString(TEXT, 'Copying');
    context.fns.SetWindowTextA.handler([label, TEXT]);
    assert.equal(context.fns.GetUpdateRect.handler([label, 0, 0]), 0, 'nothing left to paint');
});

test('a BS_TOP check box draws its box at the top, beside its label', async()=>{
    // An installer's finish page set BS_TOP on tall check boxes: the label sat
    // at the top and the box a line below it, in the middle.
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'Button');
    /** @param {number} style */
    const boxTop = async style=>{
        const button = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | BS_AUTOCHECKBOX | style, 8, 60, 160, 36, dialog, 600,
            HINSTANCE, 0]);
        await context.pump(dialog);
        context.fns.GetWindowRect.handler([button, OUT]);
        const [left, top, , bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
        const shadow = 0x808080;
        let found = -1;
        for (let y = bottom - 1; y >= top; y--)
        {
            if ((context.desktop.read(left + 1, y) & 0xffffff) === shadow)
            {
                found = y - top;
            }
        }
        context.fns.DestroyWindow.handler([button]);
        await context.pump(dialog);
        return found;
    };
    assert.equal(await boxTop(0x0400), 0, 'BS_TOP: at the top');
    assert.equal(await boxTop(0), Math.floor((36 - 13) / 2), 'by default, in the middle');
    assert.equal(await boxTop(0x0800), 36 - 13, 'BS_BOTTOM: at the bottom');
});

test('a static repainted in part lays its text out in all of itself, as when whole', async()=>{
    // A dropped list closing over half a static left that half to repaint;
    // laid out in rcPaint, the text began again at the uncovered part's edge.
    const context = setup();
    const dialog = await openDialog(context);
    const label = context.fns.GetDlgItem.handler([dialog, 100]);
    context.memory.putString(TEXT, 'Birth date is for verification');
    context.fns.SetWindowTextA.handler([label, TEXT]);
    await context.pump(dialog);
    context.fns.GetWindowRect.handler([label, OUT]);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
    const pixels = ()=>Array.from({ length: (right - left) * (bottom - top) },
        (_, at)=>context.desktop.read(left + at % (right - left),
            top + Math.floor(at / (right - left))));
    const whole = pixels();
    const half = Math.floor((right - left) / 2);
    context.memory.writeMemory(OUT, Uint8Array.from([half, 0, 0, 0, 0, 0, 0, 0,
        right - left, 0, 0, 0, bottom - top, 0, 0, 0]));
    context.fns.InvalidateRect.handler([label, OUT, 1]);
    await context.pump(dialog);
    assert.deepEqual(pixels(), whole, 'the right half painted as it was');
});

test('a static passes the pointer through to the dialog unless it has SS_NOTIFY', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const label = context.fns.GetDlgItem.handler([dialog, 100]);
    const at = context.centre(label);
    assert.equal(context.fns.WindowFromPoint.handler([at.x, at.y]), dialog);
    assert.equal(context.fns.SendMessageA.handler([label, WM_NCHITTEST, 0, 0]) | 0, HTTRANSPARENT);

    context.mouse(WM_LBUTTONDOWN, at.x, at.y);
    await context.pump(dialog);
    const down = context.dispatched.find(one=>one.message === WM_LBUTTONDOWN);
    assert.ok(down);
    assert.equal(down.hwnd, dialog, 'the dialog procedure saw the click, in its own coordinates');
    context.fns.ClientToScreen.handler([dialog, (()=>{
        context.memory.writeMemory(OUT, new Uint8Array(8));
        return OUT;
    })()]);
    assert.deepEqual([down.lParam & 0xffff, down.lParam >>> 16],
        [at.x - context.memory.u32(OUT), at.y - context.memory.u32(OUT + 4)],
        'client coordinates: relative to the client origin, inside the frame');

    const notifying = { ...WIZARD_PAGE, controls: WIZARD_PAGE.controls.map(control=>(
        control.id === 100 ? { ...control, style: control.style | SS_NOTIFY } : control)) };
    const second = setup();
    const other = await openDialog(second, notifying);
    const notifier = second.fns.GetDlgItem.handler([other, 100]);
    assert.equal(second.fns.WindowFromPoint.handler([at.x, at.y]), notifier);
    assert.equal(second.fns.SendMessageA.handler([notifier, WM_NCHITTEST, 0, 0]), HTCLIENT);
});

test('WM_INITDIALOG is sent during CreateDialogParam, after the controls exist', async()=>{
    // A program that creates a dialog and then reads a control its procedure
    // was to fill in is entitled to find it filled: the message is sent from
    // inside the call, not posted for a loop that has not run yet, and it comes
    // before a template's WS_VISIBLE shows the window.
    /** @type {{ lParam: number, controlExists: boolean, visible: number }[]} */
    const seen = [];
    const context = setup({
        reply: message=>{
            if (message.message === WM_INITDIALOG)
            {
                seen.push({
                    lParam: message.lParam,
                    controlExists: context.fns.GetDlgItem.handler([message.hwnd, 100]) !== 0,
                    visible: context.fns.IsWindowVisible.handler([message.hwnd]),
                });
            }
            return 0;
        },
    });
    putTemplate(context.memory, WIZARD_PAGE);
    const dialog = context.fns.CreateDialogIndirectParamA.handler(
        [HINSTANCE, TEMPLATE, 0, DIALOGPROC, 0xabcd]);
    assert.notEqual(dialog, 0);
    assert.deepEqual(seen, [{ lParam: 0xabcd, controlExists: true, visible: 0 }],
        'sent inside the call, after the controls, before the window is shown');

    await context.pump(dialog);
    assert.equal(context.fns.IsWindowVisible.handler([dialog]), 1,
        'and the template WS_VISIBLE shows it once initialisation is done');
});

test('Tab moves the focus between the tab stops, and Shift+Tab back', async()=>{
    const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
    const dialog = await openDialog(context);
    const next = context.fns.GetDlgItem.handler([dialog, 3]);
    const check = context.fns.GetDlgItem.handler([dialog, 101]);
    assert.equal(context.fns.GetFocus.handler([]), next,
        'TRUE from WM_INITDIALOG gives the first tab stop the focus');
    assert.equal(context.fns.GetNextDlgTabItem.handler([dialog, next, 0]), check);
    assert.equal(context.fns.GetNextDlgTabItem.handler([dialog, check, 0]), next, 'wrapping');

    context.key(WM_KEYDOWN, VK_TAB);
    await context.pump(dialog);
    assert.equal(context.fns.GetFocus.handler([]), check);

    context.key(WM_KEYDOWN, VK_SHIFT);
    context.key(WM_KEYDOWN, VK_TAB);
    await context.pump(dialog);
    assert.equal(context.fns.GetFocus.handler([]), next);
});

test('Enter fires the default button and Escape is IDCANCEL', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const next = context.fns.GetDlgItem.handler([dialog, 3]);

    context.key(WM_KEYDOWN, VK_RETURN);
    await context.pump(dialog);
    assert.deepEqual(context.commands(), [[3, BN_CLICKED, next]]);

    context.key(WM_KEYDOWN, VK_ESCAPE);
    await context.pump(dialog);
    assert.deepEqual(context.commands().at(-1), [IDCANCEL, BN_CLICKED, 0],
        'no Cancel button, so lParam is nothing');

    // DM_SETDEFID moves Enter to another button.
    context.fns.SendMessageA.handler([dialog, DM_SETDEFID, 101, 0]);
    assert.equal(context.fns.SendMessageA.handler([dialog, DM_GETDEFID, 0, 0]) & 0xffff, 101);
    context.key(WM_KEYDOWN, VK_RETURN);
    await context.pump(dialog);
    assert.equal(context.commands().at(-1)?.[0], 101);
});

test('the default push button follows the dialog manager\'s focus, and DM_SETDEFID', async()=>{
    // user32's dialog tests (WM_NEXTDLGCTL): the push button the dialog
    // manager moves the focus to is styled BS_DEFPUSHBUTTON and the default
    // one BS_PUSHBUTTON, DM_GETDEFID staying what it was -- the template's
    // default push button until DM_SETDEFID names another -- and a control
    // that is no push button taking the focus gives the default its style
    // back. DM_SETDEFID moves the style from the old default to the new.
    // Enter presses the push button with the focus only while it is the
    // default; otherwise the default id.
    const BS_TYPEMASK = 0x0f;
    const IDOK = 1;
    const page = { ...WIZARD_PAGE, controls: [
        { id: 10, className: 'Edit', title: '', x: 4, y: 4, cx: 60, cy: 12,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP },
        { id: IDOK, className: 'Button', title: 'OK', x: 4, y: 40, cx: 40, cy: 14,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP | BS_DEFPUSHBUTTON },
        { id: IDCANCEL, className: 'Button', title: 'Cancel', x: 50, y: 40, cx: 40, cy: 14,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP },
    ] };
    const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
    const dialog = await openDialog(context, page);
    const [edit, ok, cancel] = [10, IDOK, IDCANCEL]
        .map(id=>context.fns.GetDlgItem.handler([dialog, id]));
    /** The two buttons' types, OK's then Cancel's. */
    const kinds = ()=>[ok, cancel]
        .map(hwnd=>context.fns.GetWindowLongA.handler([hwnd, -16]) & BS_TYPEMASK);
    const defaultId = ()=>context.fns.SendMessageA.handler([dialog, DM_GETDEFID, 0, 0]);
    assert.equal(context.fns.GetFocus.handler([]), edit);
    assert.equal(defaultId(), (0x534b << 16 | IDOK) >>> 0, 'the template\'s default push button');

    context.key(WM_KEYDOWN, VK_TAB);
    context.key(WM_KEYDOWN, VK_TAB);
    await context.pump(dialog);
    assert.equal(context.fns.GetFocus.handler([]), cancel);
    assert.deepEqual(kinds(), [0, BS_DEFPUSHBUTTON], 'the focus took the default style');
    assert.equal(defaultId() & 0xffff, IDOK, 'but not the default id');
    context.key(WM_KEYDOWN, VK_RETURN);
    await context.pump(dialog);
    assert.deepEqual(context.commands().at(-1), [IDCANCEL, BN_CLICKED, cancel]);

    context.key(WM_KEYDOWN, VK_TAB);
    await context.pump(dialog);
    assert.equal(context.fns.GetFocus.handler([]), edit);
    assert.deepEqual(kinds(), [BS_DEFPUSHBUTTON, 0], 'the default has its style back');

    context.fns.SendMessageA.handler([dialog, DM_SETDEFID, IDCANCEL, 0]);
    assert.deepEqual(kinds(), [0, BS_DEFPUSHBUTTON]);
    context.key(WM_KEYDOWN, VK_TAB);
    await context.pump(dialog);
    assert.equal(context.fns.GetFocus.handler([]), ok);
    context.fns.SendMessageA.handler([dialog, DM_SETDEFID, IDCANCEL, 0]);
    context.fns.SendMessageA.handler([ok, 0x00f4, 0, 1]);
    context.key(WM_KEYDOWN, VK_RETURN);
    await context.pump(dialog);
    assert.deepEqual(context.commands().at(-1), [IDCANCEL, BN_CLICKED, cancel],
        'a push button with the focus that is not the default is not what Enter presses');
});

test('an auto check box toggles on a click and on Space, and answers BM_GETCHECK', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const check = context.fns.GetDlgItem.handler([dialog, 101]);
    assert.equal(context.fns.SendDlgItemMessageA.handler([dialog, 101, BM_GETCHECK, 0, 0]), 0);

    const at = context.centre(check);
    context.click(at.x, at.y);
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([check, BM_GETCHECK, 0, 0]), 1);
    assert.deepEqual(context.commands(), [[101, BN_CLICKED, check]]);

    context.key(WM_KEYDOWN, VK_SPACE);
    context.key(WM_KEYUP, VK_SPACE);
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([check, BM_GETCHECK, 0, 0]), 0,
        'Space on the focused check box toggles it back');
});

test('auto radio buttons check one and clear the rest of their group', async()=>{
    const radios = { ...WIZARD_PAGE, controls: [
        { id: 200, className: 'Button', title: 'Full', x: 4, y: 4, cx: 40, cy: 10,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP | 0x00020000 | BS_AUTORADIOBUTTON },
        { id: 201, className: 'Button', title: 'Compact', x: 4, y: 16, cx: 40, cy: 10,
            style: WS_CHILD | WS_VISIBLE | BS_AUTORADIOBUTTON },
        { id: 202, className: 'Button', title: 'Options', x: 4, y: 30, cx: 60, cy: 24,
            style: WS_CHILD | WS_VISIBLE | BS_GROUPBOX },
    ] };
    const context = setup();
    const dialog = await openDialog(context, radios);
    context.fns.CheckRadioButton.handler([dialog, 200, 201, 200]);
    assert.equal(context.fns.SendDlgItemMessageA.handler([dialog, 200, BM_GETCHECK, 0, 0]), 1);

    const at = context.centre(context.fns.GetDlgItem.handler([dialog, 201]));
    context.click(at.x, at.y);
    await context.pump(dialog);
    assert.equal(context.fns.SendDlgItemMessageA.handler([dialog, 201, BM_GETCHECK, 0, 0]), 1);
    assert.equal(context.fns.SendDlgItemMessageA.handler([dialog, 200, BM_GETCHECK, 0, 0]), 0,
        'the other radio button in the group was cleared');
});

test('an edit takes typing at its caret, selects, and tells its parent EN_CHANGE', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'Edit');
    const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP, 8, 60, 120, 20, dialog, 300, HINSTANCE, 0]);
    assert.notEqual(edit, 0);
    await context.fns.SetFocus.handler([edit]);
    await context.pump(dialog);

    for (const character of 'ab')
    {
        context.key(WM_CHAR, character.charCodeAt(0));
    }
    await context.pump(dialog);
    assert.equal(context.fns.GetWindowTextA.handler([edit, OUT, 16]), 2);
    assert.equal(context.memory.readCString(OUT, 16), 'ab');
    assert.deepEqual(context.commands().filter(([id, code])=>id === 300 && code === EN_CHANGE)
        .length, 2, 'once per change');

    // The caret moves, Shift extends the selection, and typing replaces it.
    context.key(WM_KEYDOWN, VK_LEFT);
    await context.pump(dialog);
    context.key(WM_KEYDOWN, VK_SHIFT);
    context.key(WM_KEYDOWN, VK_LEFT);
    await context.pump(dialog);
    context.key(WM_KEYUP, VK_SHIFT);
    const selection = context.fns.SendMessageA.handler([edit, EM_GETSEL, 0, 0]);
    assert.deepEqual([selection & 0xffff, selection >>> 16], [0, 1]);
    context.key(WM_CHAR, 'X'.charCodeAt(0));
    await context.pump(dialog);
    assert.equal(context.fns.GetWindowTextA.handler([edit, OUT, 16]), 2);
    assert.equal(context.memory.readCString(OUT, 16), 'Xb');

    context.fns.SendMessageA.handler([edit, EM_SETSEL, 0, -1]);
    context.memory.putString(TEXT, 'replaced');
    context.fns.SendMessageA.handler([edit, EM_REPLACESEL, 0, TEXT]);
    context.fns.GetWindowTextA.handler([edit, OUT, 16]);
    assert.equal(context.memory.readCString(OUT, 16), 'replaced');

    context.fns.SendMessageA.handler([edit, EM_LIMITTEXT, 9, 0]);
    context.key(WM_CHAR, '!'.charCodeAt(0));
    context.key(WM_CHAR, '?'.charCodeAt(0));
    await context.pump(dialog);
    context.fns.GetWindowTextA.handler([edit, OUT, 16]);
    assert.equal(context.memory.readCString(OUT, 16), 'replaced!', 'the limit holds');

    context.fns.SetWindowLongA.handler([edit, -16, WS_CHILD | WS_VISIBLE | ES_READONLY]);
    context.key(WM_CHAR, 'z'.charCodeAt(0));
    await context.pump(dialog);
    context.fns.GetWindowTextA.handler([edit, OUT, 16]);
    assert.equal(context.memory.readCString(OUT, 16), 'replaced!', 'read-only takes nothing');
});

/**
 * A dialog that records the owner-draw messages its procedure is handed, the
 * DRAWITEMSTRUCT read while it is still there.
 */
async function ownerDrawDialog(){
    const WM_DRAWITEM = 0x002b;
    /** @type {any[]} */
    const seen = [];
    /** @type {any} */
    let context = null;
    context = setup({
        reply: message=>{
            if (message.message === WM_DRAWITEM)
            {
                const at = message.lParam;
                const [type, id, item, action, state, hwnd, hdc, left, top, right, bottom]
                    = Array.from({ length: 11 }, (_, index)=>context.memory.u32(at + index * 4));
                seen.push({ message: 'draw', wParam: message.wParam, type, id, item, action,
                    state, hwnd, hdc, rect: [left, top, right, bottom] });
            }
            else if (message.message >= 0x0133 && message.message <= 0x0138)
            {
                seen.push({ message: `ctlcolor 0x${message.message.toString(16)}` });
            }
            else if (message.message === WM_COMMAND)
            {
                seen.push({ message: 'command', code: message.wParam >>> 16 });
            }
            return 0;
        },
    });
    const dialog = await openDialog(context);
    seen.length = 0;
    return { context, dialog, seen };
}

test('an owner-drawn button is drawn by its parent, told what changed', async()=>{
    // user32's message tests: a BS_OWNERDRAW button asks WM_CTLCOLORBTN and
    // then hands WM_DRAWITEM to its parent -- ODA_DRAWENTIRE when it paints,
    // ODA_FOCUS with ODS_FOCUS when it takes the focus, ODA_SELECT with
    // ODS_SELECTED when BM_SETSTATE pushes it.
    const BS_OWNERDRAW = 0x000b;
    const BS_NOTIFY = 0x4000;
    const BM_SETSTATE = 0x00f3;
    const ODT_BUTTON = 4;
    const ODA_DRAWENTIRE = 1;
    const ODA_SELECT = 2;
    const ODA_FOCUS = 4;
    const ODS_SELECTED = 1;
    const ODS_FOCUS = 0x10;
    const BN_SETFOCUS = 6;
    const { context, dialog, seen } = await ownerDrawDialog();
    context.memory.putString(TEXT, 'Button');
    const button = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | BS_OWNERDRAW | BS_NOTIFY, 150, 110, 50, 14, dialog, 0xe,
        HINSTANCE, 0]);
    await context.pump(dialog);
    // The dialog paints under the new button first (WM_CTLCOLORDLG for its
    // background): the engine repaints a child's area from its parent up.
    assert.deepEqual(seen.map(one=>one.message), ['ctlcolor 0x136', 'ctlcolor 0x135', 'draw']);
    const [, , painted] = seen;
    assert.deepEqual([painted.wParam, painted.type, painted.id, painted.item, painted.action,
        painted.state, painted.hwnd], [0xe, ODT_BUTTON, 0xe, 0, ODA_DRAWENTIRE, 0, button]);
    assert.notEqual(painted.hdc, 0, 'a context to draw in');
    assert.deepEqual(painted.rect, [0, 0, 50, 14], 'the client area');

    seen.length = 0;
    await context.fns.SetFocus.handler([button]);
    assert.deepEqual(seen.map(one=>[one.message, one.action, one.state, one.code]), [
        ['ctlcolor 0x135', undefined, undefined, undefined],
        ['draw', ODA_FOCUS, ODS_FOCUS, undefined],
        ['command', undefined, undefined, BN_SETFOCUS],
    ]);

    seen.length = 0;
    await context.fns.SendMessageA.handler([button, BM_SETSTATE, 1, 0]);
    assert.deepEqual(seen.map(one=>[one.message, one.action, one.state]), [
        ['ctlcolor 0x135', undefined, undefined],
        ['draw', ODA_SELECT, ODS_SELECTED | ODS_FOCUS],
    ]);
});

test('an owner-drawn button in a hidden window is not drawn as it is focused or pushed', async()=>{
    // Wine's button.c paints a button's change at once only if IsWindowVisible:
    // a window under a parent not shown yet draws nothing, and its parent is
    // asked for no colour. 3DMark06's registration dialog sets the focus on an
    // owner-drawn button while the dialog is still hidden; its MFC object
    // handles the reflected WM_CTLCOLORBTN only once it is set up, and asked
    // before, it read through a null pointer.
    const BS_OWNERDRAW = 0x000b;
    const BS_NOTIFY = 0x4000;
    const BM_SETSTATE = 0x00f3;
    const BN_SETFOCUS = 6;
    const SW_HIDE = 0;
    const { context, dialog, seen } = await ownerDrawDialog();
    await context.fns.ShowWindow.handler([dialog, SW_HIDE]);
    context.memory.putString(TEXT, 'Button');
    const button = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | BS_OWNERDRAW | BS_NOTIFY, 150, 110, 50, 14, dialog, 0xe,
        HINSTANCE, 0]);
    seen.length = 0;
    await context.fns.SetFocus.handler([button]);
    await context.fns.SendMessageA.handler([button, BM_SETSTATE, 1, 0]);
    assert.deepEqual(seen.map(one=>[one.message, one.code]), [['command', BN_SETFOCUS]]);
});

test('an owner-drawn static is drawn by its parent', async()=>{
    // As documented for SS_OWNERDRAW: the parent draws it on WM_DRAWITEM,
    // having been asked WM_CTLCOLORSTATIC first.
    const SS_OWNERDRAW = 0x000d;
    const ODT_STATIC = 5;
    const ODA_DRAWENTIRE = 1;
    const { context, dialog, seen } = await ownerDrawDialog();
    context.memory.putString(TEXT, 'Static');
    const shown = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | SS_OWNERDRAW, 150, 110, 40, 20, dialog, 7, HINSTANCE, 0]);
    await context.pump(dialog);
    assert.deepEqual(seen.map(one=>one.message), ['ctlcolor 0x136', 'ctlcolor 0x138', 'draw'],
        'the dialog paints under it first');
    assert.deepEqual([seen[2].wParam, seen[2].type, seen[2].id, seen[2].action, seen[2].state,
        seen[2].hwnd], [7, ODT_STATIC, 7, ODA_DRAWENTIRE, 0, shown]);
    assert.deepEqual(seen[2].rect, [0, 0, 40, 20]);
});

test('an edit writes its text in the colour WM_CTLCOLOREDIT set', async()=>{
    // A game's name box answers a black brush and sets white text on the
    // context; written in the window text colour instead, every letter typed
    // was black on black until the dialog closed.
    const WHITE = 0x00ffffff;
    /** @type {any} */
    let gdi = null;
    const context = setup({
        reply: message=>{
            if (message.message === 0x0133)
            {
                gdi.table.SetTextColor.handler([message.wParam, WHITE]);
                gdi.table.SetBkColor.handler([message.wParam, 0]);
                return gdi.table.GetStockObject.handler([4]);
            }
            return 0;
        },
    });
    gdi = context.gdi;
    const dialog = await openDialog(context, { ...WIZARD_PAGE, controls: [
        { id: 102, className: 'Edit', title: 'WWWW', x: 4, y: 4, cx: 60, cy: 14,
            style: WS_CHILD | WS_VISIBLE },
    ] });
    context.fns.GetWindowRect.handler([context.fns.GetDlgItem.handler([dialog, 102]), OUT]);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
    const seen = new Set();
    for (let y = top; y < bottom; y++)
    {
        for (let x = left; x < right; x++)
        {
            seen.add(context.desktop.read(x, y));
        }
    }
    assert.ok(seen.has(0x00ffffff), 'the letters are white');
});

test('statics and check boxes write their text in the colour WM_CTLCOLORSTATIC set',
    async()=>{
        // As documented for WM_CTLCOLORSTATIC: the parent sets the text
        // colour on the device context it is handed and answers the brush,
        // and the control draws its text in it. A push button keeps the
        // system colours, as documented for WM_CTLCOLORBTN.
        const RED = 0x000000ff;
        /** @type {any} */
        let gdi = null;
        const context = setup({
            reply: message=>{
                if (message.message === WM_CTLCOLORSTATIC || message.message === 0x0135)
                {
                    gdi.table.SetTextColor.handler([message.wParam, RED]);
                    gdi.table.SetBkMode.handler([message.wParam, TRANSPARENT]);
                    return gdi.table.GetStockObject.handler([LTGRAY_BRUSH]);
                }
                return 0;
            },
        });
        gdi = context.gdi;
        const dialog = await openDialog(context);
        /** @param {number} id @returns {Set<number>} the pixels in the control */
        const colours = id=>{
            context.fns.GetWindowRect.handler([context.fns.GetDlgItem.handler([dialog, id]), OUT]);
            const [left, top, right, bottom] = [0, 4, 8, 12]
                .map(at=>context.memory.u32(OUT + at));
            const seen = new Set();
            for (let y = top; y < bottom; y++)
            {
                for (let x = left; x < right; x++)
                {
                    seen.add(context.desktop.read(x, y));
                }
            }
            return seen;
        };
        const red = 0x00ff0000;
        assert.ok(colours(100).has(red), 'the static\'s text is red');
        assert.ok(!colours(100).has(0), 'and none of it is left black');
        assert.ok(colours(101).has(red), 'so is the check box\'s');
        assert.ok(!colours(3).has(red), 'a push button keeps its own');
    });

test('a static\'s text is drawn over the context\'s background colour unless it is transparent',
    async()=>{
        // As documented for WM_CTLCOLORSTATIC: the parent may set the
        // background colour and mode of the context it is handed as well as
        // the text colour; the default procedure sets the system's -- window
        // text on the 3D face -- so a dialog's static is drawn in the
        // dialog's colours unless the dialog procedure answers otherwise.
        const GREEN = 0x0000ff00;
        const WHITE = 0x00ffffff;
        /** @type {any} */
        let gdi = null;
        let answer = true;
        let mode = OPAQUE;
        const context = setup({
            reply: message=>{
                if (message.message === WM_CTLCOLORSTATIC && answer)
                {
                    gdi.table.SetBkColor.handler([message.wParam, GREEN]);
                    gdi.table.SetBkMode.handler([message.wParam, mode]);
                    return gdi.table.GetStockObject.handler([LTGRAY_BRUSH]);
                }
                return 0;
            },
        });
        gdi = context.gdi;
        const dialog = await openDialog(context);
        const hwnd = context.fns.GetDlgItem.handler([dialog, 100]);
        /** @returns {Set<number>} the pixels in the static */
        const colours = ()=>{
            context.fns.GetWindowRect.handler([hwnd, OUT]);
            const [left, top, right, bottom] = [0, 4, 8, 12]
                .map(at=>context.memory.u32(OUT + at));
            const seen = new Set();
            for (let y = top; y < bottom; y++)
            {
                for (let x = left; x < right; x++)
                {
                    seen.add(context.desktop.read(x, y));
                }
            }
            return seen;
        };
        /** Paints the static again and answers its pixels. */
        const repaint = async()=>{
            context.fns.InvalidateRect.handler([hwnd, 0, 1]);
            await context.pump(dialog);
            return colours();
        };
        assert.ok(colours().has(GREEN), 'opaque: the text sits on the green background');
        mode = TRANSPARENT;
        assert.ok(!(await repaint()).has(GREEN), 'transparent: on the brush alone');
        answer = false;
        const plain = await repaint();
        assert.ok(!plain.has(GREEN) && !plain.has(WHITE),
            'left to the default: the 3D face, not the context\'s own white');
        assert.ok(plain.has(0), 'and the window text colour');
    });

test('an edit copies, cuts, pastes and clears through the clipboard, and undoes a change',
    async()=>{
        // user32's edit tests: WM_PASTE inserts the clipboard's CF_TEXT, and a
        // single-line edit keeps only its first line. The rest as documented
        // for the edit control's clipboard messages and EM_CANUNDO.
        const WM_CUT = 0x0300;
        const WM_COPY = 0x0301;
        const WM_PASTE = 0x0302;
        const WM_CLEAR = 0x0303;
        const WM_UNDO = 0x0304;
        const EM_CANUNDO = 0x00c6;
        const EM_EMPTYUNDOBUFFER = 0x00cd;
        const EM_SETREADONLY = 0x00cf;
        const CF_TEXT = 1;
        const context = setup();
        const dialog = await openDialog(context);
        const { fns, memory } = context;
        memory.putString(TEXT, 'Edit');
        const edit = fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
            WS_CHILD | WS_VISIBLE, 8, 110, 100, 20, dialog, 300, HINSTANCE, 0]);
        /** @param {number} message @param {number} [wParam] @param {number} [lParam] */
        const send = (message, wParam = 0, lParam = 0)=>
            fns.SendMessageA.handler([edit, message, wParam, lParam]);
        const text = ()=>{
            fns.GetWindowTextA.handler([edit, OUT, 64]);
            return memory.readCString(OUT, 64);
        };
        const clipboard = ()=>{
            fns.OpenClipboard.handler([0]);
            const handle = fns.GetClipboardData.handler([CF_TEXT]);
            fns.CloseClipboard.handler([]);
            return handle === 0 ? null : memory.readCString(handle, 64);
        };
        /** @param {string} value */
        const putClipboard = value=>{
            const at = memory.putString(TEXT + 0x100, value);
            fns.OpenClipboard.handler([0]);
            fns.EmptyClipboard.handler([]);
            fns.SetClipboardData.handler([CF_TEXT, at]);
            fns.CloseClipboard.handler([]);
        };
        memory.putString(TEXT, 'hello world');
        fns.SetWindowTextA.handler([edit, TEXT]);
        assert.equal(send(EM_CANUNDO), 0, 'nothing to undo after WM_SETTEXT');

        send(EM_SETSEL, 0, 5);
        send(WM_COPY);
        assert.equal(clipboard(), 'hello', 'the selection is on the clipboard');
        assert.equal(text(), 'hello world', 'and still in the edit');

        send(EM_SETSEL, 6, 11);
        send(WM_PASTE);
        assert.equal(text(), 'hello hello');
        assert.equal(send(EM_CANUNDO), 1);
        send(WM_UNDO);
        assert.equal(text(), 'hello world', 'the paste undone');

        send(EM_SETSEL, 0, 6);
        send(WM_CUT);
        assert.equal(text(), 'world');
        assert.equal(clipboard(), 'hello ');
        send(EM_SETSEL, 0, 2);
        send(WM_CLEAR);
        assert.equal(text(), 'rld');
        send(EM_EMPTYUNDOBUFFER);
        assert.equal(send(EM_CANUNDO), 0);

        putClipboard('first line\r\nsecond line');
        send(EM_SETSEL, 0, -1);
        send(WM_PASTE);
        assert.equal(text(), 'first line', 'a single-line edit keeps the first line');

        send(EM_SETREADONLY, 1);
        send(EM_SETSEL, 0, 5);
        send(WM_CUT);
        send(WM_CLEAR);
        send(WM_PASTE);
        assert.equal(text(), 'first line', 'read-only: nothing taken out or put in');
        send(WM_COPY);
        assert.equal(clipboard(), 'first', 'but copying still works');
    });

test('typing inside a modal loop reaches the edit with the focus, translated', async()=>{
    // DialogBox pumps for the program, so it translates for the program too:
    // a key press left alone by the dialog manager becomes the character an
    // edit types. The dialog procedure gives the focus to the first tab
    // stop, the edit, and ends the dialog once two characters have landed.
    let typed = '';
    const context = setup({ reply: message=>{
        if (message.message === WM_INITDIALOG)
        {
            return 1;
        }
        if (message.message === WM_COMMAND && (message.wParam >>> 16) === EN_SETFOCUS)
        {
            for (const code of [0x49, 0x4c])
            {
                context.key(WM_KEYDOWN, code);
                context.key(WM_KEYUP, code);
            }
        }
        if (message.message === WM_COMMAND && (message.wParam >>> 16) === EN_CHANGE
            && context.fns.GetWindowTextA.handler([message.lParam, OUT, 16]) === 2)
        {
            typed = context.memory.readCString(OUT, 16);
            context.fns.EndDialog.handler([message.hwnd, 5]);
        }
        return 0;
    } });
    putTemplate(context.memory, {
        ...WIZARD_PAGE,
        controls: [
            { id: 300, className: 'Edit', title: '', x: 4, y: 4, cx: 60, cy: 10,
                style: WS_CHILD | WS_VISIBLE | WS_TABSTOP },
            ...WIZARD_PAGE.controls,
        ],
    });
    assert.equal(await context.fns.DialogBoxIndirectParamA.handler(
        [HINSTANCE, TEMPLATE, 0, DIALOGPROC, 0]), 5);
    assert.equal(typed, 'il');
});

test('an edit places its caret and selection where the drawn text ends', async()=>{
    // Measured, not gridded: with a proportional face the grid puts the
    // caret past narrow characters and short of wide ones.
    const context = setup({ engine: true });
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'Edit');
    // Clear of the page's own controls, which are stacked above a control
    // made after them and would take the clicks below.
    const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP, 8, 88, 100, 20, dialog, 300, HINSTANCE, 0]);
    assert.notEqual(edit, 0);
    await context.fns.SetFocus.handler([edit]);
    for (const character of 'il')
    {
        context.key(WM_CHAR, character.charCodeAt(0));
    }
    await context.pump(dialog);

    // The client area's corner on the screen: inside the client edge.
    context.memory.writeMemory(OUT, new Uint8Array(8));
    context.fns.ClientToScreen.handler([edit, OUT]);
    const left = context.memory.u32(OUT);
    const top = context.memory.u32(OUT + 4);
    context.fns.GetClientRect.handler([edit, OUT]);
    const y = top + Math.floor(context.memory.u32(OUT + 12) / 2);
    // The system font here averages 8 across; 'i' and 'l' are a pixel
    // narrower each, so the text ends 14 in from the margin, where a grid
    // of the widest character would have said 18.
    const ink = 0x00000000;
    const paper = 0x00ffffff;
    const width = textWidth('il', 8);
    assert.equal(width, 14);
    // The caret is the thread's, drawn by inverting what is under it: the
    // colour comes out black and the fourth byte, inverted too, is no
    // part of the colour.
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, ink,
        'the caret, where the text ends');
    assert.equal(context.desktop.read(left + 1 + 18, y), paper, 'and not on the grid');

    // A click just past the second character lands the caret after it, and
    // one between the two lands before the second.
    context.click(left + 1 + width + 1, y);
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([edit, EM_GETSEL, 0, 0]) & 0xffff, 2);
    context.click(left + 1 + textWidth('i', 8) + 1, y);
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([edit, EM_GETSEL, 0, 0]) & 0xffff, 1);

    // Shift+End selects to the end, and the highlight ends with the text.
    context.key(WM_KEYDOWN, VK_SHIFT);
    context.key(WM_KEYDOWN, 0x23);
    await context.pump(dialog);
    context.key(WM_KEYUP, VK_SHIFT);
    const highlight = 0x00000080;
    assert.equal(context.desktop.read(left + 1 + width - 1, y), highlight);
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, ink,
        'the caret at its end');
    assert.equal(context.desktop.read(left + 1 + width + 1, y), paper);
});

test('a bitmap caret inverts where its bitmap is white, and moves without a trace', async()=>{
    // PuTTY gives the system a caret of zeros, so as to draw a cursor of its own.
    const context = setup({ engine: true });
    const dialog = await openDialog(context);
    context.memory.writeMemory(OUT, new Uint8Array(8));
    context.fns.ClientToScreen.handler([dialog, OUT]);
    const [left, top] = [context.memory.u32(OUT), context.memory.u32(OUT + 4)];
    const [x, y] = [2, 1];
    const pixels = (/** @type {number} */ dx = 0)=>[0, 1, 2, 3].map(at=>
        context.desktop.read(left + x + dx + (at & 1), top + y + (at >> 1)) & 0xffffff);
    const before = pixels();
    const moved = pixels(4);
    const caretOf = async(/** @type {number[]} */ rows)=>{
        context.memory.writeMemory(OUT, new Uint8Array(rows.flatMap(row=>[row, 0])));
        const bitmap = context.gdi.table.CreateBitmap.handler([2, 2, 1, 1, OUT]);
        assert.equal(context.fns.CreateCaret.handler([dialog, bitmap, 0, 0]), 1);
        context.fns.SetCaretPos.handler([x, y]);
        context.fns.ShowCaret.handler([dialog]);
    };
    const inverted = (/** @type {number} */ colour)=>~colour & 0xffffff;
    await caretOf([0x80, 0x40]);
    assert.deepEqual(pixels(), [inverted(before[0]), before[1], before[2], inverted(before[3])],
        'a diagonal');
    context.fns.SetCaretPos.handler([x + 4, y]);
    assert.deepEqual(pixels(), before);
    assert.deepEqual(pixels(4), [inverted(moved[0]), moved[1], moved[2], inverted(moved[3])]);
    context.fns.DestroyCaret.handler([]);
    assert.deepEqual(pixels(4), moved);
    await caretOf([0, 0]);
    assert.deepEqual(pixels(), before, 'one of zeros shows nothing');
});

test('an edit shows the thread\'s caret: the one GetCaretPos reads and HideCaret hides', async()=>{
    // The real edit control creates the caret when it gains the focus and
    // destroys it when it loses it; a program that asks where the caret is,
    // or hides it to draw over the edit, finds the edit's.
    const context = setup({ engine: true });
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'Edit');
    const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
        WS_CHILD | WS_VISIBLE | WS_TABSTOP, 8, 88, 100, 20, dialog, 300, HINSTANCE, 0]);
    await context.fns.SetFocus.handler([edit]);
    for (const character of 'il')
    {
        context.key(WM_CHAR, character.charCodeAt(0));
    }
    await context.pump(dialog);

    context.memory.writeMemory(OUT, new Uint8Array(8));
    assert.equal(context.fns.GetCaretPos.handler([OUT]), 1);
    const width = textWidth('il', 8);
    assert.equal(context.memory.u32(OUT), 1 + width, 'after the text, inside the margin');

    context.memory.writeMemory(OUT + 8, new Uint8Array(8));
    context.fns.ClientToScreen.handler([edit, OUT + 8]);
    const left = context.memory.u32(OUT + 8);
    const top = context.memory.u32(OUT + 12);
    const y = top + context.memory.u32(OUT + 4) + 2;
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, 0, 'shown');
    assert.equal(context.fns.HideCaret.handler([edit]), 1);
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, 0x00ffffff, 'hidden');
    assert.equal(context.fns.ShowCaret.handler([edit]), 1);
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, 0, 'shown again');

    // The focus gone, so is the caret.
    await context.fns.SetFocus.handler([dialog]);
    await context.pump(dialog);
    assert.equal(context.fns.HideCaret.handler([0]), 0);
    assert.equal(context.desktop.read(left + 1 + width, y) & 0xffffff, 0x00ffffff);
});

test('a read-only multi-line edit breaks its text into lines and scrolls by pages', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'Edit');
    const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
        WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_READONLY,
        8, 60, 200, 40, dialog, 301, HINSTANCE, 0]);
    const licence = Array.from({ length: 12 }, (_, index)=>`Clause ${index + 1} of the licence`)
        .join('\r\n');
    context.memory.putString(TEXT, licence);
    context.fns.SetWindowTextA.handler([edit, TEXT]);
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([edit, EM_GETLINECOUNT, 0, 0]), 12);
    assert.equal(context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE, 0, 0]), 0);

    await context.fns.SetFocus.handler([edit]);
    context.key(WM_KEYDOWN, VK_NEXT);
    await context.pump(dialog);
    assert.ok(context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE, 0, 0]) > 0,
        'Page Down scrolled');
    context.fns.SendMessageA.handler([edit, WM_VSCROLL, 6, 0]);
    assert.equal(context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE, 0, 0]), 0,
        'SB_TOP goes back to the top');
});

test('a multi-line edit\'s own scroll bar follows its lines, as GetScrollInfo reads it',
    async()=>{
        // A licence page enables "I accept" once the box's bar says the text
        // is read to its end. The bar stayed at its default, top and all,
        // however far the text scrolled, and the page never let anyone on.
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Edit');
        const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_READONLY,
            8, 60, 200, 40, dialog, 301, HINSTANCE, 0]);
        context.memory.putString(TEXT, Array.from({ length: 12 }, (_, index)=>`Clause ${index}`)
            .join('\r\n'));
        context.fns.SetWindowTextA.handler([edit, TEXT]);
        await context.pump(dialog);
        const SB_VERT = 1;
        const SIF_ALL = 0x17;
        const INFO = 0x16000;
        const info = ()=>{
            context.memory.writeMemory(INFO, new Uint8Array(28));
            context.memory.writeMemory(INFO, new Uint8Array([28, 0, 0, 0, SIF_ALL, 0, 0, 0]));
            assert.equal(context.fns.GetScrollInfo.handler([edit, SB_VERT, INFO]), 1);
            const [min, max, page, pos] = [8, 12, 16, 20].map(at=>context.memory.u32(INFO + at));
            return { min, max, page, pos };
        };
        const first = info();
        assert.equal(first.max, 11, 'twelve lines');
        assert.equal(first.pos, 0);
        assert.ok(first.page > 0 && first.page < 12, `the lines that show: ${first.page}`);
        const SB_BOTTOM = 7;
        context.fns.SendMessageA.handler([edit, WM_VSCROLL, SB_BOTTOM, 0]);
        const last = info();
        assert.equal(last.pos, last.max - last.page + 1, 'at the end, as the bar says');
        assert.equal(last.pos, context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE,
            0, 0]));
        context.memory.putString(TEXT, 'One line');
        context.fns.SetWindowTextA.handler([edit, TEXT]);
        assert.deepEqual([info().max, info().pos], [0, 0], 'new text starts it over');
    });

test('a list box keeps its items and a click selects one with LBN_SELCHANGE', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ListBox');
    const list = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | LBS_NOTIFY, 8, 60, 100, 60, dialog, 400, HINSTANCE, 0]);
    for (const item of ['Alpha', 'Beta', 'Gamma'])
    {
        context.memory.putString(TEXT, item);
        context.fns.SendMessageA.handler([list, LB_ADDSTRING, 0, TEXT]);
    }
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETCOUNT, 0, 0]), 3);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETCURSEL, 0, 0]), -1);
    assert.equal(context.fns.SendMessageA.handler([list, LB_SETCURSEL, 2, 0]), 2);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTEXTLEN, 2, 0]), 5);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTEXT, 2, OUT]), 5);
    assert.equal(context.memory.readCString(OUT, 16), 'Gamma');
    await context.pump(dialog);

    // A click in the second row.
    context.fns.GetWindowRect.handler([list, OUT]);
    const left = context.memory.u32(OUT);
    const top = context.memory.u32(OUT + 4);
    const rowHeight = context.gdi.draw.measure(context.gdi.windowContext(list, null), 'M').height;
    context.click(left + 10, top + rowHeight + Math.floor(rowHeight / 2));
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETCURSEL, 0, 0]), 1);
    assert.deepEqual(context.commands().filter(([id, code])=>id === 400 && code === LBN_SELCHANGE),
        [[400, LBN_SELCHANGE, list]]);
});

test('a list box\'s selection: one item or a set, its caret and anchor, fixed when made', async()=>{
    // Wine's listbox test: the four styles' tables and
    // test_changing_selection_styles.
    const context = setup();
    const dialog = await openDialog(context);
    const send = (/** @type {number} */ list, /** @type {number} */ message, wParam = 0,
        lParam = 0)=>context.fns.SendMessageA.handler([list, message, wParam, lParam]);
    const LB_SELITEMRANGE = 0x019b;
    const LB_GETANCHORINDEX = 0x019d;
    const LB_GETCARETINDEX = 0x019f;
    const LB_GETSELCOUNT = 0x0190;
    const LB_SETSEL = 0x0185;
    const GWL_STYLE = -16;
    /** @param {number} style */
    const make = style=>{
        context.memory.putString(TEXT, 'ListBox');
        const list = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | style, 8, 60, 100, 60, dialog, 400, HINSTANCE, 0]);
        for (const item of ['a', 'b', 'c', 'd'])
        {
            context.memory.putString(TEXT, item);
            send(list, LB_ADDSTRING, 0, TEXT);
        }
        return list;
    };
    /** @param {number} list */
    const query = list=>[LB_GETCURSEL, LB_GETANCHORINDEX, LB_GETCARETINDEX, LB_GETSELCOUNT]
        .map(message=>send(list, message));

    const single = make(0);
    assert.deepEqual(query(single), [-1, -1, 0, -1], 'none selected, no anchor, caret on 0');
    assert.equal(send(single, LB_SELITEMRANGE, 1, 1 | 2 << 16), -1, 'no range in a single list');
    assert.equal(send(single, LB_SETSEL, 1, 1), -1);
    assert.equal(send(single, LB_SETCURSEL, 2), 2);
    assert.deepEqual(query(single), [2, 2, 2, -1]);

    const multiple = make(0x0008);
    assert.deepEqual(query(multiple), [0, -1, 0, 0], 'LB_GETCURSEL is the caret');
    assert.equal(send(multiple, LB_SETCURSEL, 2), -1, 'LB_SETCURSEL is a single list\'s');
    assert.equal(send(multiple, LB_SELITEMRANGE, 1, 1 | 2 << 16), 0);
    assert.deepEqual(query(multiple), [0, -1, 0, 2], 'a range moves neither caret nor anchor');
    assert.equal(send(multiple, LB_SETSEL, 0, 1), 0);
    assert.deepEqual(query(multiple), [1, 1, 1, 1], 'LB_SETSEL moves both, either way');

    // LBS_NOSEL makes a multiple-selection list answer as a single one.
    assert.deepEqual(query(make(0x0008 | 0x4000)), [-1, -1, 0, -1]);

    // A style changed after the list is made changes nothing.
    context.fns.SetWindowLongA.handler([multiple, GWL_STYLE,
        context.fns.GetWindowLongA.handler([multiple, GWL_STYLE]) & ~0x0008]);
    assert.equal(send(multiple, LB_GETSELCOUNT), 1);
    context.fns.SetWindowLongA.handler([single, GWL_STYLE,
        context.fns.GetWindowLongA.handler([single, GWL_STYLE]) | 0x0008]);
    assert.equal(send(single, LB_GETSELCOUNT), -1);
});

/**
 * A list box of ten items, five rows showing, with what a person does to it and what it says.
 *
 * @param {number} style
 */
async function listInHand(style){
    const [LB_GETANCHORINDEX, LB_GETCARETINDEX, LB_GETSEL, LB_GETTOPINDEX] = [0x019d, 0x019f,
        0x0187, 0x018e];
    const WM_CAPTURECHANGED = 0x0215;
    const context = setup();
    const dialog = await openDialog(context);
    const { fns, memory } = context;
    const send = (/** @type {number} */ message, wParam = 0, lParam = 0)=>
        fns.SendMessageA.handler([list, message, wParam, lParam]);
    const row = context.gdi.draw.measure(context.gdi.windowContext(dialog, null), 'M').height;
    memory.putString(TEXT, 'ListBox');
    const list = fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | WS_VISIBLE | LBS_NOTIFY
        | style, 8, 60, 100, row * 5, dialog, 400, HINSTANCE, 0]);
    for (let at = 0; at < 10; at++)
    {
        memory.putString(TEXT, `Item ${at}`);
        await send(LB_ADDSTRING, 0, TEXT);
    }
    /** Where an item's row is, by the top one showing. @param {number} item */
    const over = item=>((item - send(LB_GETTOPINDEX)) * row + 3 << 16 | 5) >>> 0;
    return { ...context, list, send,
        press: async(/** @type {number} */ item, keys = 0)=>send(WM_LBUTTONDOWN, 1 | keys,
            over(item)),
        move: async(/** @type {number} */ item, keys = 0)=>send(WM_MOUSEMOVE, 1 | keys,
            over(item)),
        up: async()=>send(WM_LBUTTONUP, 0, 0),
        /** @param {number} code @param {boolean} [shift] */
        type: async(code, shift = false)=>{
            // A key is down from its message's leaving the queue.
            shift && context.key(WM_KEYDOWN, VK_SHIFT);
            await context.pump();
            await send(WM_KEYDOWN, code, 1);
            shift && context.key(WM_KEYUP, VK_SHIFT);
            await context.pump();
        },
        selected: ()=>Array.from({ length: 10 }, (_, at)=>at).filter(at=>send(LB_GETSEL, at) > 0),
        anchor: ()=>send(LB_GETANCHORINDEX),
        caret: ()=>send(LB_GETCARETINDEX),
        top: ()=>send(LB_GETTOPINDEX),
        /** How many times the selection's change has been said. */
        said: ()=>context.commands().filter(([id, code])=>id === 400 && code === LBN_SELCHANGE)
            .length,
        capture: ()=>fns.GetCapture.handler([]),
        loseCapture: async()=>send(WM_CAPTURECHANGED, 0, dialog),
    };
}
const [MK_SHIFT, MK_CONTROL] = [4, 8];
const [LBS_MULTIPLESEL, LBS_EXTENDEDSEL] = [0x0008, 0x0800];

test('an extended list box: a click takes one, Ctrl one more or less, Shift all from the anchor',
    async()=>{
        const at = await listInHand(LBS_EXTENDEDSEL);
        const click = async(/** @type {number} */ item, keys = 0)=>{
            await at.press(item, keys);
            await at.up();
            return at.selected();
        };
        assert.deepEqual(await click(1), [1]);
        assert.deepEqual(await click(3, MK_CONTROL), [1, 3]);
        assert.deepEqual([at.anchor(), at.caret()], [3, 3], 'the anchor goes with a Ctrl click');
        assert.deepEqual(await click(1, MK_CONTROL), [3], 'and it takes one back');
        assert.deepEqual(await click(4, MK_SHIFT), [1, 2, 3, 4], 'from the anchor');
        assert.deepEqual([at.anchor(), at.caret()], [1, 4], 'which stays for the next');
        assert.deepEqual(await click(0, MK_SHIFT), [0, 1]);
        assert.deepEqual(await click(4, MK_CONTROL), [0, 1, 4]);
        assert.deepEqual(await click(2, MK_SHIFT | MK_CONTROL), [0, 1, 2, 3, 4],
            'the range beside what was');
        assert.deepEqual(await click(2), [2], 'a click alone lets the others go');
        assert.equal(at.said(), 8, 'said once for each click');
        const fresh = await listInHand(LBS_EXTENDEDSEL);
        await fresh.press(2, MK_SHIFT);
        assert.deepEqual(fresh.selected(), [0, 1, 2], 'with no anchor, from the caret');
    });

test('an item Ctrl takes back is drawn as the others are', async()=>{
    const at = await listInHand(LBS_EXTENDEDSEL);
    const pixel = (/** @type {number} */ item)=>{
        at.fns.GetWindowRect.handler([at.list, OUT]);
        const height = at.gdi.draw.measure(at.gdi.windowContext(at.list, null), 'M').height;
        return at.desktop.read(at.memory.u32(OUT) + 90,
            at.memory.u32(OUT + 4) + item * height + 4);
    };
    await at.press(1);
    await at.up();
    await at.pump();
    assert.notEqual(pixel(1), pixel(3), 'selected');
    await at.press(1, MK_CONTROL);
    await at.up();
    await at.pump();
    assert.deepEqual(at.selected(), []);
    assert.equal(pixel(1), pixel(3), 'the caret on it is not a selection');
});

test('a drag over an extended list box selects from where it began, and says so at the release',
    async()=>{
        const at = await listInHand(LBS_EXTENDEDSEL);
        await at.move(3);
        assert.deepEqual(at.selected(), [], 'no button was pressed on it');
        await at.press(1);
        assert.equal(at.capture(), at.list);
        await at.move(3);
        assert.deepEqual(at.selected(), [1, 2, 3]);
        await at.move(2);
        assert.deepEqual(at.selected(), [1, 2], 'back again');
        await at.move(0);
        assert.deepEqual([at.selected(), at.anchor(), at.caret()], [[0, 1], 1, 0]);
        assert.equal(at.said(), 0, 'nothing said while the button is held');
        await at.up();
        assert.deepEqual([at.said(), at.capture()], [1, 0]);
        await at.move(4);
        assert.deepEqual(at.selected(), [0, 1], 'let go');

        await at.press(3, MK_CONTROL);
        await at.move(4, MK_CONTROL);
        assert.deepEqual(at.selected(), [0, 1, 3, 4], 'with Ctrl, beside what was');
        await at.move(3, MK_CONTROL);
        assert.deepEqual(at.selected(), [0, 1, 3]);
        await at.up();

        // The mouse taken from it ends the drag where it is.
        await at.press(2);
        await at.move(3);
        await at.loseCapture();
        assert.equal(at.said(), 3);
        await at.move(0);
        await at.up();
        assert.deepEqual([at.selected(), at.said()], [[2, 3], 3]);

        // And the focus gone, with no release to come (listbox.c test_missing_lbuttonup).
        await at.press(1);
        await at.fns.SetFocus.handler([0]);
        assert.deepEqual([at.said(), at.capture()], [4, 0]);
    });

test('a drag past a list box\'s edge scrolls it, and goes on while the pointer stays there',
    async()=>{
        const at = await listInHand(LBS_EXTENDEDSEL);
        await at.press(3);
        await at.move(6);
        assert.deepEqual([at.selected(), at.top()], [[3, 4, 5], 1], 'a row');
        const tick = async()=>{
            at.clock.now += 100;
            await at.pump();
        };
        await tick();
        assert.deepEqual([at.selected(), at.top()], [[3, 4, 5, 6], 2], 'and another');
        await at.move(4);
        const held = at.top();
        await tick();
        assert.equal(at.top(), held, 'inside again it stays');
        await at.move(-1);
        for (let turn = 0; turn < 12; turn++)
        {
            await tick();
        }
        assert.deepEqual([at.selected(), at.top()], [[0, 1, 2, 3], 0], 'up to the first');
        await at.up();
        assert.equal(at.said(), 1);
    });

test('the keys in an extended list box: Shift reaches from the anchor, without it one is taken',
    async()=>{
        const [VK_UP, VK_HOME, VK_END] = [0x26, 0x24, 0x23];
        const at = await listInHand(LBS_EXTENDEDSEL);
        await at.type(VK_DOWN);
        assert.deepEqual([at.selected(), at.anchor(), at.caret()], [[1], 1, 1]);
        await at.type(VK_DOWN, true);
        await at.type(VK_DOWN, true);
        assert.deepEqual([at.selected(), at.anchor(), at.caret()], [[1, 2, 3], 1, 3]);
        await at.type(VK_UP, true);
        assert.deepEqual(at.selected(), [1, 2]);
        await at.type(VK_HOME, true);
        assert.deepEqual(at.selected(), [0, 1], 'over the anchor to the other side');
        await at.type(VK_END, true);
        assert.deepEqual([at.selected().length, at.anchor(), at.top()], [9, 1, 5]);
        await at.type(VK_SPACE);
        assert.deepEqual([at.selected(), at.anchor()], [[9], 9], 'space takes the caret\'s alone');
        await at.type(VK_UP);
        assert.deepEqual(at.selected(), [8]);
        assert.equal(at.said(), 8, 'said for each');
    });

test('a multiple-selection list box: a click or space turns an item, the arrows and a drag move '
    + 'the caret', async()=>{
    const at = await listInHand(LBS_MULTIPLESEL);
    await at.press(1);
    await at.move(3);
    assert.deepEqual([at.selected(), at.caret()], [[1], 3]);
    await at.up();
    await at.type(VK_DOWN);
    assert.deepEqual([at.selected(), at.caret()], [[1], 4]);
    await at.type(VK_SPACE);
    assert.deepEqual(at.selected(), [1, 4]);
    await at.type(VK_SPACE);
    assert.deepEqual(at.selected(), [1]);
});

test('a single-selection list box follows a drag and says it once; space takes the caret\'s',
    async()=>{
        const at = await listInHand(0);
        await at.type(VK_SPACE);
        assert.equal(at.send(LB_GETCURSEL), 0);
        await at.press(1);
        assert.deepEqual([at.send(LB_GETCURSEL), at.said()], [1, 1], 'taken, not yet said');
        await at.move(3);
        assert.equal(at.send(LB_GETCURSEL), 3);
        await at.up();
        assert.deepEqual([at.send(LB_GETCURSEL), at.said(), at.capture()], [3, 2, 0]);
        await at.press(12);
        assert.deepEqual([at.send(LB_GETCURSEL), at.capture()], [3, 0], 'below the rows, nothing');
    });

test('GetListBoxInfo is how many items a column of the list box holds', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ListBox');
    const list = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE, 8, 60, 100, 60, dialog, 400, HINSTANCE, 0]);
    const row = context.fns.SendMessageA.handler([list, 0x01a1, 0, 0]);
    context.fns.GetClientRect.handler([list, OUT]);
    const rows = Math.floor(context.memory.u32(OUT + 12) / row);
    assert.ok(rows >= 1);
    assert.equal(await context.fns.GetListBoxInfo.handler([list]), rows);
    assert.equal(context.fns.SendMessageA.handler([list, 0x01b2, 0, 0]), rows, 'LB_GETLISTBOXINFO');
});

test('an item and a line of upper-half bytes read back as those bytes', async()=>{
    // The text is read as Windows-1252, where 0x80 is the euro sign, 0x99 the
    // trade mark and 0x97 an em dash; LB_GETTEXT and EM_GETLINE write it back
    // in that page.
    const context = setup();
    const dialog = await openDialog(context);
    const text = [0x80, 0x99, 0x97, 0xe9];
    context.memory.putString(TEXT, 'ListBox');
    const list = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE, 8, 60, 100, 60, dialog, 400, HINSTANCE, 0]);
    context.memory.bytes.set([...text, 0], TEXT);
    context.fns.SendMessageA.handler([list, LB_ADDSTRING, 0, TEXT]);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTEXT, 0, OUT]), 4);
    assert.deepEqual([...context.memory.bytes.subarray(OUT, OUT + 5)], [...text, 0]);

    context.memory.putString(TEXT, 'Edit');
    const edit = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | ES_MULTILINE, 8, 60, 200, 40, dialog, 301, HINSTANCE, 0]);
    context.memory.bytes.set([...text, 0], TEXT);
    context.fns.SetWindowTextA.handler([edit, TEXT]);
    context.memory.bytes.set([16, 0], OUT);
    assert.equal(context.fns.SendMessageA.handler([edit, 0x00c4, 0, OUT]), 4, 'EM_GETLINE');
    assert.deepEqual([...context.memory.bytes.subarray(OUT, OUT + 4)], text);
});

test('an owner-drawn list without strings keeps what LB_ADDSTRING is given as item data', async()=>{
    // As documented for LB_ADDSTRING and LB_GETTEXT: in an owner-drawn list
    // box without LBS_HASSTRINGS, lParam is the item's data, not a string,
    // and LB_GETTEXT hands back that value; LB_FINDSTRING looks for it; the
    // same for a combo box's CB_ADDSTRING and CB_GETLBTEXT without
    // CBS_HASSTRINGS. With LBS_HASSTRINGS lParam is a string again.
    const LBS_OWNERDRAWFIXED = 0x0010;
    const LBS_HASSTRINGS = 0x0040;
    const LB_GETITEMDATA = 0x0199;
    const LB_FINDSTRING = 0x018f;
    const CBS_OWNERDRAWFIXED = 0x0010;
    const CB_GETLBTEXTLEN = 0x0149;
    const DATA = 0xdeadbeef;
    const context = setup();
    const dialog = await openDialog(context);
    /** @param {string} className @param {number} style @param {number} id */
    const make = (className, style, id)=>{
        context.memory.putString(TEXT, className);
        return context.fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | style,
            8, 60, 100, 60, dialog, id, HINSTANCE, 0]);
    };
    const list = make('ListBox', LBS_OWNERDRAWFIXED, 400);
    assert.equal(context.fns.SendMessageA.handler([list, LB_ADDSTRING, 0, 0x1234]), 0);
    assert.equal(context.fns.SendMessageA.handler([list, LB_ADDSTRING, 0, DATA]), 1);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETITEMDATA, 1, 0]), DATA);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTEXTLEN, 1, 0]), 4);
    context.memory.writeMemory(OUT, new Uint8Array(4));
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTEXT, 1, OUT]), 4);
    assert.equal(context.memory.u32(OUT), DATA, 'the item data, in the text\'s place');
    assert.equal(context.fns.SendMessageA.handler([list, LB_FINDSTRING, -1 >>> 0, DATA]), 1);

    const combo = make('ComboBox', 0x0003 | CBS_OWNERDRAWFIXED, 500);
    assert.equal(context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, DATA]), 0);
    assert.equal(context.fns.SendMessageA.handler([combo, CB_GETLBTEXTLEN, 0, 0]), 4);
    context.memory.writeMemory(OUT, new Uint8Array(4));
    assert.equal(context.fns.SendMessageA.handler([combo, CB_GETLBTEXT, 0, OUT]), 4);
    assert.equal(context.memory.u32(OUT), DATA);

    const named = make('ListBox', LBS_OWNERDRAWFIXED | LBS_HASSTRINGS, 401);
    context.memory.putString(TEXT, 'Alpha');
    context.fns.SendMessageA.handler([named, LB_ADDSTRING, 0, TEXT]);
    assert.equal(context.fns.SendMessageA.handler([named, LB_GETTEXTLEN, 0, 0]), 5);
});

test('a combo box shows its selection and the arrow keys change it with CBN_SELCHANGE',
    async()=>{
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | 0x0003, 8, 60, 100, 60, dialog, 500, HINSTANCE, 0]);
        for (const item of ['One', 'Two'])
        {
            context.memory.putString(TEXT, item);
            context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
        }
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCOUNT, 0, 0]), 2);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_SETCURSEL, 0, 0]), 0);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETLBTEXT, 0, OUT]), 3);
        assert.equal(context.memory.readCString(OUT, 16), 'One');
        assert.equal(context.fns.GetWindowTextA.handler([combo, OUT, 16]), 3);

        await context.fns.SetFocus.handler([combo]);
        context.key(WM_KEYDOWN, VK_DOWN);
        await context.pump(dialog);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 1);
        assert.deepEqual(context.commands().filter(([id, code])=>id === 500
            && code === CBN_SELCHANGE), [[500, CBN_SELCHANGE, combo]]);
    });

test('a dropdown list drops a list of its own under the field, and a click there chooses',
    async()=>{
        // A dialog of combo boxes whose lists never dropped -- a game's
        // configuration listing every display mode in them -- left a click
        // nothing to do: the list is a popup of the ComboLBox class over
        // everything, holding the mouse until a row is chosen or it is let go.
        const CB_GETDROPPEDSTATE = 0x0157;
        const CBN_DROPDOWN = 7;
        const CBN_CLOSEUP = 8;
        const CBN_SELENDOK = 9;
        const CBN_SELENDCANCEL = 10;
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | 0x0003, 8, 60, 100, 120, dialog, 500, HINSTANCE, 0]);
        for (const item of ['One', 'Two', 'Three'])
        {
            context.memory.putString(TEXT, item);
            context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
        }
        context.fns.SendMessageA.handler([combo, CB_SETCURSEL, 0, 0]);
        const dropped = ()=>context.fns.SendMessageA.handler([combo, CB_GETDROPPEDSTATE, 0, 0]);
        /** @param {number} hwnd */
        const rectOf = hwnd=>{
            context.fns.GetWindowRect.handler([hwnd, OUT]);
            return [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at) | 0);
        };
        const codes = ()=>context.commands().filter(([id, code])=>id === 500
            && [CBN_SELCHANGE, CBN_DROPDOWN, CBN_CLOSEUP, CBN_SELENDOK, CBN_SELENDCANCEL]
                .includes(code)).map(([, code])=>code);
        const field = context.centre(combo);
        assert.equal(dropped(), 0);

        context.click(field.x, field.y);
        await context.pump(dialog);
        assert.equal(dropped(), 1, 'the press dropped it, and letting go on the field kept it');
        const [, , , fieldBottom] = rectOf(combo);
        const list = context.fns.WindowFromPoint.handler([field.x, fieldBottom + 3]);
        assert.equal(context.fns.GetClassNameA.handler([list, OUT, 32]), 9);
        assert.equal(context.memory.readCString(OUT, 32), 'ComboLBox');
        const [left, top, right, bottom] = rectOf(list);
        assert.equal(top, fieldBottom, 'right under the field');
        assert.ok(right - left >= 100, 'as wide as the combo box');
        const row = (bottom - top - 2) / 3;
        assert.ok(row > 0 && Number.isInteger(row), 'every item, each a row');

        context.click(field.x, top + 1 + Math.floor(row * 1.5));
        await context.pump(dialog);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 1);
        assert.equal(context.fns.GetWindowTextA.handler([combo, OUT, 16]), 3);
        assert.equal(context.memory.readCString(OUT, 16), 'Two');
        assert.equal(dropped(), 0);
        assert.equal(context.fns.IsWindow.handler([list]), 1, 'it lives as long as the combo box');
        assert.equal(context.fns.IsWindowVisible.handler([list]), 0, 'hidden as it closes');
        assert.deepEqual(codes(), [CBN_DROPDOWN, CBN_SELCHANGE, CBN_SELENDOK, CBN_CLOSEUP]);

        // Dropped again, a key moves through it and Escape closes it with
        // nothing chosen; a press outside does the same.
        context.dispatched.length = 0;
        context.click(field.x, field.y);
        await context.pump(dialog);
        assert.equal(dropped(), 1);
        context.key(WM_KEYDOWN, VK_DOWN);
        context.key(WM_KEYDOWN, VK_ESCAPE);
        await context.pump(dialog);
        assert.equal(dropped(), 0);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 1);
        context.click(field.x, field.y);
        await context.pump(dialog);
        context.click(right + 40, bottom + 40);
        await context.pump(dialog);
        assert.equal(dropped(), 0);
        assert.deepEqual(codes(), [CBN_DROPDOWN, CBN_SELENDCANCEL, CBN_CLOSEUP,
            CBN_DROPDOWN, CBN_SELENDCANCEL, CBN_CLOSEUP]);
    });

test('a combo box\'s list is a window of its own for the combo box\'s whole life', async()=>{
    // A program measures or subclasses the list GetComboBoxInfo names
    // (user32's combo test divides by its LB_GETITEMHEIGHT); the combo
    // box's items are that list box's, whichever window is asked.
    const CB_GETDROPPEDCONTROLRECT = 0x0152;
    const CB_SETITEMHEIGHT = 0x0153;
    const CB_GETITEMHEIGHT = 0x0154;
    const CB_GETDROPPEDWIDTH = 0x015f;
    const CB_SETDROPPEDWIDTH = 0x0160;
    const CB_GETCOMBOBOXINFO = 0x0164;
    const LB_GETITEMHEIGHT = 0x01a1;
    const GWL_STYLE = -16;
    const GWL_ID = -12;
    const LBS_COMBOBOX = 0x8000;
    const context = setup();
    const dialog = await openDialog(context);
    /** @param {number} style */
    const make = style=>{
        context.memory.putString(TEXT, 'ComboBox');
        return context.fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | WS_VISIBLE | style,
            8, 60, 100, 120, dialog, 500, HINSTANCE, 0]);
    };
    /** @param {number} at @param {number} value */
    const put32 = (at, value)=>context.memory.writeMemory(at, new Uint8Array([
        value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255]));
    /** The combo box, edit and list GetComboBoxInfo names. @param {number} combo */
    const windows = combo=>{
        put32(OUT, 52);
        assert.equal(context.fns.GetComboBoxInfo.handler([combo, OUT]), 1);
        return [40, 44, 48].map(at=>context.memory.u32(OUT + at));
    };
    /** @param {number} hwnd */
    const className = hwnd=>{
        context.fns.GetClassNameA.handler([hwnd, TEXT, 32]);
        return context.memory.readCString(TEXT, 32);
    };
    const send = (/** @type {number[]} */ ...args)=>context.fns.SendMessageA.handler(args);

    const dropdown = make(0x0003);
    const [self, , list] = windows(dropdown);
    assert.equal(self, dropdown);
    assert.equal(className(list), 'ComboLBox');
    assert.equal(context.fns.IsWindowVisible.handler([list]), 0, 'hidden until it drops');
    assert.ok((context.fns.GetWindowLongA.handler([list, GWL_STYLE]) & LBS_COMBOBOX) !== 0);
    put32(OUT, 52);
    assert.equal(send(dropdown, CB_GETCOMBOBOXINFO, 0, OUT), 1, 'the message answers the same');
    assert.equal(context.memory.u32(OUT + 48), list);

    context.memory.putString(TEXT, 'One');
    send(dropdown, CB_ADDSTRING, 0, TEXT);
    context.memory.putString(TEXT, 'Two');
    send(list, LB_ADDSTRING, 0, TEXT);
    assert.equal(send(dropdown, CB_GETCOUNT, 0, 0), 2, 'one set of items');
    assert.equal(send(list, LB_GETCOUNT, 0, 0), 2);
    const row = send(list, LB_GETITEMHEIGHT, 0, 0);
    assert.ok(row > 0, 'a list row is as tall as its text');
    assert.equal(send(dropdown, CB_GETITEMHEIGHT, 0, 0), row);

    // The field's item height: the field is six rows taller.
    for (const height of [5, 20])
    {
        assert.equal(send(dropdown, CB_SETITEMHEIGHT, -1, height), 0);
        context.fns.GetClientRect.handler([dropdown, OUT]);
        assert.equal(context.memory.u32(OUT + 12), height + 6);
        assert.equal(send(dropdown, CB_GETITEMHEIGHT, -1, 0), height);
    }

    // The dropped width is never narrower than the combo box.
    assert.equal(send(dropdown, CB_GETDROPPEDWIDTH, 0, 0), 100);
    assert.equal(send(dropdown, CB_SETDROPPEDWIDTH, 50, 0), 100);
    assert.equal(send(dropdown, CB_SETDROPPEDWIDTH, 150, 0), 150);
    assert.equal(send(dropdown, CB_SETDROPPEDWIDTH, 0, 0), 150, 'zero leaves it');
    assert.equal(send(dropdown, CB_GETDROPPEDWIDTH, 0, 0), 150);
    assert.equal(send(dropdown, CB_GETDROPPEDCONTROLRECT, 0, OUT), 1);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at) | 0);
    context.fns.GetWindowRect.handler([dropdown, TEXT]);
    assert.deepEqual([left, top], [0, 4].map(at=>context.memory.u32(TEXT + at) | 0),
        'on the screen, from the field');
    assert.deepEqual([right - left, bottom - top], [150, 120], 'as wide and tall as it drops');
    // Moved to another height, it stays as tall as its field and drops that
    // far; a height no taller than the field leaves how far it drops.
    /** @param {number} height */
    const moveTo = height=>{
        context.fns.MoveWindow.handler([dropdown, 8, 60, 100, height, 1]);
        context.fns.GetClientRect.handler([dropdown, OUT]);
        const client = context.memory.u32(OUT + 12);
        send(dropdown, CB_GETDROPPEDCONTROLRECT, 0, OUT);
        return [client, context.memory.u32(OUT + 12) - context.memory.u32(OUT + 4)];
    };
    assert.deepEqual(moveTo(200), [26, 200]);
    assert.deepEqual(moveTo(10), [26, 200]);

    // A simple combo box's list is its child, shown under the field.
    const simple = make(0x0001);
    const [, , child] = windows(simple);
    assert.equal(className(child), 'ComboLBox');
    assert.equal(context.fns.GetParent.handler([child]), simple);
    assert.equal(context.fns.GetWindowLongA.handler([child, GWL_ID]), 1000);
    assert.equal(context.fns.IsWindowVisible.handler([child]), 1);

    context.fns.DestroyWindow.handler([dropdown]);
    assert.equal(context.fns.IsWindow.handler([list]), 0, 'the list goes with the combo box');
});

test('an editable combo box\'s field is an Edit child that has the focus and hands it keys',
    async()=>{
        // A program subclasses the edit GetComboBoxInfo names; its colours
        // are asked of the combo box, which asks the dialog.
        const GWL_ID = -12;
        const CBN_SETFOCUS = 3;
        const WM_CTLCOLOREDIT = 0x0133;
        /** @type {{ message: number, lParam: number }[]} */
        const colours = [];
        const context = setup({ reply: message=>{
            if (message.message === WM_CTLCOLOREDIT)
            {
                colours.push({ message: message.message, lParam: message.lParam >>> 0 });
            }
            return message.message === WM_INITDIALOG ? 1 : 0;
        } });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | 0x0002, 8, 60, 100, 120, dialog, 500, HINSTANCE, 0]);
        context.memory.writeMemory(OUT, new Uint8Array([52, 0, 0, 0]));
        assert.equal(context.fns.GetComboBoxInfo.handler([combo, OUT]), 1);
        const edit = context.memory.u32(OUT + 44);
        const item = [4, 8, 12, 16].map(at=>context.memory.u32(OUT + at) | 0);
        context.fns.GetClassNameA.handler([edit, TEXT, 32]);
        assert.equal(context.memory.readCString(TEXT, 32), 'Edit');
        assert.equal(context.fns.GetParent.handler([edit]), combo);
        assert.equal(context.fns.GetWindowLongA.handler([edit, GWL_ID]), 1001);
        context.fns.GetWindowRect.handler([edit, OUT]);
        const placed = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at) | 0);
        context.fns.GetWindowRect.handler([combo, OUT]);
        const [left, top] = [0, 4].map(at=>context.memory.u32(OUT + at) | 0);
        assert.deepEqual(placed, [item[0] + left, item[1] + top, item[2] + left, item[3] + top],
            'in the item GetComboBoxInfo names');

        for (const text of ['One', 'Two'])
        {
            context.memory.putString(TEXT, text);
            context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
        }
        await context.fns.SetFocus.handler([combo]);
        await context.pump(dialog);
        assert.equal(context.fns.GetFocus.handler([]), edit, 'the focus is the edit\'s');
        const codes = ()=>context.commands().filter(([id])=>id === 500).map(([, code])=>code);
        assert.ok(codes().includes(CBN_SETFOCUS));
        assert.ok(colours.some(asked=>asked.lParam === edit), 'the edit\'s colours, asked');

        // Down in the edit walks the list: the item shows in the edit, and
        // nobody typed, so no CBN_EDITCHANGE.
        context.dispatched.length = 0;
        context.key(WM_KEYDOWN, VK_DOWN);
        await context.pump(dialog);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 0);
        assert.equal(context.fns.GetWindowTextA.handler([edit, OUT, 16]), 3);
        assert.equal(context.memory.readCString(OUT, 16), 'One');
        assert.deepEqual(codes(), [CBN_SELCHANGE]);
        context.fns.GetWindowTextA.handler([combo, OUT, 16]);
        assert.equal(context.memory.readCString(OUT, 16), 'One',
            'the combo box\'s text is the edit\'s');
    });

test('an owner-drawn combo box is as tall as its parent measures, whatever its font',
    async()=>{
        const WM_MEASUREITEM = 0x002c;
        const CB_GETITEMHEIGHT = 0x0154;
        const CBS_OWNERDRAWFIXED = 0x0010;
        const WM_SETFONT = 0x0030;
        /** @type {number[]} */
        const asked = [];
        /** @type {any} */
        let context = null;
        context = setup({ reply: message=>{
            if (message.message === WM_MEASUREITEM)
            {
                // The field (item -1) 18 rows tall, a list row 20.
                const item = context.memory.u32(message.lParam + 8) | 0;
                asked.push(item);
                context.memory.writeMemory(message.lParam + 16,
                    new Uint8Array([item === -1 ? 18 : 20, 0, 0, 0]));
                return 1;
            }
            return message.message === WM_INITDIALOG ? 1 : 0;
        } });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | 0x0003 | CBS_OWNERDRAWFIXED, 8, 60, 100, 120, dialog, 500,
            HINSTANCE, 0]);
        assert.deepEqual(asked, [-1, 0], 'the field, then a list row');
        /** @returns {number} */
        const height = ()=>{
            context.fns.GetClientRect.handler([combo, OUT]);
            return context.memory.u32(OUT + 12);
        };
        assert.equal(height(), 24);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETITEMHEIGHT, 0, 0]), 20);
        context.fns.SendMessageA.handler([combo, WM_SETFONT, 0, 0]);
        assert.equal(height(), 24, 'a new font leaves what the parent measured');
    });

test('an editable combo box\'s field empties with no selection and with no items', async()=>{
    const CB_RESETCONTENT = 0x014b;
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ComboBox');
    const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | 0x0002, 8, 60, 100, 120, dialog, 500, HINSTANCE, 0]);
    context.memory.putString(TEXT, 'One');
    context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
    const field = ()=>context.fns.GetWindowTextA.handler([combo, OUT, 16]);
    context.fns.SendMessageA.handler([combo, CB_SETCURSEL, 0, 0]);
    assert.equal(field(), 3);
    assert.equal(context.fns.SendMessageA.handler([combo, CB_SETCURSEL, -1, 0]), -1);
    assert.equal(field(), 0, 'no selection, no text');
    context.fns.SendMessageA.handler([combo, CB_SETCURSEL, 0, 0]);
    context.fns.SendMessageA.handler([combo, CB_RESETCONTENT, 0, 0]);
    assert.equal(field(), 0, 'no items, no text');
});

test('an editable combo box in focus shows its text with a caret, not a field of blue', async()=>{
    // A self-extractor's destination box, typed into, was one block of the
    // selection colour from edge to edge; Windows shows an edit there.
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ComboBox');
    const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | 0x0002, 8, 60, 160, 60, dialog, 500, HINSTANCE, 0]);
    context.memory.putString(TEXT, 'C:\\Game');
    context.fns.SetWindowTextA.handler([combo, TEXT]);
    await context.fns.SetFocus.handler([combo]);
    context.fns.SendMessageA.handler([combo, CB_SETEDITSEL, 0, (7 << 16) >>> 0]);
    context.fns.InvalidateRect.handler([combo, 0, 1]);
    await context.pump(dialog);
    context.fns.GetWindowRect.handler([combo, OUT]);
    const [left, top, , bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
    const y = Math.floor((top + bottom) / 2);
    // A COLORREF is blue-green-red; the desktop keeps red-green-blue.
    const colorref = context.fns.GetSysColor.handler([13]);
    const highlight = (colorref & 0xff) << 16 | colorref & 0xff00 | colorref >>> 16 & 0xff;
    const row = Array.from({ length: 120 },
        (_, x)=>context.desktop.read(left + 4 + x, y) & 0xffffff);
    const blue = row.filter(pixel=>pixel === highlight).length;
    assert.ok(blue > 0, 'the selected text is in the selection colour');
    assert.ok(blue < 60, 'and not the field past it');
});

test('an editable combo box field takes typing and answers the edit selection', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ComboBox');
    const CBS_DROPDOWN = 0x0002;
    const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | CBS_DROPDOWN, 8, 60, 100, 60, dialog, 500, HINSTANCE, 0]);
    context.memory.putString(TEXT, 'C:\\Program Files\\Game');
    context.fns.SetWindowTextA.handler([combo, TEXT]);
    await context.fns.SetFocus.handler([combo]);
    await context.pump(dialog);

    // The field is what a program reads back: select it whole and type the
    // replacement, as a person driving the dialog would.
    // The low word is where the selection starts, the high word, -1, its end.
    assert.equal(context.fns.SendMessageA.handler([combo, CB_SETEDITSEL, 0, 0xffff0000]), 1);
    for (const character of 'C:\\App')
    {
        context.key(WM_CHAR, character.charCodeAt(0));
    }
    await context.pump(dialog);
    assert.equal(context.fns.GetWindowTextA.handler([combo, OUT, 16]), 6);
    assert.equal(context.memory.readCString(OUT, 16), 'C:\\App');
    const notices = context.commands().filter(([id])=>id === 500).map(([, code])=>code);
    assert.ok(notices.includes(CBN_EDITUPDATE) && notices.includes(CBN_EDITCHANGE),
        'the parent hears the field edited, with the combo box codes');

    // The caret sits past what was typed, a backspace deletes behind it, and
    // the selection reads back through the pointers a program hands over.
    context.key(WM_CHAR, 0x08);
    await context.pump(dialog);
    context.fns.GetWindowTextA.handler([combo, OUT, 16]);
    assert.equal(context.memory.readCString(OUT, 16), 'C:\\Ap');
    assert.equal(context.fns.SendMessageA.handler([combo, CB_GETEDITSEL, OUT, OUT + 4]),
        5 << 16 | 5, 'both ends in one answer too');
    assert.deepEqual([context.memory.u32(OUT), context.memory.u32(OUT + 4)], [5, 5]);

    // A limit the program sets holds, as an edit's does, and a character the
    // limit refuses makes no change at all.
    context.fns.SendMessageA.handler([combo, CB_LIMITTEXT, 6, 0]);
    context.key(WM_CHAR, 'p'.charCodeAt(0));
    context.key(WM_CHAR, '!'.charCodeAt(0));
    await context.pump(dialog);
    context.fns.GetWindowTextA.handler([combo, OUT, 16]);
    assert.equal(context.memory.readCString(OUT, 16), 'C:\\App', 'the limit holds');
});

test('a dropdown list takes no typed text', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ComboBox');
    const CBS_DROPDOWNLIST = 0x0003;
    const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | CBS_DROPDOWNLIST, 8, 60, 100, 60, dialog, 500, HINSTANCE, 0]);
    context.memory.putString(TEXT, 'One');
    context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
    context.fns.SendMessageA.handler([combo, CB_SETCURSEL, 0, 0]);
    await context.fns.SetFocus.handler([combo]);
    await context.pump(dialog);
    context.key(WM_CHAR, 'X'.charCodeAt(0));
    await context.pump(dialog);
    assert.equal(context.fns.GetWindowTextA.handler([combo, OUT, 16]), 3);
    assert.equal(context.memory.readCString(OUT, 16), 'One', 'the field shows the selection');
});

test('a dropdown combo box is as tall as its field, and its scroll bars are its list\'s',
    async()=>{
        // A template gives a dropdown combo box the height of its dropped list;
        // made at that height, three of them in a column of a launcher's
        // settings covered one another with empty boxes and scroll bars.
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        /** @param {number} kind @returns {{ height: number, style: number }} */
        const made = kind=>{
            const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
                WS_CHILD | WS_VISIBLE | WS_VSCROLL | kind, 8, 60, 100, 120, dialog, 500,
                HINSTANCE, 0]);
            context.fns.GetWindowRect.handler([combo, OUT]);
            const height = context.memory.u32(OUT + 12) - context.memory.u32(OUT + 4);
            const style = context.fns.GetWindowLongA.handler([combo, -16]);
            context.fns.DestroyWindow.handler([combo]);
            return { height, style };
        };
        for (const kind of [0x0002, 0x0003])
        {
            const { height, style } = made(kind);
            assert.ok(height > 8 && height < 40, `the field's height, not the list's: ${height}`);
            assert.equal(style & WS_VSCROLL, 0, 'the scroll bar is the list\'s');
        }
        assert.equal(made(0x0001).height, 120, 'a simple combo box shows its list, at its height');
    });

test('a scroll bar keeps its range and position, and a click on an arrow asks its parent',
    async()=>{
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ScrollBar');
        // Short of the Next button, which is stacked above a control made
        // after it and would take the click on the lower arrow.
        const bar = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | SBS_VERT, 180, 4, 16, 70, dialog, 600, HINSTANCE, 0]);
        context.fns.SendMessageA.handler([bar, SBM_SETRANGE, 0, 50]);
        assert.equal(context.fns.SendMessageA.handler([bar, SBM_SETPOS, 70, 1]), 0,
            'the previous position');
        assert.equal(context.fns.SendMessageA.handler([bar, SBM_GETPOS, 0, 0]), 50,
            'clamped to the range');
        await context.pump(dialog);

        context.fns.GetWindowRect.handler([bar, OUT]);
        context.click(context.memory.u32(OUT) + 8, context.memory.u32(OUT + 12) - 4);
        await context.pump(dialog);
        const scrolled = context.dispatched.find(one=>one.message === WM_VSCROLL);
        assert.deepEqual([scrolled?.hwnd, scrolled?.wParam, scrolled?.lParam],
            [dialog, SB_LINEDOWN, bar], 'WM_VSCROLL(SB_LINEDOWN) with the bar as lParam');
    });

test('a scroll bar\'s thumb is dragged: SB_THUMBTRACK as it moves, then SB_THUMBPOSITION and '
    + 'SB_ENDSCROLL where it is let go', async()=>{
    const [SB_THUMBPOSITION, SB_THUMBTRACK, SB_ENDSCROLL] = [4, 5, 8];
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ScrollBar');
    const bar = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | SBS_VERT, 180, 4, 16, 70, dialog, 600, HINSTANCE, 0]);
    context.fns.SendMessageA.handler([bar, SBM_SETRANGE, 0, 100]);
    await context.pump(dialog);
    context.fns.GetWindowRect.handler([bar, OUT]);
    const [left, top, , bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
    // Seventy rows: two arrows of sixteen, a thumb of sixteen at the top of
    // the track, and twenty-two to travel; taken four rows into it.
    context.mouse(WM_LBUTTONDOWN, left + 8, top + 20);
    await context.pump(dialog);
    // A move waits for the program to take it, or the next one replaces it.
    context.mouse(WM_MOUSEMOVE, left + 8, top + 31);
    await context.pump(dialog);
    context.mouse(WM_MOUSEMOVE, left + 8, bottom + 40);
    context.mouse(WM_LBUTTONUP, left + 8, bottom + 40);
    await context.pump(dialog);
    const told = context.dispatched.filter(one=>one.message === WM_VSCROLL && one.hwnd === dialog)
        .map(one=>[one.wParam & 0xffff, one.wParam >>> 16, one.lParam]);
    assert.deepEqual(told, [[SB_THUMBTRACK, 50, bar], [SB_THUMBTRACK, 100, bar],
        [SB_THUMBPOSITION, 100, bar], [SB_ENDSCROLL, 0, bar]]);
});

test('the thumb of a window\'s own scroll bar is dragged, and the window scrolls with it',
    async()=>{
        // The licence text of a setup could be scrolled by the arrows and
        // the track, and its thumb did not move however it was dragged.
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Edit');
        const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_READONLY,
            8, 30, 200, 80, dialog, 301, HINSTANCE, 0]);
        context.memory.putString(TEXT, Array.from({ length: 40 }, (_, index)=>`Clause ${index}`)
            .join('\r\n'));
        context.fns.SetWindowTextA.handler([edit, TEXT]);
        await context.pump(dialog);
        context.fns.GetWindowRect.handler([edit, OUT]);
        const [top, right] = [4, 8].map(at=>context.memory.u32(OUT + at));
        // The press on the thumb, at the top of the track inside the edge; then the pointer at
        // the foot of the text, which is past the track's end for the thumb, and let go there.
        context.mouse(WM_LBUTTONDOWN, right - 10, top + 2 + 16 + 2);
        context.mouse(WM_MOUSEMOVE, right - 100, top + 76);
        context.mouse(WM_LBUTTONUP, right - 100, top + 76);
        await context.pump(dialog);
        const first = context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE, 0, 0]);
        const lines = context.fns.SendMessageA.handler([edit, EM_GETLINECOUNT, 0, 0]);
        assert.ok(first > 0, `scrolled: ${first}`);
        context.fns.SendMessageA.handler([edit, WM_VSCROLL, 7, 0]);
        assert.equal(context.fns.SendMessageA.handler([edit, EM_GETFIRSTVISIBLELINE, 0, 0]), first,
            `dragged to the end, as SB_BOTTOM puts it (${lines} lines)`);
    });

test('the wheel scrolls the list under the pointer, and a child that does not use it hands '
    + 'it to its parent', async()=>{
    const WM_MOUSEWHEEL = 0x020a;
    const LB_GETTOPINDEX = 0x018e;
    const GWL_STYLE = -16;
    const context = setup();
    const dialog = await openDialog(context);
    context.memory.putString(TEXT, 'ListBox');
    // Under the check box and left of the Next button, which were made
    // before it and are stacked above it.
    const list = context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | WS_VSCROLL | LBS_NOTIFY, 8, 58, 70, 36, dialog, 400,
        HINSTANCE, 0]);
    /** @param {number} count */
    const fill = count=>{
        for (let index = 0; index < count; index++)
        {
            context.memory.putString(TEXT, `Item ${index}`);
            context.fns.SendMessageA.handler([list, LB_ADDSTRING, 0, TEXT]);
        }
    };
    fill(1);
    assert.equal(context.fns.GetWindowLongA.handler([list, GWL_STYLE]) & WS_VSCROLL, 0,
        'one item fits: no bar to scroll it with');
    fill(19);
    assert.notEqual(context.fns.GetWindowLongA.handler([list, GWL_STYLE]) & WS_VSCROLL, 0,
        'twenty do not');
    await context.pump(dialog);

    // The focus is on the dialog's button, the pointer over the list.
    const at = context.centre(list);
    context.queue.post({ hwnd: 0, message: WM_MOUSEWHEEL, wParam: (-120 << 16) >>> 0,
        lParam: (at.y << 16 | at.x) >>> 0, time: 0, x: at.x, y: at.y });
    await context.pump(dialog);
    assert.equal(context.fns.SendMessageA.handler([list, LB_GETTOPINDEX, 0, 0]), 3,
        'three rows a notch');
    context.fns.SendMessageA.handler([list, WM_VSCROLL, 7, 0]);
    const bottom = context.fns.SendMessageA.handler([list, LB_GETTOPINDEX, 0, 0]);
    assert.ok(bottom > 3 && bottom < 20, `SB_BOTTOM shows the last item: ${bottom}`);

    const button = context.fns.GetDlgItem.handler([dialog, 3]);
    const over = context.centre(button);
    context.queue.post({ hwnd: 0, message: WM_MOUSEWHEEL, wParam: (120 << 16) >>> 0,
        lParam: (over.y << 16 | over.x) >>> 0, time: 0, x: over.x, y: over.y });
    await context.pump(dialog);
    assert.ok(context.dispatched.some(one=>one.wndProc === DIALOGPROC
        && one.message === WM_MOUSEWHEEL), 'the button handed the wheel to the dialog');
});

test('a simple combo box shows its list under the field, and a click there chooses',
    async()=>{
        // A setup's page for the Start menu folder: the field with the
        // folder's name and the folders there are below it. It was drawn as a
        // dropdown stretched over the whole height, and nothing could be chosen.
        const WM_MOUSEWHEEL = 0x020a;
        const CBS_SIMPLE = 0x0001;
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'ComboBox');
        const combo = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | CBS_SIMPLE, 8, 4, 120, 70, dialog, 500,
            HINSTANCE, 0]);
        for (let index = 0; index < 12; index++)
        {
            context.memory.putString(TEXT, `Folder ${index}`);
            context.fns.SendMessageA.handler([combo, CB_ADDSTRING, 0, TEXT]);
        }
        await context.pump(dialog);
        context.fns.GetWindowRect.handler([combo, OUT]);
        const [left, top] = [0, 4].map(at=>context.memory.u32(OUT + at));
        const row = context.gdi.draw.measure(context.gdi.windowContext(combo, null), 'M').height;
        const field = row + 8;
        // The third row of the list: under the field and the list's edge.
        context.click(left + 20, top + field + 2 + 2 * row + Math.floor(row / 2));
        await context.pump(dialog);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 2);
        assert.equal(context.fns.GetWindowTextA.handler([combo, OUT, 32]), 8);
        assert.equal(context.memory.readCString(OUT, 32), 'Folder 2', 'the field shows it');
        const CBN_SETFOCUS = 3;
        assert.deepEqual(context.commands().filter(([id])=>id === 500).map(([, code])=>code),
            [CBN_SETFOCUS, CBN_SELCHANGE], 'it takes the focus, and the item is chosen');

        // A notch of the wheel over the list scrolls it three rows.
        const x = left + 20;
        const y = top + field + 2 + Math.floor(row / 2);
        context.queue.post({ hwnd: 0, message: WM_MOUSEWHEEL, wParam: (-120 << 16) >>> 0,
            lParam: (y << 16 | x) >>> 0, time: 0, x, y });
        await context.pump(dialog);
        context.click(x, y);
        await context.pump(dialog);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 3,
            'the top row is now the fourth item');
    });

test('a system class has a procedure address a program can subclass and call through',
    async()=>{
        const context = setup();
        const dialog = await openDialog(context);
        const check = context.fns.GetDlgItem.handler([dialog, 101]);
        const next = context.fns.GetDlgItem.handler([dialog, 3]);
        const address = context.fns.GetWindowLongA.handler([check, GWL_WNDPROC]);
        assert.notEqual(address, 0);
        assert.equal(context.fns.GetWindowLongA.handler([next, GWL_WNDPROC]), address,
            'one address per class');
        assert.notEqual(context.fns.GetWindowLongA.handler([dialog, GWL_WNDPROC]), address);

        // Subclassed: messages reach the program's procedure, which reaches
        // the class's through CallWindowProc with the address it was given.
        assert.equal(context.fns.SetWindowLongA.handler([check, GWL_WNDPROC, GUEST_PROC]), address);
        context.fns.SendMessageA.handler([check, BM_SETCHECK, 1, 0]);
        assert.equal(context.dispatched.at(-1)?.wndProc, GUEST_PROC);
        assert.equal(context.fns.SendMessageA.handler([check, BM_GETCHECK, 0, 0]), 0,
            'the guest procedure answered, not the class');
        assert.equal(context.fns.CallWindowProcA.handler([address, check, BM_SETCHECK, 1, 0]), 0);
        assert.equal(context.fns.CallWindowProcA.handler([address, check, BM_GETCHECK, 0, 0]), 1,
            'the class procedure keeps the state');
    });

test('a click on the caption\'s close box asks the dialog to close, which is Cancel', async()=>{
    const WS_SYSMENU = 0x00080000;
    const context = setup();
    const dialog = await openDialog(context, { ...WIZARD_PAGE,
        style: WIZARD_PAGE.style | WS_SYSMENU });
    context.fns.GetWindowRect.handler([dialog, OUT]);
    const right = context.memory.u32(OUT + 8);
    const top = context.memory.u32(OUT + 4);
    context.click(right - 8, top + 10);
    await context.pump(dialog);
    const closing = context.dispatched.filter(one=>one.wndProc === DIALOGPROC
        && (one.message === WM_NCLBUTTONDOWN || one.message === WM_CLOSE));
    assert.deepEqual(closing.map(one=>one.message), [WM_NCLBUTTONDOWN, WM_CLOSE]);
    assert.deepEqual(context.commands().at(-1), [IDCANCEL, BN_CLICKED, 0]);
});

test('a dialog without a system menu has no close box: its caption\'s corner is caption',
    async()=>{
        // A setup's last page drops WS_SYSMENU so that only Finish ends it;
        // a close box drawn and hit there closed it all the same.
        const context = setup();
        const dialog = await openDialog(context);
        context.fns.GetWindowRect.handler([dialog, OUT]);
        const right = context.memory.u32(OUT + 8);
        const top = context.memory.u32(OUT + 4);
        const HTCAPTION = 2;
        assert.equal(context.fns.SendMessageA.handler([dialog, 0x0084, 0,
            ((top + 10) << 16) | (right - 8)]), HTCAPTION);
        context.click(right - 8, top + 10);
        await context.pump(dialog);
        assert.deepEqual(context.dispatched.filter(one=>one.wndProc === DIALOGPROC
            && one.message === WM_CLOSE), []);
    });

test('a template that sets a font lays the dialog out in it and hands it to every control',
    async()=>{
        // The System font's cell is 8 by 16 and eight points of MS Sans Serif
        // 6 by 13, as Windows measures both. A dialog set in it is laid out
        // three quarters as wide and its controls paint in it.
        const context = setup({ engine: true });
        const dialog = await openDialog(context, {
            ...WIZARD_PAGE,
            style: WIZARD_PAGE.style | DS_SETFONT,
            font: { pointSize: 8, face: 'MS Sans Serif' },
        });
        const button = context.fns.GetDlgItem.handler([dialog, 3]);
        const font = context.fns.SendMessageA.handler([button, WM_GETFONT, 0, 0]);
        assert.notEqual(font, 0, 'the button was given a font');
        assert.equal(context.fns.SendMessageA.handler([dialog, WM_GETFONT, 0, 0]), font,
            'the dialog answers with the same one');
        assert.equal(context.fns.SendMessageA.handler(
            [context.fns.GetDlgItem.handler([dialog, 100]), WM_GETFONT, 0, 0]), font);
        assert.deepEqual(context.gdi.draw.fontUnits(font), { width: 6, height: 13 });
        assert.equal(context.faces.at(-1), 'MS Sans Serif', 'the face the template named');

        // Forty units across and fourteen down, in that cell rather than
        // the System font's 80 by 28.
        context.fns.GetWindowRect.handler([button, OUT]);
        assert.equal(context.memory.u32(OUT + 8) - context.memory.u32(OUT), 60);
        assert.equal(context.memory.u32(OUT + 12) - context.memory.u32(OUT + 4), 23);
        context.memory.writeMemory(OUT, new Uint8Array(16));
        context.memory.bytes[OUT + 8] = 4;
        context.memory.bytes[OUT + 12] = 8;
        assert.equal(context.fns.MapDialogRect.handler([dialog, OUT]), 1);
        assert.deepEqual([context.memory.u32(OUT + 8), context.memory.u32(OUT + 12)], [6, 13],
            'MapDialogRect scales by the dialog\'s own font');
        assert.equal(context.fns.GetDialogBaseUnits.handler([]), (16 << 16) | 8,
            'while the base units stay the System font\'s');

        // The font is the dialog's, and goes with it.
        context.fns.DestroyWindow.handler([dialog]);
        assert.equal(context.gdi.draw.fontUnits(font), null);
    });

test('a window context draws on the desktop at the client origin and no further', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const label = context.fns.GetDlgItem.handler([dialog, 100]);
    const hdc = context.fns.GetDC.handler([label]);
    assert.notEqual(hdc, 0);
    const RECT = OUT + 32;
    [-5, -5, 1000, 1000].forEach((value, index)=>{
        const bytes = new Uint8Array(4);
        new DataView(bytes.buffer).setInt32(0, value, true);
        context.memory.writeMemory(RECT + index * 4, bytes);
    });
    // COLOR_HIGHLIGHT plus one: a brush named as a system colour.
    assert.equal(context.fns.FillRect.handler([hdc, RECT, 14]), 1);
    context.fns.ReleaseDC.handler([label, hdc]);
    context.fns.GetWindowRect.handler([label, OUT]);
    const left = context.memory.u32(OUT);
    const top = context.memory.u32(OUT + 4);
    const right = context.memory.u32(OUT + 8);
    assert.equal(context.desktop.read(left, top), 0x00000080, 'inside: the highlight, as a pixel');
    assert.equal(context.desktop.read(right, top), 0x00c0c0c0, 'outside: the dialog face');
    assert.equal(context.desktop.read(left - 1, top), 0x00c0c0c0);
    assert.equal(context.presents(), 1, 'nothing shown until the next pump');
    context.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, 0]);
    assert.equal(context.presents(), 2, 'the pump found nothing to paint and showed the desktop');
});

test('a program\'s own class is told to erase with its background brush and to paint',
    async()=>{
        // The default procedure fills with the class brush -- a system colour
        // plus one -- and the frame goes out through WM_NCPAINT: a program that
        // paints nothing itself still gets a window that looks like one.
        const context = setup({ reply: message=>context.fns.DefWindowProcA.handler(
            [message.hwnd, message.message, message.wParam, message.lParam]) });
        context.memory.putString(TEXT, 'Frame');
        const CLASS = OUT + 64;
        [0, GUEST_PROC, 0, 0, HINSTANCE, 0, 0, 5 + 1, 0, TEXT].forEach((value, index)=>{
            const bytes = new Uint8Array(4);
            new DataView(bytes.buffer).setUint32(0, value, true);
            context.memory.writeMemory(CLASS + index * 4, bytes);
        });
        assert.notEqual(context.fns.RegisterClassA.handler([CLASS]), 0);
        const hwnd = await context.fns.CreateWindowExA.handler([0, TEXT, TEXT,
            WS_POPUP | WS_CAPTION | WS_VISIBLE, 20, 30, 100, 60, 0, 0, HINSTANCE, 0]);
        assert.notEqual(hwnd, 0);
        await context.pump();
        const seen = context.dispatched.map(one=>one.message);
        assert.ok(seen.includes(WM_CREATE) && seen.includes(WM_PAINT), 'created and painted');
        assert.equal(context.desktop.read(60, 53), 0x00ffffff, 'COLOR_WINDOW inside the client');
        assert.equal(context.desktop.read(60, 38), 0x00000080, 'the active caption above it');
        // EDGE_RAISED: COLOR_3DLIGHT outermost, the highlight a ring inside it.
        assert.equal(context.desktop.read(20, 30), 0x00c0c0c0, 'the frame\'s light outer corner');
        assert.equal(context.desktop.read(21, 31), 0x00ffffff, 'and its highlight inside');
        assert.equal(context.desktop.read(10, 10), 0x00808080, 'the desktop around it');

        // A WM_CTLCOLORSTATIC the program leaves to the default answers a brush.
        assert.notEqual(context.fns.DefWindowProcA.handler([hwnd, WM_CTLCOLORSTATIC, 0, 0]), 0);
    });

test('ChildWindowFromPoint finds the child at a point in the parent\'s client area', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const next = context.fns.GetDlgItem.handler([dialog, 3]);
    const at = context.centre(next);
    context.fns.ScreenToClient.handler([dialog, (()=>{
        const bytes = new Uint8Array(8);
        new DataView(bytes.buffer).setInt32(0, at.x, true);
        new DataView(bytes.buffer).setInt32(4, at.y, true);
        context.memory.writeMemory(OUT, bytes);
        return OUT;
    })()]);
    const x = context.memory.u32(OUT) | 0;
    const y = context.memory.u32(OUT + 4) | 0;
    assert.equal(context.fns.ChildWindowFromPoint.handler([dialog, x, y]), next);
    assert.equal(context.fns.ChildWindowFromPoint.handler([dialog, 1, 1]), dialog,
        'the parent itself where no child is');
    assert.equal(context.fns.RealChildWindowFromPoint.handler([dialog, x, y]), next);
    await context.fns.ShowWindow.handler([next, 0]);
    assert.equal(context.fns.ChildWindowFromPoint.handler([dialog, x, y]), next,
        'ChildWindowFromPoint finds a hidden child');
    assert.equal(context.fns.RealChildWindowFromPoint.handler([dialog, x, y]), dialog,
        'RealChildWindowFromPoint passes over it');
});

test('an unread message for a hidden window paints nothing and the desktop stays', async()=>{
    // GetClientRect is the window less its frame. MoveWindow takes its
    // surface along: nothing is painted, the screen is composed again.
    const context = setup();
    const dialog = await openDialog(context);
    context.fns.GetClientRect.handler([dialog, OUT]);
    assert.deepEqual([context.memory.u32(OUT + 8), context.memory.u32(OUT + 12)], [200, 120],
        'the template\'s size in pixels');
    context.fns.GetWindowRect.handler([dialog, OUT]);
    assert.deepEqual([context.memory.u32(OUT + 8) - context.memory.u32(OUT),
        context.memory.u32(OUT + 12) - context.memory.u32(OUT + 4)], [206, 145],
    'plus the three-pixel dialog frame each side and the caption');
    const presentedBefore = context.presents();
    context.fns.MoveWindow.handler([dialog, 30, 10, 206, 145, 1]);
    // Its pixels go with it, and where it was the desktop shows at once.
    assert.equal(context.desktop.read(8, 8), 0x00808080, 'the desktop where it was, at once');
    assert.equal(context.desktop.read(181, 130), 0x00c0c0c0, 'the dialog face where it is now');
    assert.equal(context.fns.GetUpdateRect.handler([dialog, 0, 0]), 0, 'none of it to paint');
    context.clock.now += 1000;
    await context.pump(dialog);
    assert.ok(context.presents() > presentedBefore, 'moving showed the screen again');
    assert.equal(context.desktop.read(8, 8), 0x00808080, 'the desktop shows where it was');
    assert.equal(context.desktop.read(181, 130), 0x00c0c0c0, 'the dialog face where it is now');
    assert.deepEqual(context.fns.PeekMessageA.handler([MSG_BUFFER, 0, 0, 0, PM_REMOVE]), 0);
    void MSG;
});

test('a window that relabels its button in its WM_PAINT is not painted again inside it',
    async()=>{
        // A launcher re-applies its language from WM_PAINT, before BeginPaint:
        // it sets its buttons' text. A button repaints itself at once, and
        // Windows sends the parent WM_CTLCOLORBTN then, never WM_PAINT
        // (user32's WmSetTextButtonSeq). Started from the parent, which still
        // had its area to paint, the button's repaint sent the parent WM_PAINT
        // inside its own WM_PAINT until the stack ran out.
        let parent = 0;
        let button = 0;
        let depth = 0;
        let deepest = 0;
        let paints = 0;
        const context = setup({
            reply: message=>{
                const passOn = ()=>context.fns.DefWindowProcA.handler(
                    [message.hwnd, message.message, message.wParam, message.lParam]);
                if (message.message !== WM_PAINT || message.hwnd !== parent || button === 0
                    || depth > 3)
                {
                    return passOn();
                }
                paints++;
                depth++;
                deepest = Math.max(deepest, depth);
                context.memory.putString(TEXT + 32, '&Next >');
                return Promise.resolve(context.fns.SetWindowTextA.handler([button, TEXT + 32]))
                    .then(()=>{
                        depth--;
                        return passOn();
                    });
            },
        });
        context.memory.putString(TEXT, 'Launcher');
        const CLASS = OUT + 64;
        [0, GUEST_PROC, 0, 0, HINSTANCE, 0, 0, 5 + 1, 0, TEXT].forEach((value, index)=>{
            const bytes = new Uint8Array(4);
            new DataView(bytes.buffer).setUint32(0, value, true);
            context.memory.writeMemory(CLASS + index * 4, bytes);
        });
        assert.notEqual(context.fns.RegisterClassA.handler([CLASS]), 0);
        parent = await context.fns.CreateWindowExA.handler([0, TEXT, TEXT,
            WS_POPUP | WS_CAPTION | WS_VISIBLE, 20, 30, 200, 120, 0, 0, HINSTANCE, 0]);
        context.memory.putString(TEXT + 64, 'Button');
        button = await context.fns.CreateWindowExA.handler([0, TEXT + 64, TEXT + 64,
            WS_CHILD | WS_VISIBLE | BS_DEFPUSHBUTTON, 100, 70, 75, 23, parent, 1, HINSTANCE, 0]);
        await context.pump();
        paints = 0;
        deepest = 0;
        context.fns.InvalidateRect.handler([parent, 0, 1]);
        await context.fns.UpdateWindow.handler([parent]);
        assert.equal(deepest, 1, 'no WM_PAINT inside the WM_PAINT');
        assert.equal(paints, 1);
    });

test('a MoveWindow that leaves a control where it was repaints nothing', async()=>{
    // MoveWindow is SetWindowPos with the z-order left alone, and a placement
    // that changes neither the position nor the size uncovers nothing: the
    // parent has nothing to repaint. A dialog that lays its controls out from
    // its own WM_PAINT, to where they already are, repainted without end.
    const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
    const dialog = await openDialog(context);
    const button = context.fns.GetDlgItem.handler([dialog, 3]);
    context.fns.GetWindowRect.handler([button, OUT]);
    context.fns.MapWindowPoints.handler([0, dialog, OUT, 2]);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at) | 0);
    const face = context.desktop.read(0, 0);
    context.fns.GetWindowRect.handler([button, OUT]);
    const onScreen = { x: context.memory.u32(OUT) + 1, y: context.memory.u32(OUT + 4) + 1 };
    const pixel = context.desktop.read(onScreen.x, onScreen.y);
    assert.notEqual(pixel, face, 'the button is on the screen, not the desktop');

    const before = context.dispatched.length;
    assert.equal(context.fns.MoveWindow.handler([button, left, top, right - left, bottom - top, 1]),
        1);
    assert.equal(context.fns.GetUpdateRect.handler([dialog, 0, 0]), 0, 'the dialog is still valid');
    assert.equal(context.desktop.read(onScreen.x, onScreen.y), pixel,
        'and nothing was drawn where the button is');
    await context.pump(dialog);
    assert.deepEqual(context.dispatched.slice(before)
        .filter(one=>one.message === WM_PAINT && one.wndProc === DIALOGPROC), []);
});

test('an edit with a client edge is sunken into its dialog', async()=>{
    // WS_EX_CLIENTEDGE is EDGE_SUNKEN: shadow then dark shadow along the top
    // and left, highlight then light along the bottom and right.
    const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
    const dialog = await openDialog(context, {
        ...WIZARD_PAGE,
        controls: [{ id: 10, className: 'Edit', title: 'C:\\Games', x: 4, y: 4, cx: 60, cy: 12,
            style: WS_CHILD | WS_VISIBLE | WS_TABSTOP, exStyle: WS_EX_CLIENTEDGE }],
    });
    const edit = context.fns.GetDlgItem.handler([dialog, 10]);
    context.fns.GetWindowRect.handler([edit, OUT]);
    const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
    const read = (/** @type {number} */ x, /** @type {number} */ y)=>context.desktop.read(x, y);
    assert.deepEqual([read(left + 4, top), read(left, top + 4)], [0x00808080, 0x00808080],
        'the shadow outermost along the top and the left');
    assert.deepEqual([read(left + 4, top + 1), read(left + 1, top + 4)], [0, 0],
        'the dark shadow inside it');
    assert.deepEqual([read(left + 4, bottom - 1), read(right - 1, top + 4)],
        [0x00ffffff, 0x00ffffff], 'the highlight outermost along the bottom and the right');
    assert.deepEqual([read(left + 4, bottom - 2), read(right - 2, top + 4)],
        [0x00c0c0c0, 0x00c0c0c0], 'the light inside it');
});

test('a multi-line radio\'s label is centred down it, as its ring is, unless BS_TOP', async()=>{
    // DrawText centres a single line only; a BS_MULTILINE button measures its
    // label and puts the block in its middle, level with the ring.
    const BS_MULTILINE = 0x2000;
    const BS_TOP = 0x0400;
    const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
    const radio = { className: 'Button', title: 'Typical User\nDefault directory', x: 4, cx: 90,
        cy: 40 };
    const dialog = await openDialog(context, {
        ...WIZARD_PAGE, cy: 100,
        controls: [
            { ...radio, id: 20, y: 4, style: WS_CHILD | WS_VISIBLE | BS_AUTORADIOBUTTON
                | BS_MULTILINE },
            { ...radio, id: 21, y: 50, style: WS_CHILD | WS_VISIBLE | BS_AUTORADIOBUTTON
                | BS_MULTILINE | BS_TOP },
        ],
    });
    /** The rows of a button's label that have ink, top and bottom, in its own pixels. */
    const inked = (/** @type {number} */ id)=>{
        const button = context.fns.GetDlgItem.handler([dialog, id]);
        context.fns.GetWindowRect.handler([button, OUT]);
        const [left, top, right, bottom] = [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at));
        /** @type {number[]} */
        const rows = [];
        for (let y = top; y < bottom; y++)
        {
            for (let x = left + 20; x < right; x++)
            {
                if (context.desktop.read(x, y) === 0)
                {
                    rows.push(y - top);
                    break;
                }
            }
        }
        return { first: rows[0], last: rows[rows.length - 1], height: bottom - top };
    };
    const centred = inked(20);
    const topped = inked(21);
    // The ink sits inside its cells, so the block's middle is compared, and
    // within a few pixels.
    assert.ok(Math.abs((centred.first + centred.last) / 2 - (centred.height - 1) / 2) <= 4,
        `the block's middle is the button's: ${JSON.stringify(centred)}`);
    assert.equal(topped.last - topped.first, centred.last - centred.first, 'the same block');
    assert.ok(topped.first < centred.first - 10, `BS_TOP at the top: ${JSON.stringify(topped)}`);
});

test('a desktop given a picture shows it where no window is, its colour without one', async()=>{
    // Two by two, scaled to the screen: each quarter of the desktop one colour.
    const desktopPicture = { width: 2, height: 2, bits: new Uint8Array([
        0x10, 0x20, 0x30, 0, 0x40, 0x50, 0x60, 0,
        0x70, 0x80, 0x90, 0, 0xa0, 0xb0, 0xc0, 0,
    ]) };
    const context = setup({ desktopPicture });
    const dialog = await openDialog(context);
    assert.equal(context.desktop.read(4, 150), 0x00302010, 'the top left quarter, under it');
    assert.equal(context.desktop.read(SCREEN.width - 4, 4), 0x00605040, 'the top right');
    assert.equal(context.desktop.read(4, SCREEN.height - 4), 0x00908070, 'the bottom left');
    assert.equal(context.desktop.read(SCREEN.width - 4, SCREEN.height - 4), 0x00c0b0a0,
        'and the bottom right');

    // Where a window was, the picture comes back, not the colour.
    context.fns.MoveWindow.handler([dialog, 30, 10, 206, 145, 1]);
    context.clock.now += 1000;
    await context.pump(dialog);
    assert.equal(context.desktop.read(8, 8), 0x00302010, 'uncovered, the picture shows there');
    assert.equal(context.desktop.read(181, 130), 0x00c0c0c0, 'and the window is where it moved to');

    const plain = setup();
    await openDialog(plain);
    assert.equal(plain.desktop.read(4, 150), 0x00808080, 'with no picture, the desktop colour');
});

test('a static control\'s image is centred, stretched or left at its corner as its styles say',
    ()=>{
        // A setup's welcome page centres a picture larger than its control;
        // drawn from the corner, it showed its own left margin and lost its
        // right side.
        const SS_BITMAP = 0x0e;
        const SS_CENTERIMAGE = 0x200;
        const SS_REALSIZECONTROL = 0x40;
        const SS_REALSIZEIMAGE = 0x800;
        const rect = { left: 10, top: 20, right: 175, bottom: 321 };
        const picture = { width: 200, height: 320 };
        assert.deepEqual(imagePlace({ style: SS_BITMAP | SS_CENTERIMAGE | SS_REALSIZEIMAGE },
            rect, picture), { x: -8, y: 10, centred: true }, 'centred, and clipped either side');
        assert.deepEqual(imagePlace({ style: SS_BITMAP | SS_REALSIZECONTROL }, rect, picture),
            { x: 10, y: 20, width: 165, height: 301, centred: false }, 'stretched to the control');
        assert.deepEqual(imagePlace({ style: SS_BITMAP | SS_REALSIZECONTROL | SS_CENTERIMAGE },
            rect, picture).centred, true, 'centring wins over stretching');
        assert.deepEqual(imagePlace({ style: SS_BITMAP }, rect, picture),
            { x: 10, y: 20, centred: false });
    });

test('a static given a bitmap takes the bitmap\'s size, unless it centres or stretches it',
    async()=>{
        // A setup's page lays its picture static over the whole page and its
        // radio buttons inside it. Kept at the template's size, the static
        // painted its background over them and they could not be seen.
        const STM_SETIMAGE = 0x0172;
        const IMAGE_BITMAP = 0;
        const SS_BITMAP = 0x0e;
        const SS_CENTERIMAGE = 0x200;
        const context = setup();
        const dialog = await openDialog(context);
        const bitmap = context.gdi.table.CreateBitmap.handler([20, 10, 1, 32, 0]);
        assert.notEqual(bitmap, 0);
        /** @param {number} style */
        const make = style=>{
            context.memory.putString(TEXT, 'Static');
            return context.fns.CreateWindowExA.handler([0, TEXT, 0,
                WS_CHILD | WS_VISIBLE | style, 8, 8, 120, 90, dialog, 0, HINSTANCE, 0]);
        };
        /** @param {number} hwnd */
        const size = hwnd=>{
            context.fns.GetWindowRect.handler([hwnd, OUT]);
            return [context.memory.u32(OUT + 8) - context.memory.u32(OUT),
                context.memory.u32(OUT + 12) - context.memory.u32(OUT + 4)];
        };
        const corner = make(SS_BITMAP);
        await context.fns.SendMessageA.handler([corner, STM_SETIMAGE, IMAGE_BITMAP, bitmap]);
        assert.deepEqual(size(corner), [20, 10], 'the bitmap\'s size');
        const centred = make(SS_BITMAP | SS_CENTERIMAGE);
        await context.fns.SendMessageA.handler([centred, STM_SETIMAGE, IMAGE_BITMAP, bitmap]);
        assert.deepEqual(size(centred), [120, 90], 'its own size, the bitmap centred in it');
    });

test('a rich edit shows a scroll bar only while it has something to scroll', async()=>{
    // A setup's welcome page puts its text in a rich edit made with both
    // bars. The text fits, and Windows shows neither; the bars stood there,
    // empty, beside it.
    const WS_HSCROLL = 0x00100000;
    const ES_DISABLENOSCROLL = 0x2000;
    const context = setup();
    const dialog = await openDialog(context);
    /** @param {number} style @param {string} text */
    const make = async(style, text)=>{
        context.memory.putString(TEXT, 'RichEdit20A');
        context.memory.putString(TEXT + 0x40, text);
        const hwnd = context.fns.CreateWindowExA.handler([0, TEXT, TEXT + 0x40,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | WS_HSCROLL | ES_MULTILINE | ES_READONLY | style,
            8, 8, 200, 60, dialog, 0, HINSTANCE, 0]);
        await context.pump(dialog);
        return hwnd;
    };
    /** @param {number} hwnd */
    const bars = hwnd=>context.fns.GetWindowLongA.handler([hwnd, -16]) & (WS_VSCROLL | WS_HSCROLL);
    assert.equal(bars(await make(0, 'Welcome.')), 0, 'neither, for text that fits');
    const long = Array.from({ length: 30 }, (_, index)=>`Line ${index}`).join('\r\n');
    assert.equal(bars(await make(0, long)), WS_VSCROLL, 'the vertical one, for text that does not');
    assert.equal(bars(await make(ES_DISABLENOSCROLL, 'Welcome.')), WS_VSCROLL | WS_HSCROLL,
        'kept, disabled, when the style asks');
});

test('a rich edit answers its selection and a range of its text into the program\'s memory',
    async()=>{
        const WM_USER = 0x0400;
        const EM_EXGETSEL = WM_USER + 52;
        const EM_EXSETSEL = WM_USER + 55;
        const EM_GETTEXTRANGE = WM_USER + 75;
        const RANGE = TEXT + 0x80;
        const context = setup();
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'RichEdit20A');
        context.memory.putString(TEXT + 0x40, 'I accept');
        const hwnd = context.fns.CreateWindowExA.handler([0, TEXT, TEXT + 0x40,
            WS_CHILD | WS_VISIBLE | ES_MULTILINE, 8, 8, 200, 60, dialog, 0, HINSTANCE, 0]);
        await context.pump(dialog);
        const send = (/** @type {number} */ message, /** @type {number[]} */ fields)=>{
            context.memory.writeMemory(RANGE, new Uint8Array(Uint32Array.from(fields).buffer));
            return context.fns.SendMessageA.handler([hwnd, message, 0, RANGE]);
        };
        const words = ()=>[...new Uint32Array(context.memory.readMemory(RANGE, 8).slice().buffer)];
        await send(EM_EXSETSEL, [2, 8]);
        await send(EM_EXGETSEL, [0, 0]);
        assert.deepEqual(words(), [2, 8]);
        assert.equal(await send(EM_GETTEXTRANGE, [2, 8, RANGE + 0x20]), 6);
        assert.equal(new TextDecoder().decode(context.memory.readMemory(RANGE + 0x20, 7)),
            'accept\0');
    });

test('LB_SELECTSTRING selects by prefix in a sorted list, CB_SELECTSTRING shows it in the field',
    async()=>{
        // A setup's "setup type" page adds "Express" then "Custom" to a sorted
        // list and selects its default by name: the index is where sorting put
        // the item, not where it was added.
        const LBS_SORT = 0x0002;
        const LB_SELECTSTRING = 0x018c;
        const CB_SELECTSTRING = 0x014d;
        const CBS_SORT = 0x0100;
        const context = setup();
        const dialog = await openDialog(context);
        /** @param {string} className @param {number} style @param {number} id */
        const make = (className, style, id)=>{
            context.memory.putString(TEXT, className);
            return context.fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | style,
                8, 60, 100, 60, dialog, id, HINSTANCE, 0]);
        };
        /** @param {number} hwnd @param {number} message @param {number} wParam @param {string} text */
        const send = (hwnd, message, wParam, text)=>{
            context.memory.putString(TEXT, text);
            return context.fns.SendMessageA.handler([hwnd, message, wParam, TEXT]);
        };
        const list = make('ListBox', LBS_SORT, 400);
        assert.equal(send(list, LB_ADDSTRING, 0, 'Express'), 0);
        assert.equal(send(list, LB_ADDSTRING, 0, 'Custom'), 0);
        assert.equal(send(list, LB_SELECTSTRING, -1 >>> 0, 'express'), 1, 'by prefix, any case');
        assert.equal(context.fns.SendMessageA.handler([list, LB_GETCURSEL, 0, 0]), 1);
        assert.equal(send(list, LB_SELECTSTRING, -1 >>> 0, 'Typical'), -1, 'LB_ERR: none');
        assert.equal(context.fns.SendMessageA.handler([list, LB_GETCURSEL, 0, 0]), 1,
            'and the selection kept');

        const combo = make('ComboBox', 0x0003 | CBS_SORT, 500);
        send(combo, CB_ADDSTRING, 0, 'Express');
        send(combo, CB_ADDSTRING, 0, 'Custom');
        assert.equal(send(combo, CB_SELECTSTRING, -1 >>> 0, 'Ex'), 1);
        assert.equal(context.fns.SendMessageA.handler([combo, CB_GETCURSEL, 0, 0]), 1);
        context.fns.GetWindowTextA.handler([combo, OUT, 16]);
        assert.equal(String.fromCharCode(...context.memory.bytes.subarray(OUT, OUT + 8)),
            'Express' + String.fromCharCode(0), 'the field shows the item');
    });

test('an edit answers the characters as Windows\' does: return and tab are a multi-line edit\'s '
    + 'text, Ctrl+X/C/V/Z its commands, every character 1', async()=>{
    // Wine's user32:edit test_enter, test_tab, test_undo and the WM_GETDLGCODE
    // loop of test_edit_control_1, as Windows answers them.
    const ES_WANTRETURN = 0x1000;
    const WM_GETDLGCODE = 0x0087;
    const context = setup();
    const dialog = await openDialog(context);
    const { fns, memory } = context;
    /** @param {number} style */
    const make = style=>{
        memory.putString(TEXT, 'Edit');
        return fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | WS_VISIBLE | style,
            8, 110, 100, 20, dialog, 300, HINSTANCE, 0]);
    };
    /** @param {number} hwnd */
    const text = hwnd=>{
        fns.GetWindowTextA.handler([hwnd, OUT, 64]);
        return memory.readCString(OUT, 64);
    };
    /** @param {number} hwnd @param {number} message @param {number} [wParam] */
    const send = (hwnd, message, wParam = 0)=>fns.SendMessageA.handler([hwnd, message, wParam, 0]);

    const multi = make(ES_MULTILINE);
    const single = make(0);
    const singleWantReturn = make(ES_WANTRETURN);
    assert.equal(send(multi, WM_GETDLGCODE), 0x8d, 'a multi-line edit wants all keys');
    assert.equal(send(single, WM_GETDLGCODE), 0x89);
    assert.equal(send(singleWantReturn, WM_GETDLGCODE), 0x89, 'ES_WANTRETURN alone asks nothing');

    assert.equal(send(multi, WM_CHAR, 0x0d), 1);
    assert.equal(send(multi, WM_CHAR, 0x09), 1);
    assert.equal(text(multi), '\r\n\t', 'a return without ES_WANTRETURN, and a tab, are typed');
    assert.equal(send(single, WM_CHAR, 0x0d), 1, 'a character a single-line edit drops is 1');
    assert.equal(send(single, WM_CHAR, 0x09), 1);
    assert.equal(text(single), '');

    memory.putString(TEXT, 'undo this');
    fns.SetWindowTextA.handler([single, TEXT]);
    fns.SendMessageA.handler([single, EM_SETSEL, 0, -1 >>> 0]);
    assert.equal(send(single, WM_CHAR, 0x18), 1, 'Ctrl+X cuts');
    assert.equal(text(single), '');
    assert.equal(send(single, WM_CHAR, 0x1a), 1, 'Ctrl+Z undoes');
    assert.equal(text(single), 'undo this');

});

test('an edit lays its text out in a formatting rectangle inside its border and margins',
    async()=>{
        const EM_GETRECT = 0x00b2;
        const EM_SETRECT = 0x00b3;
        const EM_SETMARGINS = 0x00d3;
        const EM_GETMARGINS = 0x00d4;
        const WS_BORDER = 0x00800000;
        /** @param {any} context @param {number} edit */
        const rectOf = (context, edit)=>{
            context.fns.SendMessageA.handler([edit, EM_GETRECT, 0, OUT]);
            return [0, 4, 8, 12].map(at=>context.memory.u32(OUT + at) | 0);
        };
        /** @param {any} context @param {number[]} rect */
        const putRect = (context, rect)=>{
            context.memory.writeMemory(OUT + 16, new Uint8Array(new Int32Array(rect).buffer));
        };
        const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Edit');
        // A single-line edit with a border, roomy enough for the border's inset
        // above and below its line: two pixels in on every side, a line high.
        const single = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | WS_BORDER, 8, 8, 200, 60, dialog, 401, HINSTANCE, 0]);
        context.fns.GetClientRect.handler([single, OUT + 32]);
        const width = context.memory.u32(OUT + 40);
        const height = context.memory.u32(OUT + 44);
        const [left, top, right, bottom] = rectOf(context, single);
        assert.deepEqual([left, top, right], [2, 2, width - 2]);
        const line = bottom - top;
        assert.ok(line > 0 && line < height - 4, 'one line high, not the client area');

        // Margins move the sides in; the line stays where it is.
        context.fns.SendMessageA.handler([single, EM_SETMARGINS, 3, 5 | 7 << 16]);
        assert.equal(context.fns.SendMessageA.handler([single, EM_GETMARGINS, 0, 0]),
            5 | 7 << 16);
        assert.deepEqual(rectOf(context, single), [left + 5, top, right - 7, bottom]);

        // A multi-line edit with no border fills its client area.
        const multi = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | ES_MULTILINE, 8, 80, 120, 50, dialog, 402, HINSTANCE, 0]);
        context.fns.GetClientRect.handler([multi, OUT + 32]);
        const client = [0, 0, context.memory.u32(OUT + 40), context.memory.u32(OUT + 44)];
        assert.deepEqual(rectOf(context, multi), client);
        // EM_SETRECT takes a rectangle larger than the client area either way,
        // and keeps the one it has for a smaller one.
        putRect(context, [1, 1, 10, 10]);
        context.fns.SendMessageA.handler([multi, EM_SETRECT, 0, OUT + 16]);
        assert.deepEqual(rectOf(context, multi), client);
        putRect(context, [1, 1, 500, 400]);
        context.fns.SendMessageA.handler([multi, EM_SETRECT, 0, OUT + 16]);
        assert.deepEqual(rectOf(context, multi), [1, 1, 500, 400]);
    });

test('a top-level edit tells the window it was created with what changed, as a child does',
    async()=>{
        const WM_SETTEXT = 0x000c;
        /** @type {number[]} */
        const heard = [];
        const context = setup({
            reply: message=>{
                if (message.message === WM_COMMAND)
                {
                    heard.push(message.wParam >>> 16);
                }
                return message.message === WM_INITDIALOG ? 1 : 0;
            },
        });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Edit');
        const edit = context.fns.CreateWindowExA.handler([0, TEXT, 0, 0, 10, 10, 50, 50,
            dialog, 0, HINSTANCE, 0]);
        heard.length = 0;
        context.memory.putString(TEXT + 0x40, 'typed');
        context.fns.SendMessageA.handler([edit, WM_SETTEXT, 0, TEXT + 0x40]);
        await context.pump(dialog);
        assert.ok(heard.includes(EN_CHANGE), 'the owner hears EN_CHANGE');
    });

test('a multi-line edit hands out its text as a buffer the program may write, and takes one',
    async()=>{
        const EM_GETHANDLE = 0x00bd;
        const EM_SETHANDLE = 0x00bc;
        const WM_SETTEXT = 0x000c;
        const WM_GETTEXT = 0x000d;
        const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Edit');
        const single = context.fns.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | WS_VISIBLE,
            8, 8, 100, 20, dialog, 501, HINSTANCE, 0]);
        assert.equal(context.fns.SendMessageA.handler([single, EM_GETHANDLE, 0, 0]), 0,
            'a single-line edit has none');
        const edit = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | ES_MULTILINE, 8, 40, 100, 40, dialog, 502, HINSTANCE, 0]);
        context.memory.putString(TEXT + 0x40, 'abc');
        context.fns.SendMessageA.handler([edit, WM_SETTEXT, 0, TEXT + 0x40]);
        const handle = context.fns.SendMessageA.handler([edit, EM_GETHANDLE, 0, 0]);
        assert.notEqual(handle, 0);
        assert.equal(context.memory.readCString(handle, 16), 'abc',
            'an ANSI window\'s buffer is ANSI');
        assert.equal(context.fns.SendMessageA.handler([edit, EM_GETHANDLE, 0, 0]), handle,
            'asked again, the same buffer');
        // The program writes the buffer; the edit reads it.
        context.memory.putString(handle, 'xyz');
        context.fns.SendMessageA.handler([edit, WM_GETTEXT, 16, OUT]);
        assert.equal(context.memory.readCString(OUT, 16), 'xyz');
        // A new text is written into the buffer.
        context.memory.putString(TEXT + 0x40, 'new');
        context.fns.SendMessageA.handler([edit, WM_SETTEXT, 0, TEXT + 0x40]);
        assert.equal(context.memory.readCString(handle, 16), 'new');
        // EM_SETHANDLE: the program's own buffer becomes the text.
        const given = context.allocate(32);
        context.memory.putString(given, 'given');
        context.fns.SendMessageA.handler([edit, EM_SETHANDLE, given, 0]);
        context.fns.SendMessageA.handler([edit, WM_GETTEXT, 16, OUT]);
        assert.equal(context.memory.readCString(OUT, 16), 'given');
    });

test('a static takes only the image its style shows, and an etched line is its edge alone',
    async()=>{
        const STM_SETIMAGE = 0x172;
        const STM_GETIMAGE = 0x173;
        const SS_ICON = 0x03;
        const SS_BITMAP = 0x0e;
        const SS_ETCHEDHORZ = 0x10;
        const WS_EX_STATICEDGE = 0x00020000;
        const GWL_EXSTYLE = -20;
        const IMAGE_BITMAP = 0;
        const IMAGE_ICON = 1;
        const context = setup({ reply: message=>(message.message === WM_INITDIALOG ? 1 : 0) });
        const dialog = await openDialog(context);
        context.memory.putString(TEXT, 'Static');
        const make = (/** @type {number} */ style)=>context.fns.CreateWindowExA.handler([0, TEXT,
            0, WS_CHILD | WS_VISIBLE | style, 5, 5, 100, 100, dialog, 0, HINSTANCE, 0]);
        const bitmapStatic = make(SS_BITMAP);
        const bitmap = context.gdi.table.CreateBitmap.handler([1, 1, 1, 32, 0]);
        assert.equal(context.fns.SendMessageA.handler([bitmapStatic, STM_SETIMAGE, IMAGE_ICON,
            0x1234]), 0, 'an icon on a bitmap static is refused');
        assert.equal(context.fns.SendMessageA.handler([bitmapStatic, STM_SETIMAGE, IMAGE_BITMAP,
            bitmap]), 0, 'the first image replaces none');
        assert.equal(context.fns.SendMessageA.handler([bitmapStatic, STM_GETIMAGE, IMAGE_BITMAP,
            0]), bitmap);
        const iconStatic = make(SS_ICON);
        assert.equal(context.fns.SendMessageA.handler([iconStatic, STM_SETIMAGE, IMAGE_BITMAP,
            bitmap]), 0);
        assert.equal(context.fns.SendMessageA.handler([iconStatic, STM_GETIMAGE, IMAGE_BITMAP,
            0]), 0, 'and not kept');

        const line = make(SS_ETCHEDHORZ);
        assert.equal(context.fns.GetWindowLongA.handler([line, GWL_EXSTYLE]) & WS_EX_STATICEDGE,
            WS_EX_STATICEDGE);
        context.fns.GetClientRect.handler([line, OUT]);
        assert.equal(context.memory.u32(OUT + 12), 0, 'no client height');
        assert.ok(context.memory.u32(OUT + 8) > 0, 'its width kept');
    });

for (const wrap of [true, false])
{
    const mode = wrap ? 'with' : 'without';
    test(`engine allocation scrolling a multi-line edit ${mode} wrapping`, async t=>{
        const { heapPerCall } = await import('../../../../../../tools/fixtures/allocation.mjs');
        const context = setup();
        const dialog = await openDialog(context);
        const autoHorizontal = wrap ? 0 : 0x80;
        context.memory.putString(TEXT, 'Edit');
        const edit = context.fns.CreateWindowExA.handler([WS_EX_CLIENTEDGE, TEXT, 0,
            WS_CHILD | WS_VISIBLE | WS_VSCROLL | ES_MULTILINE | ES_READONLY | autoHorizontal,
            8, 60, 200, 40, dialog, 301, HINSTANCE, 0]);
        const text = 'message\r\nnext\n\rlast\r'.repeat(100);
        context.memory.putString(TEXT, text);
        context.fns.SetWindowTextA.handler([edit, TEXT]);
        const send = context.fns.SendMessageA.handler;
        assert.equal(send([edit, EM_GETLINECOUNT, 0, 0]), 401);
        const scroll = [edit, WM_VSCROLL, 6, 0];
        const bytes = await heapPerCall(()=>{ send(scroll); }, { calls: 64 });
        t.diagnostic(String(bytes));
        assert.ok(bytes < (wrap ? 32000 : 3000));
    });
}

test('the line count and indices agree on wrapping, empty lines and mixed breaks', async()=>{
    const context = setup();
    const dialog = await openDialog(context);
    const lineIndex = 0xbb;
    const autoHorizontal = 0x80;
    const send = context.fns.SendMessageA.handler;
    let seed = 41;
    const next = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    for (const style of [0, autoHorizontal])
    {
        context.memory.putString(TEXT, 'Edit');
        const edit = context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | ES_MULTILINE | style, 8, 60, 60, 40, dialog, 301,
            HINSTANCE, 0]);
        for (let i = 0; i < 16; i++)
        {
            const text = Array.from({ length: 60 }, ()=>'abc defghij\r\n'[next() % 13]).join('')
                + '\r\n';
            context.memory.putString(TEXT, text);
            context.fns.SetWindowTextA.handler([edit, TEXT]);
            const count = send([edit, EM_GETLINECOUNT, 0, 0]);
            const starts = Array.from({ length: count }, (_, n)=>send([edit, lineIndex, n, 0]));
            assert.equal(send([edit, lineIndex, count, 0]), -1);
            assert.equal(starts.at(-1), text.length);
            const breaks = [0, ...Array.from(text.matchAll(/\r\n|\r|\n/g), match=>
                match.index + match[0].length)];
            assert.deepEqual(starts.filter(at=>breaks.includes(at)), breaks);
            if (style === autoHorizontal)
            {
                assert.deepEqual(starts, breaks);
            }
        }
    }
});
