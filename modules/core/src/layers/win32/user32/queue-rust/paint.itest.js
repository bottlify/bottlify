/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHandleTable } from '../../../kernel/internal/handles.js';
import { createMessageQueue } from '../messages.js';
import { createPaintFunctions } from '../paint.js';
import { createWindowFunctions } from '../windows.js';
import { testDirectory } from '../directory.fixture.js';
import { modes, OUT, random, setup } from './queue.fixture.js';

/** @typedef {import('./queue.fixture.js').Fixture} Fixture */
/** @typedef {import('../paint.js').Rect} Rect */
/** @typedef {Record<string, { handler: (args: number[]) => number }>} Table */
/** @typedef {{ hwnd: number, style: number, updateArea?: Rect[] | null, erase?: boolean,
 *     internalPaint?: boolean, ncDirty?: boolean, painting?: number }} RecordOfWindow */

const HWND = 0x94;
const HDC = 0x440;
const BUFFER = 8192;

/** @param {Rect} a */
const words = a=>[a.left, a.top, a.right, a.bottom];

/** @param {Fixture} h */
function paintDriver(h){
    const { guest, layouts, k, frame, call, bytes, oracle } = h;
    const client = { left: 10, top: 20, right: 310, bottom: 220 };
    /** @type {RecordOfWindow} */
    const record = { hwnd: HWND, style: 0 };
    /** @type {number[]} */
    const events = [];
    /** @type {Rect[]} */
    let region = [];
    /** @type {Rect[]} */
    let clip = [];
    let erased = 0;
    const queue = createMessageQueue({ currentThread: ()=>({ id: 1 }), now: ()=>h.clock.now });
    queue.whenStirred(id=>events.push(k.STIR, id ?? 0, 0));
    queue.whenNews((id, mask)=>events.push(k.ARRIVAL, id ?? 0, mask));
    const paint = createPaintFunctions({
        host: {
            guest, pointerSize: layouts.pointerSize,
            dc: ()=>({ get: ()=>HDC, release: ()=>1 }),
            draw: { clip: (/** @type {number} */ dc, /** @type {Rect[]} */ area)=>{
                assert.equal(dc, HDC);
                clip = area;
            } },
            setRegion: (id, area)=>{
                assert.equal(id, 17);
                region = area;
            },
            regionBox: ()=>({ ...client, rects: region }),
        },
        geometry: {
            clientRect: ()=>client, windowRect: ()=>client, visibleClientRect: ()=>client,
            visibleWindowRect: ()=>client, clientSize: ()=>({ width: 300, height: 200 }),
        },
        WM_PAINT: 15,
        live: hwnd=>hwnd === HWND ? record : null,
        send: (hwnd, message)=>{
            events.push(message === 20 ? k.ERASE_DC : k.SEND, hwnd, message);
            return erased;
        },
        invalidated: ()=>queue.dirtied(1),
        painted: ()=>{},
    });
    const table = /** @type {Table} */ (/** @type {unknown} */ (paint.table));
    queue.paintsFrom(()=>paint.owesPaint(record) ? HWND : 0, ()=>{
        record.internalPaint = false;
    });
    assert.equal(call(k.WINDOW, { HWND, WP: [...words(client), ...words(client)] }), 1);
    const compareEvents = ()=>assert.deepEqual(h.announced(), events.splice(0));
    /** @param {number} at @param {Rect[]} area */
    function write(at, area){
        for (const value of area.flatMap(words))
        {
            guest.set32(at, value);
            at += 4;
        }
    }
    function check(){
        h.fill();
        const expected = table.GetUpdateRect.handler([HWND, OUT, 0]);
        assert.equal(call(k.UPDATE_RECT, { HWND }, 16), expected);
        h.compare();
        const owed = (record.erase ? 4 : 0) | (record.ncDirty ? 0x400 : 0)
            | (record.internalPaint ? 2 : 0);
        assert.equal(frame[k.DETAIL], owed);
        assert.equal(frame[k.DETAIL + 1], record.painting ?? 0);
        const area = paint.updateOf(record);
        h.fill(BUFFER);
        write(OUT, area);
        assert.equal(call(k.RAW_RGN, { HWND }, BUFFER), 1 + Math.min(area.length, 2));
        assert.equal(frame[k.COUNT], area.length);
        h.compare(BUFFER);
        h.fill(BUFFER);
        const result = table.GetUpdateRgn.handler([HWND, 17, 0]);
        write(OUT, region);
        assert.equal(call(k.UPDATE_RGN, { HWND }, BUFFER), result);
        assert.equal(frame[k.COUNT], region.length);
        h.compare(BUFFER);
        assert.equal(call(k.WAITING), queue.waiting());
        assert.equal(call(k.NEWS), queue.news());
    }
    /** @param {number} flags @param {number[]} [area] @param {boolean} [interrupt] */
    function redraw(flags, area = [], interrupt = false){
        h.fill();
        area.forEach((value, i)=>guest.set32(OUT + 4 * i, value));
        bytes.set(oracle.subarray(OUT, OUT + 16), OUT);
        h.prepare({ HWND, FLAGS: flags }, area.length * 4);
        if (interrupt)
        {
            h.withhold(k.REDRAW, k.DATA, 15);
            h.withhold(k.REDRAW, k.EVENTS);
        }
        const js = table.RedrawWindow.handler([HWND, area.length ? OUT : 0, 0, flags]);
        assert.equal(h.take(k.REDRAW), js);
        h.compare();
        compareEvents();
        check();
    }
    /** @param {boolean} add @param {Rect[]} parts */
    function pieces(add, parts){
        region = parts;
        write(OUT, parts);
        const size = parts.length * 16;
        bytes.set(oracle.subarray(OUT, OUT + size), OUT);
        const flags = k.REGION | (add ? 5 : 8);
        const api = add ? 'InvalidateRgn' : 'ValidateRgn';
        assert.equal(call(k.REDRAW, { HWND, FLAGS: flags, ARG: parts.length }, size),
            table[api].handler([HWND, 17, 1]));
        compareEvents();
        check();
    }
    /** @param {number} answer @param {boolean} [interrupt] */
    function begin(answer, interrupt = false){
        erased = answer;
        const size = layouts.PAINTSTRUCT.SIZE;
        h.fill(1200);
        h.prepare({ HWND, WP: HDC }, 1200);
        if (interrupt)
        {
            h.withhold(k.BEGIN, k.DATA, size - 1);
            h.withhold(k.BEGIN, k.EVENTS);
        }
        const dc = table.BeginPaint.handler([HWND, OUT]);
        assert.equal(h.take(k.BEGIN), dc);
        compareEvents();
        write(OUT + size, clip);
        assert.equal(frame[k.COUNT], clip.length);
        assert.equal(call(k.FINISH, { HWND, WP: HDC, ARG: answer }, size), dc);
        h.compare(1200);
        check();
        guest.set32(OUT, HDC);
        assert.equal(call(k.END_PAINT, { HWND, WP: HDC }), table.EndPaint.handler([HWND, OUT]));
        check();
    }
    /** @param {boolean} remove */
    function peek(remove){
        const entry = queue.peek({ hwnd: null, first: 0, last: 0, remove });
        const flags = remove ? k.REMOVE : 0;
        assert.equal(call(k.PEEK, { FLAGS: flags }, layouts.MSG.SIZE), Number(entry !== null));
        if (entry)
        {
            assert.equal(frame[k.MESSAGE], entry.hwnd);
            assert.equal(frame[k.MESSAGE + 1], entry.message);
        }
        check();
    }
    /** @param {boolean} asRegion */
    function erase(asRegion){
        const op = asRegion ? k.UPDATE_RGN : k.UPDATE_RECT;
        h.fill(BUFFER);
        h.prepare({ HWND, ARG: 1 }, BUFFER);
        h.withhold(op, k.DATA, 15);
        h.withhold(op, k.EVENTS);
        const api = asRegion ? 'GetUpdateRgn' : 'GetUpdateRect';
        const result = table[api].handler([HWND, asRegion ? 17 : OUT, 1]);
        if (asRegion)
        {
            write(OUT, region);
        }
        assert.equal(h.take(op), result);
        h.compare(BUFFER);
        compareEvents();
        check();
    }
    // cold: one window and its oracle for the full program.
    return { redraw, pieces, begin, peek, erase };
}

/** @param {Fixture} h */
function regions(h){
    const { redraw, pieces, begin, peek, erase } = paintDriver(h);
    const { k, frame } = h;
    redraw(0x405, [305, 135, -10, 4], true);
    redraw(8, [100, 25, 115, 59]);
    h.prepare({ HWND }, BUFFER);
    h.withhold(k.RAW_RGN, k.DATA, 15);
    assert.equal(h.take(k.RAW_RGN), 3);
    assert.equal(frame[k.COUNT], 4);
    peek(false);
    peek(true);
    begin(1, true);
    redraw(0x405);
    erase(false);
    redraw(0x405);
    redraw(8, [16, 10, 91, 33]);
    erase(true);
    redraw(8);
    redraw(0x401, [-20, -50, -10, -5]);
    peek(true);
    redraw(0x200);
    redraw(2);
    peek(false);
    peek(true);
    peek(true);
    pieces(true, [{ left: -1, top: 0, right: 40, bottom: 40 },
        { left: 40, top: 0, right: 70, bottom: 40 }]);
    pieces(false, [{ left: 2, top: 4, right: 10, bottom: 30 },
        { left: 30, top: 12, right: 56, bottom: 19 }]);
    begin(0);
    for (let i = 0; i <= 64; i++)
    {
        redraw(1, [i * 3, 5, i * 3 + 1, 6]);
    }
    assert.equal(h.call(k.RAW_RGN, { HWND }, BUFFER), 2);
    assert.equal(frame[k.COUNT], 1);
    for (const seed of [0x964274, 0x13ac432])
    {
        const pick = random(seed);
        const flags = [1, 5, 8, 8, 5, 0x405, 0x200, 0x100, 2, 0x30, 0x820, 0x307];
        for (let i = 0; i < 180; i++)
        {
            const roll = pick(14);
            if (roll === 0)
            {
                begin(pick(2));
            }
            else if (roll === 1)
            {
                peek(pick(2) !== 0);
            }
            else
            {
                redraw(flags[roll - 2], pick(8)
                    ? [pick(350) - 25, pick(240) - 20, pick(350), pick(240)] : []);
            }
        }
    }
}

for (const [width, backing] of modes)
{
    test(`update pieces, erase and paint events, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            regions(h);
        }
        finally
        {
            h.close();
        }
    });
}

/** @param {Fixture} h */
async function handlers(h){
    const { guest, layouts, k, bytes, clock, frame, call } = h;
    const thread = { id: 1 };
    const now = ()=>clock.now;
    const queue = createMessageQueue({ currentThread: ()=>thread, now });
    /** @type {number} */
    let error;
    const host = {
        guest, queue, directory: testDirectory(), handles: createHandleTable(),
        pointerSize: layouts.pointerSize, screen: { width: 800, height: 600, bitsPerPixel: 32 },
        dispatch: ()=>1, callerThread: ()=>thread, now, timeNow: now,
        threadExists: (/** @type {number} */ id)=>id === 1 || id === 2,
        setLastError: (/** @type {number} */ code)=>{ error = code; },
        idle: ()=>{ throw new Error('unexpected sleep'); },
        park: ()=>{ throw new Error('unexpected park'); },
    };
    const fns = createWindowFunctions(/** @type {import('../windows.js').WindowHost} */ (
        /** @type {unknown} */ (host)));
    const table = /** @type {Record<string, {
        handler: (args: number[]) => number | Promise<number> }>} */ (
        /** @type {unknown} */ (fns));
    /** @param {string} name @param {...number} args */
    const js = (name, ...args)=>table[name].handler(args);
    const nameAt = 0x19000;
    const cls = 0x19200;
    const wc = layouts.WNDCLASSA;
    guest.setText(nameAt, 'QueueWindow', false);
    guest.setPtr(cls + wc.lpfnWndProc, 0x401000);
    guest.setPtr(cls + wc.hInstance, 0x400000);
    guest.setPtr(cls + wc.lpszClassName, nameAt);
    assert.ok(await js('RegisterClassA', cls));
    /** @param {number} parent @param {number} x @param {number} y
     * @param {number} width @param {number} height */
    async function create(parent, x, y, width, height){
        const style = parent ? 0x50000000 : 0x90000000;
        const id = await js('CreateWindowExA', 0, nameAt, 0, style, x, y,
            width, height, parent, 0, 0x400000, 0);
        assert.ok(id);
        const area = [x, y, x + width, y + height];
        assert.equal(call(k.WINDOW, { HWND: id, TARGET: parent, WP: [...area, ...area] }), 1);
        return id;
    }
    const root = await create(0, 0, 0, 260, 140);
    const child = await create(root, 12, 14, 80, 60);
    assert.equal(await js('RedrawWindow', root, 0, 0, 0x898), 1);
    // Drop creation traffic on the reference side before the first compared post.
    queue.purge(root);
    queue.purge(child);
    await js('PeekMessageW', OUT, 0, 0, 0, 0);
    /** @param {number} hwnd @param {number} first @param {number} remove */
    async function peek(hwnd, first, remove){
        h.fill();
        const result = await js('PeekMessageW', OUT, hwnd, first, first, remove);
        const flags = k.PROGRAM | (remove ? k.REMOVE : 0);
        assert.equal(call(k.PEEK, { HWND: hwnd, FLAGS: flags, FIRST: first, LAST: first },
            layouts.MSG.SIZE), result);
        h.compare();
    }
    const seed = random(0x578dd);
    for (let i = 0; i < 80; i++)
    {
        const hwnd = seed(2) ? root : child;
        const given = [seed(160) - 8, seed(70), seed(220), seed(120)];
        given.forEach((v, j)=>guest.set32(OUT + j * 4, v));
        bytes.set(h.oracle.subarray(OUT, OUT + 16), OUT);
        const validate = seed(4) === 0;
        const erase = seed(2);
        const api = validate ? 'ValidateRect' : 'InvalidateRect';
        const expected = await js(api, hwnd, OUT, erase);
        assert.equal(call(k.REDRAW, { HWND: hwnd, FLAGS: validate ? 8 : 1 | (erase << 2) }, 16),
            expected);
        for (const id of [root, child])
        {
            h.fill();
            assert.equal(call(k.UPDATE_RECT, { HWND: id }, 16),
                await js('GetUpdateRect', id, OUT, 0));
            h.compare();
        }
        await peek(0, 15, seed(2));
        if (seed(3) === 0)
        {
            assert.equal(call(k.POST, { HWND: hwnd, KIND: 0x419, WP: i, LP: -i }),
                await js('PostMessageW', hwnd, 0x419, i, -i));
            await peek(0, 0, 1);
        }
        assert.equal(call(k.STATUS, { ARG: 0x4ff }), await js('GetQueueStatus', 0x4ff));
    }
    assert.equal(call(k.REDRAW, { HWND: root, FLAGS: 0x898 }),
        await js('RedrawWindow', root, 0, 0, 0x898));
    const auto = await js('SetTimer', 0, 123, 10, 0);
    assert.equal(call(k.SET_TIMER, { WP: 123, ARG: 10 }), auto);
    for (const id of [0, 2, 1, 2])
    {
        assert.equal(call(k.SET_TIMER, { HWND: child, WP: id, ARG: 10 }),
            await js('SetTimer', child, id, 10, 0));
    }
    clock.now += 43;
    for (let i = 0; i < 5; i++)
    {
        await peek(0, 0x113, 1);
    }
    assert.equal(call(k.KILL, { WP: auto }), await js('KillTimer', 0, auto));
    assert.equal(call(k.POST, { FLAGS: k.EXPLICIT, TARGET: 1, KIND: 0x415, WP: 91 }),
        await js('PostThreadMessageW', 1, 0x415, 91, 0));
    const wait = { ARG: 8, AFTER: [clock.now >>> 0, 1] };
    assert.equal(call(k.WAIT, wait), await js('MsgWaitForMultipleObjects', 0, 0, 0, 0, 8));
    await peek(0xffffffff, 0, 0);
    assert.equal(call(k.WAIT, wait), await js('MsgWaitForMultipleObjects', 0, 0, 0, 0, 8));
    assert.equal(call(k.WAIT_MESSAGE), await js('WaitMessage'));
    await js('PostQuitMessage', -19);
    call(k.QUIT, { WP: -19 });
    for (let i = 0; i < 2; i++)
    {
        h.fill();
        assert.equal(call(k.GET, {}, layouts.MSG.SIZE), await js('GetMessageW', OUT, 0, 0, 0));
        h.compare();
    }
    error = 0;
    assert.equal(call(k.GET, { HWND: 0x777777 }) | 0,
        await js('GetMessageW', OUT, 0x777777, 0, 0));
    assert.equal(frame[k.ERROR], error);
    h.prepare({ HWND: root });
    h.unchanged(()=>h.issue(k.DESTROY), k.BUSY);
    for (const id of [child, root])
    {
        assert.equal(call(k.DESTROY, { HWND: id }), await js('DestroyWindow', id));
    }
    assert.equal(call(k.STATS), 0);
    assert.equal(frame[k.INFO], queue.diagnostics().timers);
}

for (const [width, backing] of modes)
{
    test(`window handlers with child, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            await handlers(h);
        }
        finally
        {
            h.close();
        }
    });
}

/** @param {Fixture} h */
function siblings(h){
    const { k, call, prepare, frame, layouts } = h;
    const client = [0, 0, 80, 60];
    const inset = [10, 10, 35, 40];
    const panel = { HWND: 10, WP: [...client, ...client] };
    const label = { HWND: 11, TARGET: 10, WP: [...inset, ...inset], EXTRA: 32 };
    const picture = { ...label, HWND: 12, EXTRA: 0 };
    assert.equal(call(k.WINDOW, panel), 1);
    assert.equal(call(k.WINDOW, label), 1);
    assert.equal(call(k.WINDOW, picture), 1);
    assert.equal(call(k.LOCK_UPDATE, { HWND: 12 }), 1);
    assert.equal(call(k.LOCK_UPDATE, { HWND: 11 }), 0);
    assert.equal(call(k.LOCK_UPDATE), 1);
    prepare({ ...panel, TARGET: 11 });
    h.unchanged(()=>h.issue(k.WINDOW), k.BAD_RANGE);
    h.clock.tid = 2;
    prepare(picture);
    h.unchanged(()=>h.issue(k.WINDOW), k.STALE);
    h.clock.tid = 1;
    prepare({ HWND: 12, FLAGS: k.REGION | 1, ARG: k.PIECES + 1 });
    h.unchanged(()=>h.issue(k.REDRAW), k.NO_ROOM);
    assert.equal(call(k.REDRAW, { HWND: 12, FLAGS: 1 }), 1);
    assert.equal(call(k.UPDATE_RECT, { HWND: 11 }, 16), 1);
    assert.equal(frame[k.DETAIL], 4);
    assert.equal(call(k.GET, {}, layouts.MSG.SIZE), 1);
    assert.equal(frame[k.MESSAGE], 12);
    assert.equal(call(k.WINDOW, { ...picture, FLAGS: k.FROZEN }), 1);
    assert.equal(call(k.GET, {}, layouts.MSG.SIZE), 1);
    assert.equal(frame[k.MESSAGE], 11);
    assert.equal(call(k.WINDOW, { ...panel, FLAGS: k.HIDDEN }), 1);
    assert.equal(call(k.WAITING), 0);
    assert.equal(call(k.WINDOW, { ...panel, FLAGS: k.DYING }), 1);
    assert.equal(call(k.WAITING), 0);
    call(k.WINDOW, panel);
    call(k.WINDOW, picture);
    call(k.REDRAW, { HWND: 10, FLAGS: 1 | 128 });
    call(k.REDRAW, { HWND: 12, FLAGS: 0x100 });
    assert.deepEqual(h.announced(), [k.SEND, 12, 15]);
    assert.equal(call(k.RAW_RGN, { HWND: 10 }, BUFFER), 3);
    assert.equal(frame[k.COUNT], 4);
    call(k.REDRAW, { HWND: 10, FLAGS: 8 | 128 });
    call(k.WINDOW, { ...panel, ARG: 0x02000000 });
    call(k.REDRAW, { HWND: 10, FLAGS: 1 });
    assert.equal(call(k.UPDATE_RECT, { HWND: 12 }), 0);
    call(k.REDRAW, { HWND: 10, FLAGS: 1 | 128 | 0x100 });
    assert.deepEqual(h.announced().slice(-9), [k.SEND, 10, 15, k.SEND, 12, 15, k.SEND, 11, 15]);
    call(k.REDRAW, { HWND: 12, FLAGS: 5 | 0x400 });
    prepare({ HWND: 12, ARG: 1 }, 16);
    h.withhold(k.UPDATE_RECT, k.EVENTS);
    assert.equal(h.take(k.UPDATE_RECT), 1);
    assert.deepEqual(h.announced(), [k.SEND, 12, 0x85, k.ERASE_DC, 12, 20]);
    call(k.BEGIN, { HWND: 12, WP: HDC }, 1200);
    call(k.REDRAW, { HWND: 12, FLAGS: 1 });
    prepare({ HWND: 12, WP: HDC, ARG: 1 }, layouts.PAINTSTRUCT.SIZE);
    h.withhold(k.FINISH, k.DATA);
    assert.equal(h.take(k.FINISH), HDC);
    assert.equal(call(k.END_PAINT, { HWND: 12, WP: HDC }), 1);
    assert.equal(call(k.UPDATE_RECT, { HWND: 12 }), 1);
}

for (const [width, backing] of modes)
{
    test(`sibling order and re-invalidation, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            siblings(h);
        }
        finally
        {
            h.close();
        }
    });
}
