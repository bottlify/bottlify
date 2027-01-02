/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeAnsi } from '../kernel32/locale.js';
import { LVCF_TEXT, LVCF_WIDTH, LVIF_PARAM, LVIF_STATE, LVIF_TEXT, LVIS_FOCUSED,
    LVIS_SELECTED, LVM, LVS_OWNERDATA, LVS_REPORT, LVS_SINGLESEL,
    createListViewProcedure } from './listview.js';
import { createGdiDrawing } from '../../graphics/gdi/drawing.fixture.js';
import * as surfaces from '../../graphics/gdi/surface.js';
import { createScreen } from '../../graphics/gdi/screen.js';
import { guestOver } from '../common/guest.fixture.js';
import * as structs from './structs.js';
import { ITEM as BLOCK, OUT as RECT, setupBars } from './bars.fixture.js';
import { HIGH, wideControl } from './wide.fixture.js';

const [LVITEM, LVCOLUMN] = [structs.LVITEM.at(4), structs.LVCOLUMN.at(4)];
const ITEM = 0x10100;
const TEXT = 0x10200;
const BUFFER = 0x10400;
const WM_NOTIFY = 0x004e;
const LVN_ITEMCHANGING = -100;
const LVN_ITEMCHANGED = -101;
const LVN_INSERTITEM = -102;
const LVN_DELETEITEM = -103;
const LVN_DELETEALLITEMS = -104;
const LVN_GETDISPINFOW = -177;

/**
 * A list view over plain memory. Its parent notes each notification as
 * [code, item, new state, old state] and answers LVN_GETDISPINFO by writing
 * "asked <item>" into the buffer it is handed.
 *
 * @param {number} style @param {(code: number) => number} [answer]
 * @param {(hdc: number, mode: number) => number} [setBkMode]
 */
function listview(style, answer = ()=>0, setBkMode = undefined,
    keyDown = (/** @type {number} */ key)=>key < 0)
{
    const bytes = new Uint8Array(0x20000);
    const view = new DataView(bytes.buffer);
    let heap = 0x11000;
    /** @type {number[][]} */
    const heard = [];
    /** The texts drawn, in order. @type {string[]} */
    const drawn = [];
    const procedure = createListViewProcedure(/** @type {any} */ ({
        guest: guestOver(bytes),
        allocate: (/** @type {number} */ n)=>{
            const at = heap;
            heap += n;
            return at;
        },
        release: ()=>{},
        sysColor: (/** @type {number} */ index)=>index,
        clientSize: ()=>({ width: 200, height: 100 }),
        contextOn: ()=>({ hdc: 0 }),
        endPaint: ()=>{},
        invalidate: ()=>{},
        send: (/** @type {number} */ hwnd, /** @type {number} */ message,
            /** @type {number} */ wParam, /** @type {number} */ lParam)=>
        {
            if (message !== WM_NOTIFY)
            {
                return 2;
            }
            const code = view.getInt32(lParam + 8, true);
            if (code === LVN_GETDISPINFOW)
            {
                const item = view.getInt32(lParam + 12 + LVITEM.iItem, true);
                const buffer = view.getUint32(lParam + 12 + LVITEM.pszText, true);
                const subItem = view.getInt32(lParam + 12 + LVITEM.iSubItem, true);
                [...`asked ${item}${subItem === 0 ? '' : `.${subItem}`}\0`].forEach((c, i)=>
                    view.setUint16(buffer + i * 2, c.charCodeAt(0), true));
                heard.push([code, item]);
                return 0;
            }
            heard.push([code, view.getInt32(lParam + 12, true), view.getUint32(lParam + 20, true),
                view.getUint32(lParam + 24, true)]);
            return answer(code);
        },
        draw: { fill: ()=>true },
        setFocus: ()=>0,
        keyDown,
    }), { stateOf: (/** @type {any} */ record)=>(record.held ??= {}), common: ()=>0,
        painting: (/** @type {any} */ _record, /** @type {any} */ _message,
            /** @type {any} */ paint)=>paint(0x99,
            { left: 0, top: 0, right: 200, bottom: 100 }),
        keepBar: (/** @type {any} */ bar, /** @type {boolean} */ shown, /** @type {any} */ rows)=>
            Object.assign(bar, { bar: { shown, ...rows } }),
        drawText: (/** @type {number} */ _hdc, /** @type {string} */ text)=>drawn.push(text),
    }, setBkMode);
    const record = { hwnd: 0x50, id: 3, parent: 0x40, style, bar: /** @type {any} */ (null) };
    const send = (/** @type {number} */ message, /** @type {number} */ wParam,
        /** @type {number} */ lParam)=>procedure(record, { hwnd: 0x50, message, wParam, lParam });
    /** An ANSI LVITEM. */
    const item = (/** @type {number} */ mask, /** @type {number} */ index,
        /** @type {{ text?: string | null, state?: number, stateMask?: number, lParam?: number,
         *     subItem?: number }} */ what = {})=>
    {
        bytes.fill(0, ITEM, ITEM + LVITEM.SIZE);
        view.setUint32(ITEM + LVITEM.mask, mask, true);
        view.setInt32(ITEM + LVITEM.iItem, index, true);
        view.setInt32(ITEM + LVITEM.iSubItem, what.subItem ?? 0, true);
        view.setUint32(ITEM + LVITEM.state, what.state ?? 0, true);
        view.setUint32(ITEM + LVITEM.stateMask, what.stateMask ?? 0, true);
        view.setUint32(ITEM + LVITEM.lParam, what.lParam ?? 0, true);
        if (what.text === null)
        {
            view.setUint32(ITEM + LVITEM.pszText, 0xffffffff, true);
        }
        else if (what.text !== undefined)
        {
            bytes.set(new TextEncoder().encode(`${what.text}\0`), TEXT);
            view.setUint32(ITEM + LVITEM.pszText, TEXT, true);
        }
        return ITEM;
    };
    const string = (/** @type {number} */ at)=>decodeAnsi(bytes.subarray(at, bytes.indexOf(0, at)));
    /** A column wide enough to click in. */
    const column = ()=>{
        bytes.fill(0, ITEM, ITEM + LVCOLUMN.SIZE);
        view.setUint32(ITEM + LVCOLUMN.mask, LVCF_WIDTH, true);
        view.setUint32(ITEM + LVCOLUMN.cx, 150, true);
        return send(LVM.INSERTCOLUMNA, 0, ITEM);
    };
    return { send, item, column, view, bytes, heard, record, string, drawn };
}

test('an inserted item is told after the state it takes; a focus moves from the item that had it',
    async()=>{
        const lv = listview(LVS_REPORT);
        await lv.send(0x0001, 0, 0);
        assert.equal(await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT | LVIF_PARAM, 0,
            { text: 'first', lParam: 10 })), 0);
        assert.equal(await lv.send(LVM.INSERTITEMA, 5, lv.item(LVIF_TEXT | LVIF_STATE, 5,
            { text: 'second', state: LVIS_FOCUSED, stateMask: LVIS_FOCUSED })), 1,
        'an index past the end is the end');
        assert.deepEqual(lv.heard.map(h=>h.slice(0, 2)), [[LVN_INSERTITEM, 0],
            [LVN_ITEMCHANGING, 1], [LVN_ITEMCHANGED, 1], [LVN_INSERTITEM, 1]]);
        lv.heard.length = 0;
        await lv.send(LVM.SETITEMSTATE, 0, lv.item(0, 0, { state: LVIS_FOCUSED,
            stateMask: LVIS_FOCUSED }));
        assert.deepEqual(lv.heard.map(h=>h.slice(0, 2)), [[LVN_ITEMCHANGING, 0],
            [LVN_ITEMCHANGING, 1], [LVN_ITEMCHANGED, 1], [LVN_ITEMCHANGED, 0]],
        'the new focus is asked first, the old one loses it inside');
        assert.equal(lv.send(LVM.GETNEXTITEM, -1, 0x0001), 0);
        assert.equal(lv.send(LVM.GETITEMSTATE, 1, LVIS_FOCUSED), 0);
    });

test('a single-selection list keeps one selected; LVN_ITEMCHANGING refused leaves the state',
    async()=>{
        const lv = listview(LVS_REPORT | LVS_SINGLESEL);
        for (const index of [0, 1, 2])
        {
            await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text: `${index}` }));
        }
        for (const index of [0, 2])
        {
            await lv.send(LVM.SETITEMSTATE, index, lv.item(0, 0, { state: LVIS_SELECTED,
                stateMask: LVIS_SELECTED }));
        }
        assert.equal(lv.send(LVM.GETSELECTEDCOUNT, 0, 0), 1);
        assert.equal(lv.send(LVM.GETNEXTITEM, -1, 0x0002), 2);
        assert.equal(await lv.send(LVM.SETITEMSTATE, -1, lv.item(0, 0, { state: LVIS_SELECTED,
            stateMask: LVIS_SELECTED })), 0, 'a single-selection list cannot select all');

        const refusing = listview(LVS_REPORT, code=>(code === LVN_ITEMCHANGING ? 1 : 0));
        await refusing.send(LVM.INSERTITEMA, 0, refusing.item(LVIF_TEXT, 0, { text: 'x' }));
        assert.equal(await refusing.send(LVM.SETITEMSTATE, 0, refusing.item(0, 0,
            { state: LVIS_SELECTED, stateMask: LVIS_SELECTED })), 0);
        assert.equal(refusing.send(LVM.GETITEMSTATE, 0, LVIS_SELECTED), 0);
    });

test('a text, a subitem and a callback read back; a callback is asked into the caller\'s buffer',
    async()=>{
        const lv = listview(LVS_REPORT);
        await lv.send(0x0001, 0, 0);
        await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 0, { text: 'Alpha' }));
        await lv.send(LVM.INSERTITEMA, 1, lv.item(LVIF_TEXT, 1, { text: null }));
        await lv.send(LVM.SETITEMTEXTA, 0, lv.item(0, 0, { text: 'sub', subItem: 1 }));
        const get = (/** @type {number} */ index, /** @type {number} */ subItem)=>{
            const at = lv.item(LVIF_TEXT, index, { subItem });
            lv.view.setUint32(at + LVITEM.pszText, BUFFER, true);
            lv.view.setUint32(at + LVITEM.cchTextMax, 64, true);
            return at;
        };
        assert.equal(await lv.send(LVM.GETITEMTEXTA, 0, get(0, 0)), 5);
        assert.equal(lv.string(BUFFER), 'Alpha');
        await lv.send(LVM.GETITEMA, 0, get(0, 1));
        assert.equal(lv.string(BUFFER), 'sub');
        await lv.send(LVM.GETITEMA, 0, get(1, 0));
        assert.equal(lv.string(BUFFER), 'asked 1');
        assert.deepEqual(lv.heard.at(-1), [LVN_GETDISPINFOW, 1]);
    });

test('LVM_FINDITEM matches a text whole or as a prefix, and wraps only when told', async()=>{
    const lv = listview(LVS_REPORT);
    for (const [index, text] of ['apple', 'Banana', 'apricot'].entries())
    {
        await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text }));
    }
    const find = (/** @type {number} */ flags, /** @type {string} */ text)=>{
        lv.bytes.set(new TextEncoder().encode(`${text}\0`), TEXT);
        lv.view.setUint32(BUFFER, flags, true);
        lv.view.setUint32(BUFFER + 4, TEXT, true);
        return BUFFER;
    };
    assert.equal(await lv.send(LVM.FINDITEMA, -1, find(0x0002, 'banana')), 1);
    assert.equal(await lv.send(LVM.FINDITEMA, 0, find(0x0008, 'ap')), 2);
    assert.equal(await lv.send(LVM.FINDITEMA, 2, find(0x0008, 'ap')), -1);
    assert.equal(await lv.send(LVM.FINDITEMA, 2, find(0x0008 | 0x0020, 'ap')), 0);
});

test('an owner-data list keeps a count and a selection, all changed at once as item -1', async()=>{
    const lv = listview(LVS_REPORT | LVS_OWNERDATA);
    assert.equal(await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 0, { text: 'x' })), -1);
    lv.send(LVM.SETITEMCOUNT, 5, 0);
    assert.equal(lv.send(LVM.GETITEMCOUNT, 0, 0), 5);
    assert.equal(await lv.send(LVM.SETITEMSTATE, -1, lv.item(0, 0, { state: LVIS_SELECTED,
        stateMask: LVIS_SELECTED })), 1);
    assert.equal(lv.send(LVM.GETSELECTEDCOUNT, 0, 0), 5);
    assert.deepEqual(lv.heard, [[LVN_ITEMCHANGED, -1, LVIS_SELECTED, 0]]);
});

test('LVM_DELETEALLITEMS asks once, and tells each item only when not answered TRUE', async()=>{
    const lv = listview(LVS_REPORT, code=>(code === LVN_DELETEALLITEMS ? 1 : 0));
    await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 0, { text: 'a' }));
    await lv.send(LVM.INSERTITEMA, 1, lv.item(LVIF_TEXT, 1, { text: 'b' }));
    lv.heard.length = 0;
    await lv.send(LVM.DELETEALLITEMS, 0, 0);
    assert.deepEqual(lv.heard.map(h=>h[0]), [LVN_DELETEALLITEMS]);
    assert.equal(lv.send(LVM.GETITEMCOUNT, 0, 0), 0);

    const told = listview(LVS_REPORT);
    await told.send(LVM.INSERTITEMA, 0, told.item(LVIF_TEXT, 0, { text: 'a' }));
    told.heard.length = 0;
    await told.send(LVM.DELETEALLITEMS, 0, 0);
    assert.deepEqual(told.heard.map(h=>h[0]), [LVN_DELETEALLITEMS, LVN_DELETEITEM]);
});

test('a column keeps its title and width; the first is always left aligned', async()=>{
    const lv = listview(LVS_REPORT);
    lv.bytes.fill(0, BUFFER, BUFFER + LVCOLUMN.SIZE);
    lv.view.setUint32(BUFFER + LVCOLUMN.mask, LVCF_WIDTH | LVCF_TEXT | 0x0001, true);
    lv.view.setUint32(BUFFER + LVCOLUMN.fmt, 1, true);
    lv.view.setInt32(BUFFER + LVCOLUMN.cx, 80, true);
    lv.bytes.set(new TextEncoder().encode('Name\0'), TEXT);
    lv.view.setUint32(BUFFER + LVCOLUMN.pszText, TEXT, true);
    assert.equal(await lv.send(LVM.INSERTCOLUMNA, 0, BUFFER), 0);
    assert.equal(lv.send(LVM.GETCOLUMNWIDTH, 0, 0), 80);
    lv.view.setUint32(BUFFER + LVCOLUMN.pszText, TEXT + 0x80, true);
    lv.view.setUint32(BUFFER + LVCOLUMN.cchTextMax, 16, true);
    assert.equal(await lv.send(LVM.GETCOLUMNA, 0, BUFFER), 1);
    assert.equal(lv.string(TEXT + 0x80), 'Name');
    assert.equal(lv.view.getUint32(BUFFER + LVCOLUMN.fmt, true), 0);
});

test('a list view tells its custom draw with the context TRANSPARENT', async()=>{
    // Wine's listview test_customdraw_background: GetBkMode in the parent's
    // NM_CUSTOMDRAW is TRANSPARENT at every stage, whatever the text's colour.
    /** @type {string[]} */
    const order = [];
    const lv = listview(LVS_REPORT, code=>{
        order.push(`notify ${code}`);
        return 0;
    }, (/** @type {number} */ hdc, /** @type {number} */ mode)=>{
        order.push(`mode ${hdc.toString(16)} ${mode}`);
        return 2;
    });
    await lv.send(0x000f, 0, 0);
    assert.deepEqual(order.slice(0, 2), ['mode 99 1', 'notify -12'],
        'TRANSPARENT before NM_CUSTOMDRAW\'s first stage');
});

test('a row is drawn with what the parent says of a callback, of a subitem never set and of a list'
    + ' whose data is its owner\'s', async()=>{
    // Wine's listview test_columns: after a column is added an item's subitem is there, and its
    // text asked of the parent.
    const WM_PAINT = 0x000f;
    for (const [style, want] of /** @type {[number, string[]][]} */ ([
        [LVS_REPORT, ['here', 'asked 0.1', 'asked 1', 'set']],
        [LVS_REPORT | LVS_OWNERDATA, ['asked 0', 'asked 0.1', 'asked 1', 'asked 1.1']]]))
    {
        const lv = listview(style);
        await lv.send(0x0001, 0, 0);
        const column = lv.item(0, 0);
        lv.view.setUint32(column, LVCF_WIDTH, true);
        lv.view.setInt32(column + LVCOLUMN.cx, 60, true);
        await lv.send(LVM.INSERTCOLUMNA, 0, column);
        await lv.send(LVM.INSERTCOLUMNA, 1, column);
        if (style & LVS_OWNERDATA)
        {
            await lv.send(LVM.SETITEMCOUNT, 2, 0);
        }
        else
        {
            await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 0, { text: 'here' }));
            await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 1, { text: null }));
            await lv.send(LVM.SETITEMA, 0, lv.item(LVIF_TEXT, 1, { text: 'set', subItem: 1 }));
        }
        await lv.send(WM_PAINT, 0, 0);
        assert.deepEqual(lv.drawn, want);
    }
});

test('the selection mark follows a focus that moves, not a selection; a count below it drops it',
    async()=>{
        const lv = listview(LVS_REPORT);
        for (const index of [0, 1, 2])
        {
            await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text: 'x' }));
        }
        await lv.send(LVM.SETITEMSTATE, 1, lv.item(0, 0, { state: LVIS_SELECTED,
            stateMask: LVIS_SELECTED }));
        assert.equal(lv.send(LVM.GETSELECTIONMARK, 0, 0), -1, 'a selection does not set it');
        await lv.send(LVM.SETITEMSTATE, 2, lv.item(0, 0, { state: LVIS_FOCUSED,
            stateMask: LVIS_FOCUSED }));
        assert.equal(lv.send(LVM.GETSELECTIONMARK, 0, 0), 2, 'a new focus with no mark');
        await lv.send(LVM.SETITEMSTATE, 0, lv.item(0, 0, { state: LVIS_FOCUSED,
            stateMask: LVIS_FOCUSED }));
        assert.equal(lv.send(LVM.GETSELECTIONMARK, 0, 0), 2, 'a mark already set stays');
        assert.equal(lv.send(LVM.SETSELECTIONMARK, 0, -1), 2);
        await lv.send(LVM.SETITEMSTATE, 0, lv.item(0, 0, { state: LVIS_FOCUSED,
            stateMask: LVIS_FOCUSED }));
        assert.equal(lv.send(LVM.GETSELECTIONMARK, 0, 0), -1, 'a focus that did not move');

        const data = listview(LVS_REPORT | LVS_OWNERDATA);
        data.send(LVM.SETITEMCOUNT, 1, 0);
        await data.send(LVM.SETITEMSTATE, 0, data.item(0, 0, { state: LVIS_FOCUSED,
            stateMask: LVIS_FOCUSED }));
        assert.equal(data.send(LVM.GETSELECTIONMARK, 0, 0), 0);
        data.send(LVM.SETITEMCOUNT, 0, 0);
        assert.equal(data.send(LVM.GETSELECTIONMARK, 0, 0), -1, 'gone with its item');
    });

test('LVM_SUBITEMHITTEST in the report view finds the column, and counts rows as Windows does',
    async()=>{
        const lv = listview(LVS_REPORT);
        for (const index of [0, 1])
        {
            lv.bytes.fill(0, BUFFER, BUFFER + LVCOLUMN.SIZE);
            lv.view.setUint32(BUFFER + LVCOLUMN.mask, LVCF_WIDTH, true);
            lv.view.setInt32(BUFFER + LVCOLUMN.cx, 100, true);
            await lv.send(LVM.INSERTCOLUMNA, index, BUFFER);
        }
        await lv.send(LVM.INSERTITEMA, 0, lv.item(LVIF_TEXT, 0, { text: 'one' }));
        const rect = 0x10600;
        lv.view.setInt32(rect, 0, true);
        lv.send(LVM.GETITEMRECT, 0, rect);
        const height = lv.view.getInt32(rect + 12, true) - lv.view.getInt32(rect + 4, true);
        const HITINFO = 0x10700;
        /** @param {number} message @param {number} x @param {number} y */
        const hit = (message, x, y)=>{
            lv.view.setInt32(HITINFO, x, true);
            lv.view.setInt32(HITINFO + 4, y, true);
            lv.view.setInt32(HITINFO + 16, 10, true);
            const index = lv.send(message, 0, HITINFO);
            return [index, lv.view.getInt32(HITINFO + 12, true),
                lv.view.getInt32(HITINFO + 16, true), lv.view.getUint32(HITINFO + 8, true)];
        };
        const middle = height >> 1;
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, 150, middle), [0, 0, 1, 0x4], 'the second column');
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, 250, middle), [-1, -1, -1, 0x1], 'past them');
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, -1, middle), [-1, -1, -1, 0x1], 'before them');
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, 150, -height), [-1, -1, 1, 0x1],
            'the row above the first is no item, its column still told');
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, 150, -2 * height), [-2, -2, 1, 0x4],
            'further up the index goes negative');
        assert.deepEqual(hit(LVM.SUBITEMHITTEST, 150, 3 * height), [-1, -1, 1, 0x1], 'below');
        assert.deepEqual(hit(LVM.HITTEST, 150, middle), [-1, -1, 10, 0x1],
            'LVM_HITTEST: the item is its first column, the subitem untouched');
        lv.send(LVM.SETEXTENDEDLISTVIEWSTYLE, 0, 0x20);
        assert.deepEqual(hit(LVM.HITTEST, 150, middle), [0, 0, 10, 0xe],
            'a full row answers the whole item');
        assert.deepEqual(hit(LVM.HITTEST, 50, middle), [0, 0, 10, 0x4],
            'its first column still its part');
    });

test('a 64-bit list reads its columns and items where the program put them, and asks at that width',
    async()=>{
        // commctrl.h under _WIN64: LVCOLUMN's pszText at 16; LVITEM's pszText at 24, cchTextMax
        // 32, lParam 40, 88 bytes; NMLVDISPINFO's item and NMLISTVIEW's iItem at 24, its lParam
        // at 56.
        const [AT, NAME, OUT] = [HIGH + 0x1000, HIGH + 0x2000, HIGH + 0x3000];
        const PARAM = 0x1_4000_0010;
        /** @type {[number, number, number][]} */
        const told = [];
        /** @type {number[]} */
        const rooms = [];
        /** @type {ReturnType<typeof wideControl>} */
        const wide = wideControl(createListViewProcedure, (hwnd, message, id, at)=>{
            if (message !== WM_NOTIFY)
            {
                return message === 0x0055 ? 2 : 0;
            }
            const code = wide.guest.i32(at + 16);
            const asked = code === LVN_GETDISPINFOW;
            told.push([code, wide.guest.i32(at + 24 + (asked ? 4 : 0)),
                wide.guest.iptr(at + (asked ? 24 + 40 : 56))]);
            if (asked)
            {
                rooms.push(wide.guest.i32(at + 24 + 32));
                wide.putWide(wide.guest.ptr(at + 24 + 24), 'given');
            }
            return 0;
        });
        wide.record.style = LVS_REPORT;
        await wide.send(0x0001, 0, 0);
        wide.guest.set32(AT, LVCF_TEXT | LVCF_WIDTH);
        wide.guest.set32(AT + 8, 70);
        wide.guest.setPtr(AT + 16, NAME);
        wide.putWide(NAME, 'Name');
        assert.equal(await wide.send(LVM.INSERTCOLUMNW, 0, AT), 0);
        /** @param {number} index @param {number} text @param {number} param */
        const insert = (index, text, param)=>{
            wide.guest.fill(AT, 0, 88);
            wide.guest.set32(AT, LVIF_TEXT | LVIF_PARAM);
            wide.guest.set32(AT + 4, index);
            wide.guest.setIptr(AT + 24, text);
            wide.guest.setIptr(AT + 40, param);
            return wide.send(LVM.INSERTITEMW, 0, AT);
        };
        wide.putWide(NAME, '7z.exe');
        assert.equal(await insert(0, NAME, PARAM), 0);
        assert.equal(await insert(1, -1, -1), 1, 'LPSTR_TEXTCALLBACK, an lParam of -1');
        told.length = 0;
        /** @param {number} index */
        const read = async index=>{
            wide.guest.fill(OUT, 0, 88);
            wide.guest.set32(OUT, LVIF_TEXT | LVIF_PARAM);
            wide.guest.set32(OUT + 4, index);
            wide.guest.setPtr(OUT + 24, OUT + 0x100);
            wide.guest.set32(OUT + 32, 20);
            assert.equal(await wide.send(LVM.GETITEMW, 0, OUT), 1);
            return [wide.guest.wstr(OUT + 0x100, 40), wide.guest.iptr(OUT + 40)];
        };
        assert.deepEqual(await read(0), ['7z.exe', PARAM]);
        assert.deepEqual(await read(1), ['given', -1]);
        assert.deepEqual(told.splice(0), [[LVN_GETDISPINFOW, 1, -1]]);
        // The list's own asking, to measure a column by its texts, gives room for 260 characters.
        await wide.send(LVM.SETCOLUMNWIDTH, 0, -1);
        assert.deepEqual([rooms[0], new Set(rooms.slice(1))], [20, new Set([260])]);
        told.length = 0;
        await wide.send(LVM.DELETEITEM, 0, 0);
        assert.deepEqual(told, [[LVN_DELETEITEM, 0, PARAM]], 'the lParam whole');
    });

test('the mouse and the keys are told to the parent, a double click and Enter activate', async()=>{
    const [DOWN, UP, DOUBLE, RIGHT, RIGHT_UP, KEY] = [0x0201, 0x0202, 0x0203, 0x0204, 0x0205,
        0x0100];
    const [CLICK, DBLCLK, RCLICK, RETURN, ACTIVATE, KEYDOWN] = [-2, -3, -5, -4, -114, -155];
    const lv = listview(LVS_REPORT);
    await lv.column();
    for (const index of [0, 1, 2, 3])
    {
        await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text: `${index}` }));
    }
    /** The middle of a row; none is past the last. @param {number} index */
    const row = index=>{
        lv.view.setInt32(BUFFER, 0, true);
        lv.send(LVM.GETITEMRECT, Math.min(index, 3), BUFFER);
        const [top, bottom] = [4, 12].map(at=>lv.view.getInt32(BUFFER + at, true));
        return (((top + bottom) >> 1) + Math.max(0, index - 3) * (bottom - top)) << 16 | 5;
    };
    /** What was told, but the changes of state. @param {number} message @param {number} to */
    const told = async(message, to)=>{
        lv.heard.length = 0;
        await (message === KEY ? lv.send(message, to, 0) : lv.send(message, 0, row(to)));
        return lv.heard.filter(([code])=>code !== LVN_ITEMCHANGING && code !== LVN_ITEMCHANGED)
            .map(([code, item])=>(code === KEYDOWN ? [code, item & 0xffff] : [code, item]));
    };
    assert.deepEqual(await told(DOWN, 1), []);
    assert.deepEqual(await told(UP, 1), [[CLICK, 1]]);
    assert.deepEqual(await told(DOUBLE, 1), [[DBLCLK, 1], [ACTIVATE, 1]]);
    assert.deepEqual(await told(RIGHT_UP, 2), [], 'no press before it');
    await told(RIGHT, 2);
    assert.deepEqual(await told(RIGHT_UP, 2), [[RCLICK, 2]]);
    assert.deepEqual(await told(KEY, 0x0d), [[KEYDOWN, 0x0d], [RETURN, 0], [ACTIVATE, 2]]);
    assert.deepEqual(await told(KEY, 0x08), [[KEYDOWN, 0x08]]);
    // Past the last item: the click is told with none, and nothing is activated.
    await told(DOWN, 6);
    assert.equal(lv.send(LVM.GETSELECTEDCOUNT, 0, 0), 0, 'and nothing stays selected');
    assert.deepEqual(await told(UP, 6), [[CLICK, -1]]);
    assert.deepEqual(await told(DOUBLE, 6), [[DBLCLK, -1]]);
});

for (const destroyed of [false, true])
{
    test(`a click after Shift was let go in another thread's window${
        destroyed ? ', gone since,' : ''} chooses that item alone`, async()=>{
        const [first, second] = [{ id: 0x104 }, { id: 0x108 }];
        const caller = { current: first };
        /** The keyboard as it is now. @type {Set<number>} */
        const held = new Set();
        const context = setupBars({ createGdiDrawing, createScreen, ...surfaces },
            { caller, keyState: vk=>(held.has(vk) ? 0x8000 : 0) });
        const { fns, memory, queue, send } = context;
        const own = await context.makeParent();
        const list = await context.control('SysListView32', LVS_REPORT, [0, 0, 200, 150]);
        memory.put32s(BLOCK, [LVCF_WIDTH, 0, 150, 0, 0, 0, 0, 0]);
        await send([list, LVM.INSERTCOLUMNA, 0, BLOCK]);
        for (const index of [0, 1, 2, 3])
        {
            memory.put32s(BLOCK, [LVIF_PARAM, index, 0, 0, 0, 0, 0, 0, index, 0]);
            assert.equal(await send([list, LVM.INSERTITEMA, 0, BLOCK]), index);
        }
        caller.current = second;
        const other = await context.makeParent();
        /** A key or the button moved: the keyboard first, then its message. */
        const moved = (/** @type {number} */ message, /** @type {number} */ vk,
            /** @type {boolean} */ down, at = { x: 0, y: 0 })=>
        {
            held[down ? 'add' : 'delete'](vk);
            queue.post({ hwnd: 0, message, wParam: message < 0x200 ? vk : 0,
                lParam: 0x00010001, ...at });
        };
        /** @param {{ id: number }} thread @param {number} hwnd */
        const focus = async(thread, hwnd)=>{
            caller.current = thread;
            await fns.SetForegroundWindow.handler([hwnd]);
            await fns.SetFocus.handler([hwnd]);
        };
        /** The items chosen after a click on one. @param {number} index */
        const click = async index=>{
            memory.put32s(RECT, [0]);
            await send([list, LVM.GETITEMRECT, index, RECT]);
            const point = context.toScreen(list, 5, memory.i32(RECT + 4) + 2);
            moved(0x0201, 1, true, point);
            moved(0x0202, 1, false, point);
            await context.pump();
            /** @type {number[]} */
            const states = [];
            for (const at of [0, 1, 2, 3])
            {
                states.push(await send([list, LVM.GETITEMSTATE, at, LVIS_SELECTED]));
            }
            return [0, 1, 2, 3].filter(at=>states[at] !== 0);
        };
        await focus(second, other);
        await fns.ShowWindow.handler([other, 0]);
        await focus(first, own);
        assert.deepEqual(await click(1), [1]);
        moved(0x0100, 0x10, true);
        assert.deepEqual(await click(2), [1, 2], 'held');
        await fns.ShowWindow.handler([other, 5]);
        await focus(second, other);
        moved(0x0101, 0x10, false);
        await fns[destroyed ? 'DestroyWindow' : 'ShowWindow'].handler([other, 0]);
        await focus(first, own);
        assert.deepEqual(await click(3), [3], 'let go');
    });
}

test('Ctrl and a click choose one item more or less, Shift the items from the mark', async()=>{
    const [SHIFT, CONTROL] = [0x10, 0x11];
    const down = new Set();
    const lv = listview(LVS_REPORT, ()=>0, undefined, key=>down.has(key));
    await lv.column();
    for (const index of [0, 1, 2, 3])
    {
        await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text: `${index}` }));
    }
    /** @param {number} index @param {number[]} keys */
    const click = async(index, ...keys)=>{
        down.clear();
        keys.forEach(key=>down.add(key));
        lv.view.setInt32(BUFFER, 0, true);
        lv.send(LVM.GETITEMRECT, index, BUFFER);
        await lv.send(0x0201, 0, (lv.view.getInt32(BUFFER + 4, true) + 2) << 16 | 5);
        return [0, 1, 2, 3].filter(at=>lv.send(LVM.GETITEMSTATE, at, LVIS_SELECTED) !== 0);
    };
    assert.deepEqual(await click(0), [0]);
    assert.deepEqual(await click(2, CONTROL), [0, 2]);
    assert.deepEqual(await click(0, CONTROL), [2]);
    assert.deepEqual(await click(1), [1]);
    assert.deepEqual(await click(3, SHIFT), [1, 2, 3]);
    assert.deepEqual(await click(0, SHIFT), [0, 1]);
    lv.record.style |= LVS_SINGLESEL;
    assert.deepEqual(await click(2, CONTROL), [2]);
});

test('a report longer than its window has a bar, and the keys, the bar and the wheel scroll it',
    async()=>{
        const lv = listview(LVS_REPORT);
        for (let index = 0; index < 40; index++)
        {
            await lv.send(LVM.INSERTITEMA, index, lv.item(LVIF_TEXT, index, { text: `${index}` }));
        }
        const { page } = lv.record.bar;
        assert.deepEqual(lv.record.bar, { shown: true, total: 40, page, top: 0 });
        /** Where a message leaves the first row. @param {number} message @param {number} wParam */
        const top = async(message, wParam)=>{
            await lv.send(message, wParam, 0);
            assert.equal(lv.record.bar.top, lv.send(LVM.GETTOPINDEX, 0, 0));
            return lv.record.bar.top;
        };
        const [KEY, SCROLL, WHEEL] = [0x0100, 0x0115, 0x020a];
        assert.equal(await top(KEY, 0x23), 40 - page, 'End');
        assert.equal(await top(KEY, 0x24), 0, 'Home');
        assert.equal(await top(KEY, 0x22), 1, 'a page on, and it shows');
        assert.equal(await top(SCROLL, 1), 2);
        assert.equal(await top(SCROLL, 3), 2 + page);
        assert.equal(await top(SCROLL, 20 << 16 | 5), 20);
        assert.equal(await top(SCROLL, 7), 40 - page);
        assert.equal(await top(WHEEL, 120 << 16), 40 - page - 3);
        assert.equal(await top(LVM.ENSUREVISIBLE, 5), 5);
        await lv.send(LVM.DELETEALLITEMS, 0, 0);
        assert.equal(lv.record.bar.shown, false);
    });
