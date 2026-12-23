/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A window's menu bar: where each item is, and its picture. The room the frame gives the bar,
 * the item under a point and what is drawn all come from the one layout.
 */

import { MENU_HEIGHT } from './frame.js';

/** One row; the bar is its rows and a line under them. */
export const MENU_ROW = MENU_HEIGHT - 1;
/** The room on either side of an item's text. */
const MARGIN = 8;

const MFT_BITMAP = 0x0004;
const MFT_BREAKS = 0x0020 | 0x0040;
const MFT_SEPARATOR = 0x0800;
const MFT_RIGHTJUSTIFY = 0x4000;
const MFS_GRAYED = 0x0003;
const MFS_HILITE = 0x0080;

const COLOR_MENU = 4;
const COLOR_MENUTEXT = 7;
const COLOR_HIGHLIGHT = 13;
const COLOR_HIGHLIGHTTEXT = 14;
const COLOR_GRAYTEXT = 17;

/** @typedef {import('./frame.js').Rect} Rect */
/** @typedef {{ type?: number, state?: number, bitmap?: number, text?: string }} BarItem */
/** @typedef {{ rects: Rect[], width: number, height: number }} BarLayout */

/** @param {BarItem} item */
const isBitmap = item=>(item.bitmap ?? 0) !== 0 || ((item.type ?? 0) & MFT_BITMAP) !== 0;

/** What a bar shows of an item's text: a shortcut after a tab is a popup's. @param {BarItem} item */
const labelOf = item=>String(item.text ?? '').split('\t')[0];

/**
 * The items' rectangles from the bar's own corner, in rows from the left: a new row where one
 * does not fit or asks for it, and from the first right-justified item on, at the right end.
 *
 * @param {BarItem[]} items @param {number} width @param {(text: string) => number} measure
 * @returns {BarLayout}
 */
export function layOutBar(items, width, measure){
    let [x, row] = [0, 0];
    const rects = items.map(item=>{
        const type = item.type ?? 0;
        const wide = (type & MFT_SEPARATOR) !== 0 ? 0 : isBitmap(item) ? MENU_ROW
            : measure(labelOf(item).replace(/&(.)/g, '$1')) + 2 * MARGIN;
        if (x > 0 && (x + wide > width || (type & MFT_BREAKS) !== 0))
        {
            x = 0;
            row++;
        }
        x += wide;
        return { left: x - wide, top: row * MENU_ROW, right: x, bottom: (row + 1) * MENU_ROW };
    });
    const right = items.findIndex(item=>((item.type ?? 0) & MFT_RIGHTJUSTIFY) !== 0);
    if (right >= 0 && rects[right].top === row * MENU_ROW)
    {
        const by = Math.max(0, width - x);
        for (const rect of rects.slice(right))
        {
            rect.left += by;
            rect.right += by;
        }
    }
    return { rects, width, height: (row + 1) * MENU_ROW + 1 };
}

/**
 * Draws a bar with its corner at `at`.
 *
 * @param {{ color: (index: number) => number, fill: (rect: Rect, color: number) => unknown,
 *     label: (text: string, rect: Rect, color: number) => unknown,
 *     bitmap: (bitmap: number, rect: Rect) => unknown }} view  `label`: a line in the middle
 *     of the rectangle, the letter after an `&` underlined.
 * @param {BarItem[]} items @param {BarLayout} layout @param {{ left: number, top: number }} at
 */
export function paintBar(view, items, layout, at){
    view.fill({ left: at.left, top: at.top, right: at.left + layout.width,
        bottom: at.top + layout.height }, view.color(COLOR_MENU));
    for (const [index, item] of items.entries())
    {
        const { left, top, right, bottom } = layout.rects[index];
        const rect = { left: left + at.left, top: top + at.top, right: right + at.left,
            bottom: bottom + at.top };
        const state = item.state ?? 0;
        if (left === right)
        {
            continue;
        }
        if ((state & MFS_HILITE) !== 0)
        {
            view.fill(rect, view.color(COLOR_HIGHLIGHT));
        }
        if (isBitmap(item))
        {
            view.bitmap(item.bitmap ?? 0, rect);
            continue;
        }
        view.label(labelOf(item), rect, view.color((state & MFS_GRAYED) !== 0 ? COLOR_GRAYTEXT
            : (state & MFS_HILITE) !== 0 ? COLOR_HIGHLIGHTTEXT : COLOR_MENUTEXT));
    }
}
