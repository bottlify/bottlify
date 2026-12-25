/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Owner drawing: what a control hands its parent to draw or measure an item by, WM_DRAWITEM's
 * and WM_MEASUREITEM's structures at the process's width, in guest memory while it answers.
 */

import { RECT, read, struct, write } from '../../../system/layout.js';
import { goOn } from '../after-wait.js';

const WM_DRAWITEM = 0x002b;
const WM_MEASUREITEM = 0x002c;

export const DRAWITEMSTRUCT = struct([['CtlType', 'u32'], ['CtlID', 'u32'], ['itemID', 'i32'],
    ['itemAction', 'u32'], ['itemState', 'u32'], ['hwndItem', 'handle'], ['hDC', 'handle'],
    ['rcItem', RECT], ['itemData', 'iptr']]);
export const MEASUREITEMSTRUCT = struct([['CtlType', 'u32'], ['CtlID', 'u32'], ['itemID', 'i32'],
    ['itemWidth', 'u32'], ['itemHeight', 'u32'], ['itemData', 'iptr']]);

/**
 * What sending an item needs of the window manager.
 *
 * @typedef {Object} DrawingHost
 * @property {() => any} [callerThread]  With `answering`, the bridge's: `afterWait`'s.
 * @property {<T>(thread: any, work: () => T) => T} [answering]
 * @property {import('../../../system/port.js').Port} guest
 * @property {(size: number) => number} [allocate]
 * @property {(address: number) => void} [release]
 * @property {(hwnd: number, message: number, wParam: number, lParam: number,
 *     thread?: unknown) => number | Promise<number>} send
 */

/** @typedef {{ left: number, top: number, right: number, bottom: number }} Box */

/**
 * @typedef {Object} DrawnItem
 * @property {number} type  ODT_*, 0 for a status bar's part.
 * @property {number} [item] @property {number} [action] @property {number} [state]
 * @property {number} [data]  The item's own number, whole.
 */

/**
 * Hands an item to `to` to be drawn; nothing with nobody to draw it or no memory.
 *
 * @param {DrawingHost} host @param {number} to
 * @param {{ hwnd: number, id: number }} record  The control.
 * @param {number} hdc @param {Box} rect @param {DrawnItem} what
 * @param {unknown} [thread]
 * @returns {number | Promise<number>}
 */
export function sendDrawItem(host, to, record, hdc, rect, what, thread){
    const { guest } = host;
    const D = DRAWITEMSTRUCT.at(guest.pointerSize);
    const at = to !== 0 ? host.allocate?.(D.SIZE) ?? 0 : 0;
    if (at === 0)
    {
        return 0;
    }
    guest.fill(at, 0, D.SIZE);
    const values = { CtlType: what.type, CtlID: record.id, itemID: what.item ?? 0,
        itemAction: what.action ?? 0, itemState: what.state ?? 0, hwndItem: record.hwnd, hDC: hdc,
        itemData: what.data ?? 0 };
    Object.entries(values).forEach(([name, value])=>write(guest, at, D, name, value));
    guest.set32s(at + D.rcItem, [rect.left, rect.top, rect.right, rect.bottom]);
    return goOn(host, host.send(to, WM_DRAWITEM, record.id, at, thread), ()=>{
        host.release?.(at);
        return 0;
    });
}

/**
 * What a WM_DRAWITEM asks of the control it reached.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at
 */
export function readDrawItem(guest, at){
    const D = DRAWITEMSTRUCT.at(guest.pointerSize);
    const field = (/** @type {string} */ name)=>Number(read(guest, at, D, name));
    const side = (/** @type {number} */ index)=>guest.i32(at + D.rcItem + index * 4);
    return { item: field('itemID'), state: field('itemState'), hdc: field('hDC'),
        rect: { left: side(0), top: side(1), right: side(2), bottom: side(3) } };
}

/**
 * Asks `to` how large an item is, starting at what the control would give it, which stands with
 * nobody to ask or no memory.
 *
 * @param {DrawingHost} host @param {number} to @param {{ id: number }} record
 * @param {{ type: number, item: number, width?: number, height: number, data?: number }} what
 *     `type`: ODT_*. @param {unknown} [thread]
 * @returns {{ width: number, height: number } | Promise<{ width: number, height: number }>}
 */
export function measureItem(host, to, record, what, thread){
    const { guest } = host;
    const { type, item, width = 0, height, data = 0 } = what;
    const M = MEASUREITEMSTRUCT.at(guest.pointerSize);
    const at = to !== 0 ? host.allocate?.(M.SIZE) ?? 0 : 0;
    if (at === 0)
    {
        return { width, height };
    }
    guest.fill(at, 0, M.SIZE);
    Object.entries({ CtlType: type, CtlID: record.id, itemID: item, itemWidth: width,
        itemHeight: height, itemData: data })
        .forEach(([name, value])=>write(guest, at, M, name, value));
    return goOn(host, host.send(to, WM_MEASUREITEM, record.id, at, thread), ()=>{
        const measured = { width: guest.u32(at + M.itemWidth), height: measuredHeight(guest, at) };
        host.release?.(at);
        return measured;
    });
}

/**
 * `measureItem` for a control that takes an item's height alone.
 *
 * @param {DrawingHost} host @param {number} to
 * @param {{ id: number }} record @param {number} type  ODT_*.
 * @param {number} item @param {number} height @param {unknown} [thread]
 * @returns {number | Promise<number>}
 */
export const sendMeasureItem = (host, to, record, type, item, height, thread)=>
    goOn(host, measureItem(host, to, record, { type, item, height }, thread),
        measured=>measured.height);

/** @param {import('../../../system/port.js').Port} guest @param {number} at */
export const measuredHeight = (guest, at)=>
    guest.u32(at + MEASUREITEMSTRUCT.at(guest.pointerSize).itemHeight);

/**
 * Answers a WM_MEASUREITEM: the item at least this tall.
 *
 * @param {import('../../../system/port.js').Port} guest @param {number} at @param {number} height
 */
export const measureAtLeast = (guest, at, height)=>
    guest.set32(at + MEASUREITEMSTRUCT.at(guest.pointerSize).itemHeight,
        Math.max(measuredHeight(guest, at), height));
