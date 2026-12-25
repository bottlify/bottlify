/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A popup menu's picture: where each item is, how large the window is, and its painting. */

import { goOn } from '../after-wait.js';
import { MENU_ROW } from './menu-bar.js';

const MFT_BREAKS = 0x0020 | 0x0040;
const MFT_OWNERDRAW = 0x0100;
const MFT_RADIOCHECK = 0x0200;
const MFT_SEPARATOR = 0x0800;
const MFS_GRAYED = 0x0003;
const MFS_CHECKED = 0x0008;

const COLOR_MENU = 4;
const COLOR_MENUTEXT = 7;
const COLOR_HIGHLIGHT = 13;
const COLOR_HIGHLIGHTTEXT = 14;
const COLOR_3DSHADOW = 16;
const COLOR_GRAYTEXT = 17;
const COLOR_3DHILIGHT = 20;

/** The window's raised edge. */
export const POPUP_EDGE = 3;
/** The room for a check mark before the text, for the arrow after it, and between columns. */
const CHECK = 18;
const ARROW = 16;
const GAP = 14;
/** Between two columns. */
const COLUMN_GAP = 4;
const ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
const SEPARATOR = 8;

/** @typedef {import('./frame.js').Rect} Rect */
/** @typedef {{ width: number, height: number }} Size */
/** @typedef {{ rects: Rect[], width: number, height: number }} PopupLayout */

/** @param {any} item */
const isOwnerDrawn = item=>((item.type ?? 0) & MFT_OWNERDRAW) !== 0;
/** @param {any} item */
export const isSeparator = item=>((item.type ?? 0) & MFT_SEPARATOR) !== 0;
/** An item's text and the shortcut after its tab. @param {any} item */
const partsOf = item=>String(item.text ?? '').split('\t');

/**
 * The items' rectangles from the window's corner, one under another, a new column where one asks
 * for it or the screen ends.
 *
 * @param {any[]} items @param {(text: string) => number} measure
 * @param {(item: any) => Size | null} sizeOf  A bitmap's or an owner-drawn item's own size.
 * @param {number} most  The tallest the window may be.
 * @returns {PopupLayout}
 */
export function layOutPopup(items, measure, sizeOf, most){
    /** @type {{ index: number, height: number }[][]} */
    const columns = [[]];
    let y = POPUP_EDGE;
    items.forEach((item, index)=>{
        const height = isOwnerDrawn(item) ? sizeOf(item)?.height ?? MENU_ROW
            : isSeparator(item) ? SEPARATOR : Math.max(MENU_ROW, (sizeOf(item)?.height ?? 0) + 2);
        if (y > POPUP_EDGE && (((item.type ?? 0) & MFT_BREAKS) !== 0
            || y + height + POPUP_EDGE > most))
        {
            columns.push([]);
            y = POPUP_EDGE;
        }
        columns[columns.length - 1].push({ index, height });
        y += height;
    });
    /** @type {Rect[]} */
    const rects = new Array(items.length);
    let [x, bottom] = [POPUP_EDGE, POPUP_EDGE];
    for (const [at, column] of columns.entries())
    {
        let [own, text, shortcut] = [0, -1, 0];
        for (const { index } of column)
        {
            if (isOwnerDrawn(items[index]))
            {
                // As wide as the program says, and two characters of the font's average width.
                own = Math.max(own, (sizeOf(items[index])?.width ?? 0)
                    + 2 * Math.round(measure(ALPHABET) / ALPHABET.length));
                continue;
            }
            const [name, keys] = partsOf(items[index]);
            text = Math.max(text, sizeOf(items[index])?.width ?? 0,
                measure(name.replace(/&(.)/g, '$1')));
            shortcut = Math.max(shortcut, keys ? measure(keys) + GAP : 0);
        }
        // A break asked for by the first item of all makes its room too.
        x += at > 0 || ((items[column[0]?.index]?.type ?? 0) & MFT_BREAKS) !== 0 ? COLUMN_GAP : 0;
        const right = x + Math.max(own, text < 0 ? 0 : CHECK + text + shortcut + ARROW);
        let top = POPUP_EDGE;
        for (const { index, height } of column)
        {
            rects[index] = { left: x, top, right, bottom: top + height };
            top += height;
        }
        bottom = Math.max(bottom, top);
        x = right;
    }
    return { rects, width: x + POPUP_EDGE, height: bottom + POPUP_EDGE };
}

/**
 * Draws the items, the edge excepted.
 *
 * @param {Parameters<typeof goOn>[0]} host
 * @param {{ color: (index: number) => number, fill: (rect: Rect, color: number) => unknown,
 *     label: (text: string, rect: Rect, color: number, right?: boolean) => unknown,
 *     bitmap: (bitmap: number, rect: Rect) => unknown,
 *     own: (item: any, rect: Rect, selected: boolean) => unknown }} view
 * @param {any[]} items @param {PopupLayout} layout @param {number} selected
 * @returns {any}  A promise while the program draws its own items, one after another.
 */
export function paintPopup(host, view, items, layout, selected){
    view.fill({ left: POPUP_EDGE, top: POPUP_EDGE, right: layout.width - POPUP_EDGE,
        bottom: layout.height - POPUP_EDGE }, view.color(COLOR_MENU));
    /** @type {any} */
    let drawn = 0;
    for (const [index, item] of items.entries())
    {
        const rect = layout.rects[index];
        const { left, top, right, bottom } = rect;
        const middle = (top + bottom) >> 1;
        if (isOwnerDrawn(item))
        {
            drawn = goOn(host, drawn, ()=>view.own(item, rect, index === selected));
            continue;
        }
        if (isSeparator(item))
        {
            view.fill({ left, right, top: middle - 1, bottom: middle }, view.color(COLOR_3DSHADOW));
            view.fill({ left, right, top: middle, bottom: middle + 1 },
                view.color(COLOR_3DHILIGHT));
            continue;
        }
        const state = item.state ?? 0;
        if (index === selected)
        {
            view.fill(rect, view.color(COLOR_HIGHLIGHT));
        }
        const ink = view.color((state & MFS_GRAYED) !== 0 ? COLOR_GRAYTEXT
            : index === selected ? COLOR_HIGHLIGHTTEXT : COLOR_MENUTEXT);
        const checked = (state & MFS_CHECKED) !== 0;
        const mark = checked ? item.checked ?? 0 : item.unchecked ?? 0;
        if (mark !== 0)
        {
            view.bitmap(mark, { left: left + 2, top: middle - 7, right: left + 16,
                bottom: middle + 7 });
        }
        else if (checked)
        {
            tick(view, left + 5, middle, ink, ((item.type ?? 0) & MFT_RADIOCHECK) !== 0);
        }
        const inside = { left: left + CHECK, top, right: right - ARROW, bottom };
        const [name, keys] = partsOf(item);
        if ((item.bitmap ?? 0) !== 0)
        {
            view.bitmap(item.bitmap, { ...inside, top: top + 1, bottom: bottom - 1 });
        }
        view.label(name, inside, ink);
        if (keys)
        {
            view.label(keys, inside, ink, true);
        }
        if ((item.submenu ?? 0) !== 0)
        {
            for (let step = 0; step < 4; step++)
            {
                view.fill({ left: right - 10 + step, right: right - 9 + step,
                    top: middle - 3 + step, bottom: middle + 4 - step }, ink);
            }
        }
    }
    return drawn;
}

/**
 * The check mark, or the round one of a choice among several.
 *
 * @param {{ fill: (rect: Rect, color: number) => unknown }} view @param {number} x
 * @param {number} y @param {number} ink @param {boolean} round
 */
const tick = (view, x, y, ink, round)=>{
    for (let step = 0; step < 7; step++)
    {
        const at = round ? { top: y - 3 + (step === 0 || step === 6 ? 2 : step === 1 || step === 5
            ? 1 : 0), height: step === 0 || step === 6 ? 3 : step === 1 || step === 5 ? 5 : 7 }
            : { top: y - 1 + (step < 3 ? step : 4 - step), height: 3 };
        view.fill({ left: x + step, right: x + step + 1, top: at.top, bottom: at.top + at.height },
            ink);
    }
};
