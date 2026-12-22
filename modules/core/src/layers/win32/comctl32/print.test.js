/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createGdiDrawing } from '../../graphics/gdi/context.js';
import * as surfaces from '../../graphics/gdi/surface.js';
import { createScreen } from '../../graphics/gdi/screen.js';
import { setupBars, TEXT } from './bars.fixture.js';

const [WM_PRINT, WM_PRINTCLIENT] = [0x0317, 0x0318];
const [PRF_CHECKVISIBLE, PRF_CLIENT, PRF_ERASEBKGND] = [0x01, 0x04, 0x08];
const WM_SETTEXT = 0x000c;
const TOOLBAR = 'ToolbarWindow32';
const [WIDTH, HEIGHT] = [120, 60];
const UNTOUCHED = 0x00ff00ff;
/** Placed where it is made, not along its parent's edge (CCS_NORESIZE). */
const STAYS = 0x0004;

/** @type {[string, number][]} */
const CLASSES = [['BUTTON', 0], ['STATIC', 0], ['EDIT', 0], ['LISTBOX', 0], ['SCROLLBAR', 1],
    ['msctls_statusbar32', STAYS], [TOOLBAR, STAYS], ['ReBarWindow32', STAYS],
    ['SysTabControl32', 0], ['SysHeader32', 0], ['SysListView32', 0], ['SysTreeView32', 0],
    ['msctls_progress32', 0], ['msctls_trackbar32', 0], ['msctls_updown32', 0], ['SysPager', 0],
    ['SysMonthCal32', 0], ['SysDateTimePick32', 0]];

for (const [className, style] of CLASSES)
{
    test(`${className} draws into the context it is printed to what it draws on the screen`,
        async()=>{
            const context = setupBars({ createGdiDrawing, createScreen, ...surfaces });
            await context.makeParent();
            const { gdi32, memory, send, pump, fns } = context;
            const hwnd = await context.control(className, style, [10, 10, WIDTH, HEIGHT]);
            assert.notEqual(hwnd, 0);
            memory.putString(TEXT, 'Ready');
            await send([hwnd, WM_SETTEXT, 0, TEXT]);
            await pump();
            const { width, height } = context.clientSize(hwnd);
            const screen = fns.GetDC.handler([hwnd]);
            const hdc = gdi32.CreateCompatibleDC.handler([screen]);
            gdi32.SelectObject.handler([hdc,
                gdi32.CreateCompatibleBitmap.handler([screen, width, height])]);
            const points = Array.from({ length: height }, (_, y)=>y).flatMap(y=>
                Array.from({ length: width }, (_, x)=>[x, y]));
            const blank = ()=>points.forEach(([x, y])=>
                gdi32.SetPixel.handler([hdc, x, y, UNTOUCHED]));
            /** GetPixel's COLORREF in the desktop's order. */
            const printed = ()=>points.map(([x, y])=>{
                const color = gdi32.GetPixel.handler([hdc, x, y]);
                return (color & 0xff) << 16 | color & 0xff00 | color >>> 16 & 0xff;
            });
            const shown = points.map(([x, y])=>context.pixel(hwnd, x, y) & 0xffffff);
            assert.ok(!shown.includes(UNTOUCHED), 'the screen has none of what the bitmap is '
                + 'blanked with');
            for (const [message, flags] of [[WM_PRINTCLIENT, PRF_CLIENT],
                [WM_PRINT, PRF_CLIENT | PRF_ERASEBKGND]])
            {
                blank();
                await send([hwnd, message, hdc, flags]);
                // A toolbar leaves its background to WM_ERASEBKGND.
                const wrong = printed().findIndex((color, at)=>color !== shown[at]
                    && !(color === UNTOUCHED && className === TOOLBAR && message !== WM_PRINT));
                assert.equal(wrong, -1, `message 0x${message.toString(16)}, the pixel at ${
                    points[wrong]}`);
            }
            blank();
            await send([hwnd, WM_PRINT, hdc, 0]);
            assert.ok(printed().every(color=>color === UNTOUCHED), 'nothing asked, nothing drawn');
            fns.ShowWindow.handler([hwnd, 0]);
            await send([hwnd, WM_PRINT, hdc, PRF_CHECKVISIBLE | PRF_CLIENT]);
            assert.ok(printed().every(color=>color === UNTOUCHED), 'a hidden window, asked about');
        });
}
