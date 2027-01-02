/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// What Windows answers is as Wine's richole.c and editor.c (test_InsertObject,
// test_GetClientSite, test_EM_SELECTIONTYPE) have it.

import assert from 'node:assert/strict';
import { testAtWidths } from '../common/guest.fixture.js';
import { oleProcess } from '../ole32/ole2.fixture.js';
import { createRichObjects } from './objects.js';
import { createRichEditControls } from './richedit.js';

const WM_NCDESTROY = 0x82;
const EM_SETSEL = 0xb1;
const EM_GETOLEINTERFACE = 0x400 + 60;
const EM_SELECTIONTYPE = 0x400 + 66;
const EM_SETOLECALLBACK = 0x400 + 70;
const WM_PAINT = 0xf;
const S_OK = 0;
const S_FALSE = 1;
const E_INVALIDARG = 0x80070057 | 0;
const CO_E_RELEASED = 0x800401ff | 0;
const IID_IOLEWINDOW = '{00000114-0000-0000-C000-000000000046}';
const IID_IVIEWOBJECT = '{0000010D-0000-0000-C000-000000000046}';
const CLSID = '{12345678-0000-0000-C000-000000000046}';
/** IRichEditOle's slots. */
const RICH = { RELEASE: 2, GET_CLIENT_SITE: 3, COUNT: 4, LINKS: 5, GET_OBJECT: 6, INSERT: 7 };

/** REOBJECT restated: three pointers after 24 bytes, then five dwords. @param {4 | 8} P */
const layout = P=>({ cp: 4, clsid: 8, poleobj: 24, pstg: 24 + P, polesite: 24 + 2 * P,
    cx: 24 + 3 * P, cy: 28 + 3 * P, aspect: 32 + 3 * P, flags: 36 + 3 * P, user: 40 + 3 * P,
    size: P === 8 ? 72 : 56 });

/**
 * A rich edit with a program's text, and an edit under it that keeps the selection.
 *
 * @param {4 | 8} pointerSize @param {string} text
 */
function control(pointerSize, text){
    const p = oleProcess({ pointerSize });
    const { guest } = p.env;
    const R = layout(pointerSize);
    const state = /** @type {any} */ ({ undo: null, selStart: 0, selEnd: 0 });
    const record = { title: text, hwnd: 0x10020, style: 0 };
    const objects = createRichObjects({ guest, publish: p.env.publish,
        callMethod: p.callMethod, allocate: p.heap.allocate, release: p.heap.free });
    const [definition] = createRichEditControls(/** @type {any} */ ({
        guest, invalidate: ()=>{}, sysColor: ()=>0, draw: {}, endPaint: ()=>{},
        contextOn: ()=>({ hdc: 0x77, rect: { left: 0, top: 0, right: 200, bottom: 100 } }),
    }), /** @type {any} */ ({
        stateOf: ()=>state,
        editProc: (/** @type {any} */ _, /** @type {any} */ sent)=>{
            if (sent.message === EM_SETSEL)
            {
                [state.selStart, state.selEnd] = [sent.wParam, sent.lParam];
            }
            return 0;
        },
        /** @type {(one: any, from: number, to: number, into: string) => void} */
        replaceText: (one, from, to, into)=>{
            const before = one.title;
            one.title = before.slice(0, from) + into + before.slice(to);
            state.formats.replaced(before, one.title, from, to);
        },
        rememberUndo: ()=>{
            state.undo = { formats: state.formats.remember() };
        },
        caretPoint: (/** @type {any} */ _, /** @type {number} */ hdc, /** @type {any} */ rect,
            /** @type {number} */ at)=>({ x: 10 * at, y: 5, height: 16 }),
    }), use=>use(objects));
    /** @param {number} message @param {number} [wParam] @param {number} [lParam] */
    const send = async(message, wParam = 0, lParam = 0)=>
        definition.procedure(record, { hwnd: record.hwnd, message, wParam, lParam });
    /** The control's IRichEditOle, a reference the caller's. */
    const rich = async()=>{
        const out = p.out();
        assert.equal(await send(EM_GETOLEINTERFACE, 0, out), 1);
        return guest.ptr(out);
    };
    /** @param {Partial<Record<keyof typeof R, number>>} fields */
    const reobject = fields=>{
        const at = p.out(R.size, R.size);
        guest.setGuid(at + R.clsid, CLSID);
        for (const [name, value] of Object.entries(fields))
        {
            const where = at + R[/** @type {keyof typeof R} */ (name)];
            if (/^p/.test(name))
            {
                guest.setPtr(where, value);
            }
            else
            {
                guest.set32(where, value);
            }
        }
        return at;
    };
    /** What an object there says of itself. @param {number} at */
    const told = at=>({ cp: guest.i32(at + R.cp), user: guest.u32(at + R.user),
        poleobj: guest.ptr(at + R.poleobj), polesite: guest.ptr(at + R.polesite) });
    return { p, guest, state, record, send, rich, reobject, told, R };
}

testAtWidths('objects stand in the text in its order, and are found by number, place or selection',
    async pointerSize=>{
        const c = control(pointerSize, 'abcdefg');
        const ole = await c.rich();
        assert.equal(await c.rich(), ole, 'the control\'s one');
        assert.equal(await c.p.callMethod(ole, RICH.RELEASE, []), 2, 'the control holds it');
        assert.equal(await c.p.callMethod(ole, RICH.INSERT, [0]), E_INVALIDARG);

        for (const [from, user] of [[0, 1], [2, 2], [1, 3]])
        {
            await c.send(EM_SETSEL, from, from + 1);
            assert.equal(await c.p.callMethod(ole, RICH.INSERT,
                [c.reobject({ cp: -1, user, cx: 10, cy: 10 })]), S_OK);
        }
        assert.equal(await c.p.callMethod(ole, RICH.COUNT, []), 3);
        assert.equal(await c.p.callMethod(ole, RICH.LINKS, []), 0);
        assert.equal(c.record.title, '   defg', 'a space each to who reads the text');

        /** @param {number} index @param {number} [cp] */
        const found = async(index, cp = 0)=>{
            const at = c.reobject({ cp, user: 99 });
            const hr = await c.p.callMethod(ole, RICH.GET_OBJECT, [index, at, 7]);
            return [hr, c.told(at).cp, c.told(at).user];
        };
        assert.deepEqual([await found(0), await found(1), await found(2)],
            [[S_OK, 0, 1], [S_OK, 1, 3], [S_OK, 2, 2]]);
        assert.deepEqual(await found(3), [E_INVALIDARG, 0, 99], 'nothing written');
        assert.deepEqual(await found(-10), [E_INVALIDARG, 0, 99]);
        assert.deepEqual(await found(-2, 1), [S_OK, 1, 3], 'REO_IOB_USE_CP');
        assert.deepEqual(await found(-2, 4), [E_INVALIDARG, 4, 99]);
        await c.send(EM_SETSEL, 1, 3);
        assert.deepEqual(await found(-1), [S_OK, 1, 3], 'REO_IOB_SELECTION: its first');
        await c.send(EM_SETSEL, 4, 5);
        assert.deepEqual(await found(-1), [E_INVALIDARG, 0, 99]);

        /** @param {number} from @param {number} to */
        const type = async(from, to)=>{
            await c.send(EM_SETSEL, from, to);
            return c.send(EM_SELECTIONTYPE);
        };
        // SEL_EMPTY, SEL_TEXT, SEL_OBJECT, SEL_MULTICHAR 4, SEL_MULTIOBJECT 8.
        assert.deepEqual([await type(4, 4), await type(4, 5), await type(4, 6), await type(0, 1),
            await type(0, 2), await type(2, 4), await type(0, 5)], [0, 1, 5, 2, 10, 3, 15]);
    });

testAtWidths('an object is held from its insertion until neither the text nor an undo has it',
    async pointerSize=>{
        const c = control(pointerSize, 'abc');
        const ole = await c.rich();
        const extent = { 18: (/** @type {number[]} */ [aspect, size])=>{
            assert.equal(aspect, 1);
            c.guest.set32(size, 800);
            c.guest.set32(size + 4, 400);
            return S_OK;
        } };
        const object = c.p.guestObject([], extent);
        let answer = S_FALSE;
        /** @type {number[][]} */
        const asked = [];
        const callback = c.p.guestObject([], {
            6: ([clsid, storage, cp])=>{
                asked.push([storage, cp]);
                assert.equal(c.guest.guid(clsid), CLSID);
                return answer;
            },
            7: ()=>S_OK,
        }, { 7: 'DeleteObject' });
        assert.equal(await c.send(EM_SETOLECALLBACK, 0, callback.pointer), 1);
        assert.equal(callback.refs, 2);

        const into = c.reobject({ cp: 1, poleobj: object.pointer, aspect: 1 });
        assert.equal(await c.p.callMethod(ole, RICH.INSERT, [into]), S_FALSE, 'refused by it');
        assert.deepEqual([asked, c.record.title, object.refs], [[[0, -1]], 'abc', 1]);
        answer = S_OK;
        assert.equal(await c.p.callMethod(ole, RICH.INSERT, [into]), S_OK);
        assert.equal(c.record.title, 'a bc', 'before a character, which stays');
        assert.equal(object.refs, 2);

        const out = c.reobject({});
        assert.equal(await c.p.callMethod(ole, RICH.GET_OBJECT, [0, out, 0]), S_OK);
        assert.deepEqual([c.told(out).poleobj, object.refs], [0, 2], 'no interface asked for');
        assert.deepEqual([c.guest.i32(out + c.R.cx), c.guest.i32(out + c.R.cy)], [800, 400],
            'the size the object says, none being given');
        assert.equal(await c.p.callMethod(ole, RICH.GET_OBJECT, [0, out, 1]), S_OK);
        assert.deepEqual([c.told(out).poleobj, object.refs], [object.pointer, 3]);
        object.refs--;

        // Gone from the text, an undo still has it.
        const kept = c.state.formats.remember();
        c.state.undo = { formats: kept };
        c.state.formats.replaced('a bc', 'abc', 1, 2);
        await c.send(EM_SELECTIONTYPE);
        assert.deepEqual([object.refs, callback.calls.includes('DeleteObject')], [2, true]);
        c.state.undo = null;
        await c.send(EM_SELECTIONTYPE);
        assert.equal(object.refs, 1);

        assert.equal(await c.p.callMethod(ole, RICH.INSERT, [into]), S_OK);
        await c.send(WM_NCDESTROY);
        assert.deepEqual([object.refs, callback.refs], [1, 1], 'let go of with the window');
        assert.equal(await c.p.callMethod(ole, RICH.INSERT, [into]), CO_E_RELEASED);
        assert.equal(await c.p.callMethod(ole, RICH.RELEASE, []), 0);
    });

testAtWidths('a client site is a new one each time, and says which window it is in',
    async pointerSize=>{
        const c = control(pointerSize, '');
        const ole = await c.rich();
        const out = c.p.out();
        assert.equal(await c.p.callMethod(ole, RICH.GET_CLIENT_SITE, [out]), S_OK);
        const site = c.guest.ptr(out);
        await c.p.callMethod(ole, RICH.GET_CLIENT_SITE, [out]);
        assert.notEqual(c.guest.ptr(out), site);
        const window = await c.p.queryPointer(site, IID_IOLEWINDOW);
        assert.equal(await c.p.callMethod(window, 3, [0]), E_INVALIDARG);
        assert.equal(await c.p.callMethod(window, 3, [out]), S_OK);
        assert.equal(c.guest.ptr(out), c.record.hwnd);
    });

testAtWidths('an object draws itself where its character stands, in its size on the screen',
    async pointerSize=>{
        const c = control(pointerSize, 'abc');
        const ole = await c.rich();
        /** @type {number[][]} */
        const drawn = [];
        const object = c.p.guestObject([IID_IVIEWOBJECT], { 3: args=>{
            drawn.push([...args.slice(0, 7).map(value=>value | 0),
                ...[0, 4, 8, 12].map(at=>c.guest.i32(args[6] + at))]);
            return S_OK;
        } });
        await c.p.callMethod(ole, RICH.INSERT, [c.reobject({ cp: 2, poleobj: object.pointer,
            cx: 2540, cy: 1270, aspect: 1 })]);
        await c.send(WM_PAINT);
        assert.equal(drawn.length, 1);
        assert.deepEqual(drawn[0].slice(0, 6), [1, -1, 0, 0, 0, 0x77]);
        assert.deepEqual(drawn[0].slice(7), [20, 5, 116, 53], 'an inch by half of one');
        assert.equal(object.refs, 2, 'the view let go of');
    });
