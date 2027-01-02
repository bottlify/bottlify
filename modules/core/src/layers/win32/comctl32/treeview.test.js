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
import { decodeAnsi } from '../kernel32/locale.js';
import {
    TREEVIEW_CLASS, TVS_HASBUTTONS, TVS_HASLINES, TVS_LINESATROOT, TVS_CHECKBOXES,
    TVS_SHOWSELALWAYS, TVM_INSERTITEMA, TVM_DELETEITEM, TVM_EXPAND, TVM_GETCOUNT,
    TVM_GETNEXTITEM, TVM_SELECTITEM, TVM_GETITEMA, TVM_SETITEMA, TVM_GETVISIBLECOUNT,
    TVM_HITTEST, TVM_ENSUREVISIBLE, TVM_SETIMAGELIST, TVM_GETIMAGELIST,
    TVIF_TEXT, TVIF_PARAM, TVIF_STATE, TVIF_CHILDREN, TVIS_SELECTED, TVIS_EXPANDED,
    TVIS_STATEIMAGEMASK,
    WM_NOTIFY, NM_CLICK, NM_DBLCLK, TVN_SELCHANGINGA, TVN_SELCHANGEDA, TVN_DELETEITEMA,
    TVN_GETDISPINFOA, TVN_ITEMEXPANDINGA, TVN_ITEMEXPANDEDA,
    TVM_SETTEXTCOLOR, TVM_GETTEXTCOLOR, TVM_SETBKCOLOR, TVM_GETBKCOLOR, TVM_GETLINECOLOR,
    TVM_SETSCROLLTIME, TVM_GETSCROLLTIME, TVM_GETITEMSTATE, TVN_ITEMCHANGINGW, TVN_ITEMCHANGEDW,
    TVM_SORTCHILDREN, TVM_INSERTITEMW, TVM_GETITEMW, createTreeViewProcedure,
    TVM_EDITLABELA, TVM_EDITLABELW, TVM_GETEDITCONTROL, TVM_ENDEDITLABELNOW, TVN_BEGINLABELEDITA,
    TVN_ENDLABELEDITA,
} from './treeview.js';
import * as structs from './structs.js';
import { LPSTR_TEXTCALLBACK } from './strings.js';
import { HIGH, wideControl } from './wide.fixture.js';
import { guestOver } from '../common/guest.fixture.js';
import { testHold } from '../../cache/testing.fixture.js';
import { testDirectory } from '../user32/directory.fixture.js';

const TVITEM = structs.TVITEM.at(4);
const TVINSERTSTRUCT = structs.TVINSERTSTRUCT.at(4);

/**
 * The window manager over the real drawing engine, with the common controls
 * registered and a parent window that watches WM_NOTIFY: it records every
 * notification and answers TVN_GETDISPINFO the way a parent that knows its
 * items' text would, by writing into the buffer the control handed it.
 */

const MSG_BUFFER = 0x13000;
const TEXT = 0x13100;
const OUT = 0x13200;
const INS = 0x14000;
const HEAP = 0x18000;
const HINSTANCE = 0x400000;
const DIALOGPROC = 0x401000;
const THREAD = { name: 'main' };

const SCREEN = { width: 240, height: 320, bitsPerPixel: 32 };

const WM_KEYDOWN = 0x0100;
const WM_CHAR = 0x0102;
const WM_VSCROLL = 0x0115;
const WM_LBUTTONDOWN = 0x0201;
const WS_POPUP = 0x80000000;
const WS_CHILD = 0x40000000;
const WS_VISIBLE = 0x10000000;
const WS_CAPTION = 0x00c00000;
const PM_REMOVE = 1;

const TVI_ROOT = 0xffff0000;
const TVI_LAST = 0xffff0002;
const TVE_EXPAND = 2;
const TVE_COLLAPSE = 1;
const TVGN_ROOT = 0;
const TVGN_NEXT = 1;
const TVGN_PARENT = 3;
const TVGN_CHILD = 4;
const TVGN_FIRSTVISIBLE = 5;
const TVGN_NEXTVISIBLE = 6;
const TVGN_CARET = 9;
const VK_SPACE = 0x20;
const VK_DOWN = 0x28;
const SB_LINEDOWN = 1;

const COLOR_HIGHLIGHT = 0x00000080;
const COLOR_WINDOW = 0x00ffffff;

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
    /** @type {{ hwnd: number, message: number, wParam: number, lParam: number }[]} */
    const dispatched = [];
    /**
     * The notification codes, read as each WM_NOTIFY arrives: the control
     * reuses one structure for every notification, so a code is only true
     * while its notification is being delivered.
     *
     * @type {number[]}
     */
    const notifyCodes = [];
    /**
     * Each TVN_DELETEITEM's old item, as the parent reads it.
     *
     * @type {{ mask: number, hItem: number, lParam: number }[]}
     */
    const deleted = [];
    /** What the parent does with a label edit's notifications, and the text each carried. */
    const labels = { refuse: false, keep: true, replace: '',
        texts: /** @type {(string | null)[]} */ ([]) };
    /** The items whose TVN_ITEMCHANGINGW the parent answers TRUE to. @type {Set<number>} */
    const blocked = new Set();
    /** @type {Map<number, any>} */
    const records = new Map();
    /**
     * Each expand notification's new item (NMTREEVIEW.itemNew, at 56), as
     * the parent reads it.
     *
     * @type {{ code: number, mask: number, state: number }[]}
     */
    const expanding = [];
    /** What a TVN_GETDISPINFO answers for each item handle. @type {Map<number,string>} */
    const callbackText = new Map();
    let heapNext = HEAP;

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

    /** The subclass comctl32 hangs on a label's edit, which a test hands its keys. */
    const subclass = { handler: /** @type {(args: number[]) => any} */ (()=>0), calls:
    /** @type {[string, number[]][]} */ ([]) };
    const subclassing = {
        procedure: (/** @type {string} */ _, /** @type {(args: number[]) => any} */ handler)=>{
            subclass.handler = handler;
            return 0x5000;
        },
        call: (/** @type {string} */ name, /** @type {number[]} */ args)=>{
            subclass.calls.push([name, args]);
            return 1;
        },
    };

    const fns = createWindowFunctions({ directory: testDirectory(),
        guest: memory.guest,
        handles,
        queue,
        screen: SCREEN,
        dispatch: (wndProc, message)=>{
            dispatched.push({ ...message });
            if (message.message === WM_NOTIFY)
            {
                const code = memory.i32(message.lParam + 8);
                notifyCodes.push(code);
                if (code === TVN_ITEMEXPANDINGA || code === TVN_ITEMEXPANDEDA)
                {
                    const item = message.lParam + 56;
                    expanding.push({ code, mask: memory.u32(item + TVITEM.mask),
                        state: memory.u32(item + TVITEM.state) });
                }
                if (code === TVN_DELETEITEMA)
                {
                    const old = message.lParam + 16;
                    deleted.push({ mask: memory.u32(old + TVITEM.mask),
                        hItem: memory.u32(old + TVITEM.hItem),
                        lParam: memory.u32(old + TVITEM.lParam) });
                }
                if (code === TVN_GETDISPINFOA)
                {
                    const handle = memory.u32(message.lParam + 12 + TVITEM.hItem);
                    const buffer = memory.i32(message.lParam + 12 + TVITEM.pszText) >>> 0;
                    const text = callbackText.get(handle) ?? '';
                    if (buffer !== 0)
                    {
                        memory.putString(buffer, text);
                    }
                }
                if (code === TVN_BEGINLABELEDITA || code === TVN_ENDLABELEDITA)
                {
                    const text = message.lParam + 12 + TVITEM.pszText;
                    labels.texts.push(memory.u32(text) === 0 ? null
                        : memory.readCString(memory.u32(text), 300));
                    if (code === TVN_BEGINLABELEDITA)
                    {
                        return labels.refuse ? 1 : 0;
                    }
                    if (labels.replace !== '')
                    {
                        memory.put32(text, memory.putString(TEXT + 0x80, labels.replace));
                    }
                    return labels.keep ? 1 : 0;
                }
                if (code === TVN_ITEMCHANGINGW)
                {
                    return blocked.has(memory.u32(message.lParam + 16)) ? 1 : 0;
                }
                return 0;
            }
            return table.DefWindowProcA.handler(
                [message.hwnd, message.message, message.wParam, message.lParam]);
        },
        callerThread: ()=>THREAD,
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
        allocate: bytes=>{
            const at = heapNext;
            heapNext += (bytes + 15) & ~15;
            return at;
        },
        release: ()=>{},
        registerControls: (controlHost, toolkit, register)=>{
            for (const definition of createCommonControls(controlHost, toolkit, undefined,
                { subclassing }))
            {
                // Each window's record as its procedure is handed it.
                /** @param {any} record @param {any} message @param {unknown} thread */
                const procedure = (record, message, thread)=>{
                    records.set(record.hwnd, record);
                    return definition.procedure(record, message, thread);
                };
                register({ ...definition, procedure });
            }
        },
    });
    const table = /** @type {Record<string, { argBytes?: number, sig?: string,
        handler: (args: number[]) => any }>} */ (/** @type {unknown} */ (fns));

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

    const host_window = { hwnd: 0 };
    /** @param {number} style */
    const tree = async(style, x = 8, y = 8, width = 200, height = 120)=>{
        memory.putString(TEXT, TREEVIEW_CLASS);
        return table.CreateWindowExA.handler([0, TEXT, 0, WS_CHILD | WS_VISIBLE | style,
            x, y, width, height, host_window.hwnd, 800, HINSTANCE, 0]);
    };

    /**
     * Inserts an item. `options.text` is a real string, `options.callback`
     * makes the text a LPSTR_TEXTCALLBACK answered by `callbackText`.
     *
     * @param {number} hwnd @param {number} parent
     * @param {{ text?: string, callback?: boolean, param?: number, state?: number,
     *     stateMask?: number, children?: number }} options
     */
    const insert = (hwnd, parent, options)=>{
        memory.put32(INS + TVINSERTSTRUCT.hParent, parent);
        memory.put32(INS + TVINSERTSTRUCT.hInsertAfter, TVI_LAST);
        const item = INS + TVINSERTSTRUCT.item;
        memory.put32(item + TVITEM.mask,
            (options.text !== undefined || options.callback ? TVIF_TEXT : 0)
            | (options.param !== undefined ? TVIF_PARAM : 0)
            | (options.state !== undefined ? TVIF_STATE : 0)
            | (options.children !== undefined ? TVIF_CHILDREN : 0));
        if (options.callback)
        {
            memory.put32(item + TVITEM.pszText, LPSTR_TEXTCALLBACK);
        }
        else if (options.text !== undefined)
        {
            memory.putString(TEXT + 0x100, options.text);
            memory.put32(item + TVITEM.pszText, TEXT + 0x100);
        }
        if (options.param !== undefined)
        {
            memory.put32(item + TVITEM.lParam, options.param);
        }
        if (options.state !== undefined)
        {
            memory.put32(item + TVITEM.state, options.state);
            memory.put32(item + TVITEM.stateMask, options.stateMask ?? options.state);
        }
        if (options.children !== undefined)
        {
            memory.put32(item + TVITEM.cChildren, options.children);
        }
        return table.SendMessageA.handler([hwnd, TVM_INSERTITEMA, 0, INS]);
    };

    /** The notification codes the parent was handed, in order. */
    const notifications = ()=>[...notifyCodes];
    /** The expand notifications' new items, in order. */
    const expansions = ()=>[...expanding];

    /** The client area of the tree on the screen (a borderless child: itself).
     * @param {number} hwnd */
    const treeRect = hwnd=>{
        table.GetWindowRect.handler([hwnd, OUT + 0x200]);
        return { left: memory.u32(OUT + 0x200), top: memory.u32(OUT + 0x204),
            right: memory.u32(OUT + 0x208), bottom: memory.u32(OUT + 0x20c) };
    };
    /**
     * A depth-0 row at a visible index, in client coordinates (cx, cy: what a
     * click or a hit test names) and in screen coordinates (sx, sy: what the
     * desktop shows it at).
     *
     * @param {number} hwnd @param {number} index
     */
    const treeRow = (hwnd, index)=>{
        const rect = treeRect(hwnd);
        const hdc = gdi.windowContext(hwnd, null);
        const height = hdc !== 0 ? gdi.draw.measure(hdc, 'M').height : 18;
        gdi.table.ReleaseDC.handler([hwnd, hdc]);
        return { cx: 1, cy: index * height, sx: rect.left + 1,
            sy: rect.top + index * height, rect };
    };

    return {
        labels, subclass, memory, desktop, gdi, fns: table, pump, tree,
        insert, notifications, expansions, blocked,
        recordOf: (/** @type {number} */ hwnd)=>records.get(hwnd),
        dispatched, callbackText, host_window, treeRect, treeRow, deleted,
        makeHost: async()=>{
            const name = TEXT + 64;
            memory.putString(name, 'host');
            const CLASS = name + 64;
            [0, DIALOGPROC, 0, 0, HINSTANCE, 0, 0, 0, 0, name].forEach((value, index)=>{
                memory.put32(CLASS + index * 4, value);
            });
            table.RegisterClassA.handler([CLASS]);
            host_window.hwnd = await table.CreateWindowExA.handler([0, name, name,
                WS_POPUP | WS_CAPTION | WS_VISIBLE, 0, 0, 230, 300, 0, 0, HINSTANCE, 0]);
            await pump();
            return host_window.hwnd;
        },
    };
}

test('items insert into a hierarchy the relations walk', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_HASBUTTONS | TVS_HASLINES);
    const root = context.insert(tree, TVI_ROOT, { text: 'Components' });
    const child = context.insert(tree, root, { text: 'Game.dll' });
    const other = context.insert(tree, TVI_ROOT, { text: 'Shortcuts' });
    assert.notEqual(root, 0);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETCOUNT, 0, 0]), 3);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_ROOT, 0]), root);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_NEXT, root]),
        other, 'roots are siblings in insertion order');
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_CHILD, root]),
        child);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_PARENT, child]),
        root);
});

test('an item\'s text and param round-trip through GETITEM and SETITEM', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const item = context.insert(tree, TVI_ROOT, { text: 'War3.mpq', param: 0x1234 });
    context.memory.put32(OUT + TVITEM.hItem, item);
    context.memory.put32(OUT + TVITEM.mask, TVIF_TEXT | TVIF_PARAM);
    context.memory.put32(OUT + TVITEM.pszText, OUT + 64);
    context.memory.put32(OUT + TVITEM.cchTextMax, 32);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]), 1);
    assert.equal(context.memory.readCString(OUT + 64, 32), 'War3.mpq');
    assert.equal(context.memory.u32(OUT + TVITEM.lParam), 0x1234);

    context.memory.putString(OUT + 64, 'renamed');
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_SETITEMA, 0, OUT]), 1);
    context.memory.put32(OUT + TVITEM.pszText, OUT + 96);
    context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
    assert.equal(context.memory.readCString(OUT + 96, 32), 'renamed');
});

test('an item\'s text in the upper half of the ANSI page reads back as its bytes', async()=>{
    // TVM_INSERTITEMA's text is read as Windows-1252, where 0x80 is the euro
    // sign, 0x99 the trade mark and 0x97 an em dash, and TVM_GETITEMA writes
    // it back in that page.
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const item = context.insert(tree, TVI_ROOT, { text: '\x80\x99\x97\xe9' });
    context.memory.put32(OUT + TVITEM.hItem, item);
    context.memory.put32(OUT + TVITEM.mask, TVIF_TEXT);
    context.memory.put32(OUT + TVITEM.pszText, OUT + 64);
    context.memory.put32(OUT + TVITEM.cchTextMax, 32);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]), 1);
    assert.deepEqual([...context.memory.bytes.subarray(OUT + 64, OUT + 69)],
        [0x80, 0x99, 0x97, 0xe9, 0]);
});

test('a callback text is asked of the parent with TVN_GETDISPINFO', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const item = context.insert(tree, TVI_ROOT, { callback: true });
    context.callbackText.set(item, 'Answered by the parent');
    context.memory.put32(OUT + TVITEM.hItem, item);
    context.memory.put32(OUT + TVITEM.mask, TVIF_TEXT);
    context.memory.put32(OUT + TVITEM.pszText, OUT + 64);
    context.memory.put32(OUT + TVITEM.cchTextMax, 48);
    await context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
    assert.equal(context.memory.readCString(OUT + 64, 48), 'Answered by the parent');
    assert.ok(context.notifications().includes(TVN_GETDISPINFOA),
        'the parent was asked, not guessed at');
});

test('expanding tells the parent before and after, and shows the children', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_HASBUTTONS);
    const root = context.insert(tree, TVI_ROOT, { text: 'Root', children: 1 });
    const child = context.insert(tree, root, { text: 'Child' });
    // Collapsed: the child is not a visible row.
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM,
        TVGN_FIRSTVISIBLE, 0]), root);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_EXPAND, TVE_EXPAND, root]), 1);
    assert.deepEqual(context.notifications(), [TVN_ITEMEXPANDINGA, TVN_ITEMEXPANDEDA]);
    // The item names its handle among what is valid, and after the change
    // it is expanded and expanded once (Wine's treeview test_expandnotify).
    const [before, after] = context.expansions();
    assert.equal(before.mask & ~0x0040, 0x0010 | 0x0020 | 0x0002 | 0x0004 | 0x0008,
        'TVIF_HANDLE | SELECTEDIMAGE | IMAGE | PARAM | STATE, children aside');
    assert.equal(before.state & TVIS_EXPANDED, 0, 'not expanded yet');
    assert.equal(after.state & (TVIS_EXPANDED | 0x0040), TVIS_EXPANDED | 0x0040,
        'TVIS_EXPANDED | TVIS_EXPANDEDONCE');
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM,
        TVGN_NEXTVISIBLE, root]), child, 'the child is on show once expanded');
    context.fns.SendMessageA.handler([tree, TVM_EXPAND, TVE_COLLAPSE, root]);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM,
        TVGN_NEXTVISIBLE, root]), 0, 'and hidden again once collapsed');
});

test('selecting sends SELCHANGING then SELCHANGED and moves the caret', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_SHOWSELALWAYS);
    const first = context.insert(tree, TVI_ROOT, { text: 'One' });
    const second = context.insert(tree, TVI_ROOT, { text: 'Two' });
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, second]),
        1, 'TRUE: the item is the caret');
    assert.deepEqual(context.notifications(), [TVN_SELCHANGINGA, TVN_SELCHANGEDA]);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, second]),
        1, 'and TRUE again when it already was');
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_CARET, 0]),
        second);
    context.memory.put32(OUT + TVITEM.hItem, second);
    context.memory.put32(OUT + TVITEM.mask, TVIF_STATE);
    context.memory.put32(OUT + TVITEM.stateMask, TVIS_SELECTED);
    context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
    assert.notEqual(context.memory.u32(OUT + TVITEM.state) & TVIS_SELECTED, 0,
        'the selected item reports TVIS_SELECTED');
    void first;
});

test('the check-box state lives in the state image mask and a click toggles it',
    async()=>{
        const context = setup();
        await context.makeHost();
        const tree = await context.tree(TVS_CHECKBOXES);
        const item = context.insert(tree, TVI_ROOT, { text: 'Install',
            state: 1 << 12, stateMask: TVIS_STATEIMAGEMASK });
        context.memory.put32(OUT + TVITEM.hItem, item);
        context.memory.put32(OUT + TVITEM.mask, TVIF_STATE);
        context.memory.put32(OUT + TVITEM.stateMask, TVIS_STATEIMAGEMASK);
        context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
        assert.equal(context.memory.u32(OUT + TVITEM.state) >>> 12, 1, 'unchecked');

        // A click on the row's check box toggles it and says NM_CLICK.
        context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, item]);
        const at = context.treeRow(tree, 0);
        context.fns.PostMessageA.handler([tree, WM_LBUTTONDOWN, 0,
            ((at.cy + 4) << 16 | at.cx) >>> 0]);
        await context.pump();
        context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
        assert.equal(context.memory.u32(OUT + TVITEM.state) >>> 12, 2, 'checked');
        assert.ok(context.notifications().includes(NM_CLICK));
    });

test('the tree, the list and the status bar hear a double click, and one opens a tree item',
    async()=>{
        const [CS_DBLCLKS, GCL_STYLE, WM_LBUTTONDBLCLK] = [0x0008, -26, 0x0203];
        const context = setup();
        await context.makeHost();
        const tree = await context.tree(0);
        const classes = createCommonControls(/** @type {any} */ ({ guest: context.memory.guest }),
            /** @type {any} */ ({}));
        for (const name of ['SysTreeView32', 'SysListView32', 'msctls_statusbar32'])
        {
            assert.equal(classes.find(each=>each.name === name)?.style, CS_DBLCLKS, name);
        }
        assert.notEqual(context.fns.GetClassLongA.handler([tree, GCL_STYLE]) & CS_DBLCLKS, 0);
        const root = context.insert(tree, TVI_ROOT, { text: 'Folder' });
        context.insert(tree, root, { text: 'Child' });
        const at = context.treeRow(tree, 0);
        /** Whether the first row is open after a double click on it. */
        const twice = async()=>{
            await context.fns.SendMessageA.handler([tree, WM_LBUTTONDBLCLK, 0,
                ((at.cy + 4) << 16 | at.cx + 30) >>> 0]);
            context.memory.put32(OUT + TVITEM.hItem, root);
            context.memory.put32(OUT + TVITEM.mask, TVIF_STATE);
            context.memory.put32(OUT + TVITEM.stateMask, TVIS_EXPANDED);
            context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
            return (context.memory.u32(OUT + TVITEM.state) & TVIS_EXPANDED) !== 0;
        };
        assert.equal(await twice(), true);
        assert.ok(context.notifications().includes(NM_DBLCLK));
        assert.equal(await twice(), false);
    });

test('space on the focused item toggles its check', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_CHECKBOXES);
    const item = context.insert(tree, TVI_ROOT, { text: 'Install',
        state: 2 << 12, stateMask: TVIS_STATEIMAGEMASK });
    await context.fns.SetFocus.handler([tree]);
    context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, item]);
    context.fns.PostMessageA.handler([tree, WM_CHAR, VK_SPACE, 0]);
    await context.pump();
    context.memory.put32(OUT + TVITEM.hItem, item);
    context.memory.put32(OUT + TVITEM.mask, TVIF_STATE);
    context.memory.put32(OUT + TVITEM.stateMask, TVIS_STATEIMAGEMASK);
    context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
    assert.equal(context.memory.u32(OUT + TVITEM.state) >>> 12, 1, 'space unchecked it');
});

test('the arrow keys move the caret down the visible rows', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const first = context.insert(tree, TVI_ROOT, { text: 'One' });
    const second = context.insert(tree, TVI_ROOT, { text: 'Two' });
    await context.fns.SetFocus.handler([tree]);
    context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, first]);
    context.fns.PostMessageA.handler([tree, WM_KEYDOWN, VK_DOWN, 0]);
    await context.pump();
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_CARET, 0]),
        second);
});

test('DELETEITEM removes a subtree and TVI_ROOT clears the whole tree', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const root = context.insert(tree, TVI_ROOT, { text: 'Root', children: 1 });
    context.insert(tree, root, { text: 'Child' });
    context.insert(tree, TVI_ROOT, { text: 'Other' });
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETCOUNT, 0, 0]), 3);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_DELETEITEM, 0, root]), 1);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETCOUNT, 0, 0]), 1,
        'the subtree went with it');
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_DELETEITEM, 0, TVI_ROOT]), 1);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETCOUNT, 0, 0]), 0);
});

test('DELETEITEM of no item clears the tree, and SORTCHILDREN orders an item\'s children only',
    async()=>{
        const context = setup();
        await context.makeHost();
        const tree = await context.tree(0);
        const send = (/** @type {number} */ message, /** @type {number} */ wParam,
            /** @type {number} */ lParam)=>context.fns.SendMessageA.handler([tree, message, wParam,
            lParam]);
        assert.equal(await send(TVM_SORTCHILDREN, 0, 0), 0, 'an empty tree');
        context.insert(tree, TVI_ROOT, { text: 'stale' });
        await send(TVM_DELETEITEM, 0, 0);
        assert.equal(send(TVM_GETCOUNT, 0, 0), 0, 'no item is every item');
        const root = context.insert(tree, TVI_ROOT, { text: 'root' });
        assert.equal(await send(TVM_SORTCHILDREN, 0, root), 0, 'no children');
        const wasp = context.insert(tree, root, { text: 'Wasp' });
        const caribou = context.insert(tree, root, { text: 'caribou' });
        const vacuum = context.insert(tree, wasp, { text: 'Vacuum' });
        context.insert(tree, wasp, { text: 'Ocelot' });
        assert.equal(await send(TVM_SORTCHILDREN, 0, TVI_ROOT), 1, 'answered, nothing sorted');
        assert.equal(send(TVM_GETNEXTITEM, TVGN_CHILD, root), wasp);
        assert.equal(await send(TVM_SORTCHILDREN, 1, root), 1);
        assert.equal(send(TVM_GETNEXTITEM, TVGN_CHILD, root), caribou, 'without case');
        assert.equal(send(TVM_GETNEXTITEM, TVGN_NEXT, caribou), wasp);
        assert.equal(send(TVM_GETNEXTITEM, TVGN_CHILD, wasp), vacuum,
            'the grandchildren keep their order whatever wParam');
    });

test('every item deleted is told to the parent, children first, and on destroy too', async()=>{
    // The notification is where a program frees what an item's lParam holds;
    // a setup's feature tree unregisters an object per item there, and one
    // never told leaves the object pointing into a library it unloads.
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const root = context.insert(tree, TVI_ROOT, { text: 'Root', param: 0x11 });
    const child = context.insert(tree, root, { text: 'Child', param: 0x22 });
    const other = context.insert(tree, TVI_ROOT, { text: 'Other', param: 0x33 });

    assert.equal(await context.fns.SendMessageA.handler([tree, TVM_DELETEITEM, 0, root]), 1);
    assert.deepEqual(context.deleted.map(item=>[item.hItem, item.lParam]),
        [[child, 0x22], [root, 0x11]], 'the child before its parent');
    assert.equal(context.deleted[0].mask, 0x0010 | 0x0004, 'TVIF_HANDLE | TVIF_PARAM');

    context.deleted.length = 0;
    assert.equal(await context.fns.SendMessageA.handler([tree, TVM_DELETEITEM, 0, TVI_ROOT]), 1);
    assert.deepEqual(context.deleted.map(item=>item.hItem), [other], 'TVI_ROOT tells of each');

    context.deleted.length = 0;
    const last = context.insert(tree, TVI_ROOT, { text: 'Last', param: 0x44 });
    await context.fns.DestroyWindow.handler([tree]);
    assert.deepEqual(context.deleted.map(item=>[item.hItem, item.lParam]), [[last, 0x44]],
        'and a tree that is destroyed gives its items back the same way');
});

test('HITTEST names the row a point falls in', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const first = context.insert(tree, TVI_ROOT, { text: 'One' });
    context.insert(tree, TVI_ROOT, { text: 'Two' });
    const at = context.treeRow(tree, 1);
    context.memory.put32(OUT + 0, at.cx);
    context.memory.put32(OUT + 4, at.cy + 4);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_HITTEST, 0, OUT]),
        context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM, TVGN_NEXT, first]),
        'the second row');
    const TVHT_ONITEMLABEL = 0x4;
    assert.equal(context.memory.u32(OUT + 8), TVHT_ONITEMLABEL, 'on its text');
    context.memory.put32(OUT + 0, 150);
    context.fns.SendMessageA.handler([tree, TVM_HITTEST, 0, OUT]);
    assert.equal(context.memory.u32(OUT + 8), 0x20, 'TVHT_ONITEMRIGHT: past the text');
    context.memory.put32(OUT + 0, -5);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_HITTEST, 0, OUT]), 0);
    assert.equal(context.memory.u32(OUT + 8), 0x800, 'TVHT_TOLEFT: outside the tree');
});

test('HITTEST tells the check box, the button and the indent apart', async()=>{
    // The old answer was TVHT_ONITEMSTATEICON for every point of a row: a
    // setup's feature tree took every click for one on the state image.
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_HASBUTTONS | TVS_CHECKBOXES);
    const parent = context.insert(tree, TVI_ROOT, { text: 'Game', children: 1 });
    context.insert(tree, parent, { text: 'Data' });
    const at = context.treeRow(tree, 0);
    /** @param {number} x */
    const flagsAt = x=>{
        context.memory.put32(OUT + 0, x);
        context.memory.put32(OUT + 4, at.cy + 4);
        context.fns.SendMessageA.handler([tree, TVM_HITTEST, 0, OUT]);
        return context.memory.u32(OUT + 8);
    };
    assert.equal(flagsAt(0), 0x8, 'TVHT_ONITEMINDENT');
    assert.equal(flagsAt(3), 0x10, 'TVHT_ONITEMBUTTON');
    assert.equal(flagsAt(1 + 9 + 3 + 4), 0x40, 'TVHT_ONITEMSTATEICON');
    assert.equal(flagsAt(1 + 9 + 3 + 13 + 3 + 4), 0x4, 'TVHT_ONITEMLABEL');
});

test('ENSUREVISIBLE opens the ancestors of a hidden item', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_HASBUTTONS);
    const root = context.insert(tree, TVI_ROOT, { text: 'Root', children: 1 });
    const child = context.insert(tree, root, { text: 'Child', children: 1 });
    const leaf = context.insert(tree, child, { text: 'Leaf' });
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_ENSUREVISIBLE, 0, leaf]), 1);
    context.memory.put32(OUT + TVITEM.hItem, root);
    context.memory.put32(OUT + TVITEM.mask, TVIF_STATE);
    context.memory.put32(OUT + TVITEM.stateMask, TVIS_EXPANDED);
    context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
    assert.notEqual(context.memory.u32(OUT + TVITEM.state) & TVIS_EXPANDED, 0,
        'the root opened on the way to the leaf');
});

test('an image list is kept and handed back, and said to be undrawn', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_SETIMAGELIST, 0, 0x77]), 0);
    assert.equal(context.fns.SendMessageA.handler([tree, TVM_GETIMAGELIST, 0, 0]), 0x77);
});

test('rows past the client area bring a scroll bar that WM_VSCROLL moves', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0, 8, 8, 200, 40);
    for (let index = 0; index < 12; index++)
    {
        context.insert(tree, TVI_ROOT, { text: `Row ${index}` });
    }
    const visible = context.fns.SendMessageA.handler([tree, TVM_GETVISIBLECOUNT, 0, 0]);
    assert.ok(visible < 12, 'not every row fits');
    const firstBefore = context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM,
        TVGN_FIRSTVISIBLE, 0]);
    context.fns.SendMessageA.handler([tree, WM_VSCROLL, SB_LINEDOWN, 0]);
    const firstAfter = context.fns.SendMessageA.handler([tree, TVM_GETNEXTITEM,
        TVGN_FIRSTVISIBLE, 0]);
    assert.notEqual(firstAfter, firstBefore, 'the first visible row moved down');
    await context.pump();
    // The scroll bar's face is on the right edge of the client area.
    const rect = context.treeRect(tree);
    assert.notEqual(context.desktop.read(rect.right - 8, rect.top + 4), COLOR_WINDOW,
        'a scroll bar occupies the right edge');
});

test('a tree paints its rows, its selection and its check boxes', async()=>{
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(TVS_HASBUTTONS | TVS_HASLINES | TVS_LINESATROOT
        | TVS_CHECKBOXES | TVS_SHOWSELALWAYS);
    const root = context.insert(tree, TVI_ROOT, { text: 'Components', children: 1,
        state: 2 << 12, stateMask: TVIS_STATEIMAGEMASK });
    context.insert(tree, root, { text: 'Game.dll' });
    context.fns.SendMessageA.handler([tree, TVM_EXPAND, TVE_EXPAND, root]);
    context.fns.SendMessageA.handler([tree, TVM_SELECTITEM, TVGN_CARET, root]);
    await context.pump();
    const rect = context.treeRect(tree);
    const row = context.treeRow(tree, 0);
    // The selected first row is the highlight colour across its band.
    assert.equal(context.desktop.read(row.sx + 60, row.sy + 4), COLOR_HIGHLIGHT,
        'the selected row is highlighted');
    // A row below the painted ones is still the window colour.
    assert.equal(context.desktop.read(rect.left + 60, rect.bottom - 4), COLOR_WINDOW);
});

test('a tree keeps the colours set on it, -1 being the system\'s, and a new item image 0',
    async()=>{
        const context = setup();
        await context.makeHost();
        const tree = await context.tree(0);
        const send = (/** @type {number} */ msg, /** @type {number} */ w,
            /** @type {number} */ l)=>context.fns.SendMessageA.handler([tree, msg, w, l]) >>> 0;
        assert.equal(send(TVM_GETTEXTCOLOR, 0, 0), 0xffffffff);
        assert.equal(send(TVM_GETBKCOLOR, 0, 0), 0xffffffff);
        assert.equal(send(TVM_GETLINECOLOR, 0, 0), 0xff000000, 'CLR_DEFAULT');
        assert.equal(send(TVM_SETTEXTCOLOR, 0, 0x00ffffff), 0xffffffff, 'the colour before');
        assert.equal(send(TVM_GETTEXTCOLOR, 0, 0), 0x00ffffff);
        assert.equal(send(TVM_SETBKCOLOR, 0, 0), 0xffffffff);
        assert.equal(send(TVM_GETBKCOLOR, 0, 0), 0);
        send(TVM_SETSCROLLTIME, 20, 0);
        assert.equal(send(TVM_GETSCROLLTIME, 0, 0), 20);
        const item = context.insert(tree, TVI_ROOT, { text: 'One' });
        context.memory.put32(OUT + TVITEM.hItem, item);
        context.memory.put32(OUT + TVITEM.mask, 0x0002 | 0x0020);
        context.memory.put32(OUT + TVITEM.iImage, 7);
        context.fns.SendMessageA.handler([tree, TVM_GETITEMA, 0, OUT]);
        assert.deepEqual([context.memory.i32(OUT + TVITEM.iImage),
            context.memory.i32(OUT + TVITEM.iSelectedImage)], [0, 0], 'not I_IMAGECALLBACK');
        send(TVM_SELECTITEM, TVGN_CARET, item);
        assert.equal(send(TVM_GETITEMSTATE, item, TVIS_SELECTED), TVIS_SELECTED);
        assert.equal(send(TVM_GETITEMSTATE, item, TVIS_EXPANDED), 0, 'only the bits asked for');
    });

test('version 6 asks before an item\'s selection changes, and the parent can keep it',
    async()=>{
        const context = setup();
        await context.makeHost();
        const tree = await context.tree(0);
        context.recordOf(tree).controlsVersion = 6;
        const one = context.insert(tree, TVI_ROOT, { text: 'One' });
        const two = context.insert(tree, TVI_ROOT, { text: 'Two' });
        const send = (/** @type {number} */ msg, /** @type {number} */ w,
            /** @type {number} */ l)=>context.fns.SendMessageA.handler([tree, msg, w, l]);
        assert.equal(send(TVM_SELECTITEM, TVGN_CARET, one), 1);
        assert.deepEqual(context.notifications().slice(-4), [TVN_SELCHANGINGA, TVN_ITEMCHANGINGW,
            TVN_ITEMCHANGEDW, TVN_SELCHANGEDA]);
        context.blocked.add(two);
        assert.equal(send(TVM_SELECTITEM, TVGN_CARET, two), 1, 'the caret still moves');
        assert.equal(send(TVM_GETITEMSTATE, two, TVIS_SELECTED), 0, 'kept unselected');
        assert.equal(send(TVM_GETITEMSTATE, one, TVIS_SELECTED), 0, 'the old one let go');
        assert.equal(send(TVM_GETNEXTITEM, TVGN_CARET, 0), two);
    });

/** A tree of one item, `Root`, and its label edits. */
async function labelled(){
    const context = setup();
    await context.makeHost();
    const tree = await context.tree(0);
    const item = context.insert(tree, TVI_ROOT, { text: 'Root' });
    const { memory, fns } = context;
    const send = async(/** @type {number[]} */ ...args)=>await fns.SendMessageA.handler(args) >>> 0;
    return { ...context, treeWindow: tree, item, send,
        alive: (/** @type {number} */ hwnd)=>fns.IsWindow.handler([hwnd]) !== 0,
        type: (/** @type {number} */ edit, /** @type {string} */ text)=>
            send(edit, 0x000c, 0, memory.putString(TEXT, text)),
        text: async()=>{
            memory.put32(OUT + TVITEM.hItem, item);
            memory.put32(OUT + TVITEM.mask, TVIF_TEXT);
            memory.put32(OUT + TVITEM.pszText, OUT + 64);
            memory.put32(OUT + TVITEM.cchTextMax, 300);
            await send(tree, TVM_GETITEMA, 0, OUT);
            return memory.readCString(OUT + 64, 300);
        } };
}

test('a label is edited in place, and is the text the edit loses the focus with', async()=>{
    // Wine's treeview.c test_itemedit.
    const m = await labelled();
    const { treeWindow: tree, item, send } = m;
    assert.equal(await send(tree, TVM_EDITLABELA, 0, 0), 0, 'no item, no edit');
    assert.equal(await send(tree, TVM_GETEDITCONTROL, 0, 0), 0);
    const edit = await send(tree, TVM_EDITLABELA, 0, item);
    assert.notEqual(edit, 0);
    assert.equal(await send(tree, TVM_GETEDITCONTROL, 0, 0), edit);
    assert.equal(m.fns.GetParent.handler([edit]), tree);
    assert.equal(m.fns.GetFocus.handler([]), edit);
    assert.equal(await send(edit, 0x00d5, 0, 0), 259, 'EM_GETLIMITTEXT: MAX_PATH - 1');
    assert.deepEqual([m.notifications().at(-1), m.labels.texts.at(-1)],
        [TVN_BEGINLABELEDITA, 'Root']);
    assert.equal(await send(tree, TVM_GETNEXTITEM, TVGN_CARET, 0), 0, 'the item is not selected');
    await m.type(edit, 'x'.repeat(300));
    await send(tree, 0x0111, 0x0200 << 16, tree);
    assert.ok(m.alive(edit), 'EN_KILLFOCUS from another window is not the edit\'s');
    await m.fns.SetFocus.handler([tree]);
    assert.ok(!m.alive(edit));
    assert.equal(m.notifications().at(-1), TVN_ENDLABELEDITA);
    assert.equal(await m.text(), 'x'.repeat(259));
    assert.equal(await send(tree, TVM_GETEDITCONTROL, 0, 0), 0);
});

test('Enter and TVM_ENDEDITLABELNOW keep a label, Escape and its cancel drop it', async()=>{
    const m = await labelled();
    const { treeWindow: tree, item, send, subclass } = m;
    const key = async(/** @type {number} */ edit, /** @type {number} */ code)=>{
        const [name, args] = /** @type {[string, number[]]} */ (
            subclass.calls.filter(call=>call[0] === 'SetWindowSubclass').at(-1));
        assert.deepEqual([name, args[0], args[3]], ['SetWindowSubclass', edit, tree]);
        await subclass.handler([edit, 0x0100, code, 0, args[2], tree]);
    };
    for (const [text, end, kept] of /** @type {[string, (edit: number) => any, string][]} */ ([
        ['One', edit=>key(edit, 0x0d), 'One'],
        ['Two', edit=>key(edit, 0x1b), 'One'],
        ['Three', ()=>send(tree, TVM_ENDEDITLABELNOW, 0, 0), 'Three'],
        ['Four', ()=>send(tree, TVM_ENDEDITLABELNOW, 1, 0), 'Three'],
        ['Five', ()=>send(tree, TVM_EDITLABELW, 0, item), 'Five']]))
    {
        const edit = await send(tree, TVM_EDITLABELA, 0, item);
        await m.type(edit, text);
        await end(edit);
        assert.ok(!m.alive(edit), text);
        assert.equal(await m.text(), kept, text);
    }
    const open = await send(tree, TVM_GETEDITCONTROL, 0, 0);
    assert.ok(m.alive(open), 'an edit begun over one open ends that one');
    await key(open, 0x1b);
    assert.equal(m.labels.texts.at(-1), null, 'a dropped edit has no text');
    assert.equal(m.fns.GetFocus.handler([]), tree, 'the focus goes back to the tree');
    // A dialog leaves it Enter and Escape.
    assert.equal(subclass.handler([open, 0x0087, 0, 0, 0, tree]), 5);
});

test('the parent refuses an edit, a label, or gives the label its own text', async()=>{
    const m = await labelled();
    const { treeWindow: tree, item, send, labels } = m;
    labels.refuse = true;
    assert.equal(await send(tree, TVM_EDITLABELA, 0, item), 0);
    assert.equal(await send(tree, TVM_GETEDITCONTROL, 0, 0), 0);
    labels.refuse = false;
    labels.keep = false;
    await m.type(await send(tree, TVM_EDITLABELA, 0, item), 'Typed');
    await send(tree, TVM_ENDEDITLABELNOW, 0, 0);
    assert.deepEqual([labels.texts.at(-1), await m.text()], ['Typed', 'Root']);
    Object.assign(labels, { keep: true, replace: 'Parent' });
    await send(tree, TVM_EDITLABELA, 0, item);
    await send(tree, TVM_ENDEDITLABELNOW, 0, 0);
    assert.equal(await m.text(), 'Parent');
    // The tree goes with an edit open: the edit ends before the items go.
    await send(tree, TVM_EDITLABELA, 0, item);
    await m.fns.DestroyWindow.handler([tree]);
    assert.deepEqual(m.notifications().slice(-2), [TVN_ENDLABELEDITA, TVN_DELETEITEMA]);
});

test('a 64-bit tree reads an item where the program put it, and tells its parent at that width',
    async()=>{
        // commctrl.h under _WIN64: TVITEM's hItem at 8, pszText at 24, lParam at 48, 56 bytes;
        // TVINSERTSTRUCT's item at 16; NMTREEVIEW's itemOld at 32 and itemNew at 88.
        const ITEM = structs.TVITEM.at(8);
        const PARAM = 0x1_4000_0010;
        /** @type {any[]} */
        const told = [];
        /** @type {ReturnType<typeof wideControl>} */
        const wide = wideControl(createTreeViewProcedure, (hwnd, message, id, at)=>{
            if (message !== WM_NOTIFY)
            {
                return message === 0x0055 ? 2 : 0;
            }
            const code = wide.guest.i32(at + 16);
            const item = at + (code === -452 ? 24 : 88);
            told.push([code, wide.guest.u32(item + ITEM.hItem),
                wide.guest.iptr(item + ITEM.lParam)]);
            if (code === -452)
            {
                wide.putWide(wide.guest.ptr(item + ITEM.pszText),
                    '\u043e\u0442\u0432\u0435\u0442');
            }
            return 0;
        });
        await wide.send(0x0001, 0, 0);
        const [INSERT, NAME, OUT64] = [HIGH + 0x1000, HIGH + 0x2000, HIGH + 0x3000];
        /** @param {number} text */
        const insert = text=>{
            wide.guest.setIptr(INSERT, -0x10000);
            wide.guest.setIptr(INSERT + 8, -0xfffe);
            wide.guest.set32(INSERT + 16, TVIF_TEXT | TVIF_PARAM);
            wide.guest.setIptr(INSERT + 16 + 24, text);
            wide.guest.setIptr(INSERT + 16 + 48, PARAM);
            return wide.send(TVM_INSERTITEMW, 0, INSERT);
        };
        /** @param {number} item */
        const textOf = async item=>{
            wide.guest.set32(OUT64, TVIF_TEXT | TVIF_PARAM);
            wide.guest.setPtr(OUT64 + 8, item);
            wide.guest.setPtr(OUT64 + 24, NAME + 0x100);
            wide.guest.set32(OUT64 + 32, 40);
            assert.equal(await wide.send(TVM_GETITEMW, 0, OUT64), 1);
            return [wide.guest.wstr(NAME + 0x100, 80), wide.guest.iptr(OUT64 + 48)];
        };
        wide.putWide(NAME, '\u0444\u0430\u0439\u043b');
        const first = insert(NAME);
        assert.deepEqual(await textOf(first), ['\u0444\u0430\u0439\u043b', PARAM]);
        const second = insert(-1);
        assert.deepEqual(await textOf(second), ['\u043e\u0442\u0432\u0435\u0442', PARAM]);
        assert.deepEqual(told.splice(0), [[-452, second, PARAM]], 'TVN_GETDISPINFOW');
        assert.equal(await wide.send(TVM_SELECTITEM, TVGN_CARET, first), 1);
        assert.deepEqual(told, [[-450, first, PARAM], [-451, first, PARAM]],
            'TVN_SELCHANGINGW and TVN_SELCHANGEDW, the lParam whole');
    });
