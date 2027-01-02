/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import * as surfaces from '../../graphics/gdi/surface.js';
import { createScreen } from '../../graphics/gdi/screen.js';
import { setupBars as setupWith, OUT, ITEM, HINSTANCE } from './bars.fixture.js';
import {
    TOOLBAR_CLASS, TBSTATE_ENABLED, TBSTATE_CHECKED, TBSTYLE_SEP, TBSTYLE_CHECK,
    TBSTYLE_CHECKGROUP, TBSTYLE_FLAT,
    TB_BUTTONSTRUCTSIZE, TB_GETIMAGELIST, TB_SETBITMAPSIZE, TB_SETBUTTONSIZE,
    TB_GETBUTTONSIZE, TB_ADDBITMAP, TB_LOADIMAGES,
    TB_ADDBUTTONSA, TB_INSERTBUTTONA, TB_DELETEBUTTON, TB_BUTTONCOUNT, TB_GETBUTTON,
    TB_GETITEMRECT, TB_COMMANDTOINDEX, TB_ISBUTTONENABLED, TB_ISBUTTONCHECKED,
    TB_ISBUTTONPRESSED, TB_CHECKBUTTON, TB_ENABLEBUTTON, TB_SETPARENT, TB_GETSTATE,
    TB_AUTOSIZE, TBSTATE_WRAP, TB_HITTEST, TB_REPLACEBITMAP, TB_GETBUTTONINFOA,
    TB_SETBUTTONINFOA, createToolbarProcedure,
} from './toolbar.js';
import { CCS_NODIVIDER, CCS_NOPARENTALIGN, CCS_NORESIZE, CCS_TOP } from './placement.js';
import { wideControl } from './wide.fixture.js';

/** The fixture over the graphics layer's drawing engine. */
const setupBars = ()=>setupWith({ createGdiDrawing, createScreen, ...surfaces });

/**
 * The expectations are the toolbar's documented contract and what MFC's
 * CToolBar sends it: the sizes, then each bitmap with TB_ADDBITMAP, the
 * buttons one at a time with TB_ADDBUTTONS, and a button's state changed by
 * deleting it and inserting it again.
 */

const WM_COMMAND = 0x0111;
const WM_LBUTTONDOWN = 0x0201;
const WM_LBUTTONUP = 0x0202;
const WM_MOUSEMOVE = 0x0200;
/** MFC's CToolBar styles: no parent alignment, no divider, no resizing; flat. */
const MFC_STYLE = 0x0400004e | TBSTYLE_FLAT;
const FACE = 0x00c0c0c0;
const SHADOW = 0x00808080;
const LIGHT = 0x00ffffff;
const GREEN = 0x0000ff00;

/** @param {number} x @param {number} y */
const at = (x, y)=>(y << 16 | x) >>> 0;

/**
 * A toolbar set up as MFC sets one up, with a three-image bitmap and the
 * buttons given.
 *
 * @param {ReturnType<typeof setupBars>} context @param {number} style
 * @param {{ command: number, image?: number, state?: number, style?: number }[]} buttons
 */
async function toolbar(context, style, buttons, place = [0, 0, 0, 0]){
    const hwnd = await context.control(TOOLBAR_CLASS, style, place);
    context.send([hwnd, TB_BUTTONSTRUCTSIZE, 20, 0]);
    assert.equal(context.send([hwnd, TB_SETBITMAPSIZE, 0, at(16, 15)]), 1);
    assert.equal(context.send([hwnd, TB_SETBUTTONSIZE, 0, at(23, 22)]), 1);
    // Three images: green, a black square on the face, and the face alone.
    const strip = context.bitmap(48, 15, (x, y)=>{
        const image = Math.floor(x / 16);
        const inside = x % 16 >= 4 && x % 16 < 12 && y >= 4 && y < 11;
        return image === 0 ? GREEN : image === 1 && inside ? 0 : FACE;
    });
    context.memory.put32s(ITEM, [0, strip]);
    assert.equal(context.send([hwnd, TB_ADDBITMAP, 3, ITEM]), 0, 'the first image is 0');
    for (const button of buttons)
    {
        addButton(context, hwnd, button);
    }
    return { hwnd, strip };
}

/**
 * @param {ReturnType<typeof setupBars>} context @param {number} hwnd
 * @param {{ command: number, image?: number, state?: number, style?: number }} button
 * @param {number} [insertAt]
 */
function addButton(context, hwnd, button, insertAt){
    context.memory.bytes.fill(0, ITEM + 0x40, ITEM + 0x40 + 20);
    context.memory.put32s(ITEM + 0x40, [button.image ?? 0, button.command]);
    context.memory.bytes[ITEM + 0x48] = button.state ?? TBSTATE_ENABLED;
    context.memory.bytes[ITEM + 0x49] = button.style ?? 0;
    context.memory.put32s(ITEM + 0x50, [-1]);
    return insertAt === undefined
        ? context.send([hwnd, TB_ADDBUTTONSA, 1, ITEM + 0x40])
        : context.send([hwnd, TB_INSERTBUTTONA, insertAt, ITEM + 0x40]);
}

/** @param {ReturnType<typeof setupBars>} context @param {number} hwnd @param {number} index */
function itemRect(context, hwnd, index){
    context.memory.bytes.fill(0, OUT, OUT + 16);
    const found = context.send([hwnd, TB_GETITEMRECT, index, OUT]);
    return { found, rect: [0, 4, 8, 12].map(offset=>context.memory.i32(OUT + offset)) };
}

/**
 * @param {ReturnType<typeof setupBars>} context @param {number} hwnd
 * @param {number} x @param {number} y @param {number} [upX]
 */
async function click(context, hwnd, x, y, upX = x){
    await context.send([hwnd, WM_LBUTTONDOWN, 1, at(x, y)]);
    await context.send([hwnd, WM_MOUSEMOVE, 1, at(upX, y)]);
    await context.send([hwnd, WM_LBUTTONUP, 0, at(upX, y)]);
}

/** @param {ReturnType<typeof setupBars>} context @param {number} hwnd */
const commands = (context, hwnd)=>context.sent
    .filter(message=>message.message === WM_COMMAND && message.lParam === hwnd)
    .map(message=>message.wParam);

test('a toolbar is a class a program creates by name, and takes MFC\'s set-up: the sizes, '
    + 'a bitmap, its buttons one at a time', async()=>{
    const context = setupBars();
    const parent = await context.makeParent();
    const { hwnd } = await toolbar(context, MFC_STYLE, [
        { command: 100, image: 0 },
        { command: 0, image: 6, style: TBSTYLE_SEP },
        { command: 101, image: 1 },
        { command: 102, image: 2 },
    ]);
    assert.notEqual(hwnd, 0, 'ToolbarWindow32 resolves to a window');
    assert.equal(context.send([hwnd, TB_GETBUTTONSIZE, 0, 0]), at(23, 22));
    assert.equal(context.send([hwnd, TB_BUTTONCOUNT, 0, 0]), 4);
    // A second bitmap's images follow the first's.
    const more = context.bitmap(32, 15, ()=>FACE);
    context.memory.put32s(ITEM, [0, more]);
    assert.equal(context.send([hwnd, TB_ADDBITMAP, 2, ITEM]), 3);

    // Side by side from the left - at the top: a flat toolbar sized again by
    // TB_SETBITMAPSIZE has no top margin (Wine's test_sizes) - and a
    // separator as wide as its iBitmap.
    assert.deepEqual(itemRect(context, hwnd, 0), { found: 1, rect: [0, 0, 23, 22] });
    assert.deepEqual(itemRect(context, hwnd, 1), { found: 1, rect: [23, 0, 29, 22] });
    assert.deepEqual(itemRect(context, hwnd, 3), { found: 1, rect: [52, 0, 75, 22] });
    assert.equal(itemRect(context, hwnd, 4).found, 0, 'no fifth button');

    context.memory.bytes.fill(0xcc, OUT, OUT + 20);
    assert.equal(context.send([hwnd, TB_GETBUTTON, 2, OUT]), 1);
    assert.deepEqual([context.memory.i32(OUT), context.memory.i32(OUT + 4),
        context.memory.bytes[OUT + 8], context.memory.bytes[OUT + 9],
        context.memory.i32(OUT + 16)], [1, 101, TBSTATE_ENABLED, 0, -1]);

    // MFC changes a button's state by deleting it and inserting it again.
    assert.equal(context.send([hwnd, TB_DELETEBUTTON, 2, 0]), 1);
    assert.equal(addButton(context, hwnd, { command: 101, image: 1, state: 0 }, 2), 1);
    assert.equal(context.send([hwnd, TB_BUTTONCOUNT, 0, 0]), 4);
    assert.equal(context.send([hwnd, TB_ISBUTTONENABLED, 101, 0]), 0);
    assert.equal(context.send([hwnd, TB_COMMANDTOINDEX, 101, 0]), 2);
    assert.equal(context.send([hwnd, TB_COMMANDTOINDEX, 999, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TB_GETSTATE, 999, 0]) | 0, -1);
    assert.equal(context.send([hwnd, TB_DELETEBUTTON, 9, 0]), 0);

    // A hit test names a button, a separator negated, and nowhere -1.
    context.memory.put32s(OUT, [60, 10]);
    assert.equal(context.send([hwnd, TB_HITTEST, 0, OUT]), 3);
    context.memory.put32s(OUT, [25, 10]);
    assert.equal(context.send([hwnd, TB_HITTEST, 0, OUT]) | 0, -1);
    context.memory.put32s(OUT, [200, 10]);
    assert.equal(context.send([hwnd, TB_HITTEST, 0, OUT]) | 0, -1);

    assert.equal(context.send([hwnd, TB_SETPARENT, 0x1234, 0]), parent,
        'the parent is the owner until TB_SETPARENT names another');
    assert.equal(context.send([hwnd, TB_SETPARENT, parent, 0]), 0x1234);
});

test('a click on an enabled button tells the owner WM_COMMAND with its id; a disabled '
    + 'button, or a press let go off the button, tells it nothing', async()=>{
    const context = setupBars();
    await context.makeParent();
    const { hwnd } = await toolbar(context, MFC_STYLE, [
        { command: 100 }, { command: 101, state: 0 },
    ]);
    await click(context, hwnd, 5, 10);
    assert.deepEqual(commands(context, hwnd), [100]);
    assert.equal(context.send([hwnd, TB_ISBUTTONPRESSED, 100, 0]), 0, 'up again');

    await context.send([hwnd, WM_LBUTTONDOWN, 1, at(5, 10)]);
    assert.notEqual(context.send([hwnd, TB_ISBUTTONPRESSED, 100, 0]), 0, 'down while held');
    await context.send([hwnd, WM_MOUSEMOVE, 1, at(150, 10)]);
    assert.equal(context.send([hwnd, TB_ISBUTTONPRESSED, 100, 0]), 0, 'up when the mouse leaves');
    await context.send([hwnd, WM_LBUTTONUP, 0, at(150, 10)]);
    await click(context, hwnd, 30, 10);
    assert.deepEqual(commands(context, hwnd), [100], 'neither the let-go nor the disabled one');

    assert.equal(context.send([hwnd, TB_ENABLEBUTTON, 101, 1]), 1);
    await click(context, hwnd, 30, 10);
    assert.deepEqual(commands(context, hwnd), [100, 101]);
});

test('a check button stays down until it is clicked again, and of a check group one is '
    + 'down at a time', async()=>{
    const context = setupBars();
    await context.makeParent();
    const { hwnd } = await toolbar(context, MFC_STYLE, [
        { command: 200, style: TBSTYLE_CHECK },
        { command: 201, style: TBSTYLE_CHECKGROUP },
        { command: 202, style: TBSTYLE_CHECKGROUP },
    ]);
    /** @param {number} command */
    const checked = command=>context.send([hwnd, TB_ISBUTTONCHECKED, command, 0]) !== 0;
    await click(context, hwnd, 5, 10);
    assert.equal(checked(200), true);
    await click(context, hwnd, 5, 10);
    assert.equal(checked(200), false);

    await click(context, hwnd, 30, 10);
    assert.deepEqual([checked(201), checked(202)], [true, false]);
    await click(context, hwnd, 50, 10);
    assert.deepEqual([checked(201), checked(202)], [false, true]);
    await click(context, hwnd, 50, 10);
    assert.equal(checked(202), true, 'a group\'s button stays down when clicked again');
    assert.equal(context.send([hwnd, TB_CHECKBUTTON, 201, 1]), 1);
    assert.deepEqual([checked(201), checked(202)], [true, false]);
    assert.equal(context.send([hwnd, TB_GETSTATE, 201, 0]), TBSTATE_ENABLED | TBSTATE_CHECKED);
    assert.deepEqual(commands(context, hwnd), [200, 200, 201, 202, 202]);
});

test('a button shows its image masked by the face colour, and a disabled one embossed in '
    + 'the shadow over the highlight', async()=>{
    const context = setupBars();
    await context.makeParent();
    const { hwnd } = await toolbar(context, 0x04000040, [
        { command: 1, image: 0 }, { command: 2, image: 1 }, { command: 3, image: 1, state: 0 },
    ], [10, 10, 200, 30]);
    await context.pump();
    // The image sits in the middle of its 23 by 22 button: 3 in and 3 down.
    assert.equal(context.pixel(hwnd, 3 + 8, 2 + 3 + 7), GREEN);
    // The black square, its image's face transparent onto the button's face.
    assert.equal(context.pixel(hwnd, 23 + 3 + 6, 2 + 3 + 6), 0);
    assert.equal(context.pixel(hwnd, 23 + 3 + 1, 2 + 3 + 1), FACE);
    // Disabled: the square in the shadow, its highlight a pixel down and right.
    assert.equal(context.pixel(hwnd, 46 + 3 + 6, 2 + 3 + 6), SHADOW);
    assert.equal(context.pixel(hwnd, 46 + 3 + 12, 2 + 3 + 11), LIGHT);
    assert.equal(context.pixel(hwnd, 46 + 3 + 1, 2 + 3 + 1), FACE);
});

test('TB_ADDBITMAP takes a module\'s bitmap resource, counts comctl32\'s standard strips '
    + 'blank and says so, and TB_REPLACEBITMAP swaps one bitmap\'s images', async()=>{
    const context = setupBars();
    await context.makeParent();
    const { hwnd, strip } = await toolbar(context, MFC_STYLE, [{ command: 1, image: 3 }],
        [0, 0, 100, 30]);
    context.memory.put32s(ITEM, [0xffffffff, 0]);
    assert.equal(context.send([hwnd, TB_ADDBITMAP, 15, ITEM]), 3, 'after the three');
    assert.match(context.divergences.join('\n'), /standard bitmap 0/);
    context.resources.set(0x80, context.bitmap(16, 15, ()=>GREEN));
    context.memory.put32s(ITEM, [HINSTANCE, 0x80]);
    assert.equal(context.send([hwnd, TB_ADDBITMAP, 1, ITEM]), 18, 'after the fifteen');
    context.memory.put32s(ITEM, [HINSTANCE, 0x81]);
    assert.equal(context.send([hwnd, TB_ADDBITMAP, 1, ITEM]) | 0, -1, 'no such resource');

    // The first bitmap's three images replaced: image 0 is no longer green.
    const plain = context.bitmap(48, 15, ()=>0x00000080);
    context.memory.put32s(ITEM, [0, strip, 0, plain, 3]);
    assert.equal(context.send([hwnd, TB_REPLACEBITMAP, 0, ITEM]), 1);
    context.memory.put32s(ITEM, [0, strip, 0, plain, 3]);
    assert.equal(context.send([hwnd, TB_REPLACEBITMAP, 0, ITEM]), 0, 'it is gone');
});

test('TBBUTTONINFO reads and sets a button by command or by index, and is refused at any '
    + 'other size', async()=>{
    const context = setupBars();
    await context.makeParent();
    const { hwnd } = await toolbar(context, MFC_STYLE, [{ command: 100 }, { command: 101 }]);
    /** A TBBUTTONINFO at OUT of this size and mask. */
    const info = (/** @type {number} */ size, /** @type {number} */ mask)=>{
        context.memory.bytes.fill(0, OUT, OUT + 32);
        context.memory.put32s(OUT, [size, mask]);
        return OUT;
    };
    for (const size of [0, 28, 31, 33, 48])
    {
        assert.equal(context.send([hwnd, TB_GETBUTTONINFOA, 101, info(size, 0x20)]) | 0, -1,
            `size ${size}`);
    }
    // The lParam and width set, then read back by index.
    const set = info(32, 0x10 | 0x40);
    context.memory.put32s(set + 20, [0xbeef]);
    context.memory.bytes[set + 18] = 40;
    assert.equal(context.send([hwnd, TB_SETBUTTONINFOA, 100, set]), 1);
    assert.equal(context.send([hwnd, TB_GETBUTTONINFOA, 0, info(32, 0x80000000 | 0x10 | 0x40
        | 0x20)]), 0, 'the index answered');
    assert.deepEqual([context.memory.i32(OUT + 8), context.memory.i32(OUT + 20),
        context.memory.bytes[OUT + 18]], [100, 0xbeef, 40]);
    assert.deepEqual(itemRect(context, hwnd, 1).rect.slice(0, 1), [40],
        'the next button follows a button of its own width');
    assert.equal(context.send([hwnd, TB_GETBUTTONINFOA, 999, info(32, 0x20)]) | 0, -1);
});

test('WM_SETFONT is taken and answered 1, its font then WM_GETFONT\'s', async()=>{
    // Wine's toolbar and rebar tests build every toolbar with this check.
    const context = setupBars();
    await context.makeParent();
    const { hwnd } = await toolbar(context, MFC_STYLE, [{ command: 100 }]);
    const WM_SETFONT = 0x0030;
    const WM_GETFONT = 0x0031;
    assert.equal(context.send([hwnd, WM_SETFONT, 0x1d0, 0]), 1);
    assert.equal(context.send([hwnd, WM_GETFONT, 0, 0]), 0x1d0);
});

test('a standard strip into an empty toolbar makes its list: square, 16 or 24 pixels, '
    + 'as many images as the strip holds', async()=>{
    for (const [id, side, count] of [[0, 16, 15], [1, 24, 15], [6, 16, 12], [9, 24, 5]])
    {
        const context = setupBars();
        await context.makeParent();
        const hwnd = await context.control(TOOLBAR_CLASS, MFC_STYLE, [0, 0, 0, 0]);
        context.send([hwnd, TB_BUTTONSTRUCTSIZE, 20, 0]);
        context.memory.put32s(ITEM, [0xffffffff, id]);
        assert.equal(context.send([hwnd, TB_ADDBITMAP, 0, ITEM]), 0, `strip ${id}`);
        const list = context.send([hwnd, TB_GETIMAGELIST, 0, 0]);
        assert.notEqual(list, 0);
        context.lists.ImageList_GetIconSize.handler([list, OUT, OUT + 4]);
        assert.deepEqual([context.memory.i32(OUT), context.memory.i32(OUT + 4)], [side, side]);
        assert.equal(context.lists.ImageList_GetImageCount.handler([list]), count);
    }
});

test('TB_LOADIMAGES takes a standard strip by its IDB_ number, as TB_ADDBITMAP does', async()=>{
    const context = setupBars();
    await context.makeParent();
    const hwnd = await context.control(TOOLBAR_CLASS, MFC_STYLE, [0, 0, 0, 0]);
    context.send([hwnd, TB_BUTTONSTRUCTSIZE, 20, 0]);
    assert.equal(context.send([hwnd, TB_LOADIMAGES, 4, 0xffffffff]), 0);
    assert.equal(context.send([hwnd, TB_LOADIMAGES, 9, 0xffffffff]), 12, 'after the twelve');
    const list = context.send([hwnd, TB_GETIMAGELIST, 0, 0]);
    // The 24-pixel strip makes the list 24 pixels square again: the twelve
    // 16-pixel images are eight at that width, and its own five follow.
    assert.equal(context.lists.ImageList_GetImageCount.handler([list]), 8 + 5);
});

test('in a 64-bit process TBADDBITMAP and TBREPLACEBITMAP are read block the width, a module '
    + 'past 4 GiB whole and HINST_COMMCTRL all ones', async()=>{
    const MODULE = 0x1_4000_0000;
    /** @type {number[][]} */
    const loaded = [];
    const control = wideControl((host, tk)=>createToolbarProcedure(host, tk, undefined, {
        loadBitmap: (/** @type {number} */ instance, /** @type {number} */ id)=>{
            loaded.push([instance, id]);
            return 0x2000 + id;
        },
    }));
    const { guest } = control;
    const block = 0x1000;
    guest.setPtr(block, MODULE);
    guest.setPtr(block + 8, 0x65);
    assert.equal(await control.send(TB_ADDBITMAP, 4, block), 0);
    assert.deepEqual(loaded, [[MODULE, 0x65]]);
    guest.setIptr(block, -1);
    guest.setPtr(block + 8, 0);
    assert.equal(await control.send(TB_ADDBITMAP, 0, block), 4, 'a standard strip after the four');
    guest.setPtr(block, MODULE);
    guest.setPtr(block + 8, 0x65);
    guest.setPtr(block + 16, MODULE);
    guest.setPtr(block + 24, 0x66);
    guest.set32(block + 32, 4);
    await control.send(TB_REPLACEBITMAP, 0, block);
    assert.deepEqual(loaded.at(-1), [MODULE, 0x66], 'the old bitmap found, the new one loaded');
});

test('TB_AUTOSIZE puts a toolbar along its parent\'s top edge as tall as its rows', async()=>{
    const context = setupBars();
    const parent = await context.makeParent();
    const { width } = context.clientSize(parent);
    /** @param {number} style @param {number[]} place @returns {Promise<any>} */
    const sized = async(style, place)=>{
        const { hwnd } = await toolbar(context, style, [{ command: 100 }, { command: 101,
            state: TBSTATE_ENABLED | TBSTATE_WRAP }, { command: 102 }], place);
        await context.send([hwnd, TB_AUTOSIZE, 0, 0]);
        return context.recordOf(hwnd);
    };
    // Two rows of 22, a margin of 2 above and below, a divider of 2: a one-row toolbar of
    // standard buttons is 28 tall.
    const top = await sized(CCS_TOP, [0, 0, 0, 0]);
    assert.deepEqual([top.x, top.y, top.width, top.height], [0, 0, width, 50]);
    const plain = await sized(CCS_TOP | CCS_NODIVIDER, [0, 0, 10, 10]);
    assert.equal(plain.height, 48);
    const kept = await sized(CCS_TOP | CCS_NOPARENTALIGN, [5, 60, 90, 10]);
    assert.deepEqual([kept.x, kept.y, kept.width, kept.height], [5, 60, 90, 50]);
    const fixed = await sized(CCS_TOP | CCS_NORESIZE, [5, 60, 90, 10]);
    assert.deepEqual([fixed.x, fixed.y, fixed.width, fixed.height], [5, 60, 90, 10]);
});

test('in a 64-bit process TBBUTTON and TBBUTTONINFO carry an item\'s own number and text whole',
    async()=>{
        const { guest, send, putWide } = wideControl(createToolbarProcedure);
        const [TB_ADDBUTTONSW, TB_GETBUTTONINFOW, TB_SETBUTTONINFOW] = [0x444, 0x43f, 0x440];
        const [AT, TEXT, BACK] = [0x3_2000_0000, 0x3_2100_0000, 0x3_2200_0000];
        const DATA = 0x1_4000_0010;
        // TBBUTTON at 64 bits: iBitmap, idCommand, the state and style, dwData at 16, iString at
        // 24, 32 bytes.
        await send(TB_BUTTONSTRUCTSIZE, 32, 0);
        [0, 1].forEach(index=>{
            guest.set32s(AT + index * 32, [index, 100 + index]);
            guest.set8(AT + index * 32 + 8, TBSTATE_ENABLED);
            guest.setPtr(AT + index * 32 + 16, DATA + index);
            guest.setPtr(AT + index * 32 + 24, TEXT);
        });
        putWide(TEXT, 'Copy');
        assert.equal(await send(TB_ADDBUTTONSW, 2, AT), 1);
        assert.equal(await send(TB_GETBUTTON, 1, BACK), 1);
        assert.deepEqual([guest.i32(BACK), guest.i32(BACK + 4), guest.u8(BACK + 8),
            guest.ptr(BACK + 16)], [1, 101, TBSTATE_ENABLED, DATA + 1]);
        // TBBUTTONINFO: lParam at 24, pszText at 32, cchText at 40, 48 bytes; TBIF_TEXT, _LPARAM.
        guest.set32s(BACK, [48, 0x12]);
        guest.setPtr(BACK + 32, TEXT + 0x100);
        guest.set32(BACK + 40, 16);
        assert.equal(await send(TB_GETBUTTONINFOW, 101, BACK), 1);
        assert.deepEqual([guest.ptr(BACK + 24), guest.wstr(TEXT + 0x100, 64)], [DATA + 1, 'Copy']);
        guest.setPtr(BACK + 24, DATA + 9);
        assert.equal(await send(TB_SETBUTTONINFOW, 100, BACK), 1);
        assert.equal(await send(TB_GETBUTTON, 0, AT), 1);
        assert.equal(guest.ptr(AT + 16), DATA + 9);
        guest.set32(BACK, 32);
        assert.equal(await send(TB_SETBUTTONINFOW, 100, BACK), 0, 'a 32-bit size');
    });

test('in a 64-bit process a toolbar\'s notifications are laid out for it', async()=>{
    /** @type {(number | string)[][]} */
    const heard = [];
    const TIP = 0x3_2100_0000;
    const { guest, send, putWide, record } = wideControl(createToolbarProcedure,
        (_hwnd, message, wParam, lParam)=>{
            if (message !== 0x4e)
            {
                return 0;
            }
            // NMHDR at 64 bits: hwndFrom, idFrom at 8, code at 16, 24 bytes.
            const code = guest.i32(lParam + 16);
            if (code === -713)
            {
                heard.push(['hot', guest.ptr(lParam), guest.ptr(lParam + 8), guest.i32(lParam + 24),
                    guest.i32(lParam + 28), guest.u32(lParam + 32)]);
            }
            else if (code === -718)
            {
                // NMTBGETINFOTIPA: pszText, cchTextMax, iItem, lParam at 40.
                heard.push(['tip', guest.i32(lParam + 32), guest.i32(lParam + 36),
                    guest.ptr(lParam + 40)]);
                guest.setBytes(guest.ptr(lParam + 24), new TextEncoder().encode('Copies\0'));
            }
            else if (code === -805)
            {
                // NMCBEENDEDITA: fChanged, iNewSelection, szText, iWhy.
                heard.push(['edit', wParam, guest.i32(lParam + 24), guest.i32(lParam + 28),
                    guest.cstr(lParam + 32, 260), guest.i32(lParam + 32 + 260)]);
            }
            else
            {
                heard.push(['ask', wParam, code]);
            }
            return 0;
        });
    const [AT, INFO] = [0x3_2000_0000, 0x3_2200_0000];
    guest.set32s(AT, [0, 100, TBSTATE_ENABLED]);
    guest.setPtr(AT + 16, 0x1_4000_0010);
    guest.setPtr(AT + 24, 0);
    await send(TB_ADDBUTTONSA, 1, AT);
    record.style = TBSTYLE_FLAT;
    await send(0x400 + 72, 0, 0);
    assert.deepEqual(heard.splice(0), [['hot', record.hwnd, record.id, 0, 100, 0]]);
    // A tooltip asks with NMTTDISPINFOW: idFrom the command, lpszText at 24, szText at 32.
    guest.setPtr(INFO + 8, 100);
    guest.set32(INFO + 16, -530);
    guest.setPtr(INFO + 24, INFO + 32);
    await send(0x4e, 100, INFO);
    assert.deepEqual(heard.splice(0), [['tip', 1024, 100, 0x1_4000_0010], ['ask', 100, -520]]);
    assert.equal(guest.ptr(INFO + 24), INFO + 32);
    assert.equal(guest.wstr(INFO + 32, 64), 'Copies');
    // A combo box's CBEN_ENDEDITW, for an owner that takes ANSI.
    guest.setPtr(TIP + 8, 7);
    guest.set32s(TIP + 16, [-806, 0, 1, 3]);
    putWide(TIP + 32, 'typed');
    guest.set32(TIP + 32 + 520, 2);
    await send(0x4e, 7, TIP);
    assert.deepEqual(heard, [['edit', 7, 1, 3, 'typed', 2]]);
});
