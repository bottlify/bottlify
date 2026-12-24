/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MENU_ROW, layOutBar, paintBar } from './menu-bar.js';

const [MFT_BITMAP, MFT_MENUBARBREAK, MFT_MENUBREAK, MFT_SEPARATOR, MFT_RIGHTJUSTIFY] = [0x4, 0x20,
    0x40, 0x800, 0x4000];
const [MFS_GRAYED, MFS_HILITE] = [0x3, 0x80];

/** An item of the bar. @param {string} text @param {any} [more] */
const item = (text, more = {})=>({ id: 1, type: 0, state: 0, submenu: 0, bitmap: 0, text,
    ...more });
/** Eight pixels a character. @param {string} text */
const measure = text=>text.length * 8;
/** The left, right and row of each item. @param {any[]} items @param {number} width */
const placed = (items, width)=>layOutBar(items, width, measure).rects
    .map(({ left, right, top })=>[left, right, top / MENU_ROW]);

test('a bar is as many rows as its items need, a break and the right-hand items heeded', ()=>{
    const [file, edit, help] = [item('&File'), item('Edit\tAlt+E'), item('Help')];
    assert.deepEqual(placed([file, edit, help], 200), [[0, 48, 0], [48, 96, 0], [96, 144, 0]]);
    assert.deepEqual(placed([file, edit, help], 100), [[0, 48, 0], [48, 96, 0], [0, 48, 1]]);
    assert.deepEqual(placed([file, edit, help], 10), [[0, 48, 0], [0, 48, 1], [0, 48, 2]],
        'an item wider than the bar has a row to itself');
    for (const type of [MFT_MENUBREAK, MFT_MENUBARBREAK])
    {
        assert.deepEqual(placed([file, item('Edit', { type }), help], 200),
            [[0, 48, 0], [0, 48, 1], [48, 96, 1]]);
    }
    assert.deepEqual(placed([file, item('Help', { type: MFT_RIGHTJUSTIFY }), item('Exit')], 200),
        [[0, 48, 0], [104, 152, 0], [152, 200, 0]], 'from the first of them on, at the right');
    assert.deepEqual(placed([file, item('', { type: MFT_SEPARATOR }),
        item('', { type: MFT_BITMAP, bitmap: 5 })], 200),
    [[0, 48, 0], [48, 48, 0], [48, 48 + MENU_ROW, 0]]);
    assert.deepEqual([[], [file], [file, edit, help]].map(items=>
        layOutBar(items, 100, measure).height), [MENU_ROW + 1, MENU_ROW + 1, 2 * MENU_ROW + 1]);
});

test('each item is drawn inside its rectangle, in the colours of its state', ()=>{
    /** @type {any[]} */
    const drawn = [];
    const view = { color: (/** @type {number} */ index)=>index,
        fill: (/** @type {any} */ rect, /** @type {number} */ color)=>drawn.push({ rect, color }),
        label: (/** @type {string} */ text, /** @type {any} */ rect, /** @type {number} */ color)=>
            drawn.push({ text, rect, color }),
        bitmap: (/** @type {number} */ bitmap, /** @type {any} */ rect)=>
            drawn.push({ bitmap, rect }) };
    const items = [item('&File'), item('&Edit', { state: MFS_HILITE }),
        item('View', { state: MFS_GRAYED }), item('', { type: MFT_BITMAP, bitmap: 7 })];
    const layout = layOutBar(items, 120, measure);
    paintBar(view, items, layout, { left: 3, top: 21 });
    const [COLOR_MENU, MENUTEXT, HIGHLIGHT, HIGHLIGHTTEXT, GRAYTEXT] = [4, 7, 13, 14, 17];
    assert.deepEqual(drawn.shift(), { rect: { left: 3, top: 21, right: 123, bottom: 21
        + layout.height }, color: COLOR_MENU });
    /** An item's rectangle in the window. @param {number} index */
    const at = index=>{
        const { left, top, right, bottom } = layout.rects[index];
        return { left: left + 3, top: top + 21, right: right + 3, bottom: bottom + 21 };
    };
    assert.deepEqual(drawn, [
        { text: '&File', rect: at(0), color: MENUTEXT },
        { rect: at(1), color: HIGHLIGHT }, { text: '&Edit', rect: at(1), color: HIGHLIGHTTEXT },
        { text: 'View', rect: at(2), color: GRAYTEXT },
        { bitmap: 7, rect: at(3) },
    ]);
});
