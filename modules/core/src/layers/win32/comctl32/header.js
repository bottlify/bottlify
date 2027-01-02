/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The header control, `SysHeader32`.
 *
 * A row of column titles, each an item with a width, a text, a format and a
 * program's own data, laid out left to right in their display order - which
 * is not their index: an item keeps its index while HDM_SETORDERARRAY or a
 * drag moves where it shows. The control tells its parent before and after
 * an item changes (HDN_ITEMCHANGING, which the parent may refuse, and
 * HDN_ITEMCHANGED), and asks it for a text kept as LPSTR_TEXTCALLBACK
 * (HDN_GETDISPINFO). Which spelling those notifications use is the parent's
 * answer to WM_NOTIFYFORMAT, asked when the control is made.
 *
 * A list view in report view owns one and lays its columns out by it.
 */

import { sendDrawItem } from '../user32/owner-draw.js';
import { WM_CREATE, WM_PAINT, WM_PRINTCLIENT, WM_ERASEBKGND, COLOR_3DFACE, COLOR_BTNTEXT }
    from '../user32/controls.js';
import {
    CCM_GETUNICODEFORMAT, CCM_SETUNICODEFORMAT, notifiesWide, notifyWindow, sendNotify,
} from './notify.js';
import {
    HDHITTESTINFO, HDITEM, HDLAYOUT, NMCUSTOMDRAW, NMHDDISPINFO, NMHEADER, fieldsIn,
} from './structs.js';
import { userLayouts } from '../user32/structs.js';
import { RECT } from '../../../system/layout.js';
import { LPSTR_TEXTCALLBACK, MAX_TEXT, readText, textPointer, writeText } from './strings.js';
import { CCM_GETVERSION, CCM_SETVERSION, answerVersion } from './version.js';
import {
    EVENT_OBJECT_CREATE, EVENT_OBJECT_DESTROY, EVENT_OBJECT_REORDER, CHILDID_SELF, raiseEvent,
} from './winevents.js';
import { messageAddress, wholeAddress } from '../common/pointers.js';
import { afterWait } from '../after-wait.js';

/** The class name a program creates the control by. */
export const HEADER_CLASS = 'SysHeader32';

/** The atom spacing a build without a bridge gives the class's procedure. */
export const HEADER_ATOM = 0x8019;

const WM_SIZE = 0x0005;

const HDM_FIRST = 0x1200;
export const HDM = Object.freeze({
    GETITEMCOUNT: HDM_FIRST, INSERTITEMA: HDM_FIRST + 1, DELETEITEM: HDM_FIRST + 2,
    GETITEMA: HDM_FIRST + 3, SETITEMA: HDM_FIRST + 4, LAYOUT: HDM_FIRST + 5,
    HITTEST: HDM_FIRST + 6, GETITEMRECT: HDM_FIRST + 7, SETIMAGELIST: HDM_FIRST + 8,
    GETIMAGELIST: HDM_FIRST + 9, INSERTITEMW: HDM_FIRST + 10, GETITEMW: HDM_FIRST + 11,
    SETITEMW: HDM_FIRST + 12, ORDERTOINDEX: HDM_FIRST + 15, CREATEDRAGIMAGE: HDM_FIRST + 16,
    GETORDERARRAY: HDM_FIRST + 17, SETORDERARRAY: HDM_FIRST + 18,
    SETHOTDIVIDER: HDM_FIRST + 19, SETBITMAPMARGIN: HDM_FIRST + 20,
    GETBITMAPMARGIN: HDM_FIRST + 21, SETFILTERCHANGETIMEOUT: HDM_FIRST + 22,
    EDITFILTER: HDM_FIRST + 23, CLEARFILTER: HDM_FIRST + 24,
    GETITEMDROPDOWNRECT: HDM_FIRST + 25, GETOVERFLOWRECT: HDM_FIRST + 26,
    GETFOCUSEDITEM: HDM_FIRST + 27, SETFOCUSEDITEM: HDM_FIRST + 28,
});

export const HDI_WIDTH = 0x0001;
export const HDI_TEXT = 0x0002;
export const HDI_FORMAT = 0x0004;
export const HDI_LPARAM = 0x0008;
const HDI_BITMAP = 0x0010;
const HDI_IMAGE = 0x0020;
const HDI_DI_SETITEM = 0x0040;
export const HDI_ORDER = 0x0080;
const HDI_FILTER = 0x0100;
const HDI_STATE = 0x0200;
const HDF_RIGHT = 0x0001;
const HDF_CENTER = 0x0002;
const HDF_IMAGE = 0x0800;
const HDF_BITMAP = 0x2000;
export const HDF_STRING = 0x4000;
const HDF_OWNERDRAW = 0x8000;
const HDS_HIDDEN = 0x0008;

/** NM_CUSTOMDRAW, its stages and answers. */
const NM_CUSTOMDRAW = -12;
const CDDS_PREPAINT = 0x00001;
const CDDS_POSTPAINT = 0x00002;
const CDDS_ITEMPREPAINT = 0x10001;
const CDDS_ITEMPOSTPAINT = 0x10002;
const CDRF_SKIPDEFAULT = 0x04;
const CDRF_NOTIFYPOSTPAINT = 0x10;
const CDRF_NOTIFYITEMDRAW = 0x20;
/** An owner-drawn item (`owner-draw.js`). */
const ODT_HEADER = 100;
const ODA_DRAWENTIRE = 0x0001;

/** HDHITTESTINFO's flags. */
const HHT_NOWHERE = 0x0001;
const HHT_ONHEADER = 0x0002;
const HHT_ONDIVIDER = 0x0004;
const HHT_ABOVE = 0x0100;
const HHT_BELOW = 0x0200;
const HHT_TORIGHT = 0x0400;
const HHT_TOLEFT = 0x0800;
/** How far either side of a divider a point is on it. */
const DIVIDER_SLOP = 5;

const HDN_ITEMCHANGINGA = -300;
const HDN_ITEMCHANGEDA = -301;
const HDN_GETDISPINFOA = -309;
const HDN_ITEMCHANGINGW = -320;
const HDN_ITEMCHANGEDW = -321;
const HDN_GETDISPINFOW = -329;

/** The structure each message that points at one takes (`struct-messages.test.js`). */
export const HEADER_STRUCTURES = new Map([
    [HDM.INSERTITEMA, HDITEM], [HDM.INSERTITEMW, HDITEM], [HDM.GETITEMA, HDITEM],
    [HDM.GETITEMW, HDITEM], [HDM.SETITEMA, HDITEM], [HDM.SETITEMW, HDITEM],
    [HDM.LAYOUT, HDLAYOUT], [HDM.HITTEST, HDHITTESTINFO], [HDM.GETITEMRECT, RECT]]);

/** The room either side of a title, and above and below the font. */
const TEXT_MARGIN = 6;
const VERTICAL_BORDER = 4;
/** The bitmap margin, three edge widths, until HDM_SETBITMAPMARGIN. */
const BITMAP_MARGIN = 6;
const FILTER_TIMEOUT = 1000;
const DT_LEFT = 0x0000;
const DT_CENTER = 0x0001;
const DT_RIGHT = 0x0002;
const DT_VCENTER = 0x0004;
const DT_SINGLELINE = 0x0020;
const DT_END_ELLIPSIS = 0x8000;

/**
 * @typedef {Object} HeaderItem
 * @property {number} width
 * @property {string | null} text  null for LPSTR_TEXTCALLBACK
 * @property {boolean} hasText
 * @property {number} fmt
 * @property {number} lParam
 * @property {number} bitmap
 * @property {number} image
 * @property {number} type
 * @property {number} filter
 * @property {number} state
 */

/**
 * Builds the window procedure of a header control.
 *
 * @param {import('../user32/controls.js').ControlHost} host
 * @param {any} tk  The drawing helpers the system classes share.
 */
export function createHeaderProcedure(host, tk){
    const after = afterWait(host);
    const { guest } = host;
    const { get, put, getPoint, getInts, putInts, getRect, putRect } = fieldsIn(guest);
    const [ITEM, HIT, PLACE, TOLD, SHOWN, DRAWN] = [HDITEM, HDHITTESTINFO, HDLAYOUT, NMHEADER,
        NMHDDISPINFO, NMCUSTOMDRAW].map(layout=>layout.at(guest.pointerSize));
    const { WINDOWPOS } = userLayouts(guest.pointerSize);

    /** @param {any} record */
    const state = record=>{
        const held = tk.stateOf(record);
        /** @type {HeaderItem[]} */
        held.items ??= [];
        /** @type {number[]} order -> index */
        held.order ??= [];
        held.unicode ??= true;
        held.images ??= [0, 0, 0];
        held.bitmapMargin ??= BITMAP_MARGIN;
        held.filterTimeout ??= FILTER_TIMEOUT;
        held.focused ??= 0;
        return held;
    };

    /**
     * Sends WM_NOTIFY to whoever the control tells, the structure in guest
     * memory for as long as the message is answered.
     *
     * @param {any} record @param {number} code @param {number} size
     * @param {(block: number) => void} fill @param {unknown} thread
     * @param {(block: number, answer: number) => any} [read]
     */
    const notify = (record, code, size, fill, thread, read)=>sendNotify(host, record,
        notifyWindow(record), code, size, thread, fill, read);

    /**
     * Stores what an HDITEM sets on an item.
     *
     * @param {HeaderItem} item @param {number} info @param {boolean} wide
     */
    const store = (item, info, wide)=>{
        const mask = get(info, ITEM, 'mask');
        if (mask & HDI_WIDTH)
        {
            item.width = get(info, ITEM, 'cxy');
        }
        if (mask & HDI_FORMAT)
        {
            item.fmt = get(info, ITEM, 'fmt');
        }
        if (mask & HDI_TEXT)
        {
            const pointer = textPointer(get(info, ITEM, 'pszText'));
            item.hasText = true;
            item.text = pointer === LPSTR_TEXTCALLBACK ? null
                : pointer === 0 ? '' : readText(host, pointer, wide);
        }
        if (mask & HDI_LPARAM)
        {
            item.lParam = get(info, ITEM, 'lParam');
        }
        if (mask & HDI_BITMAP)
        {
            item.bitmap = get(info, ITEM, 'hbm');
        }
        if (mask & HDI_IMAGE)
        {
            item.image = get(info, ITEM, 'iImage');
        }
        if (mask & HDI_FILTER)
        {
            item.type = get(info, ITEM, 'type');
            item.filter = get(info, ITEM, 'pvFilter');
        }
        if (mask & HDI_STATE)
        {
            item.state = get(info, ITEM, 'state');
        }
    };

    /**
     * An item's text, asking the parent for a callback one. What the parent
     * answers is kept when it says HDI_DI_SETITEM.
     *
     * @param {any} record @param {number} index @param {unknown} thread
     * @returns {string | Promise<string>}
     */
    const textOf = (record, index, thread)=>{
        const held = state(record);
        const item = held.items[index];
        if (item.text !== null)
        {
            return item.text;
        }
        const wide = held.unicode;
        const room = MAX_TEXT;
        const buffer = host.allocate?.(room * 2) ?? 0;
        if (buffer === 0)
        {
            return '';
        }
        guest.fill(buffer, 0, 2);
        return after(notify(record, wide ? HDN_GETDISPINFOW : HDN_GETDISPINFOA, SHOWN.SIZE,
            block=>{
                put(block, SHOWN, 'iItem', index);
                put(block, SHOWN, 'mask', HDI_TEXT);
                put(block, SHOWN, 'pszText', buffer);
                put(block, SHOWN, 'cchTextMax', room);
                put(block, SHOWN, 'lParam', item.lParam);
            }, thread, block=>{
                const mask = get(block, SHOWN, 'mask');
                const pointer = textPointer(get(block, SHOWN, 'pszText'));
                const text = pointer === 0 || pointer === LPSTR_TEXTCALLBACK ? ''
                    : readText(host, pointer, wide);
                if (mask & HDI_DI_SETITEM)
                {
                    item.text = text;
                }
                return /** @type {any} */ (text);
            }), text=>{
            host.release?.(buffer);
            return /** @type {string} */ (/** @type {unknown} */ (text));
        });
    };

    /**
     * Fills an HDITEM's fields its mask asks for. A text is copied into the
     * program's buffer of cchTextMax characters.
     *
     * @param {any} record @param {number} index @param {number} info @param {boolean} wide
     * @param {unknown} thread
     */
    const fill = (record, index, info, wide, thread)=>{
        const held = state(record);
        const item = held.items[index];
        const mask = get(info, ITEM, 'mask');
        if (mask & HDI_WIDTH)
        {
            put(info, ITEM, 'cxy', item.width);
        }
        if (mask & HDI_FORMAT)
        {
            put(info, ITEM, 'fmt', item.fmt);
        }
        if (mask & HDI_LPARAM)
        {
            put(info, ITEM, 'lParam', item.lParam);
        }
        if (mask & HDI_BITMAP)
        {
            put(info, ITEM, 'hbm', item.bitmap);
        }
        if (mask & HDI_IMAGE)
        {
            put(info, ITEM, 'iImage', item.image);
        }
        if (mask & HDI_ORDER)
        {
            put(info, ITEM, 'iOrder', held.order.indexOf(index));
        }
        if (mask & HDI_FILTER)
        {
            put(info, ITEM, 'type', item.type);
            put(info, ITEM, 'pvFilter', item.filter);
        }
        if (mask & HDI_STATE)
        {
            put(info, ITEM, 'state', item.state);
        }
        if (!(mask & HDI_TEXT))
        {
            return 1;
        }
        return after(textOf(record, index, thread), text=>{
            writeText(host, textPointer(get(info, ITEM, 'pszText')), text, wide,
                get(info, ITEM, 'cchTextMax'));
            return 1;
        });
    };

    /** The item rectangles, in display order from the left. @param {any} record */
    const layout = record=>{
        const held = state(record);
        const height = host.clientSize(record).height;
        /** @type {{ left: number, top: number, right: number, bottom: number }[]} */
        const rects = [];
        let x = 0;
        for (const index of held.order)
        {
            const width = Math.max(0, held.items[index].width);
            rects[index] = { left: x, top: 0, right: x + width, bottom: height };
            x += width;
        }
        return rects;
    };

    /** The height a header of its font has. @param {any} record */
    const naturalHeight = record=>{
        if (record.style & HDS_HIDDEN)
        {
            return 0;
        }
        const { hdc } = host.contextOn(record);
        const height = hdc !== 0 && host.draw ? host.draw.measure(hdc, 'M').height : 16;
        host.endPaint(record, hdc);
        return height + VERTICAL_BORDER;
    };

    /**
     * NM_CUSTOMDRAW to the parent at one stage of painting, answered with
     * what more it wants to hear.
     *
     * @param {any} record @param {number} stage @param {number} hdc @param {any} box
     * @param {number} item @param {unknown} thread
     */
    const customDraw = (record, stage, hdc, box, item, thread)=>notify(record,
        NM_CUSTOMDRAW, DRAWN.SIZE, block=>{
            put(block, DRAWN, 'dwDrawStage', stage);
            put(block, DRAWN, 'hdc', hdc);
            putRect(block + DRAWN.rc, box);
            put(block, DRAWN, 'dwItemSpec', item);
        }, thread);

    /**
     * One item: handed to the parent with WM_DRAWITEM if it is owner-drawn,
     * else an edge and its title.
     *
     * @param {any} record @param {number} hdc @param {number} index @param {any} box
     * @param {unknown} thread
     */
    const paintItem = (record, hdc, index, box, thread)=>{
        const item = state(record).items[index];
        if (item.fmt & HDF_OWNERDRAW)
        {
            return sendDrawItem(host, notifyWindow(record), record, hdc, box, { type: ODT_HEADER,
                item: index, action: ODA_DRAWENTIRE, data: item.lParam }, thread);
        }
        tk.buttonEdge(hdc, box, false);
        const text = item.text ?? '';
        if (text !== '')
        {
            const align = item.fmt & HDF_CENTER ? DT_CENTER
                : item.fmt & HDF_RIGHT ? DT_RIGHT : DT_LEFT;
            tk.drawText(hdc, text, { left: box.left + TEXT_MARGIN, top: box.top,
                right: box.right - TEXT_MARGIN, bottom: box.bottom },
            align | DT_VCENTER | DT_SINGLELINE | DT_END_ELLIPSIS, tk.color(COLOR_BTNTEXT));
        }
        return 0;
    };

    /**
     * The face, then each item in display order, the parent told of each stage
     * it asked to hear of (NM_CUSTOMDRAW): before the whole, before and after
     * each item, after the whole.
     *
     * @param {any} record @param {number} hdc @param {any} rect @param {unknown} thread
     */
    const paint = (record, hdc, rect, thread)=>{
        const held = state(record);
        const draw = /** @type {any} */ (host.draw);
        draw.fill(hdc, rect, tk.color(COLOR_3DFACE));
        const rects = layout(record);
        return after(customDraw(record, CDDS_PREPAINT, hdc, rect, 0, thread), wants=>{
            const order = [...held.order];
            const step = (/** @type {number} */ at)=>{
                if (at >= order.length)
                {
                    return wants & CDRF_NOTIFYPOSTPAINT
                        ? customDraw(record, CDDS_POSTPAINT, hdc, rect, 0, thread) : 0;
                }
                const index = order[at];
                const box = rects[index];
                const asked = wants & CDRF_NOTIFYITEMDRAW
                    ? customDraw(record, CDDS_ITEMPREPAINT, hdc, box, index, thread)
                    : 0;
                return after(asked, answer=>{
                    const drawn = answer & CDRF_SKIPDEFAULT ? 0
                        : paintItem(record, hdc, index, box, thread);
                    return after(drawn, ()=>after(answer & CDRF_NOTIFYPOSTPAINT
                        ? customDraw(record, CDDS_ITEMPOSTPAINT, hdc, box, index, thread) : 0,
                    ()=>step(at + 1)));
                });
            };
            return step(0);
        });
    };

    /**
     * @param {any} record
     * @param {import('../user32/controls.js').ControlMessage} message
     * @param {unknown} [thread]
     */
    return (record, message, thread)=>{
        const held = state(record);
        const { wParam } = message;
        const lParam = messageAddress(message);
        switch (message.message)
        {
            case WM_CREATE: {
                return after(notifiesWide(host, record, thread), wide=>{
                    held.unicode = wide;
                    return tk.common(record, message, thread);
                });
            }
            case WM_ERASEBKGND:
                return 1;
            case WM_PAINT:
            case WM_PRINTCLIENT:
                return tk.painting(record, message, (/** @type {number} */ hdc, /** @type {any} */ rect)=>
                    paint(record, hdc, rect, thread));
            case WM_SIZE:
                host.invalidate(record);
                return 0;
            case HDM.GETITEMCOUNT:
                return held.items.length;
            case HDM.INSERTITEMA:
            case HDM.INSERTITEMW: {
                if (lParam === 0 || (wParam | 0) < 0 || get(lParam, ITEM, 'mask') === 0)
                {
                    return -1;
                }
                const wide = message.message === HDM.INSERTITEMW;
                const index = Math.min(wParam | 0, held.items.length);
                /** @type {HeaderItem} */
                const item = { width: 0, text: '', hasText: false, fmt: 0, lParam: 0, bitmap: 0,
                    image: 0, type: 0, filter: 0, state: 0 };
                store(item, lParam, wide);
                const mask = get(lParam, ITEM, 'mask');
                // An inserted item's kind follows what it was handed, whatever
                // its format said: a text makes it a string item, a bitmap a
                // bitmap one, an image an image one.
                item.fmt = mask & HDI_TEXT ? item.fmt | HDF_STRING : item.fmt & ~HDF_STRING;
                item.fmt = item.bitmap !== 0 ? item.fmt | HDF_BITMAP : item.fmt & ~HDF_BITMAP;
                if (mask & HDI_IMAGE)
                {
                    item.fmt |= HDF_IMAGE;
                }
                const asked = get(lParam, ITEM, 'iOrder');
                // An item takes the place in the display order it names, or
                // its index's; the indices at or past it move up by one.
                const order = mask & HDI_ORDER && asked >= 0 && asked <= held.items.length
                    ? asked : index;
                held.items.splice(index, 0, item);
                held.order = held.order.map((/** @type {number} */ i)=>(i >= index ? i + 1 : i));
                held.order.splice(order, 0, index);
                host.invalidate(record);
                // Accessibility hears of the item made (Wine's header tests,
                // insertItem sequence).
                return after(raiseEvent(host, record, EVENT_OBJECT_CREATE, index + 1, thread),
                    ()=>index);
            }
            case HDM.DELETEITEM: {
                const index = wParam | 0;
                if (index < 0 || index >= held.items.length)
                {
                    return 0;
                }
                held.items.splice(index, 1);
                held.order = held.order.filter((/** @type {number} */ i)=>i !== index)
                    .map((/** @type {number} */ i)=>(i > index ? i - 1 : i));
                host.invalidate(record);
                return after(raiseEvent(host, record, EVENT_OBJECT_DESTROY, index + 1, thread),
                    ()=>1);
            }
            case HDM.GETITEMA:
            case HDM.GETITEMW: {
                const index = wParam | 0;
                if (lParam === 0 || index < 0 || index >= held.items.length)
                {
                    return 0;
                }
                return fill(record, index, lParam, message.message === HDM.GETITEMW, thread);
            }
            case HDM.SETITEMA:
            case HDM.SETITEMW: {
                const index = wParam | 0;
                if (lParam === 0 || index < 0 || index >= held.items.length)
                {
                    return 0;
                }
                const wide = message.message === HDM.SETITEMW;
                // The parent reads the item in the spelling it asked for: one
                // handed in the other is copied over with its text converted.
                const mask = get(lParam, ITEM, 'mask');
                const textAt = textPointer(get(lParam, ITEM, 'pszText'));
                const convert = wide !== held.unicode && mask & HDI_TEXT
                    && textAt !== 0 && textAt !== LPSTR_TEXTCALLBACK;
                const copy = convert ? host.allocate?.(ITEM.SIZE + MAX_TEXT * 2) ?? 0 : 0;
                if (copy !== 0)
                {
                    guest.copy(copy, lParam, ITEM.SIZE);
                    writeText(host, copy + ITEM.SIZE, readText(host, textAt, wide),
                        held.unicode, MAX_TEXT);
                    put(copy, ITEM, 'pszText', copy + ITEM.SIZE);
                }
                const shown = copy !== 0 ? copy : lParam;
                const tell = (/** @type {number} */ codeA, /** @type {number} */ codeW)=>
                    notify(record, held.unicode ? codeW : codeA, TOLD.SIZE, block=>{
                        put(block, TOLD, 'iItem', index);
                        put(block, TOLD, 'pitem', shown);
                    }, thread);
                const done = (/** @type {number} */ answer)=>{
                    if (copy !== 0)
                    {
                        host.release?.(copy);
                    }
                    return answer;
                };
                return after(tell(HDN_ITEMCHANGINGA, HDN_ITEMCHANGINGW), refused=>{
                    if (refused !== 0)
                    {
                        return done(0);
                    }
                    store(held.items[index], lParam, wide);
                    if (mask & HDI_ORDER)
                    {
                        const to = get(lParam, ITEM, 'iOrder');
                        if (to >= 0 && to < held.items.length)
                        {
                            held.order = held.order.filter((/** @type {number} */ i)=>
                                i !== index);
                            held.order.splice(to, 0, index);
                        }
                    }
                    host.invalidate(record);
                    return after(tell(HDN_ITEMCHANGEDA, HDN_ITEMCHANGEDW), ()=>done(1));
                });
            }
            case HDM.GETITEMRECT: {
                const index = wParam | 0;
                if (lParam === 0 || index < 0 || index >= held.items.length)
                {
                    return 0;
                }
                const box = layout(record)[index];
                putRect(lParam, box);
                return 1;
            }
            case HDM.LAYOUT: {
                if (lParam === 0)
                {
                    return 0;
                }
                const rect = get(lParam, PLACE, 'prc');
                const position = get(lParam, PLACE, 'pwpos');
                if (rect === 0 || position === 0)
                {
                    return 0;
                }
                const room = getRect(rect);
                const height = Math.min(naturalHeight(record),
                    Math.max(0, room.bottom - room.top));
                Object.entries({ hwnd: record.hwnd, hwndInsertAfter: 0, x: room.left, y: room.top,
                    cx: room.right - room.left, cy: height, flags: 0 })
                    .forEach(([name, value])=>put(position, WINDOWPOS, name, value));
                putRect(rect, { ...room, top: room.top + height });
                return 1;
            }
            case HDM.HITTEST: {
                if (lParam === 0)
                {
                    return -1;
                }
                const { x, y } = getPoint(lParam + HIT.pt);
                const size = host.clientSize(record);
                let flags = 0;
                let found = -1;
                if (y < 0)
                {
                    flags |= HHT_ABOVE;
                }
                else if (y >= size.height)
                {
                    flags |= HHT_BELOW;
                }
                if (x < 0)
                {
                    flags |= HHT_TOLEFT;
                }
                else if (x >= size.width)
                {
                    flags |= HHT_TORIGHT;
                }
                if (flags === 0)
                {
                    const rects = layout(record);
                    for (const index of held.order)
                    {
                        const box = rects[index];
                        if (Math.abs(x - box.right) <= DIVIDER_SLOP)
                        {
                            flags = HHT_ONDIVIDER;
                            found = index;
                            break;
                        }
                        if (x >= box.left && x < box.right)
                        {
                            flags = HHT_ONHEADER;
                            found = index;
                        }
                    }
                    if (flags === 0)
                    {
                        flags = HHT_NOWHERE;
                    }
                }
                put(lParam, HIT, 'flags', flags);
                put(lParam, HIT, 'iItem', found);
                return found;
            }
            case HDM.ORDERTOINDEX: {
                const order = wParam | 0;
                return order >= 0 && order < held.order.length ? held.order[order] : order;
            }
            case HDM.GETORDERARRAY: {
                if (lParam === 0 || wParam >>> 0 !== held.items.length)
                {
                    return 0;
                }
                putInts(lParam, held.order);
                return 1;
            }
            case HDM.SETORDERARRAY: {
                const count = held.items.length;
                if (lParam === 0 || wParam >>> 0 !== count)
                {
                    return 0;
                }
                const order = getInts(lParam, count);
                if (order.some(i=>i < 0 || i >= count))
                {
                    return 0;
                }
                held.order = order;
                host.invalidate(record);
                return after(raiseEvent(host, record, EVENT_OBJECT_REORDER, CHILDID_SELF, thread),
                    ()=>1);
            }
            case HDM.SETIMAGELIST: {
                const which = wholeAddress(wParam);
                if (which > 2)
                {
                    return 0;
                }
                const previous = held.images[which];
                held.images[which] = lParam >>> 0;
                return previous;
            }
            case HDM.GETIMAGELIST:
                return held.images[wParam >>> 0] ?? 0;
            case HDM.SETBITMAPMARGIN: {
                const previous = held.bitmapMargin;
                held.bitmapMargin = wParam | 0;
                return previous;
            }
            case HDM.GETBITMAPMARGIN:
                return held.bitmapMargin;
            case HDM.SETFILTERCHANGETIMEOUT: {
                const previous = held.filterTimeout;
                held.filterTimeout = lParam | 0;
                return previous;
            }
            case HDM.SETHOTDIVIDER: {
                // wParam TRUE names a point in lParam, FALSE a divider by index:
                // the divider a point is nearest is the left edge of the item
                // whose middle it is left of, or the end of the row.
                if (wParam === 0)
                {
                    return lParam | 0;
                }
                const x = (lParam & 0xffff) << 16 >> 16;
                const rects = layout(record);
                const at = held.order.findIndex((/** @type {number} */ index)=>
                    x < (rects[index].left + rects[index].right) / 2);
                return at < 0 ? held.order.length : at;
            }
            case HDM.GETFOCUSEDITEM:
                return held.focused;
            case HDM.SETFOCUSEDITEM:
                held.focused = lParam | 0;
                return 1;
            case HDM.EDITFILTER:
            case HDM.CLEARFILTER:
            case HDM.CREATEDRAGIMAGE:
            case HDM.GETITEMDROPDOWNRECT:
            case HDM.GETOVERFLOWRECT:
                return 0;
            case CCM_SETUNICODEFORMAT: {
                const previous = held.unicode ? 1 : 0;
                held.unicode = wParam !== 0;
                return previous;
            }
            case CCM_GETUNICODEFORMAT:
                return held.unicode ? 1 : 0;
            case CCM_SETVERSION:
            case CCM_GETVERSION:
                return answerVersion(record, held, message.message, wParam);
            default:
                return tk.common(record, message, thread);
        }
    };
}
