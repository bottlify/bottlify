/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { rustModule } from '../../../../system/rust-module.js';
import { createMessageQueue } from '../messages.js';
import { writeMessage } from '../structs.js';
import { MESSAGES_32, MESSAGES_64, SOURCE_SHA256 } from './messages.bytes.js';
import { FOUR, OUT, SPACE, modes, pair, random, setup } from './queue.fixture.js';

/** @typedef {import('./queue.fixture.js').Fixture} Fixture */
/** @typedef {import('../messages.js').PostedMessage} Posted */

test('messages uses only the run memory and PIC bases at both widths', ()=>{
    assert.equal(sourceDigest(PARTS.messages), SOURCE_SHA256);
    for (const bytes of [MESSAGES_32, MESSAGES_64])
    {
        const module = new WebAssembly.Module(/** @type {BufferSource} */ (bytes));
        assert.deepEqual(WebAssembly.Module.imports(module).map(field=>field.name),
            ['memory', '__memory_base', '__table_base']);
    }
});

/** @param {Fixture} h */
function reference(h){
    const { k, call, frame, clock, layouts, bytes, guest } = h;
    const keys = new Uint8Array(256);
    /** @type {number[]} */
    const notices = [];
    /** @type {((thread: { id: number }) => void)[]} */
    const exits = [];
    const queue = createMessageQueue({
        now: ()=>clock.now,
        currentThread: ()=>clock.tid === 0 ? null : { id: clock.tid },
        keyState: key=>(keys[key] & 128) << 8 | keys[key] & 1,
        onThreadEnd: listener=>exits.push(listener),
    });
    queue.ownersFrom(hwnd=>hwnd === 80 ? 1 : hwnd === 81 ? 2 : null);
    queue.whenStirred(id=>notices.push(k.STIR, id ?? 0, 0));
    queue.whenNews((id, mask)=>notices.push(k.ARRIVAL, id ?? 0, mask));
    for (const id of [1, 2])
    {
        clock.tid = id;
        assert.equal(call(k.WINDOW, { HWND: 79 + id, WP: [0, 0, 90, 80, 0, 0, 90, 80] }), 1);
    }
    clock.tid = 1;
    const compareEvents = ()=>assert.deepEqual(h.announced(), notices.splice(0));
    function live(){
        bytes.set(keys, OUT);
        assert.equal(call(k.LIVE_KEYS, {}, 256), 1);
    }
    live();
    /** @param {Posted} message */
    function post(message){
        const { hwnd, wParam, lParam, time, x, y, side, wide, thread, unicode } = message;
        const flags = (x === undefined ? 0 : k.INPUT) | (unicode ? k.UNICODE : 0)
            | (thread === undefined ? 0 : k.EXPLICIT)
            | (wide?.w === undefined ? 0 : k.CARRIED_W)
            | (wide?.l === undefined ? 0 : k.CARRIED_L);
        queue.post(message);
        assert.equal(call(k.POST, { HWND: hwnd, KIND: message.message, FLAGS: flags,
            WP: [wParam, Number((wide?.w ?? 0n) >> 32n)],
            LP: [lParam, Number((wide?.l ?? 0n) >> 32n)], TIME: time ?? 0, X: x ?? 0,
            Y: y ?? 0, SIDE: side ?? 0, TARGET: thread ?? 0 }), 1);
        compareEvents();
    }
    /** @param {number} code */
    function quit(code){
        queue.postQuit(code);
        assert.equal(call(k.QUIT, { WP: code }), 0);
        compareEvents();
    }
    /** @param {number} hwnd @param {number} id @param {number} period @param {number} proc */
    function arm(hwnd, id, period, proc){
        queue.setTimer(hwnd, id >= FOUR ? BigInt(id) : id, period, proc);
        const fields = { HWND: hwnd, WP: pair(id), LP: pair(proc), ARG: period };
        assert.equal(call(k.ARM, fields), (id || 1) >>> 0);
        assert.equal(frame[k.RESULT + 1], Math.floor(id / FOUR));
        compareEvents();
        assert.equal(call(k.HAS, fields), Number(queue.hasTimer(hwnd,
            id >= FOUR ? BigInt(id) : id)));
        assert.equal(call(k.IS_PROC, fields), Number(queue.isTimerProc(hwnd,
            id >= FOUR ? BigInt(id) : id, proc)));
    }
    /** @param {number} hwnd @param {number} id */
    function kill(hwnd, id){
        const name = id >= FOUR ? BigInt(id) : id;
        assert.equal(call(k.KILL, { HWND: hwnd, WP: pair(id) }),
            Number(queue.killTimer(hwnd, name)));
    }
    /** @param {boolean} remove @param {number} [hwnd] @param {number} [first]
     * @param {number} [last] @param {boolean} [program] @param {boolean} [get] */
    function peek(remove, hwnd = 0, first = 0, last = 0, program = true, get = false){
        h.fill();
        const taken = queue.peek({ hwnd: hwnd === 0 ? null : hwnd === 0xffffffff ? 0 : hwnd,
            first, last, remove, program });
        const flags = (remove ? k.REMOVE : 0) | (program ? k.PROGRAM : 0);
        const result = call(get ? k.GET : k.PEEK,
            { HWND: hwnd, FIRST: first, LAST: last, FLAGS: flags }, layouts.MSG.SIZE);
        assert.equal(result, Number(taken !== null && (!get || taken.message !== 18)));
        assert.equal(frame[k.REQUEST], get && !taken ? k.SLEEP : 0);
        assert.equal(frame[k.ERROR], 0);
        if (taken)
        {
            writeMessage(guest, OUT, taken, layouts);
            assert.equal(Boolean(frame[k.MESSAGE + k.FLAGS - k.HWND] & k.INPUT),
                queue.fromInput(taken));
        }
        h.compare();
        compareEvents();
        return taken;
    }
    /** @param {number} mask */
    function status(mask){
        const result = queue.status(undefined, mask);
        assert.equal(call(k.STATUS, { ARG: mask }),
            ((result.inQueue & mask) << 16 | result.changed & mask) >>> 0);
        assert.equal(frame[k.DETAIL], result.inQueue);
        assert.equal(frame[k.DETAIL + 1], result.changed);
    }
    function check(){
        const d = queue.diagnostics();
        assert.equal(call(k.STATS), d.depth);
        assert.deepEqual(Array.from(frame.slice(k.DETAIL, k.DETAIL + 3)),
            [d.posted, d.retrieved, d.timerTicks]);
        assert.equal(frame[k.INFO], d.timers);
        assert.equal(frame[k.INFO + 1], d.hotKeys);
        assert.equal(Boolean(frame[k.COUNT]), d.quitPending);
        for (const [i, late] of [d.timerLateAway, d.timerLateAsleep].entries())
        {
            const offset = k.MESSAGE + i * 5;
            assert.equal(frame[offset], late.ticks);
            const sum = frame[offset + 1] + FOUR * frame[offset + 2];
            assert.equal(late.ticks ? Math.round(sum / late.ticks) : 0, late.averageMs);
            assert.equal(frame[offset + 3] + FOUR * frame[offset + 4], late.worstMs);
        }
        const next = queue.nextDue();
        assert.equal(call(k.NEXT), Number(next !== null));
        if (next !== null)
        {
            assert.deepEqual([frame[k.DUE], frame[k.DUE + 1]], pair(next));
        }
        const last = queue.last();
        assert.equal(call(k.LAST_MSG), Number(last !== null));
        assert.equal(frame[k.DETAIL], last?.time ?? 0);
        const position = ((last?.y ?? 0) << 16) | ((last?.x ?? 0) & 65535);
        assert.equal(frame[k.DETAIL + 1], position >>> 0);
        assert.equal(call(k.WAITING), queue.waiting());
        assert.equal(call(k.NEWS), queue.news());
        const synced = queue.syncedKeyboard();
        h.fill(256);
        assert.equal(call(k.GET_KEYS, {}, 256), Number(synced !== null));
        if (synced)
        {
            h.oracle.set(synced, OUT);
        }
        h.compare(256);
    }
    // cold: one differential driver for the lifetime of the test queue.
    return { queue, keys, live, post, peek, quit, status, check, arm, kill, exits, compareEvents };
}

/** @param {Fixture} h @param {ReturnType<typeof reference>} ref @param {number} seed */
function seededProgram(h, ref, seed){
    const { k, clock, call } = h;
    const { queue, keys, live, post, peek, quit, status, check, arm, kill } = ref;
    const pick = random(seed);
    const messages = [0x100, 0x101, 0x104, 0x105, 0x201, 0x202, 0x20b, 0x20c, 0x200,
        0x402, 0x102, 0xff, 0x312, 0x113, 15, 0xa2, 0x200, 0x200];
    const vks = [16, 17, 18, 20, 65, 66, 0x90];
    for (let i = 0; i < 520; i++)
    {
        clock.now += pick(8);
        clock.tid = pick(8) ? 1 + pick(2) : 0;
        const hwnd = [0, 80, 81][pick(3)];
        const kind = messages[pick(messages.length)];
        const vk = vks[pick(vks.length)];
        const id = pick(6) + (h.layouts.pointerSize === 8 && pick(3) === 0 ? FOUR : 0);
        const roll = pick(25);
        if (roll < 9)
        {
            const device = pick(3) !== 0;
            const key = kind >= 0x100 && kind <= 0x105;
            if (device && key)
            {
                keys[vk] = (kind & 1 ? 0 : 128) | pick(2);
                live();
            }
            const lParam = pick(FOUR);
            const wParam = key ? vk : pick(FOUR);
            const wide = !device && h.layouts.pointerSize === 8 && pick(2)
                ? { l: BigInt(lParam), w: BigInt(wParam) + (7n << 32n) } : undefined;
            post({ hwnd, message: kind, wParam, lParam, time: clock.now, wide,
                ...device ? { x: pick(900) - 450, y: -pick(300) } : {},
                ...pick(4) ? {} : { thread: pick(2) ? 1 : null } });
        }
        else if (roll < 16)
        {
            const first = pick(2) ? 0 : kind;
            peek(pick(4) > 0, pick(5) ? hwnd : 0xffffffff, first,
                first ? first + pick(6) : 0, pick(2) === 1);
        }
        else if (roll === 16)
        {
            quit(-pick(1000));
        }
        else if (roll === 17)
        {
            arm(hwnd, id, pick(60), id ? id + 0x410000 : 0);
        }
        else if (roll === 18)
        {
            kill(hwnd, id);
        }
        else if (roll === 19)
        {
            status(pick(0x800));
        }
        else if (roll === 20)
        {
            queue.purge(hwnd);
            assert.equal(call(k.PURGE, { HWND: hwnd }), 1);
        }
        else if (roll === 21)
        {
            queue.slept(clock.tid || null);
            assert.equal(call(k.SLEPT), 1);
        }
        else if (roll === 22)
        {
            const state = queue.syncedKeyState(vk);
            assert.equal(call(k.GET_KEY, { KEY: vk }),
                state ?? ((keys[vk] & 128) << 8 | keys[vk] & 1));
            assert.equal(h.frame[k.DETAIL], Number(state !== null));
        }
        else
        {
            peek(true, 0, 0, 0, true, true);
        }
        check();
    }
}

/** @param {Fixture} h */
function ordered(h){
    const ref = reference(h);
    const { arm, kill, peek, post, quit, check, queue } = ref;
    const { k, call, clock, frame } = h;
    const upper = h.layouts.pointerSize === 8 ? FOUR : 0;
    arm(80, 7, 10, 0);
    arm(80, 8, 41, upper + 0x80000010);
    arm(80, 9 + upper, 41, 12);
    arm(80, 8, 41, upper + 0x80000010);
    kill(80, 7);
    arm(80, 7, 41, 0);
    if (upper)
    {
        arm(80, 9, 41, 3);
    }
    clock.now += 41;
    assert.equal(peek(false)?.wParam, 8);
    assert.equal(peek(false)?.wParam, 8);
    assert.equal(peek(true)?.wParam, 8);
    assert.equal(peek(true)?.wParam, 9);
    assert.equal(peek(true)?.wParam, 7);
    if (upper)
    {
        assert.equal(peek(true)?.wParam, 9);
    }
    const at = new Float64Array([clock.now]);
    assert.equal(call(k.NEXT_AFTER, { AFTER: pair(clock.now) }), 1);
    assert.equal(frame[k.DUE] + frame[k.DUE + 1] * FOUR, queue.nextTimerDue(at));
    const input = { hwnd: 80, message: 0x200, wParam: 0, lParam: 9, x: -1, y: 1 };
    post(input);
    post({ ...input, message: 0x100, wParam: 16, side: 0xa1 });
    post({ ...input, lParam: 10, x: -100 });
    post({ hwnd: 80, message: 0x402, wParam: 12, lParam: -1 });
    quit(9);
    quit(-2);
    assert.equal(peek(true)?.message, 0x402);
    assert.equal(peek(false, 81, 3, 5)?.message, 18);
    assert.equal(peek(true, 81, 3, 5, true, true)?.message, 18);
    assert.equal(peek(true)?.x, -100);
    assert.equal(peek(true)?.message, 0x100);
    if (upper)
    {
        const move = { hwnd: 80, message: 0x200, wParam: 5, lParam: 0xf0000000 };
        post({ ...move, wide: { w: 0x500000005n, l: 0xf0000000n } });
        post({ ...move, wParam: 8, lParam: 9 });
        peek(false);
        post(move);
        peek(true);
    }
    check();
    clock.tid = 2;
    peek(true, 0, 0, 0, true, true);
    assert.equal(frame[k.REQUEST], k.SLEEP);
    arm(0, 999, 0, 1024);
    quit(4);
    post({ ...input, thread: 2 });
    const old = frame[k.TOKEN];
    assert.equal(call(k.DESTROY, { HWND: 81 }), 1);
    assert.equal(call(k.END), 1);
    ref.exits.forEach(listener=>listener({ id: 2 }));
    const next = h.join(2);
    assert.notEqual(next, old);
    h.prepare({ TOKEN: old });
    h.unchanged(()=>h.issue(k.QUIT), k.STALE);
    assert.equal(call(k.WINDOW, { HWND: 81, WP: [0, 0, 90, 80, 0, 0, 90, 80] }), 1);
    check();
    return ref;
}

for (const [width, backing] of modes)
{
    test(`queue order and JS programs, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            const ref = ordered(h);
            for (const seed of [0x783c923, 0xddbb171])
            {
                seededProgram(h, ref, seed);
            }
        }
        finally
        {
            h.close();
        }
    });
}

/** @param {Fixture} h */
function mergedMoves(h){
    const { k, layouts, frame } = h;
    const { post, peek, check } = reference(h);
    const { SIZE, wParam, lParam } = layouts.MSG;
    const view = new DataView(h.bytes.buffer, h.base + OUT, SIZE);
    const both = k.CARRIED_W | k.CARRIED_L;
    /** @param {bigint} w @param {bigint} l @param {number} flags */
    function delivered(w, l, flags){
        assert.equal(view.getBigUint64(wParam, true), w);
        assert.equal(view.getBigUint64(lParam, true), l);
        assert.equal(frame[k.MESSAGE + k.FLAGS - k.HWND] & both, flags);
    }
    const first = { hwnd: 80, message: 0x200, wParam: 0x12345678, lParam: 0x87654321 };
    const wide = { w: 0x712345678n, l: 0x987654321n };
    const changed = { ...first, wParam: 0xba07e39b, lParam: 0xf0102030, time: 364 };
    post({ ...first, wide });
    h.prepare({ HWND: changed.hwnd, KIND: changed.message, WP: changed.wParam,
        LP: changed.lParam, TIME: changed.time });
    h.withhold(k.POST, k.EVENTS, 23);
    post(changed);
    assert.equal(peek(false)?.time, 364);
    delivered(0xba07e39bn, 0xfffffffff0102030n, 0);
    post(first);
    h.fill();
    h.prepare({ FLAGS: k.REMOVE | k.PROGRAM }, SIZE);
    h.withhold(k.PEEK, k.DATA, SIZE - 1);
    assert.equal(peek(true)?.message, 0x200);
    delivered(wide.w, wide.l, both);

    // Even a replacement with its own wide pair leaves the first move's pair in place.
    post({ ...first, wide });
    post({ ...changed, wide: { w: 0x3ba07e39bn, l: 0x4f0102030n } });
    peek(false);
    delivered(0xba07e39bn, 0xfffffffff0102030n, 0);
    post({ ...changed, wParam: first.wParam });
    peek(false);
    delivered(wide.w, 0xfffffffff0102030n, k.CARRIED_W);
    post({ ...changed, lParam: first.lParam });
    peek(false);
    delivered(0xba07e39bn, wide.l, k.CARRIED_L);
    post(first);
    peek(true, 0, 0, 0, true, true);
    delivered(wide.w, wide.l, both);
    assert.equal(peek(false), null);
    check();
}

for (const [width, backing] of modes)
{
    if (width === 8)
    {
        test(`merged WM_MOUSEMOVE restores original wide parameters, memory ${backing}`, async()=>{
            const h = await setup(width, backing);
            try
            {
                mergedMoves(h);
            }
            finally
            {
                h.close();
            }
        });
    }
}

/** @param {Fixture} h */
function refusals(h){
    const { entry, k, frame, bytes, state, clock, prepare, span, withhold, unchanged } = h;
    const { step, word, epoch } = entry;
    const size = h.layouts.MSG.SIZE;
    const post = { HWND: 0, KIND: 0x401, WP: [0x80000000, 13], LP: [0xf0102030, 0],
        FLAGS: k.CARRIED_L | k.CARRIED_W, TIME: clock.now };
    const [lo, hi] = pair(frame.byteOffset);
    prepare(post);
    unchanged(()=>h.issue(k.POST, k.FRAME_BYTES - 1), k.NEED_FRAME);
    unchanged(()=>step(word, epoch, k.POST, lo, hi, 4, 4), k.BAD_RANGE);
    unchanged(()=>step(word, epoch, k.POST, lo, hi, 256, 257), k.BAD_RANGE);
    unchanged(()=>step(word, epoch + 1, k.POST, lo, hi, 256, 256), k.BAD_LAYOUT);
    unchanged(()=>step(word, epoch, k.POST, word * 4, 0, 256, 256), k.BAD_RANGE);
    unchanged(()=>step(word, epoch, k.POST, -32, -1, 256, 256), k.BAD_RANGE);
    unchanged(()=>h.issue(9000), k.UNSUPPORTED);
    const header = new Uint32Array(state.buffer, state.byteOffset, 16);
    const magic = k.HEADER_FIELDS & 255;
    const depth = k.HEADER_FIELDS >>> 8 & 255;
    const version = header[magic];
    assert.equal(version, k.VERSION);
    header[magic] = 0;
    unchanged(()=>h.issue(k.POST), k.BAD_LAYOUT);
    header[magic] = version;
    header[depth] = k.POST_LIMIT + 1;
    unchanged(()=>h.issue(k.POST), k.BAD_LAYOUT);
    header[depth] = 0;
    header[0] = 1;
    unchanged(()=>h.issue(k.POST), k.BUSY);
    header[0] = 0;
    withhold(k.POST, k.EVENTS, 35);
    assert.equal(h.take(k.POST), 1);
    h.fill();
    prepare({ FLAGS: k.REMOVE }, size);
    withhold(k.PEEK, k.DATA, size - 1);
    const overlapsEvents = h.events.byteOffset - h.base - 2;
    for (const bad of [
        [0, 0, size, size], [-12, -1, size, size], span(OUT, size - 1),
        span(OUT, size, size + 1), [lo - 4, hi, size, size],
        [word * 4 + k.STATE_BYTES - 1, 0, size, size],
        span(overlapsEvents, size),
    ])
    {
        frame.set(bad, k.DATA);
        unchanged(()=>h.issue(k.PEEK), k.BAD_RANGE);
    }
    frame.set(span(OUT, size), k.DATA);
    assert.equal(h.take(k.PEEK), 1);
    const view = new DataView(bytes.buffer, h.base + OUT, size);
    assert.equal(view.getUint32(h.layouts.MSG.wParam, true), 0x80000000);
    if (h.layouts.pointerSize === 8)
    {
        assert.equal(view.getBigUint64(16, true), (13n << 32n) + 0x80000000n);
        assert.equal(view.getBigUint64(24, true), 0xf0102030n);
        assert.equal(view.getUint32(44, true), 0xa7a7a7a7);
    }
    assert.equal(bytes[OUT + size], 0xa7);
    assert.equal(h.call(k.STATS), 0);
    prepare({ WP: 23, ARG: 0, LP: 0x401000 });
    withhold(k.SET_TIMER, k.EVENTS);
    assert.equal(h.take(k.SET_TIMER), 0x1000);
    assert.equal(h.call(k.SET_TIMER, { WP: 0x1000, ARG: 30, LP: 54 }), 0x1000);
    assert.equal(h.call(k.DISPATCH, { WP: 0x1000, LP: 54 }), 1);
    assert.equal(frame[k.REQUEST], k.TIMER_CALL);
    assert.equal(h.call(k.DISPATCH, { WP: 0x1000, LP: 55 }), 0);
    assert.equal(h.call(k.TIMER_INFO, { WP: 0x1000 }), 1);
    assert.equal(frame[k.DETAIL], 30);
    assert.equal(h.call(k.KILL_ALL), 1);
    prepare({ WP: 8 });
    withhold(k.QUIT, k.EVENTS);
    h.take(k.QUIT);
    prepare({}, size);
    withhold(k.GET, k.DATA);
    assert.equal(h.take(k.GET), 0);
    assert.equal(frame[k.REQUEST], 0);
    for (const op of [k.LIVE_KEYS, k.SET_KEYS, k.GET_KEYS, k.CODE_PAGE])
    {
        prepare({}, op === k.CODE_PAGE ? 512 : 256, OUT + 512);
        withhold(op, k.DATA);
        assert.equal(h.take(op), 1);
    }
    assert.equal(h.call(k.RESET_LIVE), 1);
    assert.equal(h.call(k.POST, { TARGET: 99, FLAGS: k.EXPLICIT }), 0);
    assert.equal(frame[k.ERROR], 1444);
    assert.equal(h.call(k.POST, { HWND: 999, FLAGS: k.PROGRAM }), 0);
    assert.equal(h.call(k.GET, { HWND: 999 }), 0xffffffff);
    assert.equal(frame[k.ERROR], 1400);
    assert.equal(h.call(k.POST, post), 1);
    assert.equal(h.call(k.PEEK, { FLAGS: k.NO_ACCESS | k.REMOVE }), 0);
    assert.equal(frame[k.ERROR], 998);
    assert.equal(h.call(k.STATS), 0);
}

/** @param {Fixture} h */
function waits(h){
    const { k, frame, clock, call } = h;
    const until = clock.now + 80;
    const wait = { ARG: 8, EXTRA: 1, AFTER: pair(until), KEY: 258 };
    assert.equal(call(k.WAIT_MESSAGE), 0);
    assert.equal(frame[k.REQUEST], k.SLEEP);
    call(k.WAIT, wait);
    assert.equal(frame[k.REQUEST], k.POLL);
    call(k.WAIT, { ...wait, FLAGS: k.WAIT_ALL });
    assert.equal(frame[k.REQUEST], k.SLEEP);
    assert.equal(call(k.SENT, { ARG: 1 }), 1);
    assert.equal(call(k.WAIT_MESSAGE), 1);
    assert.equal(call(k.GET), 0);
    assert.equal(frame[k.REQUEST], k.RECEIVE);
    assert.equal(call(k.SENT), 1);
    assert.equal(call(k.WAITING), 0);
    assert.equal(call(k.DIRTIED), 1);
    assert.ok(call(k.NEWS) & 32);
    const ticket = call(k.LATER, { KEY: 9, ARG: 50 });
    const newTicket = call(k.LATER, { KEY: 9, ARG: 33 });
    assert.ok(newTicket > ticket);
    call(k.LATER, { KEY: 10, ARG: 33 });
    call(k.LATER, { KEY: 11, ARG: 32 });
    assert.equal(call(k.CANCEL, { KEY: 11 }), 1);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED }), 0);
    assert.deepEqual(Array.from(frame.slice(k.DUE, k.DUE + 2)), pair(clock.now + 33));
    clock.now += 33;
    call(k.NEWS);
    assert.equal(frame[k.REQUEST], k.MAKE_POST);
    assert.deepEqual([frame[k.DETAIL], frame[k.DETAIL + 1]], [9, newTicket]);
    h.prepare({ TICKET: ticket, KEY: 9, KIND: 0x404 });
    h.unchanged(()=>h.issue(k.RELEASE_POST), k.STALE);
    frame[k.TICKET] = newTicket;
    h.withhold(k.RELEASE_POST, k.EVENTS);
    assert.equal(h.take(k.RELEASE_POST), 1);
    call(k.NEWS);
    assert.equal(frame[k.DETAIL], 10);
    assert.equal(call(k.RELEASE_DROP, { KEY: 10, TICKET: frame[k.DETAIL + 1] }), 1);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED }), 1);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED, KEY: 0 }), 0);
    assert.equal(frame[k.REQUEST], 0);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.WAIT_ALL | k.POLLED, KEY: 0 }), 0);
    assert.equal(frame[k.REQUEST], 0);
    assert.equal(call(k.WAIT_MESSAGE), 1);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED }), 0);
    assert.equal(frame[k.REQUEST], k.SLEEP);
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED | k.AVAILABLE }), 1);
    clock.now = until;
    assert.equal(call(k.WAIT, { ...wait, FLAGS: k.POLLED }), 258);
    assert.equal(call(k.INPUT_STATE), 0);
    assert.equal(call(k.GET, {}, h.layouts.MSG.SIZE), 1);
}

/** @param {Fixture} h */
function keyboard(h){
    const { k, call, bytes, frame } = h;
    const ref = reference(h);
    const { queue, keys, post, peek } = ref;
    keys[17] = 128;
    ref.live();
    for (const id of [3, 5])
    {
        const modifiers = id === 3 ? 0x4002 : 2;
        assert.equal(call(k.HOT, { HWND: 80, WP: id, ARG: modifiers, KEY: 65 }),
            Number(queue.registerHotKey(80, id, modifiers, 65)));
    }
    post({ hwnd: 81, message: 0x100, wParam: 65, lParam: 0x40000000, x: 1 });
    post({ hwnd: 81, message: 0x104, wParam: 65, lParam: 0, x: 1 });
    assert.equal(peek(true)?.message, 0x312);
    assert.equal(peek(false), null);
    assert.equal(call(k.UNHOT, { HWND: 80, WP: 3 }), Number(queue.unregisterHotKey(80, 3)));
    for (let i = 0; i < 20; i++)
    {
        queue.compose(0x10401 + i, 100 + i);
        assert.equal(call(k.COMPOSE, { WP: 0x10401 + i, LP: 100 + i }), 1);
    }
    for (const value of [100, 104, 116, 113, 119])
    {
        assert.equal(call(k.TAKE_CHAR, { LP: value }), queue.takeComposed(value) ?? 0xffffffff);
    }
    // Both queues see Ctrl down, with no keyboard input taken by this thread yet.
    assert.equal(h.clock.tid, 1);
    assert.equal(queue.syncedKeyState(17), null);
    assert.equal(call(k.GET_KEY, { KEY: 17 }), 0x8000);
    assert.equal(frame[k.DETAIL], 0);
    const installed = Uint8Array.from(keys, (_, index)=>index ^ 7);
    queue.setSyncedKeyboard(installed);
    bytes.set(installed, OUT);
    h.prepare({}, 256);
    h.withhold(k.SET_KEYS, k.DATA, 255);
    assert.equal(call(k.SET_KEYS, {}, 256), 1);
    assert.equal(call(k.GET_KEY, { KEY: 17 }), queue.syncedKeyState(17));
    assert.equal(frame[k.DETAIL], 1);
    assert.equal(queue.syncedKeyState(17), 0);
    ref.check();
    // The installed value stands until the device changes. A new press flips the toggle.
    for (const [live, expected] of [[128, 0], [0, 0], [128, 0x8001]])
    {
        keys[17] = live;
        ref.live();
        assert.equal(queue.syncedKeyState(17), expected);
        assert.equal(call(k.GET_KEY, { KEY: 17 }), expected);
        assert.equal(frame[k.DETAIL], 1);
        ref.check();
    }
    const page = new DataView(bytes.buffer, h.base + OUT, 512);
    for (let i = 0; i < 256; i++)
    {
        page.setUint16(2 * i, i === 128 ? 0x20ac : i, true);
    }
    call(k.CODE_PAGE, {}, 512);
    call(k.POST, { KIND: 0x102, WP: 128 });
    call(k.PEEK, { FLAGS: k.REMOVE | k.CONVERT | k.UNICODE }, h.layouts.MSG.SIZE);
    assert.equal(page.getUint32(h.layouts.MSG.wParam, true), 0x20ac);
    assert.equal(frame[k.MESSAGE + k.WP - k.HWND], 128);
}

for (const [width, backing] of modes)
{
    test(`queue grants and waiting, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            refusals(h);
            waits(h);
            assert.equal(h.call(h.k.END), 1);
            h.join(1);
            assert.equal(h.call(h.k.GET_KEYS, {}, 256), 0);
        }
        finally
        {
            h.close();
        }
    });

    test(`hot keys and installed keyboard, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing);
        try
        {
            keyboard(h);
        }
        finally
        {
            h.close();
        }
    });
}

/** @param {Fixture} h */
function retryAgainstDirect(h){
    const { entry, base, run, state, bytes, k, layouts, frame, clock } = h;
    const at = base + SPACE;
    const buffer = bufferReaching(run.memory, at + k.STATE_BYTES);
    const direct = new Uint8Array(buffer, at, k.STATE_BYTES);
    const { word, epoch } = entry;
    const other = at / 4;
    assert.equal(other > FOUR / 4, run.address === 'i64');
    const wasm = /** @type {Record<string, (...args: number[]) => number>} */ (
        /** @type {unknown} */ (rustModule(run.memory, MESSAGES_32, MESSAGES_64)));
    const [lo, hi] = pair(frame.byteOffset);
    /** @param {number} op */
    const invoke = op=>wasm.step(other, epoch, op, lo, hi, k.FRAME_BYTES, k.FRAME_BYTES);
    assert.equal(wasm.start(other, k.STATE_BYTES, k.VERSION, epoch, layouts.pointerSize), 0);
    for (const id of [1, 2])
    {
        h.prepare({ TID: id, TOKEN: 0 });
        assert.equal(invoke(k.JOIN), 0);
    }
    const pick = random(0xac110);
    for (let i = 0; i < 32; i++)
    {
        clock.now += pick(8);
        const take = i % 2 !== 0;
        const op = take ? k.GET : k.POST;
        h.fill();
        h.prepare(take ? {} : { KIND: 0x401 + pick(12), LP: pick(FOUR), WP: pick(FOUR) },
            take ? layouts.MSG.SIZE : 0);
        const before = bytes.slice();
        h.withhold(op, take ? k.DATA : k.EVENTS);
        h.take(op);
        const answer = bytes.slice();
        bytes.set(before);
        assert.equal(invoke(op), 0);
        assert.deepEqual(bytes, answer);
        const saved = new Uint32Array(direct.slice().buffer);
        assert.equal(saved[k.OWNER_WORD], other);
        saved[k.OWNER_WORD] = word;
        assert.deepEqual(new Uint8Array(saved.buffer), state);
    }
    assert.equal(wasm.step(other, epoch, 0, 0, 0, 0, 0), 0);
    assert.equal(wasm.start(other, k.STATE_BYTES, k.VERSION, epoch + 1, layouts.pointerSize), 0);
    const next = direct.slice();
    assert.equal(invoke(k.QUIT), k.BAD_LAYOUT);
    assert.deepEqual(direct, next);
    assert.equal(wasm.step(other, epoch + 1, 0, 0, 0, 0, 0), 0);
}

for (const [width, backing] of modes)
{
    test(`retry versus direct bytes, guest ${width}, memory ${backing}`, async()=>{
        const h = await setup(width, backing, true);
        try
        {
            retryAgainstDirect(h);
        }
        finally
        {
            h.close();
        }
    });
}
