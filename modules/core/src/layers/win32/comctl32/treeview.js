/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The tree view, `SysTreeView32`.
 *
 * A list with a shape: every item may hold children, and the rows a program
 * sees are the ones on the path of expansions from the roots down. That shape
 * is the whole reason the control exists -- an installer's component list, a
 * registry editor, a folder pane -- and everything else serves it: the indent
 * that shows depth, the lines and the [+] / [-] buttons that show and change
 * the expansions, the check boxes a component list stores its "selected" in,
 * and the notifications that tell the parent the shape or the selection moved.
 *
 * Items are named to the program by handles this control hands out on insert
 * and takes back everywhere else. Text is kept here unless the item was
 * inserted with LPSTR_TEXTCALLBACK, in which case every read of it asks the
 * parent first, through TVN_GETDISPINFO, because the parent is the one that
 * knows it. Images are the one thing not drawn: an image list here holds
 * handles rather than pixels, so a row leaves the space an image would take
 * and says once that nothing went in it.
 *
 * Telling the parent is WM_NOTIFY, not WM_COMMAND: the notification carries a
 * structure the parent reads (and for TVN_GETDISPINFO writes), so it lives in
 * guest memory for the length of the message and nowhere longer.
 */

import {
    WM_PAINT, WM_PRINTCLIENT, WM_ERASEBKGND, WM_KEYDOWN, WM_CHAR, WM_SETFOCUS, WM_KILLFOCUS,
    WM_LBUTTONDOWN, WM_LBUTTONDBLCLK, WM_VSCROLL,
    COLOR_WINDOW, COLOR_WINDOWTEXT, COLOR_HIGHLIGHT, COLOR_HIGHLIGHTTEXT,
    COLOR_GRAYTEXT, COLOR_BTNTEXT, COLOR_3DFACE,
    SB_THUMBTRACK, pointOf, scrolledBy,
} from '../user32/controls.js';
import {
    CCM_GETUNICODEFORMAT, CCM_SETUNICODEFORMAT, NF_REQUERY, NFR_ANSI, NFR_UNICODE, NMHDR,
    WM_NOTIFYFORMAT, notifiesWide, notifyWindow,
} from './notify.js';
import { LPSTR_TEXTCALLBACK, readText, textPointer, writeText } from './strings.js';
import {
    NMTREEVIEW, NMTVDISPINFO, NMTVITEMCHANGE, TVHITTESTINFO, TVINSERTSTRUCT, TVITEM, TVSORTCB,
    fieldsIn,
} from './structs.js';
import { messageAddress } from '../common/pointers.js';
import { stableSort } from './stable-sort.js';
import { createLabelEditing } from './label-edit.js';
import { afterWait } from '../after-wait.js';

/** The class name a program creates the control by. */
export const TREEVIEW_CLASS = 'SysTreeView32';

/** The atom spacing a build without a bridge gives the class's procedure. */
export const TREEVIEW_ATOM = 0x8011;

/** Styles. */
export const TVS_HASBUTTONS = 0x0001;
export const TVS_HASLINES = 0x0002;
export const TVS_LINESATROOT = 0x0004;
export const TVS_SHOWSELALWAYS = 0x0020;
export const TVS_CHECKBOXES = 0x0100;

/** Messages, numbered off TVM_FIRST. */
const TVM_FIRST = 0x1100;
export const TVM_INSERTITEMA = TVM_FIRST + 0;
export const TVM_DELETEITEM = TVM_FIRST + 1;
export const TVM_EXPAND = TVM_FIRST + 2;
export const TVM_GETCOUNT = TVM_FIRST + 5;
const TVM_GETINDENT = TVM_FIRST + 6;
const TVM_SETINDENT = TVM_FIRST + 7;
export const TVM_GETIMAGELIST = TVM_FIRST + 8;
export const TVM_SETIMAGELIST = TVM_FIRST + 9;
export const TVM_GETNEXTITEM = TVM_FIRST + 10;
export const TVM_SELECTITEM = TVM_FIRST + 11;
export const TVM_GETITEMA = TVM_FIRST + 12;
export const TVM_SETITEMA = TVM_FIRST + 13;
export const TVM_EDITLABELA = TVM_FIRST + 14;
export const TVM_GETEDITCONTROL = TVM_FIRST + 15;
export const TVM_GETVISIBLECOUNT = TVM_FIRST + 16;
export const TVM_HITTEST = TVM_FIRST + 17;
export const TVM_SORTCHILDREN = TVM_FIRST + 19;
export const TVM_ENSUREVISIBLE = TVM_FIRST + 20;
const TVM_SORTCHILDRENCB = TVM_FIRST + 21;
export const TVM_ENDEDITLABELNOW = TVM_FIRST + 22;
export const TVM_INSERTITEMW = TVM_FIRST + 50;
export const TVM_GETITEMW = TVM_FIRST + 62;
export const TVM_SETITEMW = TVM_FIRST + 63;
export const TVM_EDITLABELW = TVM_FIRST + 65;
export const TVM_SETBKCOLOR = TVM_FIRST + 29;
export const TVM_SETTEXTCOLOR = TVM_FIRST + 30;
export const TVM_GETBKCOLOR = TVM_FIRST + 31;
export const TVM_GETTEXTCOLOR = TVM_FIRST + 32;
export const TVM_SETSCROLLTIME = TVM_FIRST + 33;
export const TVM_GETSCROLLTIME = TVM_FIRST + 34;
const TVM_SETINSERTMARKCOLOR = TVM_FIRST + 37;
const TVM_GETINSERTMARKCOLOR = TVM_FIRST + 38;
export const TVM_GETITEMSTATE = TVM_FIRST + 39;
const TVM_SETLINECOLOR = TVM_FIRST + 40;
export const TVM_GETLINECOLOR = TVM_FIRST + 41;
/** A colour the tree takes from the system: -1 for text and background. */
const SYSTEM_COLOR = 0xffffffff;
const CLR_DEFAULT = 0xff000000;

/** TVITEM masks. */
export const TVIF_TEXT = 0x0001;
const TVIF_IMAGE = 0x0002;
export const TVIF_PARAM = 0x0004;
export const TVIF_STATE = 0x0008;
const TVIF_SELECTEDIMAGE = 0x0020;
export const TVIF_CHILDREN = 0x0040;

/** TVITEM state bits. */
export const TVIS_SELECTED = 0x0002;
export const TVIS_EXPANDED = 0x0020;
const TVIS_EXPANDEDONCE = 0x0040;
export const TVIS_STATEIMAGEMASK = 0xf000;

/** Insert-after positions. */
const TVI_ROOT = 0xffff0000;
/** TVITEM.mask's flag for a valid hItem, which is all a deleted item is said to have. */
const TVIF_HANDLE = 0x0010;
/** The window message a tree hands its items to the parent for the last time on. */
const WM_CREATE = 0x0001;
const WM_DESTROY = 0x0002;
const WM_COMMAND = 0x0111;
const TVI_FIRST = 0xffff0001;
const TVI_LAST = 0xffff0002;
const TVI_SORT = 0xffff0003;

/** TVM_EXPAND actions. */
const TVE_COLLAPSE = 0x0001;
const TVE_EXPAND = 0x0002;
const TVE_TOGGLE = 0x0003;

/** TVM_GETNEXTITEM relations. */
const TVGN_ROOT = 0;
const TVGN_NEXT = 1;
const TVGN_PREVIOUS = 2;
const TVGN_PARENT = 3;
const TVGN_CHILD = 4;
const TVGN_FIRSTVISIBLE = 5;
const TVGN_NEXTVISIBLE = 6;
const TVGN_PREVIOUSVISIBLE = 7;
const TVGN_CARET = 9;

/** TVM_SETIMAGELIST / TVM_GETIMAGELIST kinds; normal is the default branch. */
const TVSIL_STATE = 2;

/** Notifications to the parent. */
export const WM_NOTIFY = 0x004e;
export const NM_CLICK = -2;
export const NM_DBLCLK = -3;
const TVN_FIRST = -400;
export const TVN_SELCHANGINGA = TVN_FIRST - 1;
export const TVN_SELCHANGEDA = TVN_FIRST - 2;
/** Version 6 only, and only the W spelling is ever sent (Wine's treeview test). */
export const TVN_ITEMCHANGINGW = TVN_FIRST - 17;
export const TVN_ITEMCHANGEDW = TVN_FIRST - 19;
export const TVN_GETDISPINFOA = TVN_FIRST - 3;
export const TVN_ITEMEXPANDINGA = TVN_FIRST - 5;
export const TVN_ITEMEXPANDEDA = TVN_FIRST - 6;
export const TVN_DELETEITEMA = TVN_FIRST - 9;
export const TVN_BEGINLABELEDITA = TVN_FIRST - 10;
export const TVN_ENDLABELEDITA = TVN_FIRST - 11;

/** The Unicode spelling of each notification that has two. @type {Map<number, number>} */
const WIDE_CODES = new Map([[TVN_SELCHANGINGA, TVN_FIRST - 50], [TVN_SELCHANGEDA, TVN_FIRST - 51],
    [TVN_GETDISPINFOA, TVN_FIRST - 52], [TVN_ITEMEXPANDINGA, TVN_FIRST - 54],
    [TVN_ITEMEXPANDEDA, TVN_FIRST - 55], [TVN_DELETEITEMA, TVN_FIRST - 58],
    [TVN_BEGINLABELEDITA, TVN_FIRST - 59], [TVN_ENDLABELEDITA, TVN_FIRST - 60]]);

/** The structure each message that points at one takes (`struct-messages.test.js`). */
export const TREEVIEW_STRUCTURES = new Map([
    [TVM_INSERTITEMA, TVINSERTSTRUCT], [TVM_INSERTITEMW, TVINSERTSTRUCT],
    [TVM_GETITEMA, TVITEM], [TVM_GETITEMW, TVITEM], [TVM_SETITEMA, TVITEM], [TVM_SETITEMW, TVITEM],
    [TVM_HITTEST, TVHITTESTINFO], [TVM_SORTCHILDRENCB, TVSORTCB]]);

/** Virtual keys the tree acts on. */
const VK_SPACE = 0x20;
const VK_LEFT = 0x25;
const VK_UP = 0x26;
const VK_RIGHT = 0x27;
const VK_DOWN = 0x28;
const VK_ADD = 0x6b;
const VK_SUBTRACT = 0x6d;

/** The width of a scroll bar reserved at the right when the rows overflow. */
const SCROLLBAR = 16;
/** The characters a parent is given room for when it is asked an item's text. */
const CALLBACK_ROOM = 260;
/** Pixels of indent per level of depth, until TVM_SETINDENT says otherwise. */
const DEFAULT_INDENT = 16;
/** The [+] / [-] button and the check box, and the gap after each. */
const BUTTON = 9;
const CHECK = 13;
const GAP = 3;
/** TVHT_ flags: where a point falls, against the row it is in. */
const TVHT_NOWHERE = 0x0001;
const TVHT_ONITEMLABEL = 0x0004;
const TVHT_ONITEMINDENT = 0x0008;
const TVHT_ONITEMBUTTON = 0x0010;
const TVHT_ONITEMRIGHT = 0x0020;
const TVHT_ONITEMSTATEICON = 0x0040;
const TVHT_ABOVE = 0x0100;
const TVHT_BELOW = 0x0200;
const TVHT_TORIGHT = 0x0400;
const TVHT_TOLEFT = 0x0800;

/**
 * @typedef {import('../user32/controls.js').ControlHost} ControlHost
 * @typedef {import('../user32/controls.js').ControlMessage} ControlMessage
 * @typedef {import('../user32/controls.js').Rect} Rect
 */

/**
 * Builds the window procedure of a tree view.
 *
 * @param {ControlHost} host
 * @param {any} tk  The drawing helpers the system classes share.
 * @param {import('./updown.js').Subclassing} [subclassing]  comctl32's
 *     SetWindowSubclass, which a label's edit is hooked with.
 * @returns {(record: any, message: ControlMessage, thread?: unknown)
 *     => number | Promise<number>}
 */
export function createTreeViewProcedure(host, tk, subclassing){
    const after = afterWait(host);
    const labels = createLabelEditing(host, tk, subclassing);
    const { guest } = host;
    const { get, put, getPoint } = fieldsIn(guest);
    const [ITEM, INSERT, HIT, SORT, HEADER, CHANGE, DISPLAY, ITEM_CHANGE] = [TVITEM,
        TVINSERTSTRUCT, TVHITTESTINFO, TVSORTCB, NMHDR, NMTREEVIEW, NMTVDISPINFO, NMTVITEMCHANGE]
        .map(layout=>layout.at(guest.pointerSize));

    /**
     * @typedef {Object} TreeNode
     * @property {number} handle
     * @property {number} parent
     * @property {number[]} children
     * @property {string} text
     * @property {boolean} textCallback
     * @property {number} param
     * @property {number} image
     * @property {number} selectedImage
     * @property {number} state
     * @property {number} childrenCount
     * @property {boolean} expanded
     */

    /** @param {any} record */
    const state = record=>{
        const held = tk.stateOf(record);
        held.nodes ??= new Map();
        held.roots ??= [];
        held.next ??= 1;
        held.caret ??= 0;
        held.top ??= 0;
        // The colours a program sets; -1 (and the lines' CLR_DEFAULT) is the
        // system's (Wine's treeview test_get_set_*color).
        held.colors ??= { bk: SYSTEM_COLOR, text: SYSTEM_COLOR, line: CLR_DEFAULT, insertMark: 0 };
        held.scrollTime ??= 0;
        held.indent ??= DEFAULT_INDENT;
        held.lists ??= { normal: 0, state: 0 };
        held.unicode ??= false;
        return held;
    };

    /** @param {any} record @param {number} handle @returns {TreeNode | null} */
    const node = (record, handle)=>state(record).nodes.get(handle >>> 0) ?? null;

    /** @param {any} record */
    const disabled = record=>(record.style & 0x08000000) !== 0;

    /**
     * The rows on show: the roots and, under each expanded item, its children,
     * depth first, in the order they were inserted.
     *
     * @param {any} record
     * @returns {{ item: TreeNode, depth: number }[]}
     */
    const rows = record=>{
        const held = state(record);
        /** @type {{ item: TreeNode, depth: number }[]} */
        const out = [];
        /** @param {number[]} siblings @param {number} depth */
        const walk = (siblings, depth)=>{
            for (const handle of siblings)
            {
                const item = held.nodes.get(handle);
                if (!item)
                {
                    continue;
                }
                out.push({ item, depth });
                if (item.expanded)
                {
                    walk(item.children, depth + 1);
                }
            }
        };
        walk(held.roots, 0);
        return out;
    };

    /** @param {any} record @param {TreeNode} item */
    const siblingsOf = (record, item)=>(item.parent === 0
        ? state(record).roots
        : node(record, item.parent)?.children ?? []);

    /** The row height, measured through a context on the window itself. @param {any} record */
    const measureHeight = record=>{
        if (!host.draw)
        {
            return 16;
        }
        const { hdc } = host.contextOn(record);
        const measured = hdc !== 0 ? host.draw.measure(hdc, 'M') : null;
        host.endPaint(record, hdc);
        return measured ? measured.height : 16;
    };

    /** A row's text width, measured the same way. @param {any} record @param {string} text */
    const measureWidth = (record, text)=>{
        if (!host.draw)
        {
            return 8 * text.length;
        }
        const { hdc } = host.contextOn(record);
        const measured = hdc !== 0 ? host.draw.measure(hdc, text) : null;
        host.endPaint(record, hdc);
        return measured ? measured.width : 8 * text.length;
    };

    /** How many rows fit the client area. @param {any} record */
    const fitting = record=>{
        const height = measureHeight(record);
        const area = tk.clientRect(record);
        return Math.max(1,
            Math.floor((area.bottom - area.top) / Math.max(1, height)));
    };

    /**
     * Moves the first visible row, clamped to what there is to show.
     *
     * @param {any} record @param {number} pos
     */
    const setTop = (record, pos)=>{
        const held = state(record);
        const ceiling = Math.max(0, rows(record).length - fitting(record));
        const next = Math.max(0, Math.min(ceiling, pos));
        if (next !== held.top)
        {
            held.top = next;
            host.invalidate(record);
        }
    };

    /**
     * Writes a TVITEM for an item at an address, as the notifications carry one: what it is,
     * its text aside.
     *
     * @param {number} at @param {TreeNode} item
     */
    const writeItem = (at, item)=>{
        put(at, ITEM, 'mask', TVIF_HANDLE | TVIF_STATE | TVIF_PARAM | TVIF_IMAGE
            | TVIF_SELECTEDIMAGE | TVIF_CHILDREN);
        put(at, ITEM, 'hItem', item.handle);
        put(at, ITEM, 'state', item.state);
        put(at, ITEM, 'stateMask', TVIS_STATEIMAGEMASK | TVIS_SELECTED);
        put(at, ITEM, 'iImage', item.image);
        put(at, ITEM, 'iSelectedImage', item.selectedImage);
        put(at, ITEM, 'cChildren', item.childrenCount);
        put(at, ITEM, 'lParam', item.param);
    };

    /**
     * Tells the parent something happened, handing it a structure in guest
     * memory, zeroed and then filled, for the length of the message.
     *
     * The buffer is kept per control and reused, not freed when the parent
     * returns: a parent is entitled to hold the NMHDR it was handed for as
     * long as it is still inside the notification, and a block handed back to
     * the allocator can be given to someone else and rewritten under it.
     *
     * @param {any} record @param {number} code  The ANSI one where there are two.
     * @param {number} size @param {(at: number) => void} fill @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const notify = (record, code, size, fill, thread)=>{
        if (!notifyWindow(record) || !host.allocate)
        {
            return 0;
        }
        const held = state(record);
        if ((held.notifySize ?? 0) < size)
        {
            if (held.notifyAddress)
            {
                host.release?.(held.notifyAddress);
            }
            held.notifyAddress = host.allocate(size);
            held.notifySize = size;
        }
        const address = held.notifyAddress;
        if (!address)
        {
            return 0;
        }
        guest.fill(address, 0, size);
        fill(address);
        return tell(record, code, address, thread);
    };

    /**
     * WM_NOTIFY with a structure already laid out, its NMHDR written.
     *
     * @param {any} record @param {number} code @param {number} address @param {unknown} [thread]
     */
    const tell = (record, code, address, thread)=>{
        put(address, HEADER, 'hwndFrom', record.hwnd);
        put(address, HEADER, 'idFrom', record.id & 0xffff);
        put(address, HEADER, 'code', state(record).unicode ? WIDE_CODES.get(code) ?? code : code);
        return host.send(notifyWindow(record), WM_NOTIFY, record.id & 0xffff, address, thread);
    };
    /** A notification that is its header alone. @param {any} record @param {number} code
     *  @param {unknown} [thread] */
    const tellPlain = (record, code, thread)=>notify(record, code, HEADER.SIZE, ()=>{}, thread);

    /**
     * Tells the parent something of an item's text with an NMTVDISPINFO, whose
     * buffer holds `text` (null for no text at all) and which the parent may write
     * into or point at a text of its own: that text is read back once it answered.
     * Null where nobody is there to tell or no memory.
     *
     * @param {any} record @param {number} code @param {TreeNode} item
     * @param {string | null} text @param {unknown} [thread]
     * @returns {Promise<{ answer: number, text: string } | null>}
     */
    const tellText = async(record, code, item, text, thread)=>{
        const wide = state(record).unicode;
        const size = DISPLAY.SIZE + CALLBACK_ROOM * (wide ? 2 : 1);
        const address = notifyWindow(record) ? host.allocate?.(size) ?? 0 : 0;
        if (address === 0)
        {
            return null;
        }
        guest.fill(address, 0, size);
        const asked = address + DISPLAY.item;
        writeItem(asked, item);
        if (text !== null)
        {
            // The text buffer sits just past the structure, in the same block.
            put(asked, ITEM, 'mask', get(asked, ITEM, 'mask') | TVIF_TEXT);
            put(asked, ITEM, 'pszText', address + DISPLAY.SIZE);
            put(asked, ITEM, 'cchTextMax', CALLBACK_ROOM);
            writeText(host, address + DISPLAY.SIZE, text, wide, CALLBACK_ROOM);
        }
        const answer = await tell(record, code, address, thread);
        const pointer = textPointer(get(asked, ITEM, 'pszText'));
        const given = pointer === 0 || pointer === LPSTR_TEXTCALLBACK ? ''
            : readText(host, pointer, wide, CALLBACK_ROOM);
        host.release?.(address);
        return { answer, text: given };
    };

    /**
     * Asks the parent for an item's text, TVN_GETDISPINFO, and keeps it, so a
     * paint never has to wait on it.
     *
     * @param {any} record @param {TreeNode} item @param {unknown} [thread]
     * @returns {Promise<string>}
     */
    const askDispInfo = async(record, item, thread)=>{
        const told = await tellText(record, TVN_GETDISPINFOA, item, '', thread);
        item.text = told?.text ?? item.text;
        return item.text;
    };

    /**
     * Reads the TVITEM an insert or a set handed in, into a fresh item or onto
     * an existing one, honouring the mask.
     *
     * @param {any} record @param {number} address @param {boolean} wide
     * @param {TreeNode} [into]
     * @returns {TreeNode}
     */
    const readItem = (record, address, wide, into)=>{
        const held = state(record);
        const item = into ?? {
            handle: held.next++,
            parent: 0,
            children: [],
            text: '',
            textCallback: false,
            param: 0,
            // Image 0 until one is named, not I_IMAGECALLBACK (Wine's
            // treeview test_fillroot).
            image: 0,
            selectedImage: 0,
            state: 0,
            childrenCount: 0,
            expanded: false,
        };
        const mask = get(address, ITEM, 'mask');
        if ((mask & TVIF_TEXT) !== 0)
        {
            const pointer = textPointer(get(address, ITEM, 'pszText'));
            if (pointer === LPSTR_TEXTCALLBACK)
            {
                item.textCallback = true;
            }
            else if (pointer !== 0)
            {
                item.text = readText(host, pointer, wide, 0x10000);
                item.textCallback = false;
            }
        }
        if ((mask & TVIF_PARAM) !== 0)
        {
            item.param = get(address, ITEM, 'lParam');
        }
        if ((mask & TVIF_IMAGE) !== 0)
        {
            item.image = get(address, ITEM, 'iImage');
        }
        if ((mask & TVIF_SELECTEDIMAGE) !== 0)
        {
            item.selectedImage = get(address, ITEM, 'iSelectedImage');
        }
        if ((mask & TVIF_STATE) !== 0)
        {
            const bits = get(address, ITEM, 'stateMask');
            item.state = (item.state & ~bits) | (get(address, ITEM, 'state') & bits);
        }
        if ((mask & TVIF_CHILDREN) !== 0)
        {
            item.childrenCount = get(address, ITEM, 'cChildren');
        }
        return item;
    };

    /**
     * Places a new item among its siblings, honouring the insert-after the
     * program named.
     *
     * @param {any} record @param {TreeNode} item @param {number} parent
     * @param {number} afterFlag
     */
    const place = (record, item, parent, afterFlag)=>{
        const held = state(record);
        item.parent = parent >>> 0;
        const siblings = parent === 0 ? held.roots : node(record, parent)?.children;
        if (!siblings)
        {
            return;
        }
        if (afterFlag === TVI_FIRST)
        {
            siblings.unshift(item.handle);
        }
        else if (afterFlag === TVI_SORT)
        {
            const at = siblings.findIndex(/** @param {number} each */ each=>{
                const other = held.nodes.get(each);
                return other ? textOrder(other.text, item.text) > 0 : false;
            });
            siblings.splice(at === -1 ? siblings.length : at, 0, item.handle);
        }
        else if (afterFlag !== TVI_LAST && afterFlag !== TVI_ROOT
            && siblings.indexOf(afterFlag >>> 0) !== -1)
        {
            siblings.splice(siblings.indexOf(afterFlag >>> 0) + 1, 0, item.handle);
        }
        else
        {
            siblings.push(item.handle);
        }
        held.nodes.set(item.handle, item);
        if (item.parent !== 0)
        {
            const parentNode = node(record, item.parent);
            if (parentNode)
            {
                parentNode.childrenCount = Math.max(1, parentNode.childrenCount);
            }
        }
    };

    /**
     * The order of two items' texts the tree sorts by, TVI_SORT and
     * TVM_SORTCHILDREN alike: without case.
     *
     * @param {string} a @param {string} b
     */
    const textOrder = (a, b)=>{
        const left = a.toLowerCase();
        const right = b.toLowerCase();
        return left < right ? -1 : left > right ? 1 : 0;
    };

    /**
     * Puts a list of siblings in the order a comparison of their items
     * answers, in place; TRUE once done.
     *
     * @param {any} record @param {number[]} siblings
     * @param {(a: TreeNode, b: TreeNode) => number | Promise<number>} order
     */
    const sortChildren = (record, siblings, order)=>{
        const items = siblings.map(handle=>/** @type {TreeNode} */ (node(record, handle)));
        return stableSort(items, order).then(sorted=>{
            siblings.splice(0, siblings.length, ...sorted.map(item=>item.handle));
            host.invalidate(record);
            return 1;
        });
    };

    /** @param {any} record @param {number} handle  Removes an item and its subtree. */
    const remove = (record, handle)=>{
        const held = state(record);
        const item = node(record, handle);
        if (!item)
        {
            return;
        }
        for (const child of [...item.children])
        {
            remove(record, child);
        }
        const siblings = siblingsOf(record, item);
        const at = siblings.indexOf(item.handle);
        if (at !== -1)
        {
            siblings.splice(at, 1);
        }
        held.nodes.delete(item.handle);
        if (held.caret === item.handle)
        {
            held.caret = 0;
        }
    };

    /**
     * Deletes an item and its subtree, telling the parent of each with
     * TVN_DELETEITEM -- children before their parent, each while it is still
     * in the tree -- as the control does: the notification is where a program
     * frees what its lParam holds, and a program that is never told keeps the
     * data, or a pointer into a library it has since unloaded.
     *
     * @param {any} record @param {number} handle @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const deleteItem = (record, handle, thread)=>{
        const item = node(record, handle);
        if (!item)
        {
            return 1;
        }
        const children = [...item.children];
        /** @param {number} index @returns {number | Promise<number>} */
        const next = index=>{
            if (index < children.length)
            {
                return after(deleteItem(record, children[index], thread), ()=>next(index + 1));
            }
            return after(notify(record, TVN_DELETEITEMA, CHANGE.SIZE, at=>{
                // TVC_UNKNOWN, and of the old item only its handle and lParam.
                put(at + CHANGE.itemOld, ITEM, 'mask', TVIF_HANDLE | TVIF_PARAM);
                put(at + CHANGE.itemOld, ITEM, 'hItem', item.handle);
                put(at + CHANGE.itemOld, ITEM, 'lParam', item.param);
            }, thread), ()=>{
                remove(record, item.handle);
                host.invalidate(record);
                return 1;
            });
        };
        return next(0);
    };

    /**
     * Deletes every item, each told to the parent.
     *
     * @param {any} record @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const deleteAll = (record, thread)=>{
        const held = state(record);
        const roots = [...held.roots];
        /** @param {number} index @returns {number | Promise<number>} */
        const next = index=>{
            if (index < roots.length)
            {
                return after(deleteItem(record, roots[index], thread), ()=>next(index + 1));
            }
            held.caret = 0;
            held.top = 0;
            host.invalidate(record);
            return 1;
        };
        return next(0);
    };

    /**
     * Sends a selection change through the parent: SELCHANGING first, and only
     * if the parent did not refuse it, the move and SELCHANGED.
     *
     * @param {any} record @param {number} handle @param {unknown} [thread]
     */
    const select = (record, handle, thread)=>{
        // TRUE once the item is the caret, already or now; FALSE when the
        // parent refused (Wine's treeview test_expandnotify, TVM_SELECTITEM).
        const held = state(record);
        if (held.caret === (handle >>> 0))
        {
            return 1;
        }
        const from = node(record, held.caret);
        const to = node(record, handle);
        /** @param {number} at */
        const fill = at=>{
            if (from)
            {
                writeItem(at + CHANGE.itemOld, from);
            }
            if (to)
            {
                writeItem(at + CHANGE.itemNew, to);
            }
        };
        return after(notify(record, TVN_SELCHANGINGA, CHANGE.SIZE, fill, thread), refused=>{
            if ((refused | 0) !== 0)
            {
                return 0;
            }
            held.caret = handle >>> 0;
            return after(selectState(record, from, false, thread),
                ()=>after(selectState(record, to, true, thread), ()=>{
                    host.invalidate(record);
                    return after(notify(record, TVN_SELCHANGEDA, CHANGE.SIZE, fill, thread),
                        ()=>1);
                }));
        });
    };

    /**
     * An item's TVIS_SELECTED set or cleared. Version 6 asks the parent first
     * with TVN_ITEMCHANGINGW, which can keep the state as it is, and tells it
     * after with TVN_ITEMCHANGEDW; the caret moves either way (Wine's treeview
     * test_select_item, hBlockChange).
     *
     * @param {any} record @param {TreeNode | null | undefined} item @param {boolean} on
     * @param {unknown} [thread]
     * @returns {number | Promise<number>}
     */
    const selectState = (record, item, on, thread)=>{
        if (!item)
        {
            return 0;
        }
        const next = on ? item.state | TVIS_SELECTED : item.state & ~TVIS_SELECTED;
        if ((record.controlsVersion ?? 5) < 6)
        {
            item.state = next;
            return 0;
        }
        const before = item.state;
        /** @param {number} at */
        const fill = at=>{
            put(at, ITEM_CHANGE, 'uChanged', TVIF_STATE);
            put(at, ITEM_CHANGE, 'hItem', item.handle);
            put(at, ITEM_CHANGE, 'uStateNew', next);
            put(at, ITEM_CHANGE, 'uStateOld', before);
            put(at, ITEM_CHANGE, 'lParam', item.param);
        };
        return after(notify(record, TVN_ITEMCHANGINGW, ITEM_CHANGE.SIZE, fill, thread), kept=>{
            if ((kept | 0) !== 0)
            {
                return 0;
            }
            item.state = next;
            return notify(record, TVN_ITEMCHANGEDW, ITEM_CHANGE.SIZE, fill, thread);
        });
    };

    /**
     * Changes an item's expansion, telling the parent before and after.
     *
     * @param {any} record @param {TreeNode} item @param {boolean} open
     * @param {unknown} [thread]
     */
    const expand = (record, item, open, thread)=>{
        if (item.expanded === open)
        {
            return 0;
        }
        /** @param {number} at */
        const fill = at=>{
            put(at, CHANGE, 'action', open ? TVE_EXPAND : TVE_COLLAPSE);
            writeItem(at + CHANGE.itemNew, item);
        };
        return after(notify(record, TVN_ITEMEXPANDINGA, CHANGE.SIZE, fill, thread), refused=>{
            if ((refused | 0) !== 0)
            {
                return 0;
            }
            // An item once opened keeps TVIS_EXPANDEDONCE; the parent is told
            // the state the item has now.
            item.expanded = open;
            item.state = open ? item.state | TVIS_EXPANDED | TVIS_EXPANDEDONCE
                : item.state & ~TVIS_EXPANDED;
            host.invalidate(record);
            return notify(record, TVN_ITEMEXPANDEDA, CHANGE.SIZE, fill, thread);
        });
    };

    /**
     * Where a row sits: its band across the client area and the x its gutter
     * starts at, for a row index into the visible list.
     *
     * @param {any} record @param {Rect} area @param {number} index
     * @param {number} depth @param {number} height
     */
    const rowAt = (record, area, index, depth, height)=>{
        const held = state(record);
        const top = area.top + (index - held.top) * height;
        return {
            row: { left: area.left, top, right: area.right, bottom: top + height },
            y: top,
            x: area.left + 1 + depth * held.indent,
        };
    };

    /**
     * Where a row sits in client coordinates, for hit testing: a click arrives
     * relative to the client area, not the screen.
     *
     * @param {any} record @param {number} index @param {number} depth
     * @param {number} height
     */
    const clientRow = (record, index, depth, height)=>{
        const held = state(record);
        return { x: 1 + depth * held.indent, y: (index - held.top) * height };
    };

    /**
     * The x a row's check box starts at, after any expansion button.
     *
     * @param {any} record @param {{ x: number }} at @param {TreeNode} item
     */
    const checkX = (record, at, item)=>{
        let x = at.x;
        if ((record.style & TVS_HASBUTTONS) !== 0 && hasChildren(item))
        {
            x += BUTTON + GAP;
        }
        return x;
    };

    /** The x its label starts at, after any check box. @param {any} record
     * @param {{ x: number }} at @param {TreeNode} item */
    const labelX = (record, at, item)=>checkX(record, at, item)
        + ((record.style & TVS_CHECKBOXES) !== 0 ? CHECK + GAP : 0);

    /** @param {TreeNode} item */
    const hasChildren = item=>item.children.length > 0 || item.childrenCount > 0;

    /**
     * A check mark in a check box, as the button draws its own.
     *
     * @param {number} hdc @param {Rect} box @param {number} rgb
     */
    const glyphCheck = (hdc, box, rgb)=>{
        const draw = /** @type {any} */ (host.draw);
        [
            '......#',
            '.....##',
            '#...###',
            '##.###.',
            '#####..',
            '.###...',
            '..#....',
        ].forEach((row, dy)=>{
            for (let dx = 0; dx < row.length; dx++)
            {
                if (row[dx] === '#')
                {
                    draw.fill(hdc, { left: box.left + 3 + dx, top: box.top + 3 + dy,
                        right: box.left + 4 + dx, bottom: box.top + 4 + dy }, rgb);
                }
            }
        });
    };

    /**
     * @param {any} record @param {number} hdc @param {Rect} rect
     */
    const paintTree = (record, hdc, rect)=>{
        const draw = /** @type {any} */ (host.draw);
        const held = state(record);
        /** A colour of the program's, or null for the system's. @param {number} color */
        const own = color=>(color === SYSTEM_COLOR || color === CLR_DEFAULT ? null : color);
        draw.fill(hdc, rect, disabled(record) ? tk.color(COLOR_3DFACE)
            : own(held.colors.bk) ?? tk.color(COLOR_WINDOW));
        const height = measureHeight(record);
        const listed = rows(record);
        const fit = fitting(record);
        // A scroll bar takes the right edge when the rows overflow, and the
        // rows keep to what is left of the width.
        const overflow = listed.length > fit;
        const area = overflow ? { ...rect, right: rect.right - SCROLLBAR } : rect;
        const focused = host.focus() === record.hwnd;
        const ink = disabled(record) ? tk.color(COLOR_GRAYTEXT)
            : own(held.colors.text) ?? tk.color(COLOR_WINDOWTEXT);
        const lines = (record.style & TVS_HASLINES) !== 0;
        const linesAtRoot = (record.style & TVS_LINESATROOT) !== 0;
        const buttons = (record.style & TVS_HASBUTTONS) !== 0;
        const checks = (record.style & TVS_CHECKBOXES) !== 0;

        for (let index = held.top; index < listed.length; index++)
        {
            const { item, depth } = listed[index];
            const at = rowAt(record, area, index, depth, height);
            if (at.y >= area.bottom)
            {
                break;
            }
            const selected = item.handle === held.caret
                && (focused || (record.style & TVS_SHOWSELALWAYS) !== 0);
            if (selected)
            {
                draw.fill(hdc, at.row, tk.color(COLOR_HIGHLIGHT));
            }
            if (lines && (depth > 0 || linesAtRoot))
            {
                const mid = at.y + Math.floor(height / 2);
                draw.fill(hdc, { left: at.x - 8, top: mid, right: at.x - 2, bottom: mid + 1 },
                    ink);
            }
            let x = at.x;
            if (buttons && hasChildren(item))
            {
                const top = at.y + Math.floor((height - BUTTON) / 2);
                const box = { left: x, top, right: x + BUTTON, bottom: top + BUTTON };
                draw.fill(hdc, box, tk.color(COLOR_WINDOW));
                tk.edge(hdc, box, ink, ink);
                const cy = Math.floor((box.top + box.bottom) / 2);
                const cx = Math.floor((box.left + box.right) / 2);
                draw.fill(hdc, { left: box.left + 2, top: cy, right: box.right - 2,
                    bottom: cy + 1 }, ink);
                if (!item.expanded)
                {
                    draw.fill(hdc, { left: cx, top: box.top + 2, right: cx + 1,
                        bottom: box.bottom - 2 }, ink);
                }
                x += BUTTON + GAP;
            }
            if (checks)
            {
                const top = at.y + Math.floor((height - CHECK) / 2);
                const box = { left: x, top, right: x + CHECK, bottom: top + CHECK };
                tk.sunkenEdge(hdc, box);
                draw.fill(hdc, tk.shrink(box, 2), tk.color(COLOR_WINDOW));
                if ((item.state & TVIS_STATEIMAGEMASK) >>> 12 >= 2)
                {
                    glyphCheck(hdc, box, tk.color(COLOR_BTNTEXT));
                }
                x += CHECK + GAP;
            }
            draw.text(hdc, x + 1, at.y, item.text,
                { color: selected ? tk.color(COLOR_HIGHLIGHTTEXT) : ink, clip: at.row });
        }
        if (held.lists.normal !== 0 && !held.imageDivergenceSaid)
        {
            held.imageDivergenceSaid = true;
            host.divergence?.('SysTreeView32',
                'an image list is not drawn here; rows leave the space an image would take');
        }
        if (overflow)
        {
            tk.paintScrollBar(hdc, { left: rect.right - SCROLLBAR, top: rect.top,
                right: rect.right, bottom: rect.bottom }, true,
            { min: 0, max: listed.length - 1, page: fit, pos: held.top });
        }
    };

    /**
     * The row a client point falls in, for hit testing and clicks.
     *
     * @param {any} record @param {number} y @param {number} height
     */
    const rowAtPoint = (record, y, height)=>{
        const held = state(record);
        const listed = rows(record);
        const index = held.top + Math.floor(y / Math.max(1, height));
        if (index < 0 || index >= listed.length)
        {
            return null;
        }
        return { index, ...listed[index] };
    };

    /**
     * Opens what an item is under and scrolls to it; whether anything moved.
     *
     * @param {any} record @param {TreeNode} item
     */
    const ensureVisible = (record, item)=>{
        const held = state(record);
        let changed = 0;
        for (let ancestor = item.parent; ancestor !== 0;
            ancestor = node(record, ancestor)?.parent ?? 0)
        {
            const parent = node(record, ancestor);
            if (parent && !parent.expanded)
            {
                parent.expanded = true;
                parent.state |= TVIS_EXPANDED;
                changed = 1;
            }
        }
        const listed = rows(record);
        const at = listed.findIndex(each=>each.item.handle === item.handle);
        const fit = fitting(record);
        if (at < held.top)
        {
            held.top = at;
            changed = 1;
        }
        else if (at >= held.top + fit)
        {
            held.top = at - fit + 1;
            changed = 1;
        }
        if (changed)
        {
            host.invalidate(record);
        }
        return changed;
    };

    /**
     * TVM_EDITLABEL: an edit over the item's label, which is not selected by it. The
     * text it ends with is the item's where the parent answers TVN_ENDLABELEDIT
     * nonzero, as the parent left it in pszText.
     *
     * @param {any} record @param {TreeNode} item @param {unknown} [thread]
     * @returns {number | Promise<number>} the edit, or 0
     */
    const editLabel = (record, item, thread)=>{
        ensureVisible(record, item);
        const height = measureHeight(record);
        const listed = rows(record);
        const index = listed.findIndex(row=>row.item === item);
        const at = clientRow(record, index, listed[index].depth, height);
        const x = labelX(record, at, item);
        return labels.begin(record, {
            text: item.text,
            rect: { x, y: at.y, height,
                width: Math.max(1, host.clientSize(record).width - x) },
            begin: async()=>(await tellText(record, TVN_BEGINLABELEDITA, item, item.text,
                thread))?.answer ?? 0,
            end: async text=>{
                const told = await tellText(record, TVN_ENDLABELEDITA, item, text, thread);
                if (told && told.answer !== 0 && text !== null
                    && node(record, item.handle) === item)
                {
                    item.text = told.text;
                    item.textCallback = false;
                    host.invalidate(record);
                }
                return 0;
            },
        }, thread);
    };

    /**
     * @param {any} record @param {ControlMessage} message @param {unknown} [thread]
     */
    return (record, message, thread)=>{
        const held = state(record);
        switch (message.message){
            case WM_PAINT:
            case WM_PRINTCLIENT:
                return tk.painting(record, message, (/** @type {number} */ hdc)=>{
                    paintTree(record, hdc, tk.clientRect(record));
                    return 0;
                });
            case WM_ERASEBKGND:
                return 1;
            case WM_SETFOCUS:
            case WM_KILLFOCUS:
                host.invalidate(record);
                return 0;
            case WM_VSCROLL:
                setTop(record, held.top + scrolledBy(message.wParam, fitting(record), held.top));
                return 0;
            case WM_LBUTTONDBLCLK:
            case WM_LBUTTONDOWN: {
                const point = pointOf(message.lParam);
                const area = tk.clientRect(record);
                const width = area.right - area.left;
                const depth = area.bottom - area.top;
                const height = measureHeight(record);
                // A click on the scroll bar scrolls rather than selects.
                if (rows(record).length > fitting(record)
                    && point.x >= width - SCROLLBAR)
                {
                    const code = tk.scrollHit({ left: width - SCROLLBAR, top: 0,
                        right: width, bottom: depth }, true,
                    { min: 0, max: rows(record).length - 1, page: fitting(record),
                        pos: held.top }, point.x, point.y);
                    setTop(record, held.top + (code === SB_THUMBTRACK ? 0
                        : scrolledBy(code, fitting(record), held.top)));
                    return 0;
                }
                const hit = rowAtPoint(record, point.y, height);
                const twice = message.message === WM_LBUTTONDBLCLK;
                return after(host.setFocus(record.hwnd, thread), ()=>{
                    if (!hit)
                    {
                        return twice ? tellPlain(record, NM_DBLCLK, thread) : 0;
                    }
                    const at = clientRow(record, hit.index, hit.depth, height);
                    // A click on the check box toggles the state image; the old
                    // common controls say so with NM_CLICK and nothing else.
                    if ((record.style & TVS_CHECKBOXES) !== 0)
                    {
                        const cx = checkX(record, at, hit.item);
                        if (point.x >= cx && point.x < cx + CHECK)
                        {
                            const current = (hit.item.state & TVIS_STATEIMAGEMASK) >>> 12;
                            hit.item.state = (hit.item.state & ~TVIS_STATEIMAGEMASK)
                                | ((current === 2 ? 1 : 2) << 12);
                            host.invalidate(record);
                            return tellPlain(record, NM_CLICK, thread);
                        }
                    }
                    // A click on the [+] / [-] toggles the expansion.
                    if ((record.style & TVS_HASBUTTONS) !== 0 && hasChildren(hit.item)
                        && point.x >= at.x && point.x < at.x + BUTTON)
                    {
                        return expand(record, hit.item, !hit.item.expanded, thread);
                    }
                    if (!twice)
                    {
                        return select(record, hit.item.handle, thread);
                    }
                    // The parent's TRUE keeps a double click from opening the item or closing it.
                    return after(tellPlain(record, NM_DBLCLK, thread), kept=>(kept === 0
                        && hasChildren(hit.item) && !record.destroyed
                        ? expand(record, hit.item, !hit.item.expanded, thread) : 0));
                });
            }
            case WM_KEYDOWN: {
                const key = message.wParam & 0xff;
                const listed = rows(record);
                const atIndex = listed.findIndex(each=>each.item.handle === held.caret);
                if (key === VK_DOWN || key === VK_UP)
                {
                    const target = listed[Math.max(0, Math.min(listed.length - 1,
                        atIndex + (key === VK_DOWN ? 1 : -1)))];
                    return target ? select(record, target.item.handle, thread) : 0;
                }
                const item = node(record, held.caret);
                if (!item)
                {
                    return 0;
                }
                if (key === VK_RIGHT)
                {
                    return expand(record, item, true, thread);
                }
                if (key === VK_LEFT)
                {
                    return item.expanded
                        ? expand(record, item, false, thread)
                        : item.parent !== 0 ? select(record, item.parent, thread) : 0;
                }
                if (key === VK_ADD || key === VK_SUBTRACT)
                {
                    return expand(record, item, key === VK_ADD, thread);
                }
                return 0;
            }
            case WM_CHAR: {
                const character = message.wParam & 0xffff;
                if (character !== VK_SPACE || (record.style & TVS_CHECKBOXES) === 0)
                {
                    return 0;
                }
                const item = node(record, held.caret);
                if (!item)
                {
                    return 0;
                }
                const current = (item.state & TVIS_STATEIMAGEMASK) >>> 12;
                item.state = (item.state & ~TVIS_STATEIMAGEMASK)
                    | ((current === 2 ? 1 : 2) << 12);
                host.invalidate(record);
                return tellPlain(record, NM_CLICK, thread);
            }
            case WM_CREATE:
                return after(notifiesWide(host, record, thread), wide=>{
                    held.unicode = wide;
                    return tk.common(record, message, thread);
                });
            case WM_NOTIFYFORMAT:
                return (message.lParam | 0) !== NF_REQUERY ? NFR_UNICODE
                    : after(notifiesWide(host, record, thread), wide=>{
                        held.unicode = wide;
                        return wide ? NFR_UNICODE : NFR_ANSI;
                    });
            case CCM_SETUNICODEFORMAT: {
                const previous = held.unicode ? 1 : 0;
                held.unicode = message.wParam !== 0;
                return previous;
            }
            case CCM_GETUNICODEFORMAT:
                return held.unicode ? 1 : 0;
            case TVM_INSERTITEMA:
            case TVM_INSERTITEMW: {
                const at = messageAddress(message);
                if (at === 0)
                {
                    return 0;
                }
                const parent = get(at, INSERT, 'hParent');
                const afterFlag = get(at, INSERT, 'hInsertAfter');
                const item = readItem(record, at + INSERT.item,
                    message.message === TVM_INSERTITEMW);
                place(record, item, parent === TVI_ROOT ? 0 : parent, afterFlag);
                host.invalidate(record);
                return item.handle;
            }
            case TVM_SORTCHILDREN: {
                // An item's children by their text, without case; equal ones
                // keep their order. No item, or TVI_ROOT, sorts nothing and is
                // answered TRUE when the tree has items; an item without
                // children FALSE (Wine's treeview.c test_TVM_SORTCHILDREN,
                // Windows' answers). The children's own children stay as they
                // are, whatever wParam.
                const at = message.lParam >>> 0;
                if (at === 0 || at === TVI_ROOT)
                {
                    return state(record).roots.length > 0 ? 1 : 0;
                }
                const item = node(record, at);
                if (!item || item.children.length === 0)
                {
                    return 0;
                }
                return sortChildren(record, item.children, (a, b)=>textOrder(a.text, b.text));
            }
            case TVM_SORTCHILDRENCB: {
                // TVSORTCB: the parent, the program's comparison and its word;
                // the comparison is handed the two items' lParams.
                const at = messageAddress(message);
                const compare = at === 0 ? 0 : get(at, SORT, 'lpfnCompare');
                if (compare === 0 || !host.call)
                {
                    return 0;
                }
                const parent = get(at, SORT, 'hParent');
                const siblings = parent === 0 || parent === TVI_ROOT ? state(record).roots
                    : node(record, parent)?.children;
                if (!siblings || siblings.length === 0)
                {
                    return 0;
                }
                const call = host.call;
                const word = get(at, SORT, 'lParam');
                return sortChildren(record, siblings, (a, b)=>call(compare, [a.param, b.param,
                    word], thread));
            }
            case TVM_DELETEITEM: {
                // TVI_ROOT, or no item at all, is every item (MSDN TVM_DELETEITEM).
                if ((message.lParam >>> 0) === TVI_ROOT || (message.lParam >>> 0) === 0)
                {
                    return deleteAll(record, thread);
                }
                const item = node(record, message.lParam);
                if (!item)
                {
                    return 0;
                }
                return deleteItem(record, item.handle, thread);
            }
            case WM_DESTROY:
                // A tree that goes away gives its items back the same way.
                return after(labels.finish(record, false, thread), ()=>after(
                    deleteAll(record, thread), ()=>tk.common(record, message, thread)));
            case TVM_EXPAND: {
                const item = node(record, message.lParam);
                if (!item)
                {
                    return 0;
                }
                const action = message.wParam & 0xffff;
                const open = action === TVE_TOGGLE ? !item.expanded : action === TVE_EXPAND;
                return after(expand(record, item, open, thread), ()=>1);
            }
            case TVM_GETCOUNT:
                return held.nodes.size;
            case TVM_GETINDENT:
                return held.indent;
            case TVM_SETINDENT:
                held.indent = Math.max(1, message.wParam | 0);
                host.invalidate(record);
                return 0;
            case TVM_GETIMAGELIST:
                return (message.wParam & 0xffff) === TVSIL_STATE
                    ? held.lists.state : held.lists.normal;
            case TVM_SETIMAGELIST: {
                const previous = (message.wParam & 0xffff) === TVSIL_STATE
                    ? held.lists.state : held.lists.normal;
                if ((message.wParam & 0xffff) === TVSIL_STATE)
                {
                    held.lists.state = message.lParam >>> 0;
                }
                else
                {
                    held.lists.normal = message.lParam >>> 0;
                }
                return previous;
            }
            case TVM_GETNEXTITEM: {
                const item = node(record, message.lParam);
                switch (message.wParam & 0xffff){
                    case TVGN_ROOT:
                        return held.roots[0] ?? 0;
                    case TVGN_NEXT:
                    case TVGN_PREVIOUS: {
                        if (!item)
                        {
                            return 0;
                        }
                        const siblings = siblingsOf(record, item);
                        const at = siblings.indexOf(item.handle);
                        return siblings[at + ((message.wParam & 0xffff) === TVGN_NEXT ? 1 : -1)]
                            ?? 0;
                    }
                    case TVGN_PARENT:
                        return item ? item.parent : 0;
                    case TVGN_CHILD:
                        return item ? item.children[0] ?? 0 : 0;
                    case TVGN_CARET:
                        return held.caret;
                    case TVGN_FIRSTVISIBLE:
                        return rows(record)[held.top]?.item.handle ?? 0;
                    case TVGN_NEXTVISIBLE: {
                        const listed = rows(record);
                        const at = listed.findIndex(each=>each.item.handle
                            === (item ? item.handle : -1));
                        return listed[at + 1]?.item.handle ?? 0;
                    }
                    case TVGN_PREVIOUSVISIBLE: {
                        const listed = rows(record);
                        const at = listed.findIndex(each=>each.item.handle
                            === (item ? item.handle : -1));
                        return at > 0 ? listed[at - 1].item.handle : 0;
                    }
                    default:
                        return 0;
                }
            }
            case TVM_SELECTITEM:
                return (message.wParam & 0xffff) === TVGN_CARET
                    ? select(record, message.lParam, thread) : 0;
            case TVM_GETITEMA:
            case TVM_GETITEMW: {
                const at = messageAddress(message);
                if (at === 0)
                {
                    return 0;
                }
                const item = node(record, get(at, ITEM, 'hItem'));
                if (!item)
                {
                    return 0;
                }
                const mask = get(at, ITEM, 'mask');
                // A callback text is the parent's to give: ask before filling
                // the buffer, which is what makes this case asynchronous.
                const asked = (mask & TVIF_TEXT) !== 0 && item.textCallback
                    ? askDispInfo(record, item, thread) : null;
                return after(/** @type {any} */ (asked ?? 0), ()=>{
                    if ((mask & TVIF_TEXT) !== 0)
                    {
                        writeText(host, textPointer(get(at, ITEM, 'pszText')), item.text,
                            message.message === TVM_GETITEMW, get(at, ITEM, 'cchTextMax'));
                    }
                    if ((mask & TVIF_PARAM) !== 0)
                    {
                        put(at, ITEM, 'lParam', item.param);
                    }
                    if ((mask & TVIF_STATE) !== 0)
                    {
                        put(at, ITEM, 'state', item.state & get(at, ITEM, 'stateMask'));
                    }
                    if ((mask & TVIF_IMAGE) !== 0)
                    {
                        put(at, ITEM, 'iImage', item.image);
                    }
                    if ((mask & TVIF_SELECTEDIMAGE) !== 0)
                    {
                        put(at, ITEM, 'iSelectedImage', item.selectedImage);
                    }
                    if ((mask & TVIF_CHILDREN) !== 0)
                    {
                        put(at, ITEM, 'cChildren', item.childrenCount);
                    }
                    return 1;
                });
            }
            case TVM_SETITEMA:
            case TVM_SETITEMW: {
                const at = messageAddress(message);
                if (at === 0)
                {
                    return 0;
                }
                const item = node(record, get(at, ITEM, 'hItem'));
                if (!item)
                {
                    return 0;
                }
                readItem(record, at, message.message === TVM_SETITEMW, item);
                host.invalidate(record);
                return 1;
            }
            case TVM_GETVISIBLECOUNT:
                return fitting(record);
            case TVM_HITTEST: {
                const at = messageAddress(message);
                if (at === 0)
                {
                    return 0;
                }
                const { x, y } = getPoint(at + HIT.pt);
                const area = tk.clientRect(record);
                const outside = (x < 0 ? TVHT_TOLEFT : 0)
                    | (x >= area.right - area.left ? TVHT_TORIGHT : 0)
                    | (y < 0 ? TVHT_ABOVE : 0) | (y >= area.bottom - area.top ? TVHT_BELOW : 0);
                const height = measureHeight(record);
                const hit = outside === 0 ? rowAtPoint(record, y, height) : null;
                if (!hit)
                {
                    put(at, HIT, 'hItem', 0);
                    put(at, HIT, 'flags', outside || TVHT_NOWHERE);
                    return 0;
                }
                // The parts of the row as the paint lays them out: the
                // indent, the [+] / [-], the check box, the text and what is
                // right of it.
                const row = clientRow(record, hit.index, hit.depth, height);
                const check = checkX(record, row, hit.item);
                const label = labelX(record, row, hit.item);
                const flags = x < row.x ? TVHT_ONITEMINDENT
                    : x < check ? ((record.style & TVS_HASBUTTONS) !== 0 && x < row.x + BUTTON
                        ? TVHT_ONITEMBUTTON : TVHT_ONITEMINDENT)
                        : x < label ? TVHT_ONITEMSTATEICON
                            : x < label + measureWidth(record, hit.item.text) + 2
                                ? TVHT_ONITEMLABEL : TVHT_ONITEMRIGHT;
                put(at, HIT, 'hItem', hit.item.handle);
                put(at, HIT, 'flags', flags);
                return hit.item.handle;
            }
            case TVM_SETBKCOLOR:
            case TVM_SETTEXTCOLOR:
            case TVM_SETLINECOLOR:
            case TVM_SETINSERTMARKCOLOR: {
                const which = message.message === TVM_SETBKCOLOR ? 'bk'
                    : message.message === TVM_SETTEXTCOLOR ? 'text'
                        : message.message === TVM_SETLINECOLOR ? 'line' : 'insertMark';
                const previous = held.colors[which];
                held.colors[which] = message.lParam >>> 0;
                host.invalidate(record);
                return previous;
            }
            case TVM_GETBKCOLOR:
                return held.colors.bk;
            case TVM_GETTEXTCOLOR:
                return held.colors.text;
            case TVM_GETLINECOLOR:
                return held.colors.line;
            case TVM_GETINSERTMARKCOLOR:
                return held.colors.insertMark;
            case TVM_SETSCROLLTIME: {
                const previous = held.scrollTime;
                held.scrollTime = message.wParam >>> 0;
                return previous;
            }
            case TVM_GETSCROLLTIME:
                return held.scrollTime;
            case TVM_GETITEMSTATE: {
                const item = node(record, message.wParam);
                return item ? item.state & message.lParam : 0;
            }
            case TVM_ENSUREVISIBLE: {
                const item = node(record, message.lParam);
                return item ? ensureVisible(record, item) : 0;
            }
            case TVM_EDITLABELA:
            case TVM_EDITLABELW: {
                const item = node(record, message.lParam);
                return item ? editLabel(record, item, thread) : 0;
            }
            case TVM_GETEDITCONTROL:
                return labels.editOf(record);
            case TVM_ENDEDITLABELNOW:
                // wParam: whether the edit is cancelled.
                return after(labels.finish(record, message.wParam === 0, thread), ()=>1);
            case WM_COMMAND:
                return labels.losesFocus(record, message) ? labels.finish(record, true, thread)
                    : tk.common(record, message, thread);
            default:
                return tk.common(record, message, thread);
        }
    };
}
