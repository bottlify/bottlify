/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A menu while a person chooses from it: one loop on the caller's thread, for a window's bar and
 * for TrackPopupMenu. The owner holds the mouse, each open popup is a window of its own, and
 * the owner is told what is opened and chosen as Windows tells it.
 */

import { decodeAnsi } from '../kernel32/locale.js';
import { sendDrawItem, measureItem } from './owner-draw.js';
import { isSeparator, layOutPopup, paintPopup } from './menu-popup.js';

const WM_QUIT = 0x0012;
const WM_ERASEBKGND = 0x0014;
const WM_PAINT = 0x000f;
const WM_PRINTCLIENT = 0x0318;
const WM_MOUSEACTIVATE = 0x0021;
const WM_KEYDOWN = 0x0100;
const WM_KEYUP = 0x0101;
const WM_CHAR = 0x0102;
const WM_SYSKEYDOWN = 0x0104;
const WM_SYSKEYUP = 0x0105;
const WM_SYSCHAR = 0x0106;
const WM_COMMAND = 0x0111;
const WM_INITMENU = 0x0116;
const WM_INITMENUPOPUP = 0x0117;
const WM_MENUSELECT = 0x011f;
const WM_MENUCHAR = 0x0120;
const WM_ENTERIDLE = 0x0121;
const WM_UNINITMENUPOPUP = 0x0125;
const WM_MENUCOMMAND = 0x0126;
const WM_ENTERMENULOOP = 0x0211;
const WM_EXITMENULOOP = 0x0212;
const MN_GETHMENU = 0x01e1;
const MA_NOACTIVATE = 3;
const MSGF_MENU = 2;

const WM_MOUSEMOVE = 0x0200;
const WM_NCMOUSEMOVE = 0x00a0;
/** The left and right buttons' messages, by how far each is from the mouse's move. */
const PRESSED = new Set([1, 3, 4, 6]);
const RELEASED = new Set([2, 5]);
const LAST_BUTTON = 0x0d;

const VK_RETURN = 0x0d;
const VK_MENU = 0x12;
const VK_ESCAPE = 0x1b;
const VK_END = 0x23;
const VK_HOME = 0x24;
const VK_LEFT = 0x25;
const VK_UP = 0x26;
const VK_RIGHT = 0x27;
const VK_DOWN = 0x28;
const VK_F10 = 0x79;

/** The keys that move through a menu, choose from it or leave it. */
const KEYS = new Set([VK_RETURN, VK_MENU, VK_ESCAPE, VK_END, VK_HOME, VK_LEFT, VK_UP, VK_RIGHT,
    VK_DOWN, VK_F10]);

const MF_GRAYED = 0x0003;
const MF_POPUP = 0x0010;
const MF_HILITE = 0x0080;
const MF_MOUSESELECT = 0x8000;
const MNS_NOTIFYBYPOS = 0x08000000;
const MNC_CLOSE = 1;
const MNC_EXECUTE = 2;
const MNC_SELECT = 3;

const TPM_CENTERALIGN = 0x0004;
const TPM_RIGHTALIGN = 0x0008;
const TPM_VCENTERALIGN = 0x0010;
const TPM_BOTTOMALIGN = 0x0020;
const TPM_NONOTIFY = 0x0080;
const TPM_RETURNCMD = 0x0100;

const ODT_MENU = 1;
const ODA_DRAWENTIRE = 1;
const ODS_SELECTED = 1;
const WS_EX_TOPMOST = 0x0008;
const WS_EX_TOOLWINDOW = 0x0080;
const WS_POPUP = 0x80000000;
const SW_SHOWNOACTIVATE = 4;
const DT_RIGHT = 0x0002;
const DT_VCENTER = 0x0004;
const DT_SINGLELINE = 0x0020;

const ERROR_INVALID_WINDOW_HANDLE = 1400;
const ERROR_INVALID_MENU_HANDLE = 1401;
const ERROR_POPUP_ALREADY_ACTIVE = 1446;

/** The class of a popup's window. */
export const POPUP_CLASS = '#32768';

/** @typedef {import('./frame.js').Rect} Rect */

/**
 * A menu open: its window, or the owner's bar; `rects` on the screen's axes from `x`, `y`.
 *
 * @typedef {{ menu: any, hwnd: number, bar: boolean, x: number, y: number,
 *     layout: { rects: Rect[], width: number, height: number }, selected: number,
 *     lit?: any }} Level  `lit`, the item hilited
 */

/** @typedef {{ rects: Rect[], width: number, height: number }} Layout */
/** @typedef {(record: any) => { x: number, y: number, layout: Layout } | null} BarOf */

/**
 * What the loop needs of the window manager: `controls`, the system controls' host; `take`, the
 * next message as GetMessage takes it, or nothing yet; `bar`, a window's bar on the screen;
 * `laidOut`, told how a popup is shown, for whoever asks once it is not; `lineHeight`, the system
 * font's, which an item the program measures begins with.
 */

/**
 * @typedef {{ host: any, controls: any, toolkit: any, live: (hwnd: number) => any,
 *     menuOf: (handle: number) => any, submenuOf: (item: any) => any, bar: BarOf,
 *     laidOut: (menu: any, layout: Layout) => void, lineHeight: () => number,
 *     take: (thread: unknown) => any, threadId: (thread: unknown) => number | null,
 *     filter: (message: any, code: number, thread: unknown) => any, deliver: Function,
 *     translate: Function, repaintBar: (of: any) => any }} TrackingHost
 */

/** The text of WM_CHAR's character. @param {number} code @param {boolean} unicode */
export const letterOf = (code, unicode)=>(unicode ? String.fromCharCode(code & 0xffff)
    : decodeAnsi(Uint8Array.of(code & 0xff)));

/** @param {TrackingHost} given */
export function createMenuTracking(given){
    const { host, controls, toolkit, live, menuOf, submenuOf } = given;
    const { take, deliver, translate, filter } = given;
    /** The popups open, by their windows. @type {Map<number, Level>} */
    const open = new Map();
    /** The menu being tracked. @type {{ ended: boolean, owner: number,
     *     holding: boolean, popup: boolean } | null} */
    let active = null;

    /** @typedef {(size: { width: number, height: number }) => { x: number, y: number }} Place */
    /**
     * Follows a menu until something is chosen or it is dismissed: `start`, the item of the
     * bar pressed, or `typed`, the letter a key opened it with, or none; `place`, where a
     * popup of the size goes. Answers the command, or 0, and whether there was any to choose.
     *
     * @param {any} owner  The window told of it. @param {any} menu
     * @param {{ bar?: boolean, start?: number, typed?: string, flags?: number,
     *     place?: Place }} how
     * @param {unknown} thread @returns {Promise<{ id: number, empty: boolean }>}
     */
    const follow = async(owner, menu, how, thread)=>{
        const { bar = false, start = -1, flags = 0 } = how;
        const tracked = { ended: false, owner: owner.hwnd, holding: false, popup: !bar };
        active = tracked;
        /** @type {Level[]} */
        const levels = [];
        /** @type {{ menu: any, index: number } | null} */
        let chosen = null;
        let empty = true;
        const screen = host.screen ?? { width: 640, height: 480 };
        /** @param {number} message @param {number} wParam @param {number} lParam */
        const say = async(message, wParam, lParam)=>((flags & TPM_NONOTIFY) !== 0
            || !live(owner.hwnd) ? 0 : await controls.send(owner.hwnd, message, wParam >>> 0,
                lParam, thread));

        /** @param {any} item */
        const usable = item=>!isSeparator(item) && ((item.state ?? 0) & MF_GRAYED) === 0;

        /** Draws a level anew. @param {Level} level */
        const redraw = async level=>{
            if (level.bar)
            {
                await given.repaintBar(owner);
                return;
            }
            const record = live(level.hwnd);
            if (record)
            {
                controls.invalidate(record);
            }
        };

        /**
         * The level's chosen item hilited, as GetMenuState says of it, and the one before no
         * more.
         *
         * @param {Level} level @param {any} item
         */
        const light = (level, item)=>{
            if (level.lit)
            {
                level.lit.state &= ~MF_HILITE;
            }
            level.lit = item;
            if (item)
            {
                item.state = (item.state ?? 0) | MF_HILITE;
            }
        };

        /** Closes the levels past the first `count`. @param {number} count */
        const closeTo = async count=>{
            while (levels.length > count)
            {
                const level = levels[levels.length - 1];
                light(level, null);
                if (level.hwnd !== 0)
                {
                    open.delete(level.hwnd);
                    await controls.destroy(level.hwnd);
                    // Its window is still named as it is told (GetMenuBarInfo), though gone.
                    await say(WM_UNINITMENUPOPUP, level.menu.handle, 0);
                }
                levels.pop();
            }
        };

        /**
         * Moves a level's choice, what was open under the one before closed.
         *
         * @param {number} depth @param {number} index @param {boolean} [mouse]
         */
        const select = async(depth, index, mouse = false)=>{
            const level = levels[depth];
            if (!level || level.selected === index)
            {
                return;
            }
            await closeTo(depth + 1);
            level.selected = index;
            const item = level.menu.items[index];
            light(level, item);
            await redraw(level);
            if (item)
            {
                const submenu = item.submenu !== 0;
                await say(WM_MENUSELECT, ((item.type ?? 0) | (item.state ?? 0) | MF_HILITE
                    | (submenu ? MF_POPUP : 0) | (mouse ? MF_MOUSESELECT : 0)) << 16
                    | (submenu ? index : item.id) & 0xffff, level.menu.handle);
            }
        };

        /**
         * Opens a popup where `place` puts it, the program told first: it may fill it then.
         *
         * @param {any} shown @param {number} index  Its item's, in the menu it hangs from.
         * @param {Place} place
         */
        const openPopup = async(shown, index, place)=>{
            await say(WM_INITMENUPOPUP, shown.handle, index);
            if (shown.items.length === 0)
            {
                return;
            }
            /** @type {Map<any, { width: number, height: number }>} */
            const sizes = new Map();
            for (const item of shown.items)
            {
                if (((item.type ?? 0) & 0x0100) !== 0)
                {
                    sizes.set(item, await measureItem(controls, owner.hwnd, { id: 0 },
                        { type: ODT_MENU, item: item.id, width: 0, height: given.lineHeight(),
                            data: item.data ?? 0 }, thread));
                }
                else if ((item.bitmap ?? 0) !== 0)
                {
                    const shape = host.draw?.bitmapShape?.(item.bitmap);
                    if (shape)
                    {
                        sizes.set(item, shape);
                    }
                }
            }
            const layout = layOutPopup(shown.items, text=>host.draw?.measure(0, text).width
                ?? text.length * 8, item=>sizes.get(item) ?? null, screen.height);
            given.laidOut(shown, layout);
            const { x, y } = place(layout);
            const at = { x: Math.max(0, Math.min(x, screen.width - layout.width)),
                y: Math.max(0, Math.min(y, screen.height - layout.height)) };
            const hwnd = await controls.popup(POPUP_CLASS, { ...at, width: layout.width,
                height: layout.height }, owner.hwnd, WS_EX_TOPMOST | WS_EX_TOOLWINDOW, WS_POPUP,
            thread);
            if (hwnd === 0)
            {
                host.divergence?.('TrackPopupMenu', 'a popup menu\'s window could not be made',
                    'loss');
                return;
            }
            const level = { menu: shown, hwnd, bar: false, ...at, layout, selected: -1 };
            levels.push(level);
            open.set(hwnd, level);
            await controls.show(hwnd, SW_SHOWNOACTIVATE);
        };

        /** Opens what hangs from an item. @param {number} depth @param {number} index */
        const enter = async(depth, index)=>{
            const level = levels[depth];
            const item = level?.menu.items[index];
            const submenu = item && ((item.state ?? 0) & MF_GRAYED) === 0 ? submenuOf(item)
                : null;
            if (!submenu || levels.length > depth + 1)
            {
                return;
            }
            const rect = level.layout.rects[index];
            await openPopup(submenu, index, ({ width })=>{
                if (level.bar)
                {
                    return { x: level.x + rect.left, y: level.y + rect.bottom };
                }
                // Beside its item, on the left where the right has no room.
                const right = level.x + rect.right;
                return { x: right + width > screen.width ? level.x + rect.left - width : right,
                    y: level.y + rect.top - 3 };
            });
        };

        /** What is under a point: the topmost level there, and its item or -1. */
        const under = (/** @type {number} */ x, /** @type {number} */ y)=>{
            for (let depth = levels.length - 1; depth >= 0; depth--)
            {
                const { layout, x: left, y: top } = levels[depth];
                if (x >= left && x < left + layout.width && y >= top && y < top + layout.height)
                {
                    return { depth, index: layout.rects.findIndex(rect=>x - left >= rect.left
                        && x - left < rect.right && y - top >= rect.top && y - top < rect.bottom) };
                }
            }
            return null;
        };

        /** Chooses an item, or opens what hangs from it. */
        const choose = async(/** @type {number} */ depth, /** @type {number} */ index)=>{
            const item = levels[depth]?.menu.items[index];
            if (!item || !usable(item))
            {
                return;
            }
            if (item.submenu !== 0)
            {
                await select(depth, index);
                await enter(depth, index);
                return;
            }
            chosen = { menu: levels[depth].menu, index };
            tracked.ended = true;
        };

        /** The first item from `from` on that a choice can stand on, going `by`. */
        const next = (/** @type {Level} */ level, /** @type {number} */ from,
            /** @type {number} */ by)=>
        {
            const { items } = level.menu;
            for (let step = 0; step < items.length; step++)
            {
                const index = (from + step * by + items.length * 2) % items.length;
                if (!isSeparator(items[index]))
                {
                    return index;
                }
            }
            return -1;
        };

        /** The neighbour in the bar, opened where one was. @param {number} by */
        const along = async by=>{
            const [first] = levels;
            if (!first.bar)
            {
                return;
            }
            const wasOpen = levels.length > 1;
            const index = next(first, first.selected + by, by);
            await select(0, index);
            if (wasOpen)
            {
                await enter(0, index);
                await select(1, levels[1] ? next(levels[1], 0, 1) : -1);
            }
        };

        /** @param {number} pressed */
        const key = async pressed=>{
            const depth = levels.length - 1;
            const level = levels[depth];
            const { selected } = level;
            switch (pressed)
            {
                case VK_ESCAPE:
                    tracked.ended = depth === 0;
                    await closeTo(Math.max(1, depth));
                    return;
                case VK_MENU:
                case VK_F10:
                    tracked.ended = true;
                    return;
                case VK_RETURN:
                    await choose(depth, selected);
                    if (levels.length > depth + 1)
                    {
                        await select(depth + 1, next(levels[depth + 1], 0, 1));
                    }
                    tracked.ended ||= selected < 0;
                    return;
                case VK_HOME:
                    await select(depth, next(level, 0, 1));
                    return;
                case VK_END:
                    await select(depth, next(level, -1, -1));
                    return;
                case VK_LEFT:
                case VK_RIGHT: {
                    const by = pressed === VK_RIGHT ? 1 : -1;
                    if (!level.bar && by > 0 && level.menu.items[selected]?.submenu)
                    {
                        await enter(depth, selected);
                        await select(depth + 1, levels[depth + 1]
                            ? next(levels[depth + 1], 0, 1) : -1);
                        return;
                    }
                    if (by < 0 && depth > (levels[0].bar ? 1 : 0))
                    {
                        await closeTo(depth);
                        return;
                    }
                    await along(by);
                    return;
                }
                case VK_UP:
                case VK_DOWN: {
                    if (level.bar)
                    {
                        await enter(depth, selected);
                        await select(1, levels[1] ? next(levels[1], 0, 1) : -1);
                        return;
                    }
                    const by = pressed === VK_DOWN ? 1 : -1;
                    await select(depth, next(level, selected < 0 && by < 0 ? -1 : selected + by,
                        by));
                    break;
                }
                default:
            }
        };

        /** A letter: the item it is underlined in, else what the program says of it. */
        const letter = async(/** @type {string} */ typed)=>{
            const depth = levels.length - 1;
            const { menu: shown } = levels[depth];
            const wanted = typed.toLowerCase();
            const index = shown.items.findIndex((/** @type {any} */ item)=>
                /&([^&])/.exec(String(item.text ?? '').replace(/&&/g, ''))?.[1].toLowerCase()
                    === wanted);
            if (index >= 0)
            {
                await select(depth, index);
                await key(VK_RETURN);
                // A gray one is not chosen, and the menu is over all the same.
                tracked.ended ||= !usable(shown.items[index]);
                return;
            }
            const answer = await say(WM_MENUCHAR, (levels[depth].bar ? 0 : MF_POPUP) << 16
                | typed.charCodeAt(0), shown.handle) >>> 0;
            const [what, item] = [answer >>> 16, answer & 0xffff];
            if (what === MNC_CLOSE)
            {
                tracked.ended = true;
            }
            else if (what === MNC_EXECUTE || what === MNC_SELECT)
            {
                await select(depth, item);
                await (what === MNC_EXECUTE ? choose(depth, item) : 0);
            }
        };

        /** Gives the mouse back, before the popups close. */
        const letGo = async()=>{
            tracked.holding = false;
            await (controls.capture() === owner.hwnd ? controls.releaseCapture(thread) : 0);
        };

        /** The bar's item pressed, its popup open. @param {number} index */
        const pressed = async index=>{
            await select(0, index, true);
            await enter(0, index);
        };

        /** The bar opened by a key: its first item chosen, or the letter's opened. @param {string} typed */
        const keyed = async typed=>{
            if (typed === '')
            {
                await select(0, next(levels[0], 0, 1));
                return;
            }
            await letter(typed);
            tracked.ended ||= levels[0].selected < 0;
        };

        /**
         * A message of the mouse's. One that leaves the menu ends it, and is the program's.
         *
         * @param {any} entry @param {number} kind  How far it is from the mouse's move.
         */
        const mouse = async(entry, kind)=>{
            const spot = under(entry.x | 0, entry.y | 0);
            if (PRESSED.has(kind))
            {
                if (!spot)
                {
                    tracked.ended = true;
                    await letGo();
                    host.queue.post({ ...entry, hwnd: 0, message: WM_MOUSEMOVE + kind });
                    return;
                }
                if (levels[spot.depth].bar && levels.length > 1
                    && levels[0].selected === spot.index)
                {
                    tracked.ended = true;
                    return;
                }
                await select(spot.depth, spot.index, true);
                await enter(spot.depth, spot.index);
                return;
            }
            if (RELEASED.has(kind))
            {
                await (spot && spot.index >= 0 ? choose(spot.depth, spot.index) : 0);
                return;
            }
            if (kind === 0 && spot && spot.index >= 0
                && levels[spot.depth].selected !== spot.index)
            {
                const wasOpen = levels.length > 1 || !levels[0].bar;
                await select(spot.depth, spot.index, true);
                await (wasOpen ? enter(spot.depth, spot.index) : 0);
            }
        };

        if (bar)
        {
            owner.barTracked = { popup: ()=>levels[1]?.hwnd ?? 0,
                selected: ()=>levels[0]?.selected ?? -1 };
        }
        await say(WM_ENTERMENULOOP, bar ? 0 : 1, 0);
        // From here to its release the mouse is the menu's: the program cannot take it.
        tracked.holding = true;
        await controls.setCapture(owner.hwnd, thread);
        await say(WM_INITMENU, menu.handle, 0);
        try
        {
            // The program may have given it up already, told that it begins.
            if (tracked.ended)
            {
                empty = false;
            }
            else if (!live(owner.hwnd))
            {
                // Destroyed as it was told: there is nobody to show a menu for.
            }
            else if (bar)
            {
                const placed = given.bar(owner);
                if (placed)
                {
                    levels.push({ menu, hwnd: 0, bar: true, ...placed, selected: -1 });
                    await (how.typed === undefined ? pressed(start) : keyed(how.typed));
                }
            }
            else
            {
                await openPopup(menu, 0, how.place ?? (()=>({ x: 0, y: 0 })));
            }
            empty &&= levels.length === 0;
            let idleTold = false;
            while (!tracked.ended && levels.length > 0 && live(owner.hwnd)
                && controls.capture() === owner.hwnd)
            {
                const entry = await take(thread);
                if (!entry)
                {
                    if (!idleTold)
                    {
                        idleTold = true;
                        await say(WM_ENTERIDLE, MSGF_MENU, levels[levels.length - 1].hwnd);
                        continue;
                    }
                    await host.idle();
                    continue;
                }
                const { message } = entry;
                if (message === WM_QUIT)
                {
                    host.queue.postQuit(entry.wParam | 0, given.threadId(thread));
                    break;
                }
                const client = message >= WM_MOUSEMOVE && message <= WM_MOUSEMOVE + LAST_BUTTON;
                const frame = message >= WM_NCMOUSEMOVE && message <= WM_NCMOUSEMOVE + LAST_BUTTON;
                const typed = message >= WM_KEYDOWN && message <= WM_SYSCHAR + 1;
                if ((client || frame || typed) && await filter(entry, MSGF_MENU, thread))
                {
                    continue;
                }
                if (client || frame)
                {
                    await mouse(entry, message - (client ? WM_MOUSEMOVE : WM_NCMOUSEMOVE));
                }
                else if (message === WM_CHAR || message === WM_SYSCHAR)
                {
                    const typedText = letterOf(entry.wParam, entry.unicode);
                    await (typedText > ' ' && typedText !== '\x7f' ? letter(typedText) : 0);
                }
                else if (message === WM_KEYDOWN || message === WM_SYSKEYDOWN)
                {
                    // A key of the menu's own is no character: only the others are letters.
                    await (KEYS.has(entry.wParam & 0xff) ? key(entry.wParam & 0xff)
                        : translate(entry));
                }
                else if (message !== WM_KEYUP && message !== WM_SYSKEYUP)
                {
                    await deliver(entry, thread);
                }
                idleTold = false;
            }
        }
        finally
        {
            await letGo();
            await closeTo(0);
            active = null;
            if (bar)
            {
                await (live(owner.hwnd) ? given.repaintBar(owner) : 0);
            }
            await (empty ? 0 : say(WM_MENUSELECT, 0xffff0000, 0));
            await say(WM_EXITMENULOOP, bar ? 0 : 1, 0);
            if (bar)
            {
                owner.barTracked = null;
            }
        }
        if (!chosen)
        {
            return { id: 0, empty };
        }
        const { menu: from, index } = /** @type {{ menu: any, index: number }} */ (chosen);
        const { id } = from.items[index];
        if ((flags & TPM_RETURNCMD) === 0 && live(owner.hwnd))
        {
            const byPosition = ((menu.style ?? 0) & MNS_NOTIFYBYPOS) !== 0;
            host.queue.post(byPosition
                ? { hwnd: owner.hwnd, message: WM_MENUCOMMAND, wParam: index, lParam: from.handle }
                : { hwnd: owner.hwnd, message: WM_COMMAND, wParam: id & 0xffff, lParam: 0 });
        }
        return { id, empty };
    };

    /** Whether there is nobody to choose, which is said. @param {string} api */
    const nobody = api=>{
        if (host.unattended)
        {
            host.divergence?.(api,
                'nobody to choose from a menu, the run is unattended: dismissed');
        }
        return host.unattended === true;
    };

    return {
        /**
         * The class's window procedure.
         *
         * @param {any} record @param {any} message @param {unknown} thread
         * @returns {number | Promise<number>}
         */
        procedure(record, message, thread){
            const level = open.get(record.hwnd);
            switch (message.message)
            {
                case WM_PAINT:
                case WM_PRINTCLIENT:
                    return toolkit.painting(record, message, (/** @type {number} */ hdc)=>{
                        if (!level)
                        {
                            return 0;
                        }
                        const { layout, menu } = level;
                        toolkit.buttonEdge(hdc, { left: 0, top: 0, right: layout.width,
                            bottom: layout.height }, false);
                        const { draw } = host;
                        return paintPopup({ color: toolkit.color,
                            fill: (rect, color)=>draw.fill(hdc, rect, color),
                            label: (text, rect, color, right)=>toolkit.drawText(hdc, text, rect,
                                DT_VCENTER | DT_SINGLELINE | (right ? DT_RIGHT : 0), color),
                            bitmap: (bitmap, rect)=>draw.bitmap(hdc, rect.left, rect.top, bitmap,
                                rect.right - rect.left, rect.bottom - rect.top),
                            own: (item, rect, selected)=>sendDrawItem(controls, record.owner
                                || record.parent, { hwnd: menu.handle, id: 0 }, hdc, rect,
                            { type: ODT_MENU, item: item.id, action: ODA_DRAWENTIRE,
                                state: (item.state ?? 0) & MF_GRAYED
                                    | (selected ? ODS_SELECTED : 0), data: item.data ?? 0 },
                            thread),
                        }, menu.items, layout, level.selected);
                    });
                case WM_ERASEBKGND:
                    return 1;
                case WM_MOUSEACTIVATE:
                    return MA_NOACTIVATE;
                case MN_GETHMENU:
                    return level?.menu.handle ?? 0;
                default:
                    return controls.defWindowProc(record, message, thread);
            }
        },

        /**
         * A press on a window's bar. Answers once the menu is gone.
         *
         * @param {any} record @param {{ x: number, y: number }} point  On the screen.
         * @param {unknown} thread @returns {number | Promise<number>}
         */
        press(record, point, thread){
            const menu = menuOf(record.menu);
            const placed = menu && !active ? given.bar(record) : null;
            if (!placed)
            {
                return 0;
            }
            const start = placed.layout.rects.findIndex(rect=>point.x - placed.x >= rect.left
                && point.x - placed.x < rect.right && point.y - placed.y >= rect.top
                && point.y - placed.y < rect.bottom);
            return start < 0 ? 0 : follow(record, menu, { bar: true, start }, thread).then(()=>0);
        },

        /**
         * SC_KEYMENU: a window's bar followed from the keyboard, its first item chosen and
         * closed, or the one of the letter typed open.
         *
         * @param {any} record @param {string} typed  The letter, or none.
         * @param {unknown} thread @returns {number | Promise<number>}
         */
        keys(record, typed, thread){
            const menu = menuOf(record.menu);
            if (!menu || active || !given.bar(record) || nobody('SC_KEYMENU'))
            {
                return 0;
            }
            return menu.items.length === 0 ? 0
                : follow(record, menu, { bar: true, typed }, thread).then(()=>0);
        },

        /**
         * TrackPopupMenu: the command with TPM_RETURNCMD, else whether it was shown.
         *
         * @param {number} handle @param {number} flags @param {number} x @param {number} y
         * @param {number} hwnd @param {unknown} thread
         * @returns {number | Promise<number>}
         */
        popup(handle, flags, x, y, hwnd, thread){
            const menu = menuOf(handle);
            const owner = live(hwnd);
            if (!menu || !owner || active)
            {
                host.setLastError?.(!menu ? ERROR_INVALID_MENU_HANDLE
                    : !owner ? ERROR_INVALID_WINDOW_HANDLE : ERROR_POPUP_ALREADY_ACTIVE);
                return 0;
            }
            if (nobody('TrackPopupMenu'))
            {
                return 0;
            }
            host.setLastError?.(0);
            return follow(owner, menu, { flags, place: ({ width, height })=>({
                x: (flags & TPM_RIGHTALIGN) !== 0 ? x - width
                    : (flags & TPM_CENTERALIGN) !== 0 ? x - (width >> 1) : x,
                y: (flags & TPM_BOTTOMALIGN) !== 0 ? y - height
                    : (flags & TPM_VCENTERALIGN) !== 0 ? y - (height >> 1) : y }) }, thread)
                .then(({ id, empty })=>((flags & TPM_RETURNCMD) !== 0 ? id : empty ? 0 : 1));
        },

        /** WM_CANCELMODE to a window: the menu it owns is over. @param {number} hwnd */
        cancel(hwnd){
            if (active?.owner === hwnd)
            {
                active.ended = true;
            }
        },

        /** Where a menu is shown as a popup, or null. @param {any} menu */
        popupOf: menu=>[...open.values()].find(level=>level.menu === menu) ?? null,

        /** The menu that has the mouse: its owner, and whether it is no bar's. */
        holder: ()=>(active?.holding ? active : null),

        /** EndMenu: the menu being tracked is over. */
        end(){
            if (active)
            {
                active.ended = true;
            }
        },
    };
}
