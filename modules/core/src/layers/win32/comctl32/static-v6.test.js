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
import { setupBars, OUT } from './bars.fixture.js';

/**
 * What a static of Common Controls 6 does with a bitmap that user32's own does not (Wine's
 * static.c of comctl32 and of user32, test_set_image and test_updates).
 */

const [STM_SETIMAGE, STM_GETIMAGE, SS_BITMAP, SS_REALSIZECONTROL] = [0x172, 0x173, 0x0e, 0x40];
const WM_CTLCOLORSTATIC = 0x138;
/** Red, green and blue of 0x33, 0x22 and 0x11, and an alpha of 0x44. */
const CLEAR = 0x44332211;

const setup = ()=>setupBars({ createGdiDrawing, createScreen, ...surfaces });

test('version 6 keeps a bitmap with an alpha as a premultiplied section of its own', async()=>{
    const context = await setup();
    const { memory, gdi32, send, bitmap } = context;
    await context.makeParent();
    /** The pixel at a bitmap's bits, 0 for one with none to see. @param {number} handle */
    const held = handle=>{
        gdi32.GetObjectA.handler([handle, 24, OUT]);
        const bits = memory.u32(OUT + 20);
        return bits === 0 ? 0 : memory.u32(bits) >>> 0;
    };
    for (const version of [5, 6])
    {
        const hwnd = await context.control('Static', SS_BITMAP, [0, 0, 20, 20]);
        context.recordOf(hwnd).controlsVersion = version;
        const [clear, plain] = [CLEAR, CLEAR & 0xffffff].map(pixel=>bitmap(1, 1, ()=>pixel));
        assert.equal(await send([hwnd, STM_SETIMAGE, 0, clear]), 0);
        const kept = await send([hwnd, STM_GETIMAGE, 0, 0]);
        assert.equal(kept === clear, version === 5, `version ${version}`);
        assert.equal(held(kept), version === 5 ? 0 : 0x440e0905);
        assert.equal(await send([hwnd, STM_SETIMAGE, 0, plain]), kept, 'the one before');
        assert.equal(await send([hwnd, STM_GETIMAGE, 0, 0]), plain, 'no alpha: it stays itself');
    }
});

test('version 6 blends that picture over its background, and fills itself without one', async()=>{
    const context = await setup();
    await context.makeParent();
    const [GREEN, BLUE] = [0x00ff00, 0x0000ff];
    const brush = context.gdi32.CreateSolidBrush.handler([GREEN]);
    context.answerParent(message=>(message.message === WM_CTLCOLORSTATIC ? brush : undefined));
    for (const version of [5, 6])
    {
        const hwnd = await context.control('Static', SS_BITMAP | SS_REALSIZECONTROL,
            [0, 0, 20, 20]);
        context.recordOf(hwnd).controlsVersion = version;
        context.fns.InvalidateRect.handler([hwnd, 0, 1]);
        await context.pump();
        assert.equal((context.pixel(hwnd, 5, 5) & 0xffffff) === GREEN, version === 6,
            `version ${version} without a picture`);
        await show(context, hwnd, context.bitmap(1, 1, ()=>0x80000000 | BLUE));
        assert.equal(context.pixel(hwnd, 5, 5) & 0xffffff, version === 6 ? 0x007f80 : BLUE,
            `version ${version} with one half clear`);
    }
});

/** @param {any} context @param {number} hwnd @param {number} image */
async function show(context, hwnd, image){
    await context.send([hwnd, STM_SETIMAGE, 0, image]);
    await context.pump();
}
