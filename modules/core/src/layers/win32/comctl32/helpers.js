/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The helpers comctl32 has exported since Windows 95 beside its controls: a
 * toolbar made in one call, a bitmap with its colours mapped to the system's,
 * and the drag list -- the last three by ordinal as often as by name.
 *
 * Each is built from the calls a program would make itself: the toolbar is
 * CreateWindowEx and the toolbar's own messages, the bitmap is user32's
 * LoadImage and gdi32's bits, the hit test is the list box's own messages.
 */

import { guestFields } from '../../../system/port.js';
import { TB_ADDBITMAP, TB_ADDBUTTONSA, TB_BUTTONSTRUCTSIZE, TB_SETBITMAPSIZE,
    TOOLBAR_CLASS } from './toolbar.js';
import { createRefusals } from '../common/refusal.js';
import { after } from '../common/after.js';
import { STATUSBAR_CLASS } from './statusbar.js';
import { COLORMAP, TBADDBITMAP, fieldsIn } from './structs.js';
import { BITMAP_LAYOUT } from '../gdi32/structs.js';
import { wholeAddress } from '../common/pointers.js';
import { signed } from '../../../system/signature.js';

const WS_CHILD = 0x40000000;
const IMAGE_BITMAP = 0;
const IMAGE_ICON = 1;
const LR_LOADFROMFILE = 0x10;
/** LIM_SMALL's and LIM_LARGE's system metrics: SM_CXSMICON and SM_CYSMICON, SM_CXICON... */
const ICON_METRICS = [[49, 50], [11, 12]];
const E_INVALIDARG = 0x80070057 | 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
/** HRESULT_FROM_WIN32(ERROR_RESOURCE_TYPE_NOT_FOUND). */
const HRESULT_NOT_FOUND = 0x80070715 | 0;

/** The list box messages a hit test asks. */
const LB_GETCOUNT = 0x018b;
const LB_GETTOPINDEX = 0x018e;
const LB_SETTOPINDEX = 0x0197;
const LB_GETITEMRECT = 0x0198;

/** How often a drag held past a list box's edge scrolls it, in milliseconds. */
const SCROLL_INTERVAL = 200;

/** The system colours CreateMappedBitmap's default map maps to. */
const COLOR_BTNFACE = 15;
const COLOR_BTNSHADOW = 16;
const COLOR_BTNTEXT = 18;
const COLOR_BTNHIGHLIGHT = 20;

/**
 * The colours a button bitmap is drawn in, and which system colour each
 * becomes when no map is given: black is button text, grey the shadow,
 * silver the face, white the highlight.
 *
 * @type {readonly [number, number][]}
 */
const DEFAULT_MAP = Object.freeze([[0x000000, COLOR_BTNTEXT], [0x808080, COLOR_BTNSHADOW],
    [0xc0c0c0, COLOR_BTNFACE], [0xffffff, COLOR_BTNHIGHLIGHT]]);

/** The most entries a colour map is read for. */
const MAX_MAP = 0x100;

/**
 * @typedef {Object} HelperHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(name: string) => ({ handler: (args: number[]) => any } | undefined)} [user32]
 * @property {(name: string) => ({ handler: (args: number[]) => any } | undefined)} [gdi32]
 * @property {(bytes: number) => number} [allocate]
 * @property {(address: number) => void} [release]
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {() => number} [now]  Milliseconds, for the drag list's scroll
 *           pace; the wall clock when absent.
 */

/**
 * @param {HelperHost} host
 */
export function createHelperFunctions(host){
    const { guest } = host;
    const { get, put, getPoint, putPoint, getRect } = fieldsIn(guest);
    const BITMAP = BITMAP_LAYOUT.at(guest.pointerSize);
    const MAP = COLORMAP.at();
    const refuse = createRefusals(host);

    /**
     * One of user32's or gdi32's exports called as a program calls it; null
     * when it is not there.
     *
     * @param {'user32' | 'gdi32'} library @param {string} name @param {number[]} args
     * @returns {any}
     */
    const api = (library, name, args)=>{
        const entry = host[library]?.(name);
        return entry ? entry.handler(args) : null;
    };

    /**
     * Guest memory for the length of `use`, which may answer later; `failed`
     * when there is none to be had.
     *
     * @template T
     * @param {number} bytes @param {(block: number) => T} use @param {T} failed
     * @returns {T}
     */
    const withBlock = (bytes, use, failed)=>{
        const block = host.allocate?.(bytes) ?? 0;
        if (block === 0)
        {
            return failed;
        }
        const release = ()=>host.release?.(block);
        let answer;
        try
        {
            answer = use(block);
        }
        catch (e){
            release();
            throw e;
        }
        return after(answer, (/** @type {any} */ settled)=>{
            release();
            return settled;
        });
    };

    /**
     * A status bar in the parent, its first part's text given; it places itself.
     *
     * @param {'A' | 'W'} width
     */
    const createStatusWindow = width=>({
        sig: `HWND CreateStatusWindow${width}(LONG style, LPC${width === 'W' ? 'W' : ''}STR `
            + 'lpszText, HWND hwndParent, UINT wID)',
        /** @param {number[]} args */
        handler: ([style, text, parent, id])=>
            withBlock((STATUSBAR_CLASS.length + 1) * 2, name=>{
                guest[width === 'W' ? 'writeWide' : 'writeAnsi'](name, STATUSBAR_CLASS);
                return api('user32', `CreateWindowEx${width}`, [0, name, wholeAddress(text),
                    style >>> 0, 0, 0, 0, 0, parent, id, 0, 0]);
            }, 0),
    });

    /**
     * An icon at a size: of a module, of the system (a number with no module) or of a file (a
     * name with none).
     *
     * @param {number} instance @param {number} name @param {number} cx @param {number} cy
     * @param {number} out
     */
    const loadIconOf = (instance, name, cx, cy, out)=>{
        guest.setPtr(out, 0);
        const text = wholeAddress(name) > 0xffff;
        const module = wholeAddress(instance) !== 0;
        if (wholeAddress(name) === 0 || (cx | 0) <= 0 || (cy | 0) <= 0)
        {
            return E_INVALIDARG;
        }
        return after(api('user32', 'LoadImageW', [instance, name, IMAGE_ICON, cx, cy,
            text && !module ? LR_LOADFROMFILE : 0]), (/** @type {number} */ loaded)=>{
            if ((loaded >>> 0) === 0)
            {
                // Windows answers so for a file and a name alike (misc.c).
                return HRESULT_NOT_FOUND;
            }
            // The system's own icon is shared: it is handed as it is, never copied.
            const shared = !module && !text;
            const icon = shared ? loaded
                : api('user32', 'CopyImage', [loaded, IMAGE_ICON, cx, cy, 0]) >>> 0;
            if (!shared)
            {
                api('user32', 'DestroyIcon', [loaded]);
            }
            guest.setPtr(out, icon);
            return icon === 0 ? E_OUTOFMEMORY : 0;
        });
    };

    /** When a drag list last scrolled. */
    let lastScroll = -Infinity;

    return {
        /**
         * A toolbar child of the window with the id given, told its button
         * structure's size, its image and button sizes where they are given,
         * the bitmap's images where there are any -- a module's resource, or
         * with no module a bitmap handle -- and its buttons. NULL when the
         * window could not be made.
         */
        CreateToolbarEx: {
            sig: 'HWND CreateToolbarEx(HWND hwnd, DWORD ws, UINT wID, int nBitmaps, '
                + 'HINSTANCE hBMInst, UINT_PTR wBMID, LPCTBBUTTON lpButtons, int iNumButtons, '
                + 'int dxButton, int dyButton, int dxBitmap, int dyBitmap, UINT uStructSize)',
            /** @param {number[]} args */
            handler: ([parent, style, id, bitmaps, instance, bitmapId, buttons, count,
                buttonX, buttonY, bitmapX, bitmapY, structSize])=>{
                if (!host.user32)
                {
                    host.divergence?.('CreateToolbarEx',
                        'no window manager to make a toolbar with');
                    return 0;
                }
                // The class's name, and a TBADDBITMAP after it on its alignment.
                const bitmap = TBADDBITMAP.at(guest.pointerSize);
                const name = Math.ceil((TOOLBAR_CLASS.length + 1) / 8) * 8;
                return withBlock(name + bitmap.SIZE, block=>{
                    guest.writeAnsi(block, TOOLBAR_CLASS);
                    const made = api('user32', 'CreateWindowExA', [0, block, 0,
                        (style | WS_CHILD) >>> 0, 0, 0, 100, 30, parent, id, 0, 0]);
                    return after(made, (/** @type {number} */ hwnd)=>{
                        if ((hwnd >>> 0) === 0)
                        {
                            return 0;
                        }
                        /** @param {number} message @param {number} wParam @param {number} lParam */
                        const send = (message, wParam, lParam)=>()=>api('user32', 'SendMessageA',
                            [hwnd, message, wParam, lParam]);
                        // HINST_COMMCTRL is -1, all ones at either width; a module is an address.
                        put(block + name, bitmap, 'hInst',
                            instance === -1 ? -1 : wholeAddress(instance));
                        put(block + name, bitmap, 'nID', bitmapId);
                        const steps = [send(TB_BUTTONSTRUCTSIZE, structSize >>> 0, 0)];
                        // Each pair is used when neither side is zero, -1 a
                        // side left as it is; the buttons' pair sizes the
                        // images too, and the buttons are those and their
                        // padding (Wine's toolbar test, test_createtoolbarex,
                        // records Windows answering so).
                        for (const [x, y] of [[bitmapX, bitmapY], [buttonX, buttonY]])
                        {
                            if ((x | 0) !== 0 && (y | 0) !== 0)
                            {
                                steps.push(send(TB_SETBITMAPSIZE, 0,
                                    ((y & 0xffff) << 16 | x & 0xffff) >>> 0));
                            }
                        }
                        if ((bitmaps | 0) > 0)
                        {
                            steps.push(send(TB_ADDBITMAP, bitmaps | 0, block + name));
                        }
                        if ((count | 0) > 0 && wholeAddress(buttons) !== 0)
                        {
                            steps.push(send(TB_ADDBUTTONSA, count | 0, wholeAddress(buttons)));
                        }
                        return after(steps.reduce((done, step)=>after(done, step),
                            /** @type {any} */ (0)), ()=>hwnd >>> 0);
                    });
                }, 0);
            },
        },

        /** The system's small icon size, or its large one. */
        LoadIconMetric: {
            sig: 'HRESULT LoadIconMetric(HINSTANCE hinst, PCWSTR pszName, int lims, HICON *phico)',
            /** @param {number[]} args */
            handler: ([instance, name, metric, out])=>{
                const sizes = ICON_METRICS[metric >>> 0];
                const [cx, cy] = sizes ? sizes.map(which=>api('user32', 'GetSystemMetrics',
                    [which]) ?? 0) : [0, 0];
                return loadIconOf(instance, name, cx, cy, out);
            },
        },
        LoadIconWithScaleDown: {
            sig: 'HRESULT LoadIconWithScaleDown(HINSTANCE hinst, PCWSTR pszName, int cx, int cy, '
                + 'HICON *phico)',
            /** @param {number[]} args */
            handler: ([instance, name, cx, cy, out])=>loadIconOf(instance, name, cx, cy, out),
        },

        ...Object.fromEntries(/** @type {const} */ (['A', 'W']).map(width=>
            [`CreateStatusWindow${width}`, createStatusWindow(width)])),

        /**
         * Ordinal 8. A module's bitmap resource with each colour a map names
         * replaced: the caller's COLORMAP pairs, or with none the button
         * colours (`DEFAULT_MAP`) made the system's. CMB_MASKED asks for
         * nothing this answer would draw differently and is not acted on.
         * NULL when the resource is not there.
         */
        CreateMappedBitmap: {
            sig: 'HBITMAP CreateMappedBitmap(HINSTANCE hInstance, INT_PTR idBitmap, UINT wFlags, '
                + 'LPCOLORMAP lpColorMap, int iNumMaps)',
            /** @param {number[]} args */
            handler: ([instance, id, , map, entries])=>{
                const bitmap = (api('user32', 'LoadImageA', [instance,
                    wholeAddress(Number(id)), IMAGE_BITMAP, 0, 0, 0]) ?? 0) >>> 0;
                if (bitmap === 0)
                {
                    return 0;
                }
                /** @type {[number, number][]} */
                const pairs = wholeAddress(map) !== 0 && (entries | 0) > 0
                    ? Array.from({ length: Math.min(entries | 0, MAX_MAP) }, (_, at)=>{
                        const pair = wholeAddress(map) + at * MAP.SIZE;
                        return [get(pair, MAP, 'from') & 0xffffff, get(pair, MAP, 'to') & 0xffffff];
                    })
                    : DEFAULT_MAP.map(([from, index])=>[from,
                        (api('user32', 'GetSysColor', [index]) ?? from) & 0xffffff]);
                if (!host.gdi32)
                {
                    host.divergence?.('CreateMappedBitmap',
                        'no gdi32 to reach the bits: the bitmap is not mapped');
                    return bitmap;
                }
                return withBlock(BITMAP.SIZE, info=>{
                    if ((api('gdi32', 'GetObjectA', [bitmap, BITMAP.SIZE, info]) ?? 0) === 0)
                    {
                        return bitmap;
                    }
                    const depth = get(info, BITMAP, 'bmBitsPixel');
                    const rowBytes = get(info, BITMAP, 'bmWidthBytes');
                    const across = get(info, BITMAP, 'bmWidth');
                    const size = rowBytes * Math.abs(get(info, BITMAP, 'bmHeight'));
                    if (depth !== 32 && depth !== 24)
                    {
                        host.divergence?.('CreateMappedBitmap',
                            `a ${depth}-bit bitmap's colours are not mapped`);
                        return bitmap;
                    }
                    return withBlock(size, bits=>{
                        api('gdi32', 'GetBitmapBits', [bitmap, size, bits]);
                        const pixels = guestFields(guest, bits, size);
                        const step = depth >>> 3;
                        for (let row = 0; row + rowBytes <= pixels.byteLength; row += rowBytes)
                        {
                            for (let at = row; at < row + across * step; at += step)
                            {
                                const rgb = pixels.getUint8(at + 2) | pixels.getUint8(at + 1) << 8
                                    | pixels.getUint8(at) << 16;
                                for (let i = 0; i < pairs.length; i++)
                                {
                                    if (pairs[i][0] === rgb)
                                    {
                                        const color = pairs[i][1];
                                        guest.set8(bits + at, color >>> 16);
                                        guest.set8(bits + at + 1, color >>> 8);
                                        guest.set8(bits + at + 2, color);
                                        break;
                                    }
                                }
                            }
                        }
                        api('gdi32', 'SetBitmapBits', [bitmap, size, bits]);
                        return bitmap;
                    }, bitmap);
                }, bitmap);
            },
        },

        /**
         * Ordinal 13. Would make a list box send its parent the drag-list
         * notifications as an item is dragged; the list box here sends none,
         * and the call fails as it does when the list box cannot be
         * subclassed, so a program knows its items will not be dragged.
         */
        MakeDragList: signed(
            'BOOL MakeDragList(HWND hLB)',
            refuse('MakeDragList', { argBytes: 4, answer: 0,
                why: 'a list box is not made a drag list: no drag notifications are sent' })),

        /**
         * Ordinal 14. The item of a list box under a point on the screen, or
         * -1. A point above or below the list, with bAutoScroll, scrolls it
         * one item that way -- no more often than every 200 ms, so a drag
         * held there scrolls at a pace -- and is still -1.
         */
        LBItemFromPt: {
            sig: 'int LBItemFromPt(HWND hLB, POINT pt, BOOL bAutoScroll)',
            /** @param {number[]} args */
            handler: ([list, x, y, scroll])=>{
                if (!host.user32)
                {
                    return -1;
                }
                /** @param {number} message @param {number} wParam @param {number} lParam */
                const send = (message, wParam, lParam)=>api('user32', 'SendMessageA',
                    [list, message, wParam, lParam]);
                const answer = withBlock(32, block=>{
                    putPoint(block, { x, y });
                    if (!api('user32', 'ScreenToClient', [list, block])
                        || !api('user32', 'GetClientRect', [list, block + 8]))
                    {
                        return -1;
                    }
                    const { x: px, y: py } = getPoint(block);
                    const { left, top, right, bottom } = getRect(block + 8);
                    const first = (send(LB_GETTOPINDEX, 0, 0) ?? 0) | 0;
                    const count = (send(LB_GETCOUNT, 0, 0) ?? 0) | 0;
                    if (px < left || px >= right || py < top || py >= bottom)
                    {
                        const now = host.now?.() ?? Date.now();
                        if ((scroll | 0) !== 0 && px >= left && px < right
                            && now - lastScroll >= SCROLL_INTERVAL)
                        {
                            const to = py < top ? first - 1 : first + 1;
                            if (to >= 0 && to < count)
                            {
                                lastScroll = now;
                                send(LB_SETTOPINDEX, to, 0);
                            }
                        }
                        return -1;
                    }
                    for (let index = Math.max(0, first); index < count; index++)
                    {
                        if (((send(LB_GETITEMRECT, index, block + 8) ?? -1) | 0) === -1)
                        {
                            return -1;
                        }
                        const { left: itemLeft, top: itemTop, right: itemRight,
                            bottom: itemBottom } = getRect(block + 8);
                        if (itemTop > bottom)
                        {
                            return -1;
                        }
                        if (px >= itemLeft && px < itemRight && py >= itemTop
                            && py < itemBottom)
                        {
                            return index;
                        }
                    }
                    return -1;
                }, -1);
                return answer;
            },
        },
    };
}
