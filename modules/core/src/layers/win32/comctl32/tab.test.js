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
import { createSurface, surfaceForDdb, surfaceForDibSection, viewOf }
    from '../../graphics/gdi/surface.js';
import { createCommonControls } from './controls.js';
import { createImageLists } from './imagelist.js';
import { decodeAnsi } from '../kernel32/locale.js';
import {
    TAB_CLASS, TCS_BUTTONS, TCS_FIXEDWIDTH, TCS_FOCUSNEVER, TCS_VERTICAL, TCS_MULTILINE,
    TCS_OWNERDRAWFIXED,
    TCM_GETITEMCOUNT, TCM_INSERTITEMA, TCM_INSERTITEMW, TCM_GETITEMA, TCM_SETITEMA,
    TCM_DELETEITEM, TCM_GETCURSEL, TCM_SETCURSEL, TCM_GETCURFOCUS, TCM_SETCURFOCUS,
    TCM_SETITEMEXTRA, TCM_ADJUSTRECT, TCM_SETITEMSIZE, TCM_GETITEMRECT, TCM_SETMINTABWIDTH,
    TCM_GETROWCOUNT, TCM_SETEXTENDEDSTYLE, TCM_GETEXTENDEDSTYLE, TCM_SETUNICODEFORMAT,
    TCM_GETUNICODEFORMAT, TCM_HITTEST, TCM_REMOVEIMAGE, TCM_SETIMAGELIST, TCM_SETPADDING,
    TCIF_TEXT, TCIF_IMAGE, TCIF_PARAM, TCIF_STATE, TCIS_BUTTONPRESSED,
    TCIS_HIGHLIGHTED, TCHT_ONITEM, TCHT_NOWHERE,
    WM_NOTIFY, NM_CLICK, TCN_SELCHANGE, TCN_SELCHANGING, TCN_FOCUSCHANGE,
} from './tab.js';
import * as structs from './structs.js';
import { HIGH, wideControl } from './wide.fixture.js';
import { createTabProcedure } from './tab.js';
import { guestOver } from '../common/guest.fixture.js';
import { testHold } from '../../cache/testing.fixture.js';
import { testDirectory } from '../user32/directory.fixture.js';

const [TCITEM, TCHITTESTINFO] = [structs.TCITEM.at(4), structs.TCHITTESTINFO.at(4)];

/**
 * The window manager over the real drawing engine, the common controls
 * registered, and a parent that records every notification's code and
 * answers TCN_SELCHANGING with whatever the test says.
 *
 * The expectations are those of Wine's comctl32 tab tests, which run the
 * same messages against Windows.
 */

const MSG_BUFFER = 0x13000;
const TEXT = 0x13100;
const OUT = 0x13200;
const ITEM = 0x13400;
/** Where the parent's WM_DRAWITEM reads the DC's origin and clip box. */
const PROBE = 0x13380;
const HEAP = 0x18000;
const HINSTANCE = 0x400000;
const PARENTPROC = 0x401000;
const THREAD = { name: 'main' };
const WM_DRAWITEM = 0x002b;

const SCREEN = { width: 320, height: 240, bitsPerPixel: 32 };

const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_KEYDOWN = 0x0100;
const VK_RIGHT = 0x27;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CAPTION = 0x00c00000;
const WS_CLIPSIBLINGS = 0x04000000;
const GWL_STYLE = -16;
const PM_REMOVE = 1;
const TCS_EX_FLATSEPARATORS = 0x1;
const TCS_EX_REGISTERDROP = 0x2;

/** COLOR_3DFACE as the desktop reads it back. */
const FACE = 0x00c0c0c0;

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
        /** @param {number} address @param {string} text */
        putWide(address, text){
            for (let index = 0; index < text.length; index++)
            {
                bytes[address + index * 2] = text.charCodeAt(index) & 0xff;
                bytes[address + index * 2 + 1] = text.charCodeAt(index) >>> 8;
            }
            bytes[address + text.length * 2] = 0;
            bytes[address + text.length * 2 + 1] = 0;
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

function setup(){
    const memory = fakeMemory();
    const handles = fakeHandles();
    const queue = createMessageQueue();
    const desktop = createSurface({ width: SCREEN.width, height: SCREEN.height });
    /** The code of every WM_NOTIFY the parent was sent, in order. @type {number[]} */
    const codes = [];
    /** Every WM_DRAWITEM the parent was sent. @type {any[]} */
    const drawn = [];
    /** Every WinEvent a hook heard, as [event, object, child]. @type {number[][]} */
    const events = [];
    /** What the parent answers TCN_SELCHANGING with: TRUE refuses. */
    const answers = { selChanging: 0 };
    let heapNext = HEAP;
    /** The blocks handed out and not yet given back, by address: their sizes. */
    const live = new Map();
    /** @param {number} bytes */
    const allocate = bytes=>{
        const at = heapNext;
        heapNext += (bytes + 15) & ~15;
        live.set(at, bytes);
        return at;
    };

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
                if (bitmap.pixels)
                {
                    return surfaceForDdb(bitmap);
                }
                return bitmap.bits ? surfaceForDibSection(bitmap, memory.bytes, 0) : null;
            },
        },
    });
    const gdi32 = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
        /** @type {unknown} */ (gdi.table));
    const imageLists = createImageLists({
        guest: memory.guest,
        gdi32: name=>gdi32[name],
        bitmapSize: bitmap=>gdi.bitmapSize(bitmap),
    });

    const fns = createWindowFunctions({ directory: testDirectory(),
        guest: memory.guest,
        handles,
        queue,
        screen: SCREEN,
        dispatch: (wndProc, message)=>{
            if (message.message === WM_NOTIFY)
            {
                const code = memory.i32(message.lParam + 8);
                codes.push(code);
                return code === TCN_SELCHANGING ? answers.selChanging : 0;
            }
            if (message.message === WM_DRAWITEM)
            {
                // DRAWITEMSTRUCT: type, id, item, action, state, hwnd, hdc,
                // rcItem, itemData.
                const at = message.lParam;
                // And the DC as the parent finds it: its origin and clip box.
                const hdc = memory.u32(at + 24);
                gdi32.GetViewportOrgEx.handler([hdc, PROBE]);
                const clip = gdi32.GetClipBox.handler([hdc, PROBE + 8]);
                drawn.push({ type: memory.u32(at), item: memory.u32(at + 8),
                    state: memory.u32(at + 16), left: memory.i32(at + 28),
                    top: memory.i32(at + 32), right: memory.i32(at + 36),
                    bottom: memory.i32(at + 40), data: memory.u32(at + 44),
                    origin: [memory.i32(PROBE), memory.i32(PROBE + 4)],
                    clip: clip === 0 ? null
                        : [0, 4, 8, 12].map(field=>memory.i32(PROBE + 8 + field)) });
                return 1;
            }
            return table.DefWindowProcA.handler(
                [message.hwnd, message.message, message.wParam, message.lParam]);
        },
        callerThread: ()=>THREAD,
        // The only guest routine these tests hand over is a WinEvent hook:
        // what it is called with is recorded as [event, object, child].
        call: (entry, args)=>{
            events.push([args[1], args[3] | 0, args[4] | 0]);
            return 0;
        },
        park: ()=>({ parked: true }),
        idle: ()=>new Promise(()=>{}),
        dc: ()=>({
            /** @param {number} hwnd @param {any} bounds */
            get: (hwnd, bounds = null)=>gdi.windowContext(hwnd, bounds),
            /** @param {number} hwnd @param {number} hdc */
            release: (hwnd, hdc)=>gdi.table.ReleaseDC.handler([hwnd, hdc]),
        }),
        draw: gdi.draw,
        present: ()=>{},
        allocate,
        release: (/** @type {number} */ at)=>void live.delete(at),
        registerControls: (controlHost, toolkit, register)=>{
            for (const definition of createCommonControls(controlHost, toolkit, imageLists))
            {
                register(definition);
            }
        },
    });
    const table = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => any }>} */ (/** @type {unknown} */ (fns));
    /** @param {number[]} args */
    const send = args=>table.SendMessageA.handler(args);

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

    let parent = 0;
    const makeParent = async()=>{
        const name = TEXT + 64;
        memory.putString(name, 'parent');
        const CLASS = name + 64;
        [0, PARENTPROC, 0, 0, HINSTANCE, 0, 0, 0, 0, name].forEach((value, index)=>{
            memory.put32(CLASS + index * 4, value);
        });
        table.RegisterClassA.handler([CLASS]);
        parent = await table.CreateWindowExA.handler([0, name, name,
            WS_POPUP | WS_CAPTION | WS_VISIBLE, 0, 0, 300, 200, 0, 0, HINSTANCE, 0]);
        await pump();
        return parent;
    };

    /**
     * A tab control on the parent, WS_CHILD so its notifications reach it,
     * and filled with `count` tabs named "Tab 1" on, each image its index,
     * as Wine's tests fill theirs.
     *
     * @param {number} style @param {number} count
     */
    const tabs = async(style, count)=>{
        memory.putString(TEXT, TAB_CLASS);
        const hwnd = await table.CreateWindowExA.handler([0, TEXT, 0,
            WS_CHILD | WS_VISIBLE | TCS_FOCUSNEVER | style, 0, 0, 280, 160, parent, 7,
            HINSTANCE, 0]);
        for (let index = 0; index < count; index++)
        {
            insert(hwnd, index, { text: `Tab ${index + 1}`, image: index });
        }
        codes.length = 0;
        return hwnd;
    };

    /**
     * @param {number} hwnd @param {number} at
     * @param {{ text?: string, image?: number, param?: number }} fields
     */
    const insert = (hwnd, at, fields)=>{
        memory.bytes.fill(0, ITEM, ITEM + TCITEM.SIZE);
        memory.put32(ITEM + TCITEM.mask, (fields.text !== undefined ? TCIF_TEXT : 0)
            | (fields.image !== undefined ? TCIF_IMAGE : 0)
            | (fields.param !== undefined ? TCIF_PARAM : 0));
        if (fields.text !== undefined)
        {
            memory.put32(ITEM + TCITEM.pszText, memory.putString(TEXT + 0x80, fields.text));
        }
        memory.put32(ITEM + TCITEM.iImage, fields.image ?? 0);
        memory.put32(ITEM + TCITEM.lParam, fields.param ?? 0);
        return send([hwnd, TCM_INSERTITEMA, at, ITEM]) | 0;
    };

    /**
     * An item's state, read through TCM_GETITEM with the mask it names.
     *
     * @param {number} hwnd @param {number} index
     */
    const stateOf = (hwnd, index, stateMask = TCIS_BUTTONPRESSED)=>{
        memory.bytes.fill(0, OUT, OUT + TCITEM.SIZE);
        memory.put32(OUT + TCITEM.mask, TCIF_STATE);
        memory.put32(OUT + TCITEM.dwStateMask, stateMask);
        assert.equal(send([hwnd, TCM_GETITEMA, index, OUT]), 1);
        return memory.u32(OUT + TCITEM.dwState);
    };

    /** @param {number} hwnd @param {number} index */
    const itemRect = (hwnd, index)=>{
        memory.bytes.fill(0, OUT, OUT + 16);
        const found = send([hwnd, TCM_GETITEMRECT, index, OUT]);
        return { found, left: memory.i32(OUT), top: memory.i32(OUT + 4),
            right: memory.i32(OUT + 8), bottom: memory.i32(OUT + 12) };
    };

    /** The font's measure of a text in the control. @param {number} hwnd @param {string} text */
    const measure = (hwnd, text)=>{
        const hdc = gdi.windowContext(hwnd, null);
        const size = gdi.draw.measure(hdc, text);
        gdi.table.ReleaseDC.handler([hwnd, hdc]);
        return size;
    };

    /** @param {number} hwnd */
    const windowRect = hwnd=>{
        table.GetWindowRect.handler([hwnd, OUT + 0x100]);
        return { left: memory.i32(OUT + 0x100), top: memory.i32(OUT + 0x104) };
    };

    /** Hooks every WinEvent in context, as comctl32's tab test does, and forgets what came before. */
    const hookEvents = ()=>{
        table.SetWinEventHook.handler([1, 0x7fffffff, HINSTANCE, 0x401000, 0, 0, 4]);
        events.length = 0;
    };

    return { memory, desktop, fns: table, send, pump, codes, answers, makeParent, tabs, events,
        live,
        drawn,
        hookEvents,
        insert, stateOf, itemRect, measure, windowRect, gdi32, lists: imageLists.functions };
}

test('a tab control is a class a program creates by name, clipping its siblings', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(0, 0);
    assert.notEqual(hwnd, 0, 'SysTabControl32 resolves to a window');
    assert.equal(context.send([hwnd, TCM_GETITEMCOUNT, 0, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETROWCOUNT, 0, 0]), 1);
    const style = context.fns.GetWindowLongA.handler([hwnd, GWL_STYLE]) >>> 0;
    assert.notEqual(style & WS_CLIPSIBLINGS, 0);
    // A vertical row takes several lines.
    const vertical = await context.tabs(TCS_VERTICAL, 0);
    const verticalStyle = context.fns.GetWindowLongA.handler([vertical, GWL_STYLE]) >>> 0;
    assert.notEqual(verticalStyle & TCS_MULTILINE, 0);
});

test('an insert past the end goes at the end, and a control with no focus gives it to '
    + 'the tab it is handed', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 0);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1);
    assert.equal(context.insert(hwnd, 1, { text: 'TAB', image: 1 }), 0);
    assert.equal(context.send([hwnd, TCM_GETITEMCOUNT, 0, 0]), 1);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 0);
    assert.equal(context.insert(hwnd, 2, { text: 'TAB', image: 2 }), 1);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 0, 'the focus stays');
    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, -1, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1);
    assert.equal(context.insert(hwnd, 3, { text: 'TAB', image: 3 }), 2);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 2, 'the new tab takes it');
});

test('TCM_SETCURSEL answers the previous selection, moves the focus and the pressed '
    + 'state with it, and tells nobody', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
    assert.equal(context.send([hwnd, TCM_SETCURSEL, 4, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 4);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4);
    context.send([hwnd, TCM_SETCURSEL, -10, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]) | 0, -1, 'negative deselects');
    assert.equal(context.send([hwnd, TCM_SETCURSEL, 1, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TCM_SETCURSEL, 6, 0]) | 0, -1, 'past the end fails');
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 1, 'and changes nothing');
    assert.equal(context.stateOf(hwnd, 1), TCIS_BUTTONPRESSED, 'the selection is pressed');
    assert.equal(context.send([hwnd, TCM_SETCURSEL, -1, 0]), 1);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1, 'the focus goes too');
    assert.equal(context.stateOf(hwnd, 1), 0);
    assert.deepEqual(context.codes, []);
});

test('TCM_SETCURFOCUS asks the parent with TCN_SELCHANGING, then tells it TCN_SELCHANGE; '
    + 'a refusal keeps the selection, and taking the focus away is only told', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 0, 'the first tab to start');
    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, 0, 0]), 0);
    assert.deepEqual(context.codes, [], 'the focused tab again does nothing');

    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, 4, 0]), 0);
    assert.deepEqual(context.codes, [TCN_SELCHANGING, TCN_SELCHANGE]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 4);

    context.codes.length = 0;
    context.answers.selChanging = 1;
    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, 0, 0]), 0);
    assert.deepEqual(context.codes, [TCN_SELCHANGING]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 4);

    context.codes.length = 0;
    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, -1, 0]), 0);
    assert.deepEqual(context.codes, [TCN_SELCHANGE]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1);
});

test('TCM_SETCURFOCUS past the end is passed over, a negative index takes the focus and '
    + 'the selection away, and the pressed state follows', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
    context.send([hwnd, TCM_SETCURFOCUS, 4, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4);
    context.send([hwnd, TCM_SETCURFOCUS, -10, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TCM_SETCURSEL, 1, 0]) | 0, -1);
    context.send([hwnd, TCM_SETCURFOCUS, 6, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 1);

    context.send([hwnd, TCM_SETCURFOCUS, -1, 0]);
    assert.equal(context.stateOf(hwnd, 0), 0);
    context.send([hwnd, TCM_SETCURFOCUS, 0, 0]);
    assert.equal(context.stateOf(hwnd, 0), TCIS_BUTTONPRESSED);
    context.send([hwnd, TCM_SETCURFOCUS, 1, 0]);
    assert.equal(context.stateOf(hwnd, 0), 0);
    assert.equal(context.stateOf(hwnd, 1), TCIS_BUTTONPRESSED);
    context.send([hwnd, TCM_SETCURFOCUS, -1, 0]);
    assert.equal(context.stateOf(hwnd, 1), 0);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]) | 0, -1);
    context.send([hwnd, TCM_SETCURFOCUS, 0, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 0);
});

// comctl32's tab tests, their sequences' winevent_hook entries: the child is
// the item's index plus one, zero for no item.
const EVENT_OBJECT_CREATE = 0x8000;
const EVENT_OBJECT_DESTROY = 0x8001;
const EVENT_OBJECT_FOCUS = 0x8005;
const EVENT_OBJECT_SELECTION = 0x8006;
const OBJID_CLIENT = -4;

test('a tab control raises EVENT_OBJECT_SELECTION as its selection moves, by the program or '
    + 'through the focus', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
    context.hookEvents();
    context.send([hwnd, TCM_SETCURFOCUS, 4, 0]);
    context.send([hwnd, TCM_SETCURFOCUS, -10, 0]);
    context.send([hwnd, TCM_SETCURSEL, 1, 0]);
    context.send([hwnd, TCM_SETCURFOCUS, 6, 0]);
    assert.deepEqual(context.events, [[EVENT_OBJECT_SELECTION, OBJID_CLIENT, 5],
        [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 0], [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 2]],
    'getset_cur_focus_seq');

    context.events.length = 0;
    context.send([hwnd, TCM_SETCURSEL, 4, 0]);
    context.send([hwnd, TCM_SETCURSEL, -10, 0]);
    context.send([hwnd, TCM_SETCURSEL, 1, 0]);
    context.send([hwnd, TCM_SETCURSEL, 6, 0]);
    assert.deepEqual(context.events, [[EVENT_OBJECT_SELECTION, OBJID_CLIENT, 5],
        [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 0], [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 2]],
    'getset_cur_sel_seq');
});

test('a button tab control raises EVENT_OBJECT_FOCUS as its focus moves alone', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_BUTTONS, 5);
    context.hookEvents();
    context.send([hwnd, TCM_SETCURFOCUS, 4, 0]);
    context.send([hwnd, TCM_SETCURFOCUS, -10, 0]);
    context.send([hwnd, TCM_SETCURSEL, 1, 0]);
    context.send([hwnd, TCM_SETCURFOCUS, 6, 0]);
    assert.deepEqual(context.events, [[EVENT_OBJECT_FOCUS, OBJID_CLIENT, 5],
        [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 2]], 'getset_cur_focus_buttons_seq');
});

test('a tab control raises EVENT_OBJECT_CREATE and EVENT_OBJECT_DESTROY per tab, and not the '
    + 'selection an insert hands an unfocused control', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 0);
    context.hookEvents();
    context.insert(hwnd, 1, { text: 'TAB', image: 1 });
    context.insert(hwnd, 2, { text: 'TAB', image: 2 });
    context.send([hwnd, TCM_SETCURFOCUS, -1, 0]);
    assert.equal(context.insert(hwnd, 3, { text: 'TAB', image: 3 }), 2);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 2);
    assert.deepEqual(context.events, [[EVENT_OBJECT_CREATE, OBJID_CLIENT, 1],
        [EVENT_OBJECT_CREATE, OBJID_CLIENT, 2], [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 0],
        [EVENT_OBJECT_CREATE, OBJID_CLIENT, 3]], 'insert_focus_seq');

    const two = await context.tabs(TCS_FIXEDWIDTH, 2);
    context.events.length = 0;
    assert.equal(context.send([two, TCM_DELETEITEM, 1, 0]), 1);
    context.send([two, TCM_SETCURFOCUS, -1, 0]);
    assert.equal(context.send([two, TCM_DELETEITEM, 0, 0]), 1);
    assert.equal(context.send([two, TCM_DELETEITEM, 0, 0]), 0);
    assert.deepEqual(context.events, [[EVENT_OBJECT_DESTROY, OBJID_CLIENT, 2],
        [EVENT_OBJECT_SELECTION, OBJID_CLIENT, 0], [EVENT_OBJECT_DESTROY, OBJID_CLIENT, 1]],
    'delete_focus_seq; nothing to delete, nothing told');
});

test('a tab control made as an owned window tells its owner, the window it was made with',
    async()=>{
        // comctl32's tab tests make their controls without WS_CHILD, so the
        // window manager keeps parent_wnd as the owner; setfocus_parent_seq
        // still sees TCN_FOCUSCHANGE there.
        const context = setup();
        const owner = await context.makeParent();
        context.memory.putString(TEXT, TAB_CLASS);
        const hwnd = await context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_VISIBLE | TCS_FOCUSNEVER | TCS_BUTTONS, 0, 0, 280, 160, owner, 0, HINSTANCE, 0]);
        assert.equal(context.fns.GetParent.handler([hwnd]), 0, 'not a popup: no parent to answer');
        context.insert(hwnd, 0, { text: 'a' });
        context.insert(hwnd, 1, { text: 'b' });
        context.codes.length = 0;
        context.send([hwnd, TCM_SETCURFOCUS, 1, 0]);
        assert.deepEqual(context.codes, [TCN_FOCUSCHANGE]);
    });

test('an owner-drawn tab control hands each tab to its parent, the selected one last, with '
    + 'its extra bytes as the item data', async()=>{
    // comctl32's TCM_SETITEMEXTRA test: four bytes are the data itself, more
    // a pointer to them.
    const WM_DRAWITEM_ODT_TAB = 101;
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH | TCS_OWNERDRAWFIXED, 3);
    context.insert(hwnd, 0, { text: 'first', param: 0xdededede });
    context.send([hwnd, TCM_SETCURSEL, 0, 0]);
    context.drawn.length = 0;
    await context.fns.InvalidateRect.handler([hwnd, 0, 1]);
    await context.fns.UpdateWindow.handler([hwnd]);
    assert.deepEqual(context.drawn.map(item=>item.item), [1, 2, 3, 0]);
    assert.equal(context.drawn[3].data, 0xdededede);
    assert.equal(context.drawn[3].state, 1, 'ODS_SELECTED');
    assert.ok(context.drawn.every(item=>item.type === WM_DRAWITEM_ODT_TAB));
    // comctl32's test_TCS_OWNERDRAWFIXED: rcItem starts at (0,0), the DC is
    // moved to the item's corner and clipped to its size for the message, and
    // the control has its DC back as it was once the parent is done.
    for (const item of context.drawn)
    {
        assert.deepEqual([item.left, item.top], [0, 0]);
        assert.ok(item.right > 0 && item.bottom > 0);
        assert.ok(item.origin[0] > 0 && item.origin[1] > 0, 'the viewport at the item\'s corner');
        assert.ok(item.clip === null || (item.clip[2] <= item.right && item.clip[3] <= item.bottom),
            'clipped to the item');
    }
    assert.deepEqual(context.drawn[0].clip, [0, 0, context.drawn[0].right, context.drawn[0].bottom],
        'a tab wholly inside the window: its clip is the item');
    assert.notDeepEqual(context.drawn[0].origin, context.drawn[1].origin, 'each at its own tab');
    const later = context.fns.GetDC.handler([hwnd]);
    context.gdi32.GetViewportOrgEx.handler([later, PROBE]);
    assert.deepEqual([context.memory.i32(PROBE), context.memory.i32(PROBE + 4)], [0, 0]);
    context.fns.ReleaseDC.handler([hwnd, later]);

    context.memory.putString(TEXT, TAB_CLASS);
    const wide = await context.fns.CreateWindowExA.handler([0, TEXT, 0,
        WS_CHILD | WS_VISIBLE | TCS_FIXEDWIDTH | TCS_OWNERDRAWFIXED, 0, 0, 280, 160,
        context.fns.GetParent.handler([hwnd]), 8, HINSTANCE, 0]);
    assert.equal(context.send([wide, TCM_SETITEMEXTRA, 5, 0]), 1);
    context.memory.bytes.fill(0, ITEM, ITEM + TCITEM.SIZE + 8);
    context.memory.put32(ITEM + TCITEM.mask, TCIF_PARAM);
    context.memory.bytes.fill(0xde, ITEM + TCITEM.lParam, ITEM + TCITEM.lParam + 5);
    assert.equal(context.send([wide, TCM_INSERTITEMA, 0, ITEM]), 0);
    context.drawn.length = 0;
    await context.fns.UpdateWindow.handler([wide]);
    assert.equal(context.drawn.length, 1);
    assert.equal(context.memory.u32(context.drawn[0].data), 0xdededede,
        'the data points at the five bytes');
});

test('a tab control made as an owned window tells its owner nothing as the selection moves',
    async()=>{
        // getset_cur_focus_seq's parent sequence is empty on Windows, while
        // setfocus_parent_seq's TCN_FOCUSCHANGE reaches the same owner.
        const context = setup();
        const owner = await context.makeParent();
        context.memory.putString(TEXT, TAB_CLASS);
        const hwnd = await context.fns.CreateWindowExA.handler([0, TEXT, 0,
            WS_VISIBLE | TCS_FOCUSNEVER, 0, 0, 280, 160, owner, 0, HINSTANCE, 0]);
        context.insert(hwnd, 0, { text: 'a' });
        context.insert(hwnd, 1, { text: 'b' });
        context.codes.length = 0;
        context.send([hwnd, TCM_SETCURFOCUS, 1, 0]);
        context.send([hwnd, TCM_SETCURFOCUS, -1, 0]);
        assert.deepEqual(context.codes, []);
        assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]) | 0, -1, 'it moved all the same');
    });

test('buttons keep the focus apart from the selection and tell TCN_FOCUSCHANGE', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_BUTTONS, 5);
    assert.equal(context.send([hwnd, TCM_SETCURFOCUS, 4, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4);
    context.send([hwnd, TCM_SETCURFOCUS, -10, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4, 'a negative is passed over');
    assert.equal(context.send([hwnd, TCM_SETCURSEL, 1, 0]), 0, 'the selection never moved');
    context.send([hwnd, TCM_SETCURFOCUS, 6, 0]);
    assert.equal(context.send([hwnd, TCM_GETCURFOCUS, 0, 0]), 4,
        'nor does the focus follow the selection');
    assert.deepEqual(context.codes, [TCN_FOCUSCHANGE]);
});

test('TCM_GETITEM of a missing tab zeroes the numbers its mask names and leaves the text',
    async()=>{
        const context = setup();
        await context.makeParent();
        const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
        const { memory } = context;
        for (const [index, mask, field] of /** @type {const} */ ([
            [5, TCIF_PARAM, TCITEM.lParam], [5, TCIF_IMAGE, TCITEM.iImage],
            [5, TCIF_STATE, TCITEM.dwState], [-1, TCIF_PARAM, TCITEM.lParam],
            [-2, TCIF_PARAM, TCITEM.lParam]]))
        {
            memory.bytes.fill(0xcc, OUT, OUT + TCITEM.SIZE);
            memory.put32(OUT + TCITEM.mask, mask);
            memory.put32(OUT + TCITEM.dwStateMask, TCIS_BUTTONPRESSED);
            assert.equal(context.send([hwnd, TCM_GETITEMA, index, OUT]), 0);
            assert.equal(memory.u32(OUT + field), 0, `field ${field} of tab ${index}`);
        }
        memory.bytes.fill(0xcc, OUT, OUT + TCITEM.SIZE);
        memory.put32(OUT + TCITEM.mask, TCIF_TEXT);
        memory.put32(OUT + TCITEM.pszText, memory.putString(OUT + 0x40, 'a'));
        memory.put32(OUT + TCITEM.cchTextMax, 32);
        assert.equal(context.send([hwnd, TCM_GETITEMA, 5, OUT]), 0);
        assert.equal(memory.readCString(OUT + 0x40, 32), 'a');
    });

test('a tab\'s text in the upper half of the ANSI page round-trips as its bytes', async()=>{
    // TCM_SETITEMA's text is read as Windows-1252, where 0x80 is the euro
    // sign, 0x99 the trade mark and 0x97 an em dash, and TCM_GETITEMA writes
    // it back in that page.
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 1);
    const { memory } = context;
    memory.bytes.fill(0, OUT, OUT + TCITEM.SIZE);
    memory.put32(OUT + TCITEM.mask, TCIF_TEXT);
    memory.put32(OUT + TCITEM.pszText, memory.putString(OUT + 0x40, '\x80\x99\x97\xe9'));
    memory.put32(OUT + TCITEM.cchTextMax, 32);
    assert.equal(context.send([hwnd, TCM_SETITEMA, 0, OUT]), 1);
    memory.putString(OUT + 0x40, '');
    assert.equal(context.send([hwnd, TCM_GETITEMA, 0, OUT]), 1);
    assert.deepEqual([...memory.bytes.subarray(OUT + 0x40, OUT + 0x45)],
        [0x80, 0x99, 0x97, 0xe9, 0]);
});

test('a tab\'s text round-trips, and its state is read and written through the mask',
    async()=>{
        const context = setup();
        await context.makeParent();
        const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
        const { memory } = context;
        memory.bytes.fill(0, OUT, OUT + TCITEM.SIZE);
        memory.put32(OUT + TCITEM.mask, TCIF_TEXT);
        memory.put32(OUT + TCITEM.pszText, memory.putString(OUT + 0x40, 'New Label'));
        memory.put32(OUT + TCITEM.cchTextMax, 32);
        assert.equal(context.send([hwnd, TCM_SETITEMA, 0, OUT]), 1);
        memory.putString(OUT + 0x40, '');
        assert.equal(context.send([hwnd, TCM_GETITEMA, 0, OUT]), 1);
        assert.equal(memory.readCString(OUT + 0x40, 32), 'New Label');
        assert.equal(context.send([hwnd, TCM_GETITEMA, 1, OUT]), 1);
        assert.equal(memory.readCString(OUT + 0x40, 32), 'Tab 2');
        assert.equal(context.send([hwnd, TCM_SETITEMA, 5, OUT]), 0, 'no such tab');

        // The state of the first tab, the selection, is pressed already;
        // highlighting it touches only the bit the mask names.
        memory.put32(OUT + TCITEM.mask, TCIF_STATE);
        memory.put32(OUT + TCITEM.dwStateMask, TCIS_HIGHLIGHTED);
        memory.put32(OUT + TCITEM.dwState, TCIS_HIGHLIGHTED);
        assert.equal(context.send([hwnd, TCM_SETITEMA, 0, OUT]), 1);
        assert.equal(context.stateOf(hwnd, 0, TCIS_HIGHLIGHTED), TCIS_HIGHLIGHTED);
        assert.equal(context.stateOf(hwnd, 0, TCIS_BUTTONPRESSED), TCIS_BUTTONPRESSED);

        // The wide spelling reads and writes the same items.
        memory.put32(OUT + TCITEM.mask, TCIF_TEXT);
        memory.put32(OUT + TCITEM.pszText, memory.putWide(OUT + 0x80, 'Wide'));
        assert.equal(context.send([hwnd, TCM_INSERTITEMW, 5, OUT]), 5);
        memory.put32(OUT + TCITEM.pszText, OUT + 0x40);
        memory.put32(OUT + TCITEM.cchTextMax, 32);
        context.send([hwnd, TCM_GETITEMA, 5, OUT]);
        assert.equal(memory.readCString(OUT + 0x40, 32), 'Wide');
    });

test('TCM_SETITEMEXTRA sizes the tabs\' data before there are any, and exactly that many '
    + 'bytes are kept', async()=>{
    const context = setup();
    await context.makeParent();
    const { memory } = context;
    const empty = await context.tabs(TCS_FIXEDWIDTH, 0);
    assert.equal(context.send([empty, TCM_SETITEMEXTRA, 0, 0]), 1, 'zero is a size');
    assert.equal(context.send([empty, TCM_SETITEMEXTRA, -1, 0]), 0);
    assert.equal(context.send([empty, TCM_SETITEMEXTRA, 2, 0]), 1);
    const full = await context.tabs(TCS_FIXEDWIDTH, 4);
    assert.equal(context.send([full, TCM_SETITEMEXTRA, 2, 0]), 0, 'not once there are tabs');

    const three = await context.tabs(TCS_FIXEDWIDTH, 0);
    assert.equal(context.send([three, TCM_SETITEMEXTRA, 3, 0]), 1);
    assert.equal(context.insert(three, 0, { param: 0xffffffff }), 0);
    memory.bytes.fill(0, OUT, OUT + TCITEM.SIZE);
    memory.put32(OUT + TCITEM.mask, TCIF_PARAM);
    memory.put32(OUT + TCITEM.lParam, 0xaaaaaaaa);
    assert.equal(context.send([three, TCM_GETITEMA, 0, OUT]), 1);
    assert.equal(memory.u32(OUT + TCITEM.lParam), 0xaaffffff, 'the byte past them is left');
});

test('deleting the selected tab leaves none selected, and deleting shifts the focus',
    async()=>{
        const context = setup();
        await context.makeParent();
        const four = await context.tabs(TCS_FIXEDWIDTH, 4);
        assert.equal(context.send([four, TCM_SETCURSEL, 3, 0]), 0);
        assert.equal(context.send([four, TCM_DELETEITEM, 3, 0]), 1);
        assert.equal(context.send([four, TCM_GETCURSEL, 0, 0]) | 0, -1);
        assert.equal(context.send([four, TCM_DELETEITEM, 3, 0]), 0, 'no such tab');

        const two = await context.tabs(TCS_FIXEDWIDTH, 2);
        assert.equal(context.send([two, TCM_GETCURFOCUS, 0, 0]), 0);
        assert.equal(context.send([two, TCM_DELETEITEM, 1, 0]), 1);
        assert.equal(context.send([two, TCM_GETITEMCOUNT, 0, 0]), 1);
        assert.equal(context.send([two, TCM_GETCURFOCUS, 0, 0]), 0);
        context.send([two, TCM_SETCURFOCUS, -1, 0]);
        assert.equal(context.send([two, TCM_DELETEITEM, 0, 0]), 1);
        assert.equal(context.send([two, TCM_GETITEMCOUNT, 0, 0]), 0);
        assert.equal(context.send([two, TCM_GETCURFOCUS, 0, 0]) | 0, -1);
    });

test('TCM_ADJUSTRECT without a rectangle answers -1, and the pane and the window it sits '
    + 'in are each other\'s inverse', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 3);
    assert.equal(context.send([hwnd, TCM_ADJUSTRECT, 0, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TCM_ADJUSTRECT, 1, 0]) | 0, -1);
    const { memory } = context;
    const RECT = OUT + 0x180;
    [0, 0, 280, 160].forEach((value, index)=>memory.put32(RECT + index * 4, value));
    context.send([hwnd, TCM_ADJUSTRECT, 0, RECT]);
    const pane = [0, 4, 8, 12].map(offset=>memory.i32(RECT + offset));
    const row = context.itemRect(hwnd, 0);
    assert.ok(pane[1] >= row.bottom, 'the pane starts below the tabs');
    assert.ok(pane[0] > 0 && pane[2] < 280 && pane[3] < 160, 'and inside the border');
    context.send([hwnd, TCM_ADJUSTRECT, 1, RECT]);
    assert.deepEqual([0, 4, 8, 12].map(offset=>memory.i32(RECT + offset)), [0, 0, 280, 160]);
});

test('a fixed-width tab is an inch wide until TCM_SETITEMSIZE sets it, which answers the '
    + 'size before', async()=>{
    const context = setup();
    await context.makeParent();
    const fixed = await context.tabs(TCS_FIXEDWIDTH, 3);
    const first = context.itemRect(fixed, 0);
    assert.equal(first.found, 1);
    assert.equal(first.right - first.left, 96);
    const before = context.send([fixed, TCM_SETITEMSIZE, 0, 20 << 16 | 50]) >>> 0;
    assert.equal(before & 0xffff, 96);
    let rect = context.itemRect(fixed, 0);
    assert.deepEqual([rect.right - rect.left, rect.bottom - rect.top], [50, 20]);
    const answer = context.send([fixed, TCM_SETITEMSIZE, 0, 1 << 16 | 0]) >>> 0;
    assert.deepEqual([answer & 0xffff, answer >>> 16], [50, 20]);
    rect = context.itemRect(fixed, 0);
    assert.deepEqual([rect.right - rect.left, rect.bottom - rect.top], [0, 1]);
    assert.equal(context.itemRect(fixed, 3).found, 0, 'no such tab');
});

test('a tab that is not fixed is its label and padding wide, at least six average '
    + 'characters, and TCM_SETITEMSIZE sets only its height', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(0, 0);
    context.insert(hwnd, 0, { text: 'A rather long label' });
    context.insert(hwnd, 1, { text: 'x' });
    const label = context.measure(hwnd, 'A rather long label');
    const least = context.measure(hwnd, 'x').average * 6 + 12;
    const wide = context.itemRect(hwnd, 0);
    assert.equal(wide.right - wide.left, Math.max(least, label.width + 12));
    assert.equal(wide.bottom - wide.top, context.measure(hwnd, 'M').height + 5);
    const narrow = context.itemRect(hwnd, 1);
    assert.equal(narrow.right - narrow.left, least);
    assert.equal(narrow.left, wide.right, 'the tabs sit side by side');
    context.send([hwnd, TCM_SETMINTABWIDTH, 0, 94]);
    const set = context.itemRect(hwnd, 1);
    assert.equal(set.right - set.left, 94);
    context.send([hwnd, TCM_SETITEMSIZE, 0, 20 << 16 | 50]);
    const sized = context.itemRect(hwnd, 1);
    assert.deepEqual([sized.right - sized.left, sized.bottom - sized.top], [94, 20]);
});

test('extended style and unicode format answer what they replace', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 5);
    const initial = context.send([hwnd, TCM_GETEXTENDEDSTYLE, 0, 0]);
    assert.equal(context.send([hwnd, TCM_SETEXTENDEDSTYLE, 0, TCS_EX_FLATSEPARATORS]),
        initial);
    assert.equal(context.send([hwnd, TCM_GETEXTENDEDSTYLE, 0, 0]), TCS_EX_FLATSEPARATORS);
    assert.equal(context.send([hwnd, TCM_SETEXTENDEDSTYLE, 0, TCS_EX_REGISTERDROP]),
        TCS_EX_FLATSEPARATORS);
    assert.equal(context.send([hwnd, TCM_GETEXTENDEDSTYLE, 0, 0]), TCS_EX_REGISTERDROP);

    assert.equal(context.send([hwnd, TCM_SETUNICODEFORMAT, 1, 0]), 0);
    assert.equal(context.send([hwnd, TCM_GETUNICODEFORMAT, 0, 0]), 1);
    assert.equal(context.send([hwnd, TCM_SETUNICODEFORMAT, 0, 0]), 1);
    assert.equal(context.send([hwnd, TCM_GETUNICODEFORMAT, 0, 0]), 0);
});

test('removing an image takes the tabs that showed it to none and moves the later ones '
    + 'down', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(TCS_FIXEDWIDTH, 3);
    const images = ()=>[0, 1, 2].map(index=>{
        context.memory.put32(OUT + TCITEM.mask, TCIF_IMAGE);
        context.send([hwnd, TCM_GETITEMA, index, OUT]);
        return context.memory.i32(OUT + TCITEM.iImage);
    });
    // The image goes out of the tab's list too (Wine's tab test_removeimage).
    const list = context.lists.ImageList_Create.handler([16, 16, 0x20, 3, 0]);
    context.lists.ImageList_SetImageCount.handler([list, 3]);
    context.send([hwnd, TCM_SETIMAGELIST, 0, list]);
    assert.deepEqual(images(), [0, 1, 2]);
    context.send([hwnd, TCM_REMOVEIMAGE, 1, 0]);
    assert.deepEqual(images(), [0, -1, 1]);
    assert.equal(context.lists.ImageList_GetImageCount.handler([list]), 2);
    context.send([hwnd, TCM_REMOVEIMAGE, 0, 0]);
    assert.deepEqual(images(), [-1, -1, 0]);
    assert.equal(context.lists.ImageList_GetImageCount.handler([list]), 1);
});

test('a hit test names the tab under a point, and a click chooses it through the parent',
    async()=>{
        const context = setup();
        await context.makeParent();
        const hwnd = await context.tabs(0, 3);
        const second = context.itemRect(hwnd, 1);
        const x = (second.left + second.right) >> 1;
        const y = (second.top + second.bottom) >> 1;
        const { memory } = context;
        memory.put32(OUT + TCHITTESTINFO.pt, x);
        memory.put32(OUT + TCHITTESTINFO.pt + 4, y);
        assert.equal(context.send([hwnd, TCM_HITTEST, 0, OUT]), 1);
        assert.equal(memory.u32(OUT + TCHITTESTINFO.flags), TCHT_ONITEM);
        memory.put32(OUT + TCHITTESTINFO.pt + 4, 150);
        assert.equal(context.send([hwnd, TCM_HITTEST, 0, OUT]) | 0, -1);
        assert.equal(memory.u32(OUT + TCHITTESTINFO.flags), TCHT_NOWHERE);

        await context.send([hwnd, WM_LBUTTONDOWN, 1, (y << 16 | x) >>> 0]);
        await context.send([hwnd, WM_LBUTTONUP, 0, (y << 16 | x) >>> 0]);
        assert.deepEqual(context.codes, [TCN_SELCHANGING, TCN_SELCHANGE, NM_CLICK]);
        assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 1);

        context.codes.length = 0;
        await context.send([hwnd, WM_KEYDOWN, VK_RIGHT, 0]);
        assert.deepEqual(context.codes, [TCN_SELCHANGING, TCN_SELCHANGE]);
        assert.equal(context.send([hwnd, TCM_GETCURSEL, 0, 0]), 2, 'the arrow moves it on');
    });

test('the row and the pane are drawn in the 3D face, the label over it', async()=>{
    const context = setup();
    await context.makeParent();
    const hwnd = await context.tabs(0, 2);
    await context.pump();
    const origin = context.windowRect(hwnd);
    const tab = context.itemRect(hwnd, 1);
    // Inside the pane, clear of its edge.
    assert.equal(context.desktop.read(origin.left + 140, origin.top + 120), FACE);
    // Somewhere across the unselected tab's label, the ink is not the face.
    const row = [];
    const y = origin.top + ((tab.top + tab.bottom) >> 1);
    for (let x = origin.left + tab.left + 3; x < origin.left + tab.right - 3; x++)
    {
        row.push(context.desktop.read(x, y));
    }
    assert.ok(row.some(pixel=>pixel !== FACE), 'the label is drawn');
});

test('in the button form the tabs are buttons, the chosen one pressed in, and the pane has '
    + 'no border', async()=>{
    // The tab control styles: with TCS_BUTTONS "tabs appear as buttons, and
    // no border is drawn around the display area"; TCIS_BUTTONPRESSED is the
    // chosen button's state. The tab form draws the pane's raised border.
    const HILIGHT = 0x00ffffff;
    const SHADOW = 0x00808080;
    const context = setup();
    await context.makeParent();
    /** @param {number} style */
    const drawn = async style=>{
        const hwnd = await context.tabs(style, 2);
        await context.pump();
        const origin = context.windowRect(hwnd);
        /** @param {number} x @param {number} y */
        const at = (x, y)=>context.desktop.read(origin.left + x, origin.top + y);
        const first = context.itemRect(hwnd, 0);
        const second = context.itemRect(hwnd, 1);
        const seen = { chosen: at(first.left, first.top), other: at(second.left, second.top),
            pane: at(0, 120) };
        context.fns.DestroyWindow.handler([hwnd]);
        await context.pump();
        return seen;
    };
    assert.equal((await drawn(0)).pane, HILIGHT, 'the tab form borders the pane');
    const buttons = await drawn(TCS_BUTTONS);
    assert.equal(buttons.pane, FACE, 'the button form does not');
    assert.equal(buttons.chosen, SHADOW, 'the chosen button is pressed in');
    assert.equal(buttons.other, HILIGHT, 'and the other stands out');
});

const ILC_COLOR = 0x0000;
const ILC_COLOR32 = 0x0020;

test('with an image list a fixed-width tab is at least its image and four wide', async()=>{
    // Wine's test_tab, TCS_FIXEDWIDTH with a 21-pixel image list, as tabs
    // and as buttons: a size under that is widened to 25 whatever the
    // padding, and the height is as set.
    const context = setup();
    await context.makeParent();
    const list = context.lists.ImageList_Create.handler([21, 21, ILC_COLOR, 3, 4]);
    for (const style of [TCS_FIXEDWIDTH, TCS_FIXEDWIDTH | TCS_BUTTONS])
    {
        const hwnd = await context.tabs(style, 3);
        context.send([hwnd, TCM_SETIMAGELIST, 0, list]);
        /** @param {number} width @param {number} height */
        const sized = (width, height)=>{
            context.send([hwnd, TCM_SETITEMSIZE, 0, height << 16 | width]);
            const rect = context.itemRect(hwnd, 0);
            return [rect.right - rect.left, rect.bottom - rect.top];
        };
        assert.deepEqual(sized(50, 30), [50, 30]);
        assert.deepEqual(sized(20, 20), [25, 20], 'under the image');
        assert.deepEqual(sized(0, 1), [25, 1]);
        context.send([hwnd, TCM_SETPADDING, 0, 4 << 16 | 4]);
        assert.deepEqual(sized(0, 1), [25, 1], 'whatever the padding');
        context.fns.DestroyWindow.handler([hwnd]);
    }
});

test('with an image list a tab is its label, its image and three paddings wide, and a '
    + 'padding alone moves nothing', async()=>{
    // Wine's test_tab without TCS_FIXEDWIDTH, for the default minimum and
    // two set ones: without the list a tab is its label and two paddings
    // wide, with it the image and a third padding more, and no narrower than
    // the minimum; a tab of no text is the image and three paddings. A new
    // padding shows once the list or a different size is set, not before.
    const context = setup();
    await context.makeParent();
    const list = context.lists.ImageList_Create.handler([21, 21, ILC_COLOR, 3, 4]);
    for (const minimum of [-1, 24, 94])
    {
        for (const text of [true, false])
        {
            const hwnd = await context.tabs(0, 0);
            ['Tab 1', 'Wide Tab 2', 'T 3'].forEach((label, index)=>context.insert(hwnd, index,
                text ? { text: label, image: index } : { image: index }));
            context.send([hwnd, TCM_SETMINTABWIDTH, 0, minimum]);
            const label = text ? context.measure(hwnd, 'Tab 1').width : 0;
            const least = context.measure(hwnd, 'x').average * 6 + 12;
            /** @param {number} width @param {number} height */
            const sized = (width, height)=>{
                context.send([hwnd, TCM_SETITEMSIZE, 0, height << 16 | width]);
                return context.itemRect(hwnd, 0);
            };
            /** @param {{ left: number, right: number }} rect */
            const across = rect=>rect.right - rect.left;
            for (let padding = 0; padding < 8; padding++)
            {
                const name = `minimum ${minimum}, ${text ? 'text' : 'no text'}, padding ${padding}`;
                context.send([hwnd, TCM_SETIMAGELIST, 0, 0]);
                context.send([hwnd, TCM_SETPADDING, 0, padding << 16 | padding]);
                const bare = Math.max(label + padding * 2,
                    minimum < 0 ? least - (6 - padding) * 2 : minimum);
                assert.equal(across(sized(50, 20)), bare, `${name}, no image`);
                assert.equal(across(sized(0, 1)), bare, `${name}, no image, least`);
                context.send([hwnd, TCM_SETIMAGELIST, 0, list]);
                let expected = text
                    ? Math.max(label + 21 + padding * 3,
                        minimum < 0 ? least - (6 - padding) * 3 : minimum)
                    : Math.max(21 + padding * 3, minimum < 0 ? least - (6 - padding) * 2
                        : minimum);
                if (!text && padding > 1 && minimum > 0 && minimum < least)
                {
                    expected = minimum + 3 * (padding - 1);
                }
                const rect = sized(50, 30);
                assert.deepEqual([across(rect), rect.bottom - rect.top], [expected, 30], name);
                assert.equal(across(sized(20, 20)), expected, `${name}, under the image`);
                assert.equal(across(sized(0, 1)), expected, `${name}, least`);
                context.send([hwnd, TCM_SETPADDING, 0, (padding + 1) << 16 | padding + 1]);
                assert.equal(across(context.itemRect(hwnd, 0)), expected,
                    `${name}, the padding alone`);
                assert.equal(across(sized(0, 1)), expected, `${name}, the same size again`);
            }
            context.fns.DestroyWindow.handler([hwnd]);
        }
    }
});

test('a tab draws its image at its left, and its label beside it', async()=>{
    const GREEN = 0x0000ff00;
    const context = setup();
    await context.makeParent();
    const PIXELS = 0x13600;
    for (let index = 0; index < 64; index++)
    {
        context.memory.put32(PIXELS + index * 4, GREEN);
    }
    const list = context.lists.ImageList_Create.handler([8, 8, ILC_COLOR32, 1, 1]);
    const bitmap = context.gdi32.CreateBitmap.handler([8, 8, 1, 32, PIXELS]);
    assert.equal(context.lists.ImageList_Add.handler([list, bitmap, 0]), 0);
    context.gdi32.DeleteObject.handler([bitmap]);
    const hwnd = await context.tabs(0, 2);
    context.send([hwnd, TCM_SETIMAGELIST, 0, list]);
    context.send([hwnd, TCM_SETITEMSIZE, 0, 20 << 16 | 0]);
    await context.pump();
    const origin = context.windowRect(hwnd);
    const tab = context.itemRect(hwnd, 1);
    const y = origin.top + ((tab.top + tab.bottom) >> 1);
    assert.notEqual(context.desktop.read(origin.left + tab.left + 6 + 4, y), GREEN,
        'the second tab names image 1, which the list does not have');
    const first = context.itemRect(hwnd, 0);
    const middle = origin.top + ((first.top + first.bottom) >> 1);
    assert.equal(context.desktop.read(origin.left + first.left + 6 + 4, middle), GREEN,
        'the first tab\'s image, a padding in');
});

test('more extra bytes than a pointer are kept in a block of the heap, given back with '
    + 'their tab', async()=>{
    // comctl32 keeps a tab's data in its own heap; a host buffer would hold the
    // program's bytes a second time.
    const context = setup();
    await context.makeParent();
    const { memory, live } = context;
    const tabs = await context.tabs(TCS_FIXEDWIDTH, 0);
    assert.equal(context.send([tabs, TCM_SETITEMEXTRA, 8, 0]), 1);
    memory.bytes.fill(0, OUT, OUT + TCITEM.SIZE + 8);
    memory.put32(OUT + TCITEM.mask, TCIF_PARAM);
    memory.put32(OUT + TCITEM.lParam, 0x11223344);
    memory.put32(OUT + TCITEM.lParam + 4, 0x55667788);
    const before = new Set(live.keys());
    assert.equal(context.send([tabs, TCM_INSERTITEMA, 0, OUT]) | 0, 0);
    const blocks = [...live].filter(([at, size])=>!before.has(at) && size === 8);
    assert.equal(blocks.length, 1, 'the eight bytes in a block of their own');
    assert.equal(memory.u32(blocks[0][0]), 0x11223344);
    assert.equal(memory.u32(blocks[0][0] + 4), 0x55667788);
    memory.bytes.fill(0, OUT + TCITEM.lParam, OUT + TCITEM.lParam + 8);
    memory.put32(OUT + TCITEM.mask, TCIF_PARAM);
    assert.equal(context.send([tabs, TCM_GETITEMA, 0, OUT]), 1);
    assert.equal(memory.u32(OUT + TCITEM.lParam + 4), 0x55667788, 'read back from there');
    assert.equal(context.send([tabs, TCM_DELETEITEM, 0, 0]), 1);
    assert.equal(live.has(blocks[0][0]), false, 'given back with the tab');
});

test('a 64-bit tab reads its text and lParam where the program put them, and tells its parent',
    async()=>{
        // commctrl.h under _WIN64: TCITEM's pszText at 16, lParam at 32, 40 bytes; NMHDR's code
        // at 16.
        const ITEM64 = HIGH + 0x1000;
        const PARAM = 0x1_4000_0010;
        /** @type {[number, number, number][]} */
        const told = [];
        /** @type {ReturnType<typeof wideControl>} */
        const wide = wideControl(createTabProcedure, (hwnd, message, id, at)=>{
            told.push([message, wide.guest.u32(at), wide.guest.i32(at + 16)]);
            return 0;
        });
        for (const [index, text] of ['new 1', 'a.c'].entries())
        {
            wide.guest.set32(ITEM64, TCIF_TEXT | TCIF_PARAM);
            wide.guest.setPtr(ITEM64 + 16, ITEM64 + 0x100);
            wide.guest.setPtr(ITEM64 + 32, PARAM + index);
            wide.putWide(ITEM64 + 0x100, text);
            assert.equal(await wide.send(TCM_INSERTITEMW, index, ITEM64), index);
        }
        wide.guest.set32(ITEM64, TCIF_TEXT | TCIF_PARAM);
        wide.guest.setPtr(ITEM64 + 16, ITEM64 + 0x200);
        wide.guest.set32(ITEM64 + 24, 20);
        wide.guest.setPtr(ITEM64 + 32, 0);
        assert.equal(await wide.send(0x133c, 1, ITEM64), 1, 'TCM_GETITEMW');
        assert.deepEqual([wide.guest.wstr(ITEM64 + 0x200, 40), wide.guest.ptr(ITEM64 + 32)],
            ['a.c', PARAM + 1]);
        await wide.send(TCM_SETCURFOCUS, 1, 0);
        assert.deepEqual(told.filter(([message])=>message === 0x4e), [[0x4e, 0x10010, -552],
            [0x4e, 0x10010, -551]], 'TCN_SELCHANGING and TCN_SELCHANGE');
    });
