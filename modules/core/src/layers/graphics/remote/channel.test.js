/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { markWorkerFrame, publishFigures } from '../figures.js';
import assert from 'node:assert/strict';
import { RoomRefused, createMemory } from '@bottlify/cellar';
import { SAID_STRINGS, createReceiver, createSender } from './channel.js';
import { createPlayer } from './replay.js';
import { FRAME, KIND, LAST_FRAME_COLUMNS, createRingMemory, openRingIn, openRingOut, placeRings }
    from './ring.js';
import { OP, WAIT, createReader } from './wire.js';
import { ownRings } from './ring-fixtures.js';
import { trackedRun } from '../../../system/byte-range.fixture.js';
import { STASH_BYTES, createBorrower } from './lending.js';
import { lendingOver } from './lending.fixture.js';

/** What a value said back is read with: nothing in it is a device's object. */
const NONE = ()=>undefined;

/**
 * A sender over a clock and a timer the test moves, the turns' ends run when
 * the test says, the length of every batch it sent read off its ring, and
 * what the played side says put in that side's ring by `tell`.
 *
 * @param {number} gapMs
 */
function sender(gapMs){
    let clock = 0;
    /** @type {(() => void)[]} */
    const turnEnds = [];
    /** @type {{ send: () => void, at: number }[]} */
    const timers = [];
    /** @type {number[]} */
    const sent = [];
    const rings = { calls: createRingMemory({ capacity: 64 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 64 << 10, align: 8 }) };
    const made = createSender({
        rings,
        serve: false,
        later: send=>turnEnds.push(send),
        now: ()=>clock,
        gapMs,
        timer: (send, ms)=>timers.push({ send, at: clock + ms }),
    });
    const calls = openRingIn(rings.calls, (kind, buffer, start, length)=>{
        if (kind === KIND.BATCH)
        {
            sent.push(length);
        }
    });
    const back = openRingOut(rings.replies, { strings: SAID_STRINGS });
    /** A call nobody waits for, in a turn of its own that then ends. */
    const turn = ()=>{
        made.writer.u8(0x55);
        made.called(WAIT.NONE, 'SetRenderState');
        for (const end of turnEnds.splice(0))
        {
            end();
        }
    };
    return {
        made, timers, turn, back,
        /** The batches sent so far, by their lengths. */
        get batches(){
            calls.drain();
            return sent;
        },
        /**
         * What the played side says, as its receiver says it, read at once.
         *
         * @param {any} message
         */
        tell(message){
            back.writer.value(message, NONE);
            back.publish(KIND.VALUE, 0);
            made.take();
        },
        /** @param {number} ms */
        pass: ms=>{
            clock += ms;
            for (const due of timers.filter(one=>one.at <= clock))
            {
                timers.splice(timers.indexOf(due), 1);
                due.send();
            }
        },
    };
}

/**
 * A receiver of a played side the test makes up, batches sent to it by
 * `batch` and played at once, and everything it says read off its ring.
 *
 * @param {any} played @param {any} [options]  the receiver's own
 */
function receiverOf(played, options = {}){
    const rings = { calls: createRingMemory({ capacity: 64 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 64 << 10, align: 8 }) };
    const receiver = createReceiver({ played, rings, serve: false, ...options });
    const calls = openRingOut(rings.calls);
    /** @type {any[]} */
    const said = [];
    const reader = createReader({ ref: NONE, service: NONE, owned: true });
    const back = openRingIn(rings.replies, (kind, buffer, start, length)=>{
        said.push(reader.value(buffer, length, start));
    });
    return {
        receiver, said,
        /** A batch, played; then what was said read. */
        batch(){
            calls.put(KIND.BATCH, new Uint8Array(8), 0);
            receiver.take();
            back.drain();
        },
        /** What was said since, read. */
        hear: ()=>back.drain(),
    };
}

test('a batch after one the device has no room behind is read once there is', async()=>{
    /** @type {any[]} */
    const played = [];
    /** @type {Promise<void> | null} */
    let full = null;
    let roomy = ()=>{};
    const r = receiverOf(/** @type {any} */ ({
        play: ()=>{},
        read: ()=>{
            played.push(played.length);
        },
        spent: (/** @type {any} */ buffer, /** @type {() => void} */ done)=>done(),
    }), { room: ()=>full });
    r.batch();
    assert.equal(played.length, 1);
    full = new Promise(resolve=>{
        roomy = ()=>resolve(undefined);
    });
    r.batch();
    assert.equal(played.length, 2, 'the batch that filled it is played');
    r.batch();
    r.batch();
    assert.equal(played.length, 2, 'those after it wait');
    const released = r.receiver.released();
    assert.ok(released, 'and whoever drives the ring is told of it');
    full = null;
    roomy();
    await released;
    r.receiver.take();
    assert.equal(played.length, 4);
    r.receiver.close();
});

test('what is done of a frame shown or a value said may wait for the played side: the record is'
    + ' not heard again, and the answer behind it is', ()=>{
    for (const kind of [KIND.PRESENT, KIND.VALUE])
    {
        const replies = createRingMemory({ capacity: 4096, align: 8 });
        const rings = { replies, calls: createRingMemory({ capacity: 4096, align: 8,
            roomBell: replies.bell }) };
        const back = openRingOut(replies);
        let fences = 0;
        const calls = openRingIn(rings.calls, ()=>{
            back.writer.value({ type: 'fenced', serial: ++fences }, NONE);
            back.publish(KIND.VALUE, 0);
        });
        let heard = 0;
        /** @type {string[]} */
        const losses = [];
        const waits = ()=>{
            assert.ok(++heard < 4, 'heard again and again');
            made.fence();
        };
        const made = createSender({ rings, serve: false, later: ()=>{}, whileFull: ()=>{
            calls.drain();
        }, on: { presented: waits, lost: waits,
            divergence: (_api, detail)=>losses.push(detail) } });
        if (kind === KIND.PRESENT)
        {
            back.writer.u32(1);
            back.writer.u32(0);
        }
        else
        {
            back.writer.value({ type: 'lost' }, NONE);
        }
        back.publish(kind, 0);
        made.heard();
        assert.equal(heard, 1);
        assert.equal(fences, 1);
        assert.deepEqual(losses, []);
        made.close();
        calls.close();
    }
});

test('what the ring held before the played side came is played once its maker has it, and knows'
    + ' when it was sent', async t=>{
    const rings = { calls: createRingMemory({ capacity: 16 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 16 << 10, align: 8 }) };
    const calls = openRingOut(rings.calls);
    calls.put(KIND.BATCH, new Uint8Array(8), 5);
    calls.put(KIND.BATCH, new Uint8Array(8), 7);
    /** @type {(number | undefined)[]} */
    const sentAt = [];
    /** @type {any} */
    let receiver = null;
    const played = { read: ()=>void sentAt.push(receiver?.sentAt()),
        spent: (/** @type {any} */ _, /** @type {() => void} */ done)=>done() };
    receiver = createReceiver({ played: /** @type {any} */ (played), rings });
    t.after(()=>receiver.close());
    for (let turn = 0; turn < 50 && sentAt.length < 2; turn++)
    {
        await new Promise(done=>setTimeout(done, 2));
    }
    // A picture sent before one shown already is late, and dropped: the first was said to be of
    // the moment it was read, and those after it were not seen.
    assert.deepEqual(sentAt, [5, 7]);
});

test('with no gap every turn that recorded something sends it', ()=>{
    const s = sender(0);
    s.turn();
    s.turn();
    s.turn();
    assert.equal(s.batches.length, 3);
    assert.equal(s.timers.length, 0);
});

test('turns closer than the gap are sent together, by the timer the first of them set', ()=>{
    const s = sender(1);
    s.turn();
    assert.equal(s.batches.length, 1, 'the first turn after a quiet spell goes at once');
    s.pass(0.2);
    s.turn();
    s.pass(0.2);
    s.turn();
    s.pass(0.2);
    s.turn();
    assert.equal(s.batches.length, 1, 'the next turns wait');
    assert.equal(s.timers.length, 1, 'on one timer');
    s.pass(1);
    assert.equal(s.batches.length, 2, 'which sends what they recorded');
    assert.equal(s.batches[1], 6, 'three calls of two bytes each, in one batch');
    s.pass(5);
    s.turn();
    assert.equal(s.batches.length, 3, 'a turn past the gap goes at once again');
});

test('a long turn flushes at the fractional gap, even before its end', ()=>{
    const s = sender(0.25);
    s.pass(0.125);
    s.turn();
    s.pass(0.125);
    const call = ()=>{
        s.made.writer.u8(0x55);
        s.made.called(WAIT.NONE, 'SetRenderState');
    };
    for (let k = 0; k < 64; k++)
    {
        call();
    }
    assert.deepEqual(s.batches, [2]);
    s.pass(0.125);
    for (let k = 0; k < 64; k++)
    {
        call();
    }
    assert.equal(s.batches.length, 2);
    assert.ok(s.batches[1] > 128);
});

// A growth is met in the middle of an access to the memory that grew: a wait there would let its
// frames go under it.
test('the memory\'s growth waits for no room in a full ring, and is read before the call after it',
    ()=>{
        const replies = createRingMemory({ capacity: 1024, align: 8 });
        const rings = { replies, calls: createRingMemory({ capacity: 1024, align: 8,
            roomBell: replies.bell }) };
        /** @type {(string | number)[]} */
        const read = [];
        const calls = openRingIn(rings.calls, (kind, buffer, start, length)=>{
            const bytes = buffer.slice(start, start + length);
            read.push(kind === KIND.GREW ? new Float64Array(bytes)[1] : 'batch');
        });
        let waits = 0;
        const made = createSender({ rings, serve: false, later: ()=>{}, whileFull: ()=>{
            waits++;
            calls.drain();
        } });
        const wanted = [];
        for (let length = 1; length <= 200; length++)
        {
            const before = waits;
            made.grew(0, length);
            assert.equal(waits, before, `growth ${length} waited`);
            made.writing();
            made.writer.u8(0x55);
            made.called(WAIT.NONE, 'Draw');
            made.flush();
            wanted.push(length, 'batch');
        }
        calls.drain();
        assert.ok(waits > 5, `the ring was full ${waits} times`);
        assert.deepEqual(read, wanted);
        made.close();
        calls.close();
    });

test('a call that waits for its answer goes at once, with what the turns before it left', ()=>{
    const s = sender(1);
    s.turn();
    s.pass(0.1);
    s.turn();
    assert.equal(s.batches.length, 1);
    s.made.writer.u8(0x55);
    const answer = s.made.called(WAIT.ANSWER, 'GetData');
    assert.ok(answer instanceof Promise);
    assert.equal(s.batches.length, 2, 'sent without waiting for the gap');
    assert.equal(s.batches[1], 2 + 2 + 4, 'the waiting turn\'s call, and the asking one');
    s.pass(1);
    assert.equal(s.batches.length, 2, 'and the timer finds nothing left to send');
});

test('a diagnostics deadline retires only that waiter and close settles the rest', async()=>{
    const s = sender(1);
    s.made.writer.u8(0x55);
    s.made.called(WAIT.ANSWER, 'diagnostics');
    let heard = false;
    const pending = s.made.answered().then(()=>{
        heard = true;
    });
    await s.made.answered(0);
    assert.equal(heard, false);
    assert.equal(s.made.answers(), '0/1');
    s.tell({ type: 'diagnostics', diagnostics: { frames: 1 } });
    await pending;
    assert.equal(heard, true);
    s.made.writer.u8(0x55);
    s.made.called(WAIT.ANSWER, 'diagnostics');
    const closing = s.made.answered();
    s.made.close();
    await closing;
    await s.made.answered();
});

test('a diagnostics ask settles once the played side has answered it, the first one too', async()=>{
    const s = sender(1);
    /** @type {string[]} */
    const seen = [];
    const settled = (/** @type {string} */ label)=>s.made.answered().then(()=>seen.push(label));
    await settled('nothing asked');
    assert.deepEqual(seen, ['nothing asked'],
        'with no ask outstanding there is nothing to wait for');
    s.made.writer.u8(0x55);
    const first = s.made.called(WAIT.ANSWER, 'diagnostics');
    assert.equal(first.answer, null, 'the first ask has nothing to say yet');
    const waiting = settled('first');
    assert.equal(s.batches.length, 1, 'waiting sends the ask rather than leave it for the gap');
    s.made.writer.u8(0x55);
    s.made.called(WAIT.ANSWER, 'diagnostics');
    const both = settled('second');
    s.tell({ type: 'diagnostics', diagnostics: { frames: 1 } });
    await waiting;
    assert.deepEqual(seen, ['nothing asked', 'first'], 'the second ask is not answered yet');
    s.tell({ type: 'diagnostics', diagnostics: { frames: 2 } });
    await both;
    assert.deepEqual(seen, ['nothing asked', 'first', 'second']);
    s.made.writer.u8(0x55);
    assert.deepEqual(s.made.called(WAIT.ANSWER, 'diagnostics').answer, { frames: 2 });
    const stopped = settled('stopped');
    s.tell({ type: 'failed', message: 'gone' });
    await stopped;
    assert.equal(seen.at(-1), 'stopped', 'a played side that stopped answers nothing more');
});

test('the played side counts its batches\' time and says it with its diagnostics', ()=>{
    // The worker has no phase profiler: where its thread went comes back with
    // the answer to a diagnostics ask, as the batches' read time and the
    // look at objects at zero a batch made inside it.
    /** What each batch's read answers: no look, a look of three milliseconds, no look. */
    const swept = [undefined, 3, undefined];
    let batch = 0;
    const played = {
        spent: (/** @type {any} */ _buffer, /** @type {() => void} */ give)=>give(),
        /** @param {ArrayBuffer} buffer @param {(call: any) => void} each */
        read: (buffer, each)=>{
            each({ m: batch === 2 ? 'diagnostics' : 'Draw', wait: batch === 2 ? WAIT.ANSWER : 0 });
            return swept[batch++];
        },
        play: (/** @type {any} */ call)=>(call.m === 'diagnostics' ? { frames: 1 } : 0),
    };
    const across = receiverOf(played);
    for (let at = 0; at < 3; at++)
    {
        across.batch();
    }
    const [told] = across.said.filter(message=>message.type === 'diagnostics');
    assert.deepEqual(told.diagnostics, { frames: 1 });
    // Asked during the third batch: the two before it are in.
    const read = told.phases['batch-read'];
    assert.equal(read.count, 2);
    assert.ok(read.ms >= 0);
    assert.ok(Math.abs(read.selfMs - (read.ms - 3)) < 1e-9,
        'the batches\' own time leaves out the look they made');
    assert.deepEqual(told.phases['batch-sweep'], { count: 1, ms: 3 });

    const s = sender(0);
    assert.equal(s.made.phases(), null, 'nothing said yet: not measured, never zero');
    s.tell(told);
    assert.deepEqual(s.made.phases(), told.phases);
});

test('every present carries what the played device and its thread did, unasked', async()=>{
    const figures = { draws: 30, gpuFrames: 1, gpuMs: 4.25,
        last: { index: 1, draws: 24, offscreenDraws: 7, offscreenTargets: 2, clears: 1,
            clearColor: 0xff102030, viewportX: 2, viewportY: 3, viewportWidth: 128,
            viewportHeight: 64, targetWidth: 320, targetHeight: 200 } };
    const played = {
        spent: (/** @type {any} */ _buffer, /** @type {() => void} */ give)=>give(),
        /** @param {ArrayBuffer} buffer @param {(call: any) => void} each */
        read: (buffer, each)=>{
            each({ m: 'Present', wait: WAIT.PACED });
            return undefined;
        },
        play: ()=>undefined,
        figures: ()=>figures,
    };
    const rings = { calls: createRingMemory({ capacity: 4096, align: 8 }),
        replies: createRingMemory({ capacity: 4096, align: 8 }) };
    const made = createSender({ rings, serve: false });
    const across = createReceiver({ rings, played: /** @type {any} */ (played), serve: false,
        times(write){
            write(17);
            write(3.125);
            write(5.5);
        } });
    const counts = new Float64Array(9);
    const last = new Float64Array(LAST_FRAME_COLUMNS.length);
    let used = -1;
    /** @param {Float64Array} into */
    const table = into=>({
        /** @param {number} _row @param {number} at @param {number} value */
        set(_row, at, value){ into[at] = value; },
        /** @param {number} n */
        use(n){ used = n; },
    });
    const roots = [made];
    const sample = publishFigures({
        metrics: /** @type {any} */ ({
            counters: ()=>table(counts),
            table: ()=>table(last),
        }),
        intern: ()=>0, shown: ()=>null, figures: ()=>null, worker: ()=>roots,
    });
    const times = /** @type {Record<string, number>} */ ({});
    const journal = {
        /** @param {string} name @param {number} value */
        note(name, value){ times[name] = value; },
    };
    sample();
    assert.equal(used, 0);
    assert.equal(counts[1], 0);
    markWorkerFrame(roots);
    made.writer.u8(OP.CALL);
    made.called(WAIT.PACED, 'Present');
    made.flush();
    await across.playedThrough();
    made.take();
    sample();
    assert.equal(used, 1);
    assert.deepEqual([...last], LAST_FRAME_COLUMNS.map(key=>figures.last[key]));
    assert.deepEqual([...counts.slice(1, 7)], [1, 30, 1, 4250000, 1, 1]);
    markWorkerFrame(roots, journal);
    assert.deepEqual(times, { gfxFrames: 17, gfxToQueueMs: 3, gfxGpuMs: 6,
        gfxReplayMs: Math.round(made.phases()?.['batch-read'].ms ?? -1) });
    markWorkerFrame(roots);
    markWorkerFrame(roots, journal);
    assert.deepEqual(times, { gfxFrames: 0, gfxToQueueMs: 0, gfxGpuMs: 0, gfxReplayMs: 0 });
});

test('the played side says how far its GPU ran behind with its diagnostics', ()=>{
    // A present that queued a frame past the bound waited for the GPU, which
    // the program's side sees as a wait on the worker like any other: the
    // bound's own account of the presents it held comes with the diagnostics.
    const bound = { limit: 3, counting: true, inFlight: 2, peak: 4, frames: 120, held: 7,
        heldMs: 35, waiting: 0 };
    const played = {
        spent: (/** @type {any} */ _buffer, /** @type {() => void} */ give)=>give(),
        /** @param {ArrayBuffer} buffer @param {(call: any) => void} each */
        read: (buffer, each)=>{
            each({ m: 'diagnostics', wait: WAIT.ANSWER });
            return undefined;
        },
        play: ()=>({ frames: 1 }),
    };
    /** @param {(() => any) | undefined} latency */
    const toldBy = latency=>{
        const across = receiverOf(played, { latency });
        across.batch();
        return across.said.find(message=>message.type === 'diagnostics');
    };

    const told = toldBy(()=>({ ...bound }));
    assert.deepEqual(told.latency, bound);
    const s = sender(0);
    assert.equal(s.made.latency(), null, 'nothing said yet: not measured, never zero');
    s.tell(told);
    assert.deepEqual(s.made.latency(), bound);

    const unbounded = sender(0);
    unbounded.tell(toldBy(undefined));
    assert.equal(unbounded.made.latency(), null, 'a played side with no bound says none');
});

/**
 * @param {ReturnType<typeof openRingOut>} replies
 * @param {number} count
 * @param {number} [flags]
 * @param {number[]} [fields]
 * @returns {void}
 */
const writePresent = (replies, count, flags = 0, fields = [])=>{
    replies.writer.u32(count);
    replies.writer.u32(flags);
    for (const field of fields)
    {
        replies.writer.f64(field);
    }
    replies.publish(KIND.PRESENT, 0);
};

test('a present carries a count alone, phases, or phases and clocks before device totals', ()=>{
    const { back, made } = sender(0);
    const row = made.sample;
    assert.ok(row);
    made.called(WAIT.PACED, 'Present');
    writePresent(back, 1);
    made.take();
    assert.equal(made.behind(), 0);
    assert.equal(row[FRAME.BATCHES], -1);
    made.called(WAIT.PACED, 'Present');
    writePresent(back, 2, 1, [4, 5.25, 2.5, 6, 1, 21, 3, 0.125]);
    made.take();
    assert.deepEqual([...row.slice(0, 6)], [4, 5.25, 2.5, 6, 1, -1]);
    assert.deepEqual([...row.slice(FRAME.DRAWS, FRAME.LAST)], [21, 3, 0.125, 0]);
    const last = LAST_FRAME_COLUMNS.map((_, i)=>i + 11);
    made.called(WAIT.PACED, 'Present');
    writePresent(back, 3, 3, [5, 6.25, 3, 7, 2, 8, 2.5, 1.25, 33, 5, 3.5, ...last]);
    made.take();
    assert.deepEqual([...row.slice(0, 9)], [5, 6.25, 3, 7, 2, 8, 2.5, 1.25, 6.25]);
    assert.deepEqual([...row.slice(FRAME.DRAWS)], [33, 5, 3.5, 1, ...last]);
    assert.equal(made.behind(), 0);
});

test('a present still releases its caller when the run has no room for diagnostics', async t=>{
    const run = await trackedRun();
    t.after(()=>run.close());
    const rings = ownRings({ calls: 4096, replies: 4096 });
    const made = createSender({ rings, serve: false, framesAhead: 0, run: {
        ...run,
        place(_size, options){
            assert.equal(options?.wait, false, 'a measurement cannot park the program');
            return -1;
        },
    } });
    t.after(()=>made.close());
    const answer = made.called(WAIT.PACED, 'Present', 17);
    assert.ok(answer instanceof Promise);
    const back = openRingOut(rings.replies);
    writePresent(back, 1, 3, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    made.take();
    assert.equal(await answer, 17);
    assert.equal(made.behind(), 0);
    assert.equal(made.sample, null);
    assert.equal(made.phases(), null);
});

test('what the worker\'s device holds comes with each frame, none asked for it', ()=>{
    const { back, made } = sender(0);
    assert.equal(made.deviceBytes(), null, 'before the first frame');
    writePresent(back, 1);
    made.take();
    assert.equal(made.deviceBytes(), null, 'a frame of a device with no ledger says nothing');
    writePresent(back, 2, 4, [1000, 70_000]);
    made.take();
    const { at, ...held } = /** @type {any} */ (made.deviceBytes());
    assert.deepEqual(held, { buffers: { bytes: 1000 }, textures: { bytes: 70_000 } });
    assert.ok(at > 0);
    // Beside the clocks and the device's own figures, each where it was.
    writePresent(back, 3, 7, [1, 2, 3, 4, 5, 6, 7, 8, 2000, 0, 21, 3, 0.125]);
    made.take();
    assert.equal(made.deviceBytes()?.buffers.bytes, 2000);
    assert.equal(made.sample?.[FRAME.DRAWS], 21);
    assert.equal(made.sample?.[FRAME.GPU], 8);
});

test('a malformed present advances neither the count nor any of the sample', ()=>{
    for (const [flags, words, reason] of /** @type {[number, number, string][]} */ ([
        [-1, 0, 'a short present'], [2, 3, 'a short frame clock'], [4, 0, 'a short frame clock'],
        [6, 5, 'a short frame clock'], [5, 6, 'a short frame clock'],
        [8, 0, 'a short frame clock'], [7, 11, 'wrong size of device figures'],
        [1, 4, 'a short frame clock'], [3, 7, 'a short frame clock'],
        [1, 6, 'wrong size of device figures'], [3, 12, 'wrong size of device figures'],
    ]))
    {
        const { back, made } = sender(0);
        const row = made.sample;
        assert.ok(row);
        const before = row.slice();
        if (flags < 0)
        {
            back.writer.u32(1);
            back.publish(KIND.PRESENT, 0);
        }
        else
        {
            writePresent(back, 1, flags, Array(words).fill(11));
        }
        assert.throws(()=>made.take(), { name: 'RangeError', message: 'remote: ' + reason });
        assert.equal(made.behind(), 0);
        assert.deepEqual(row, before);
    }
});

test('a turn of the run loop that meets an answer it cannot read goes on, this side stopped', ()=>{
    const { back, made } = sender(0);
    assert.equal(made.listen(), 0);
    writePresent(back, 1, 8, []);
    assert.equal(made.listen(), 0);
    assert.match(String(made.stopped()), /could not be read: remote: a short frame clock/);
    assert.equal(made.listen(), 0);
});

test('a present waits only once the played side owes more than its bound', async()=>{
    const rings = {
        calls: createRingMemory({ capacity: 1 << 16, align: 8 }),
        replies: createRingMemory({ capacity: 1 << 16, align: 8 }) };
    const sent = createSender({ rings, serve: false, framesAhead: 1 });
    assert.equal(sent.called(WAIT.PACED, 'Present'), undefined);
    const held = sent.called(WAIT.PACED, 'Present');
    assert.ok(held instanceof Promise, 'the second present waits for the first');
    let released = false;
    held.then(()=>{
        released = true;
    });
    await Promise.resolve();
    assert.equal(released, false);
    writePresent(openRingOut(rings.replies), 1);
    sent.take();
    await held;
    assert.ok(released);
    assert.equal(sent.sent().batches, 2, 'each present sends what was written before it');
});

test('a present held again is the record of one that went on, and not of one nobody met yet', ()=>{
    const rings = {
        calls: createRingMemory({ capacity: 1 << 16, align: 8 }),
        replies: createRingMemory({ capacity: 1 << 16, align: 8 }) };
    const sent = createSender({ rings, serve: false, framesAhead: 1 });
    const back = openRingOut(rings.replies);
    sent.called(WAIT.PACED, 'Present', 0);
    const held = [];
    for (let frame = 1; frame <= 5; frame++)
    {
        const one = sent.called(WAIT.PACED, 'Present', frame);
        /** @type {any} */
        let got = null;
        const meets = frame !== 3;
        meets && one.meet((/** @type {any} */ value)=>{
            got = value;
        });
        writePresent(back, frame);
        sent.take();
        assert.equal(got, meets ? frame : null);
        held.push(one);
    }
    assert.equal(held[1], held[0]);
    assert.equal(held[2], held[1]);
    assert.notEqual(held[3], held[2], 'who meets the third late has its answer');
    held[2].meet((/** @type {any} */ value)=>assert.equal(value, 3));
    assert.equal(held[4], held[3]);
});

test('presents held are let go in order, and every one as the sender closes', async()=>{
    const rings = { calls: createRingMemory({ capacity: 64 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 64 << 10, align: 8 }) };
    const seen = /** @type {number[]} */ ([]);
    const back = openRingOut(rings.replies);
    const sent = createSender({ rings, serve: false, framesAhead: 0 });
    for (const answer of [0, 0x80004005, 1])
    {
        sent.called(WAIT.PACED, 'Present', answer).then((/** @type {number} */ value)=>
            seen.push(value));
    }
    writePresent(back, 2);
    sent.take();
    await Promise.resolve();
    assert.deepEqual(seen, [0, 0x80004005]);
    sent.close();
    await Promise.resolve();
    assert.deepEqual(seen, [0, 0x80004005, 1], 'no answer can arrive after close');
});

test('a sender closed hands its owner nothing the played side said before it was read: the root has'
    + ' ended, its process with it', ()=>{
    const rings = { calls: createRingMemory({ capacity: 64 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 64 << 10, align: 8 }) };
    /** @type {number[]} */
    const played = [];
    const made = createSender({ rings, serve: false, later: NONE, now: ()=>0, gapMs: 0,
        on: { presented: count=>played.push(count) } });
    const back = openRingOut(rings.replies, { strings: SAID_STRINGS });
    writePresent(back, 1);
    made.take();
    assert.deepEqual(played, [1], 'heard while open');
    // Said as the process ended, and in the ring when its machine went: a
    // frame played there is no frame of a process whose CPU is gone.
    writePresent(back, 2);
    made.close();
    made.take();
    assert.deepEqual(played, [1], 'not handed on once closed');
});

test('the sender counts everything the played side said back, by type', ()=>{
    const s = sender(0);
    assert.deepEqual(s.made.received(), {});
    writePresent(s.back, 1);
    writePresent(s.back, 2);
    s.tell({ type: 'counts', counts: [] });
    assert.deepEqual(s.made.received(), { presented: 2, counts: 1 });
});

/** Turns of the event loop: what crosses a ring is read on one. */
const turns = async(count = 4)=>{
    for (let turn = 0; turn < count; turn++)
    {
        await new Promise(resolve=>setImmediate(resolve));
    }
};

/**
 * A root's two rings, a small one each way, with a sender writing calls on
 * a played root's `methods` and its receiver playing them as they come.
 *
 * @param {import('node:test').TestContext} t
 * @param {Record<string, (...args: any[]) => any>} methods
 * @param {import('./ring.js').GatherRun | null} [run]
 */
function ringed(t, methods, run = null){
    const rings = { calls: createRingMemory({ capacity: 16 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 16 << 10, align: 8 }) };
    // These calls read no guest memory: a lend would be a mistake of the test's.
    const unlent = ()=>assert.fail('no call here reads guest memory');
    const player = createPlayer({ root: { refCount: 1, ...methods },
        lend: { ahead: unlent, take: unlent, inPlace: unlent, owed: unlent,
            takeUpOwed: ()=>{} } });
    const sent = createSender({ rings, run, later: ()=>{} });
    const receiver = createReceiver({ played: player, rings, run });
    // Open rings keep their waits, and the process, alive: closed however the test ends.
    t.after(()=>{
        sent.close();
        receiver.close();
    });
    /**
     * A call on the root with one argument, sent at once.
     *
     * @param {string} name @param {any} arg @param {number} wait
     */
    const call = (name, arg, wait)=>{
        const { writer } = sent;
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string(name);
        writer.u8(1);
        writer.value(arg, ()=>undefined);
        writer.u8(0);
        const answer = sent.called(wait, name);
        sent.flush();
        return answer;
    };
    return { sent, receiver, call };
}

test('a reply that cannot be read stops the played side for the sender: the call waiting fails'
    + ' and it is said, rather than the reading ending and the call waiting for ever', async t=>{
    const rings = { calls: createRingMemory({ capacity: 16 << 10, align: 8 }),
        replies: createRingMemory({ capacity: 16 << 10, align: 8 }) };
    /** @type {string[]} */
    const failed = [];
    const sent = createSender({ rings, later: ()=>{},
        on: { failed: message=>failed.push(message) } });
    t.after(()=>sent.close());
    sent.writer.u8(0x55);
    const answer = sent.called(WAIT.ANSWER, 'LockRect');
    // A record of no value the reader knows: the first byte is not a tag.
    const back = openRingOut(rings.replies, { strings: SAID_STRINGS });
    back.writer.u8(0xa0);
    back.publish(KIND.VALUE, 0);
    await assert.rejects(answer, /the played device stopped: what it said back could not be read/);
    assert.equal(failed.length, 1);
    assert.throws(()=>sent.called(WAIT.NONE, 'SetRenderState'), /the played device stopped/);
});

for (const size of [0, 40 << 10])
{
    test(`an encoding error after ${size} bytes gets its own reply record`, async t=>{
        const run = await trackedRun();
        const { call } = ringed(t, { Read: ()=>{
            const reply = { message: 'prefix', data: new Uint8Array(size), invalid: 1n, tail: 0 };
            return size ? Promise.resolve(reply) : reply;
        } }, run);
        t.after(()=>run.close());
        await assert.rejects(call('Read', 0, WAIT.ANSWER),
            /the played device stopped: remote: a call passed a bigint/);
    });
}

test('a reply posts a borrowed subrange directly, with an independent result at the sender',
    async t=>{
        const memory = new Uint8Array(new SharedArrayBuffer(4096));
        const pixels = memory.subarray(16, 1040).fill(0x33);
        const guard = t.mock.method(pixels, 'slice', ()=>assert.fail('pre-copy before posting'));
        const { call } = ringed(t, {
            Pixels: ()=>({ levels: [pixels] }),
            Deferred: async()=>({ levels: [pixels] }),
        });
        for (const name of ['Pixels', 'Deferred'])
        {
            pixels.fill(0x33);
            const { answer } = await call(name, 0, WAIT.ANSWER);
            memory.fill(0);
            assert.equal(answer.levels[0].length, 1024);
            assert.deepEqual([...new Set(answer.levels[0])], [0x33]);
        }
        assert.equal(guard.mock.callCount(), 0);
    });

test('a waited call answered later fills a copy of its arguments, and the batches after it are'
    + ' played meanwhile as they were sent', async t=>{
    /** @type {(() => void)[]} */
    const settles = [];
    /** @type {any[]} */
    const taken = [];
    const { sent, receiver, call } = ringed(t, {
        /** @param {Uint8Array} out */
        Fill: out=>new Promise(resolve=>settles.push(()=>{
            out.fill(0xee);
            resolve(0);
        })),
        /** @param {Uint8Array} bytes */
        Take: bytes=>{
            taken.push(bytes.every(byte=>byte === bytes[0]) ? bytes[0] : 'torn');
            return 0;
        },
    });
    const answered = call('Fill', new Uint8Array(1024), WAIT.ANSWER);
    await turns();
    // More than the ring holds while the answer is still to come: the ring
    // goes round over the bytes the waited call came in.
    for (let batch = 1; batch <= 12; batch++)
    {
        call('Take', new Uint8Array(1500).fill(batch), WAIT.NONE);
        await turns(2);
    }
    assert.deepEqual(taken, [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        'a waited answer still to come stops no batch after it');
    settles[0]();
    const reply = await answered;
    assert.equal(reply.answer, 0);
    assert.deepEqual([...new Set(reply.outs[0])], [0xee], 'its argument filled whole');
    call('Take', new Uint8Array(100).fill(13), WAIT.NONE);
    await turns();
    assert.deepEqual(taken.at(-1), 13, 'and nothing it filled landed on a batch after it');
    sent.close();
    receiver.close();
    await receiver.served();
});

test('an unwaited call answered later holds its batch, read where it lies, and the reading after it'
    + ' until it settles', async t=>{
    /** @type {(() => void)[]} */
    const settles = [];
    /** @type {any[]} */
    const seen = [];
    const { sent, receiver, call } = ringed(t, {
        /** @param {Uint8Array} bytes */
        Later: bytes=>new Promise(resolve=>settles.push(()=>{
            seen.push(`later ${[...new Set(bytes)].join(',')}`);
            resolve(0);
        })),
        /** @param {Uint8Array} bytes */
        Take: bytes=>{
            seen.push(`take ${bytes[0]}`);
            return 0;
        },
    });
    call('Later', new Uint8Array(3000).fill(0x5a), WAIT.NONE);
    await turns();
    for (let batch = 1; batch <= 8; batch++)
    {
        call('Take', new Uint8Array(1500).fill(batch), WAIT.NONE);
    }
    await turns();
    assert.deepEqual(seen, [], 'nothing after the held batch is played');
    settles[0]();
    await turns(40);
    assert.deepEqual(seen, ['later 90', 'take 1', 'take 2', 'take 3', 'take 4', 'take 5', 'take 6',
        'take 7', 'take 8'], 'its bytes were as sent when it settled, and the rest came after');
    sent.close();
    receiver.close();
    await receiver.served();
});

test('an answer\'s bytes are the program\'s own: what the played side says after it does not reach'
    + ' them', async()=>{
    const s = sender(0);
    s.made.writer.u8(0x55);
    const answered = s.made.called(WAIT.ANSWER, 'GetRenderTargetData');
    const pixels = new Uint8Array(4096).fill(0x11);
    s.tell({ type: 'answer', serial: 1, answer: 0, outs: [pixels] });
    // More than its ring back holds since: the answer's record is written over.
    for (let more = 0; more < 40; more++)
    {
        s.tell({ type: 'counts', counts: [[more, new Uint8Array(4096).fill(0x22)]] });
    }
    const reply = await answered;
    assert.deepEqual([...new Set(reply.outs[0])], [0x11]);
});

// The played side gives a root's lending back once its rings close: the lender is closed
// first, its lends not begun withdrawn, so nothing writes the range after.
test('a sender closes its lender before its rings', async()=>{
    const rings = { calls: createRingMemory({ capacity: 1 << 16, align: 8 }),
        replies: createRingMemory({ capacity: 1 << 16, align: 8 }) };
    const { run, ram, lending } = await lendingOver();
    const closing = createSender({ rings, serve: false,
        lending: { lending, identity: run.identity,
            ramAt: ram.byteOffset, ramBytes: ram.length } });
    const lender = /** @type {import('./lending.js').Lender} */ (closing.lender);
    assert.ok(lender.lend(0x1000, 0x4000) >= 0);
    closing.close();
    assert.equal(lender.diagnostics().withdrawn, 1, 'the lend not begun withdrawn');
    assert.throws(()=>lender.lend(0x1000, 0x4000), 'closed');
});

// A device's Reset frees its surfaces and makes new ones in one record.
test('a heap that asks inside a record waits for the blocks whose lends are sent, no other',
    async t=>{
        const rings = ownRings();
        const { run, ram, lending, borrowing, placed } = await lendingOver();
        let ms = 0;
        // The clock stands, so that a record stays unsent; then each look at it is a second on,
        // and a wait shows as time gone.
        let step = 0;
        const sent = createSender({ rings, serve: false, later: ()=>{}, now: ()=>ms += step,
            lending: { lending, identity: run.identity,
                ramAt: ram.byteOffset, ramBytes: ram.length } });
        const lender = /** @type {import('./lending.js').Lender} */ (sent.lender);
        const borrower = createBorrower(lending, placed, borrowing);
        t.after(()=>{
            sent.close();
            borrower.close();
            run.close();
        });
        /** @type {string[]} */
        const given = [];
        /** @param {number} address */
        const unlocked = address=>{
            sent.writing();
            const lend = lender.lend(address, 0x1000, 'texels', true);
            assert.ok(lend >= 0);
            sent.writer.u8(1);
            sent.called(WAIT.NONE, 'Unlock');
            return lend;
        };
        // The first batch goes at once; what follows it waits for the gap between two.
        unlocked(0x8000);
        assert.equal(lender.unsent(), false);
        const first = unlocked(0x1000);
        sent.writing();
        lender.whenRead(0x1000, 0x1000, ()=>given.push('unsent'));
        assert.equal(lender.unsent(), true);
        step = 1000;
        assert.equal(sent.takeBack(), false, 'what is not sent cannot be read');
        assert.ok(ms <= 2000, `answered at once, not ${ms} ms on`);
        assert.equal(given.length, 0);
        step = 0;
        sent.writer.u8(1);
        sent.called(WAIT.NONE, 'Reset');

        // The next record's opening sends what the block waits for.
        const second = unlocked(0x3000);
        assert.equal(lender.unsent(), true);
        sent.writing();
        assert.equal(lender.unsent(), false);
        lender.whenRead(0x3000, 0x1000, ()=>given.push('sent'));
        borrower.lends.copyInto(second, new Uint8Array(0x1000));
        assert.equal(sent.takeBack(), true);
        assert.deepEqual(given, ['sent']);
        borrower.lends.copyInto(first, new Uint8Array(0x1000));
        assert.equal(sent.takeBack(), true);
        assert.deepEqual(given, ['sent', 'unsent']);
        sent.writer.u8(1);
        sent.called(WAIT.NONE, 'Reset');
    });

/**
 * A sender that lends from a RAM of its own, its batches sent when it says, and the played side
 * that has read nothing yet: `play` reads every lend a batch sent, in the order made.
 *
 * @param {import('node:test').TestContext} t @param {number} ramBytes
 */
async function lendingSender(t, ramBytes){
    const rings = ownRings();
    const { run, ram, lending, borrowing, placed } = await lendingOver(ramBytes);
    /** @type {string[]} */
    const lost = [];
    /** What each lend's bytes were as it was made. @type {{ lend: number, bytes: Buffer }[]} */
    const made = [];
    let sentTo = 0;
    const wrong = { reads: 0, bytes: 0 };
    const calls = openRingIn(rings.calls, ()=>{
        sentTo = made.length;
    });
    const play = ()=>{
        calls.drain();
        for (const { lend, bytes } of made.splice(0, sentTo))
        {
            const read = new Uint8Array(bytes.length);
            assert.equal(borrower.lends.copyInto(lend, read), true, 'there to be read');
            wrong.reads++;
            wrong.bytes += bytes.equals(read) ? 0 : 1;
        }
        sentTo = 0;
    };
    const sending = createSender({ rings, serve: false, later: ()=>{}, now: ()=>0, run,
        on: { divergence: (/** @type {any} */ _api, /** @type {string} */ detail)=>
            lost.push(detail) },
        // A wait of this thread is the other's time: it plays what it was sent.
        outside: wait=>{
            play();
            return wait();
        },
        lending: { lending, identity: run.identity, ramAt: ram.byteOffset,
            ramBytes: ram.length } });
    const lender = /** @type {import('./lending.js').Lender} */ (sending.lender);
    const borrower = createBorrower(lending, placed, borrowing);
    t.after(()=>{
        sending.close();
        borrower.close();
        run.close();
    });
    /** A record that lends `length` bytes. @param {number} address @param {number} length
     * @param {() => void} [inside]
     * @param {() => void} [over]  what it does once it has lent them */
    const record = (address, length, inside, over)=>{
        sending.writing();
        inside?.();
        if (length > 0)
        {
            const lend = lender.lend(address, length, 'texels');
            assert.ok(lend >= 0, lender.whyRefused());
            const bytes = Buffer.from(ram.subarray(address, address + length));
            over?.();
            made.push({ lend: lender.sentAs(lend), bytes });
        }
        sending.writer.u8(1);
        sending.called(WAIT.NONE, 'Call');
    };
    return { ram, sending, lender, record, play, lost, wrong };
}

test('a call that writes over what an earlier one lent and the batch has not sent leaves the old'
    + ' bytes to be read, the stash full of copies', async t=>{
    const { ram, lender, sending, record, play, lost, wrong }
        = await lendingSender(t, 40 << 20);
    ram.forEach((_, at)=>{
        ram[at] = at * 7 >> 8;
    });
    record(1 << 20, 153600);
    assert.equal(lender.unsent(), false, 'the first batch goes at once');
    // Copies fill the stash, as much of it as a claim gets, and none of them is read.
    for (let at = 2 << 20; at < 20 << 20; at += 1 << 18)
    {
        const lend = lender.lend(at, 1 << 18, 'texels', false, true);
        if (lend < 0)
        {
            break;
        }
    }
    record(24 << 20, 153600);
    record(25 << 20, 153600);
    // UpdateTexture and the like: the device writes the guest's memory inside its own call.
    record(0, 0, ()=>{
        assert.equal(lender.claim(24 << 20, 153600), true, 'safe to write over');
        ram.fill(0xee, 24 << 20, (24 << 20) + 153600);
    });
    sending.flush();
    play();
    assert.deepEqual(lost, []);
    assert.deepEqual(wrong, { reads: 3, bytes: 0 });
});

test('a call that writes over megabytes it was itself to read, the stash full, leaves the old bytes'
    + ' to be read, in a place of their own that goes back', async t=>{
    const { ram, lender, sending, record, play, lost, wrong }
        = await lendingSender(t, 40 << 20);
    ram.forEach((_, at)=>{
        ram[at] = at * 7 >> 8;
    });
    record(1 << 20, 4096);
    assert.ok(lender.lend(2 << 20, STASH_BYTES * 7 / 8 - 4096, 'texels', true) >= 0);
    const length = 3 << 20;
    for (const [at, from] of [[24 << 20, 24 << 20], [30 << 20, (30 << 20) + 4096]])
    {
        record(at, length, undefined, ()=>{
            assert.equal(lender.claim(from, length), true, 'safe to write over');
            ram.fill(0xee, from, from + length);
            assert.equal(lender.claim(from, length), true, 'and again');
        });
    }
    assert.equal(lender.diagnostics().putApartBytes, 2 * length);
    sending.flush();
    play();
    assert.deepEqual(lost, []);
    assert.deepEqual(wrong, { reads: 3, bytes: 0 });
    lender.sent();
    assert.equal(lender.sentAs(-7), -7);
    assert.equal(lender.diagnostics().putApart, 0, 'every place given back');
});

test('whatever is lent, claimed inside a record and written over, every lend is read as it was,'
    + ' by seeds', async t=>{
    for (let seed = 1; seed <= 6; seed++)
    {
        const { ram, lender, sending, record, play, lost, wrong }
            = await lendingSender(t, 32 << 20);
        let state = seed * 2654435761 >>> 0;
        /** @param {number} below */
        const pick = below=>{
            state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 >>> 0;
            return ((state ^ state >>> 13) >>> 0) % below;
        };
        for (let k = 0; k < 1500; k++)
        {
            const length = 1 + pick(pick(4) === 0 ? 1 << 20 : 200_000);
            const address = pick(ram.length - length);
            const over = 1 + pick(300_000);
            const from = pick(ram.length - over);
            record(address, pick(5) === 0 ? 0 : length, pick(3) === 0 ? ()=>{
                assert.equal(lender.claim(from, over), true, `seed ${seed}, call ${k}`);
                ram.fill(k, from, from + over);
            } : undefined);
            if (pick(40) === 0)
            {
                sending.flush();
            }
            if (pick(150) === 0)
            {
                play();
            }
        }
        sending.flush();
        play();
        assert.deepEqual(lost, [], `seed ${seed}`);
        assert.ok(wrong.reads > 800, `${wrong.reads} read`);
        assert.equal(wrong.bytes, 0, `seed ${seed}: lends read with bytes written since`);
        assert.ok(lender.diagnostics().roomless > 0, 'the stash was full');
    }
});

test('a process that ends waits until its last batch is played, and no longer than its limit',
    async()=>{
        for (const plays of [true, false])
        {
            const rings = ownRings();
            /** @type {string[][]} */
            const lost = [];
            const sending = createSender({ rings, leaveMs: 50, on: {
                divergence: (/** @type {any} */ api, /** @type {any} */ _detail,
                    /** @type {any} */ severity)=>lost.push([api, severity]) } });
            let gone = false;
            sending.writer.u8(0x55);
            sending.called(WAIT.NONE, 'Clear');
            const finished = sending.finish().then(()=>{
                gone = true;
            });
            let batches = 0;
            const calls = openRingIn(rings.calls, kind=>{
                batches += Number(kind === KIND.BATCH);
            });
            calls.drain();
            assert.equal(batches, 1, 'sent at once, with the asking after it');
            assert.equal(gone, false);
            if (plays)
            {
                const back = openRingOut(rings.replies, { strings: SAID_STRINGS });
                back.writer.value({ type: 'fenced', serial: 1 }, NONE);
                back.publish(KIND.VALUE, 0);
            }
            await finished;
            assert.deepEqual(lost, plays ? [] : [['graphics', 'loss']]);
        }
    });

test('a root\'s rings are closed for the played side once this one waits on them no more: another'
    + ' root\'s, placed where they were at once, is woken by every answer', async t=>{
    const { run } = await lendingOver();
    const identity = run.identities.join();
    const rings = placeRings(run);
    openRingOut(rings.replies, { identity });
    const first = createSender({ rings, run });
    const turn = (ms = 0)=>new Promise(resolve=>setTimeout(resolve, ms));
    // Its wait for what the played side says is asleep.
    await turn(20);
    const calls = openRingIn(rings.calls, ()=>{});
    first.close();
    // As the graphics worker does, on its own thread and at any moment: the rings found
    // closed, their places are given back and the next root's are made there.
    for (let tries = 0; tries < 100 && !calls.closed(); tries++)
    {
        await turn();
    }
    assert.ok(calls.closed());
    rings.places.forEach(at=>run.give(at));
    const again = placeRings(run);
    assert.deepEqual(again.places, rings.places, 'the same places');
    const back = openRingOut(again.replies, { strings: SAID_STRINGS, identity });
    const second = createSender({ rings: again, run });
    t.after(async()=>{
        second.close();
        await turn(20);
        run.close();
    });
    for (let serial = 1; serial <= 4; serial++)
    {
        second.writer.u8(1);
        const answer = second.called(WAIT.ANSWER, 'GetData');
        await turn(20);
        back.writer.value({ type: 'answer', serial, answer: 7 }, NONE);
        back.publish(KIND.VALUE, 0);
        const woken = await Promise.race([answer.then(()=>true), turn(1000)]);
        assert.ok(woken, `answer ${serial} woke this thread`);
    }
});

test('losing the graphics worker rejects a pending call and releases paced frames', {
    timeout: 3000,
}, async t=>{
    const { run } = await lendingOver();
    const rings = placeRings(run);
    const identity = run.identities.join();
    const sent = createSender({ rings, run, framesAhead: 0 });
    t.after(()=>{
        sent.close();
        run.close();
    });
    openRingIn(rings.calls, NONE, { ...run, identity });
    openRingOut(rings.replies, { identity });
    sent.writer.u8(1);
    const pending = sent.called(WAIT.ANSWER, 'GetData');
    sent.writer.u8(2);
    const paced = sent.called(WAIT.PACED, 'Present', 7);
    run.identities.gone(identity.id);
    await assert.rejects(pending, /played device stopped/);
    assert.equal(await paced, 7);
    assert.equal(sent.closed(), true);
});

test('a played side with no memory to read a record tells the sender so', async t=>{
    const { run } = await lendingOver();
    const rings = ownRings({ calls: 16 << 10, replies: 65536 });
    const unlent = ()=>assert.fail('no guest data');
    const receiver = createReceiver({ rings, run, played: /** @type {any} */ (createPlayer({
        root: { refCount: 1, Fill: ()=>0 },
        lend: { ahead: unlent, take: unlent, inPlace: unlent, owed: unlent,
            takeUpOwed: ()=>{} } })) });
    /** @type {string[]} */
    const failed = [];
    const sent = createSender({ rings, run, on: { failed: message=>failed.push(message) },
        later: ()=>{} });
    t.after(()=>{
        sent.close();
        receiver.close();
        run.close();
    });
    // Both ends have what they take as they are made.
    t.mock.method(run, 'place', ()=>{
        throw new RoomRefused('memory: no page for the record', 'none');
    });
    // Each look at the clock is a minute on: the second refusal is past the wait.
    let ms = 0;
    t.mock.method(performance, 'now', ()=>ms += 60_000);
    const { writer } = sent;
    writer.u8(OP.CALL);
    writer.u32(0);
    writer.string('Fill');
    writer.u8(1);
    writer.value(new Uint8Array(10000), NONE);
    writer.u8(0);
    await assert.rejects(Promise.all([sent.called(WAIT.ANSWER, 'Fill'),
        assert.rejects(receiver.served(), RoomRefused)]), /played device stopped.*no page/);
    assert.match(failed.join(), /no page for the record/);
});

test('a deferred answer owns its arguments even when gathered outside the ring', async t=>{
    const { run } = await lendingOver();
    const rings = ownRings({ calls: 4096, replies: 65536 });
    const unlent = ()=>assert.fail('no guest data');
    /** @type {Uint8Array[]} */
    const outputs = [];
    /** @type {(() => void)[]} */
    const finish = [];
    const player = createPlayer({ root: { refCount: 1,
        Fill: (/** @type {Uint8Array} */ out)=>new Promise(resolve=>{
            outputs.push(out);
            finish.push(()=>resolve(0));
        }) }, lend: { ahead: unlent, take: unlent, inPlace: unlent, owed: unlent,
        takeUpOwed: ()=>{} } });
    const receiver = createReceiver({ rings, run, serve: false,
        played: /** @type {any} */ (player) });
    const sent = createSender({ rings, run, whileFull: ()=>receiver.take(), later: ()=>{} });
    t.after(()=>{
        sent.close();
        receiver.close();
        run.close();
    });
    /** @param {number} byte */
    const call = byte=>{
        const { writer } = sent;
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('Fill');
        writer.u8(1);
        writer.value(new Uint8Array(10000).fill(byte), NONE);
        writer.u8(0);
        const answer = sent.called(WAIT.ANSWER, 'Fill');
        receiver.take();
        return answer;
    };
    const a = call(1);
    assert.equal(receiver.unread(), false,
        'the first answer must release the borrowed bytes before the next write');
    const b = call(2);
    assert.deepEqual(outputs.map(out=>out[0]), [1, 2]);
    for (const settle of finish)
    {
        settle();
    }
    await Promise.all([a, b]);
});

test('pixel picking waits for a deferred present after playing queued commands', async t=>{
    let show = ()=>{};
    const frame = new Promise(resolve=>{
        show = ()=>resolve(0);
    });
    let count = 0;
    const { call, receiver } = ringed(t, { Present: ()=>{
        count++;
        return frame;
    } });
    call('Present', 0, WAIT.PACED);
    let read = false;
    const done = receiver.playedThrough().then(()=>{ read = true; });
    await turns();
    assert.equal(count, 1);
    assert.equal(read, false);
    show();
    await done;
    assert.equal(read, true);
});

test('a read-back borrows its record for one synchronous write at the full guest address', t=>{
    const rings = ownRings({ calls: 4096, replies: 4096 });
    const target = 2 ** 34 + 125;
    const source = new Uint8Array(64).fill(0x56);
    const received = new Uint8Array(64);
    let writes = 0;
    const sent = createSender({ rings, serve: false, on: { wrote(address, bytes){
        assert.equal(address, target);
        assert.equal(bytes.buffer, rings.replies.data.buffer);
        received.set(bytes);
        writes++;
    } } });
    const receiver = createReceiver({ rings, serve: false, played: /** @type {any} */ ({}) });
    t.after(()=>{
        sent.close();
        receiver.close();
    });
    receiver.writeBack(target, source);
    source.fill(0);
    assert.equal(writes, 0, 'only the owner can write the destination');
    sent.take();
    assert.equal(writes, 1);
    assert.equal(sent.received().wrote, 1);
    assert.deepEqual([...new Set(received)], [0x56]);
});

/**
 * A program that does not read, a full reply ring, and a bottle with no memory for the rest.
 *
 * @param {number} [replies]  the ring's bytes
 */
const stalledFull = async(replies = 256)=>{
    const run = await trackedRun();
    const rings = ownRings({ calls: 4096, replies });
    /** @type {string[]} */
    const failures = [];
    /** @type {any[]} */
    const heard = [];
    let full = false;
    const place = (/** @type {number} */ size)=>{
        if (full)
        {
            throw new RoomRefused(`no page for ${size} bytes`, 'none');
        }
        return run.place(size);
    };
    const receiver = createReceiver({ rings, run: { ...run, place }, serve: false,
        played: /** @type {any} */ ({ read(){
            throw new Error('a call that could not be played');
        }, spent: (/** @type {any} */ buffer, /** @type {() => void} */ done)=>done() }) });
    const sent = createSender({ rings, run, on: { failed: why=>failures.push(why),
        presented: n=>heard.push(n), wrote: (at, bytes)=>heard.push([at, bytes.length]),
        divergence: (...said)=>heard.push(said) } });
    receiver.writeBack(41, new Uint8Array(replies * 8));
    full = true;
    const close = ()=>new Promise(resolve=>receiver.close(()=>resolve(undefined)));
    return { receiver, sent, failures, heard, close,
        setFull(/** @type {boolean} */ to){ full = to; },
        /** Turns until `done`, or enough of them. @param {() => boolean} done */
        async until(done){
            for (let look = 0; look < 400 && !done(); look++)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
        },
        async over(closing = /** @type {Promise<unknown> | null} */ (null)){
            sent.close();
            await (closing ?? close());
            run.close();
        } };
};

test('replies the bottle has no memory for go once the program reads, in their order, and the'
    + ' device lives', async()=>{
    const { receiver, failures, heard, until, over } = await stalledFull();
    // Strings and shapes said for the first time in a record given up are said again.
    const said = Array.from({ length: 40 }, (_, k)=>['divergence', 'graphics', `the ${k}th`]);
    for (const [type, api, detail] of said)
    {
        receiver.post({ type, api, detail });
    }
    await until(()=>heard.length > said.length);
    assert.deepEqual(failures, []);
    assert.deepEqual(heard[0], [41, 2048]);
    assert.deepEqual(heard.slice(1).map(([, detail])=>detail), said.map(([, , detail])=>detail));
    receiver.post({ type: 'divergence', api: 'graphics', detail: 'after' });
    await until(()=>heard.length > said.length + 1);
    assert.equal(heard.at(-1)[1], 'after');
    await over();
});

test('a report the bottle has no memory for is lost and said so, a longer answer waits for it',
    async()=>{
        const { receiver, failures, heard, until, setFull, over } = await stalledFull(2048);
        receiver.post({ type: 'diagnostics', diagnostics: { long: 'x'.repeat(9000) } });
        receiver.post({ type: 'divergence', api: 'graphics', detail: 'after the report' });
        await until(()=>heard.length >= 3);
        assert.deepEqual(failures, []);
        assert.match(String(heard[1]), /report.*no memory|no memory.*report/);
        assert.equal(heard[2][1], 'after the report');
        // Read-backs keep nothing of theirs past the call, so one refused is lost.
        receiver.writeBack(77, new Uint8Array(9000));
        await until(()=>heard.length >= 4);
        assert.match(String(heard[3]), /read back/);
        receiver.post({ type: 'divergence', api: 'graphics', detail: 'y'.repeat(9000) });
        await new Promise(resolve=>setTimeout(resolve, 60));
        assert.equal(heard.length, 4, 'longer than the ring, it waits');
        setFull(false);
        await until(()=>heard.length >= 5);
        assert.equal(heard[4][1].length, 9000);
        assert.deepEqual(failures, []);
        await over();
    });

test('an answer longer than the ring that never gets its memory ends the root, by that name',
    async t=>{
        const { receiver, failures, heard, until, over } = await stalledFull(2048);
        receiver.post({ type: 'divergence', api: 'graphics', detail: 'z'.repeat(9000) });
        await until(()=>heard.length > 0);
        await new Promise(resolve=>setTimeout(resolve, 60));
        assert.deepEqual(failures, [], 'it waits');
        const now = performance.now.bind(performance);
        t.mock.method(performance, 'now', ()=>now() + 11_000);
        await until(()=>failures.length > 0);
        t.mock.restoreAll();
        assert.match(failures[0], /no page for \d+ bytes/);
        await over();
    });

test('a graphics thread said gone is told apart from a ring it closed', async()=>{
    for (const gone of [true, false])
    {
        const run = await createMemory({ memory: { hot: 8 << 20 } });
        const rings = placeRings(run, { calls: 4096, replies: 4096 });
        /** @type {string[]} */
        const failures = [];
        // The other thread's identity: of the same table, said gone here or closing its end.
        const other = run.identity.identities.join();
        const end = openRingOut(rings.replies, { identity: other });
        const sent = createSender({ rings, run, on: { failed: why=>failures.push(why) } });
        await turns(2);
        gone ? run.identity.identities.gone(other.id) : end.close();
        for (let turn = 0; turn < 200 && failures.length === 0; turn++)
        {
            await turns(1);
        }
        assert.match(failures[0] ?? 'nothing', gone ? /thread is gone/ : /closed its reply ring/);
        sent.close();
        run.close();
    }
});

test('why the reading stopped is told though the ring is full and the root closes at once',
    async()=>{
        const { receiver, sent, failures, close, until, over } = await stalledFull();
        sent.writer.u8(OP.CALL);
        sent.called(WAIT.NONE, 'Draw');
        sent.flush();
        receiver.take();
        const closing = close();
        await until(()=>failures.length > 0);
        await over(closing);
        assert.match(failures[0], /a call that could not be played/);
    });

test('one stalled root queues only its reply suffix while another still presents', async t=>{
    const run = await trackedRun();
    /** @type {number[]} */
    const presented = [];
    /** @type {number[]} */
    const read = [];
    const root = (replies = 256)=>{
        const rings = ownRings({ calls: 4096, replies });
        const unlent = ()=>assert.fail('no guest data');
        const player = createPlayer({ root: { refCount: 1, Present: ()=>0 },
            lend: { ahead: unlent, take: unlent, inPlace: unlent, owed: unlent,
                takeUpOwed: ()=>{} } });
        const receiver = createReceiver({ rings, run, serve: false,
            played: /** @type {any} */ (player) });
        const sent = createSender({ rings, run, serve: false, on: {
            presented: n=>presented.push(n),
            wrote: (address, bytes)=>read.push(address, bytes.length, bytes[0], bytes.at(-1) ?? 0),
        } });
        return { receiver, sent };
    };
    /** @param {ReturnType<typeof root>} side */
    const present = async({ sent, receiver })=>{
        sent.writer.u8(OP.CALL);
        sent.writer.u32(0);
        sent.writer.string('Present');
        sent.writer.u8(0);
        sent.writer.u8(0);
        sent.called(WAIT.PACED, 'Present');
        sent.flush();
        await receiver.playedThrough();
    };
    const slow = root();
    const fast = root(4096);
    const wait = t.mock.method(Atomics, 'wait', ()=>assert.fail('the graphics thread parked'));
    const bytes = new Uint8Array(1901).fill(17);
    slow.receiver.writeBack(41, bytes);
    bytes.fill(33);
    for (let count = 1; count <= 12; count++)
    {
        await present(slow);
    }
    assert.ok(run.count() > 0);
    await present(fast);
    fast.sent.take();
    assert.deepEqual(presented, [1]);
    wait.mock.restore();
    for (let i = 0; i < 80 && presented.length < 13; i++)
    {
        slow.sent.take();
        await turns(1);
    }
    assert.deepEqual(read, [41, 1901, 17, 17]);
    assert.deepEqual(presented, [1, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    await present(slow);
    slow.sent.take();
    assert.equal(presented.at(-1), 13, 'a new frame follows the backlog');
    // End the root during another multipart reply. The ring owner waits
    // for the pending async write before handing its places back.
    slow.receiver.writeBack(42, bytes);
    await new Promise(resolve=>slow.receiver.close(()=>resolve(undefined)));
    slow.sent.close();
    fast.sent.close();
    fast.receiver.close();
    run.close();
});

test('a call that waits for the played side, made as what that side said is heard, is said at once'
    + ' and waits for nothing: the word would lie behind the one being heard', ()=>{
    const rings = ownRings();
    /** @type {string[]} */
    const said = [];
    /** @type {number[]} */
    const heard = [];
    const program = createSender({ rings, serve: false, on: {
        divergence: (_, detail, kind)=>void said.push(`${kind}: ${detail}`),
        wrote: address=>{
            heard.push(address);
            assert.ok(heard.length < 50, 'the same word heard again');
            program.fence();
        },
    } });
    const receiver = createReceiver({ played: { read: ()=>assert.fail(), spent: ()=>{},
        play: ()=>assert.fail() }, rings, serve: false });
    receiver.writeBack(41, Uint8Array.of(1));
    receiver.writeBack(42, Uint8Array.of(2));
    assert.equal(program.take(), 2);
    assert.deepEqual(heard, [41, 42]);
    assert.equal(said.length, 2);
    assert.match(said[0], /^loss: a call made as the graphics worker is heard/);
    program.close();
    receiver.close();
});
