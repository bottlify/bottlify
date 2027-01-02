/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { POPUP_EDGE, layOutPopup, paintPopup } from './menu-popup.js';

const [MFT_MENUBREAK, MFT_OWNERDRAW, MFT_SEPARATOR] = [0x40, 0x100, 0x800];
const measure = (/** @type {string} */ text)=>text.length * 8;
/** @param {string} text @param {any} [more] */
const item = (text, more = {})=>({ id: 1, type: 0, state: 0, submenu: 0, bitmap: 0, text,
    ...more });
/** @param {any[]} items @param {number} [most] */
const lay = (items, most = 600)=>layOutPopup(items, measure,
    each=>(each.type === MFT_OWNERDRAW ? { width: 90, height: 40 } : null), most);

test('a popup is as wide as its longest text and shortcut, one item under another', ()=>{
    const { rects, width, height } = lay([item('&Open\tCtrl+O'), item('', { type: MFT_SEPARATOR }),
        item('Save as'), item('', { type: MFT_OWNERDRAW })]);
    const right = POPUP_EDGE + 18 + 7 * 8 + (6 * 8 + 14) + 16;
    assert.deepEqual(rects.map(rect=>[rect.left, rect.right]), new Array(4).fill([3, right]));
    assert.deepEqual(rects.map(rect=>[rect.top, rect.bottom]),
        [[3, 21], [21, 29], [29, 47], [47, 87]]);
    assert.deepEqual([width, height], [right + POPUP_EDGE, 87 + POPUP_EDGE]);
});

test('a column the program draws is as wide as its items, and four pixels from the next', ()=>{
    // Wine's menu.c, test_menu_ownerdraw: the measured width and two average characters.
    const own = (/** @type {number} */ type = 0)=>item('', { type: MFT_OWNERDRAW | type });
    const of = (/** @type {any[]} */ items)=>layOutPopup(items, measure,
        ()=>({ width: 10, height: 10 }), 600).rects;
    const [a, b, c, d] = of([own(MFT_MENUBREAK), own(), own(MFT_MENUBREAK), own()]);
    assert.deepEqual([a.right - a.left, a.bottom - a.top], [2 * 8 + 10, 10]);
    assert.equal(b.top, a.bottom);
    assert.deepEqual([c.left, c.top, d.left], [a.right + 4, a.top, c.left]);
    assert.equal(of([own(), own()])[0].left, a.left - 4, 'a break at the very first counts too');
});

test('a break, or the end of the screen, begins a column', ()=>{
    const four = [item('a'), item('b'), item('c'), item('d')];
    /** @param {any} layout */
    const corners = layout=>layout.rects.map((/** @type {any} */ rect)=>[rect.left, rect.top]);
    const second = POPUP_EDGE + 18 + 8 + 16 + 4;
    assert.deepEqual(corners(lay(four, 50)), [[3, 3], [3, 21], [second, 3], [second, 21]]);
    assert.deepEqual(corners(lay([four[0], item('b', { type: MFT_MENUBREAK }), four[2]])),
        [[3, 3], [second, 3], [second, 21]]);
});

test('each item is drawn inside its rectangle, a chosen, a gray and a checked one so', ()=>{
    /** @type {any[]} */
    const drawn = [];
    const items = [item('&Open\tCtrl+O'), item('Gray', { state: 3 }), item('On', { state: 8 }),
        item('More', { submenu: 5 }), item('', { type: MFT_OWNERDRAW })];
    const layout = lay(items);
    paintPopup({}, { color: index=>index,
        fill: (rect, color)=>drawn.push({ rect, color }),
        label: (text, rect, color, right)=>drawn.push({ text, rect, color, right }),
        bitmap: ()=>{},
        own: (each, rect, selected)=>drawn.push({ own: each, rect, selected }) },
    items, layout, 0);
    const [HIGHLIGHT, HIGHLIGHTTEXT, MENUTEXT, GRAYTEXT] = [13, 14, 7, 17];
    drawn.shift();
    assert.deepEqual(drawn[0], { rect: layout.rects[0], color: HIGHLIGHT });
    assert.deepEqual(drawn.filter(each=>each.text).map(({ text, color, right })=>
        [text, color, right === true]), [['&Open', HIGHLIGHTTEXT, false],
        ['Ctrl+O', HIGHLIGHTTEXT, true], ['Gray', GRAYTEXT, false], ['On', MENUTEXT, false],
        ['More', MENUTEXT, false]]);
    assert.deepEqual(drawn.at(-1), { own: items[4], rect: layout.rects[4], selected: false });
    for (const { rect } of drawn)
    {
        assert.ok(layout.rects.some(each=>rect.left >= each.left && rect.right <= each.right
            && rect.top >= each.top && rect.bottom <= each.bottom), JSON.stringify(rect));
    }
});
