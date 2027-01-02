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
import { setupBars, TEXT, OUT } from './bars.fixture.js';

/**
 * A window's text is UTF-16 whatever its class: SetWindowTextW and GetWindowTextW lose no letter
 * to the ANSI page, and the A forms go through it.
 */

const CLASSES = ['Edit', 'Button', 'Static', 'ComboBox', 'ListBox', 'ToolbarWindow32',
    'msctls_statusbar32', 'ComboBoxEx32', 'SysTabControl32'];
const BUFFER = OUT + 0x400;

test('a window\'s text set wide keeps a letter of no code page, its class ours or not', async()=>{
    const context = setupBars({ createGdiDrawing, createScreen, ...surfaces });
    const parent = await context.makeParent(300, 200);
    const { fns, memory } = context;
    /** @param {'A' | 'W'} form @param {number} window */
    const read = async(form, window)=>{
        memory.bytes.fill(0x55, BUFFER, BUFFER + 100);
        await fns[`GetWindowText${form}`].handler([window, BUFFER, 40]);
        return memory.guest.text(BUFFER, form === 'W', 80);
    };
    const text = 'a\u0416\u4e2d';
    // The parent's class is the program's, whose procedure hands the message to DefWindowProc.
    const windows = [parent];
    for (const name of CLASSES)
    {
        // An editable combo box is one of style 2.
        windows.push(await context.control(name, name.startsWith('Combo') ? 2 : 0,
            [0, 0, 100, 60]));
    }
    for (const [k, window] of windows.entries())
    {
        const name = CLASSES[k - 1] ?? 'the program\'s';
        assert.notEqual(window, 0, name);
        memory.putWide(TEXT, text);
        assert.equal(await fns.SetWindowTextW.handler([window, TEXT]), 1);
        assert.equal(await read('W', window), k === 0 ? 'a??' : text, name);
        assert.equal(await read('A', window), 'a??', `${name}, asked in the page`);
        memory.putString(TEXT, 'plain');
        await fns.SetWindowTextA.handler([window, TEXT]);
        assert.equal(await read('W', window), 'plain', name);
    }
    // The program's window is of an A class; what its wide procedure hands on stays whole.
    memory.putWide(TEXT, text);
    await fns.DefWindowProcW.handler([parent, 0x000c, 0, TEXT]);
    await fns.InternalGetWindowText.handler([parent, BUFFER, 40]);
    assert.equal(memory.guest.text(BUFFER, true, 80), text);
    memory.put32s(TEXT, [0]);
    assert.equal(await fns.SetWindowTextW.handler([windows[1], 0]), 1);
    assert.equal(await read('W', windows[1]), '', 'no text at all');
});
