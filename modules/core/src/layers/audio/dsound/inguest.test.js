/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A buffer's calls in the guest (`inguest.js`): the code of both widths against its JavaScript,
 * and that JavaScript, over the row the host keeps (`buffer-rows.js`), against the host's own
 * answers as a device plays the buffer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { compiledAt } from '../../../system/guest-code.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { createMixer } from '../output/mixer.js';
import { mixBlock, playedIn, soundMemory } from '../output/sound.fixture.js';
import { TEB, TEB64 } from '../../win32/kernel32/teb.js';
import { createSoundBuffer, DSBPLAY_LOOPING } from './buffers.js';
import { ROW, createBufferRows } from './buffer-rows.js';
import { COMPILED } from './inguest.calls.js';
import * as sources from './inguest.js';

const HANDED = 0x0badf00d;
/** Counts of the time-stamp counter a millisecond. */
const TICKS = 3_000_000;

const placedOf = (/** @type {32 | 64} */ bits)=>Object.fromEntries(
    Object.entries(COMPILED).map(([name, fn])=>{
        const record = /** @type {any} */ (fn.at(bits));
        return [name, { ...record, code: compiledAt(record, 0, 0) }];
    }));

const compiled = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined,
    /** @type {any} */ (placedOf(64)));
const only32 = equivalence(/** @type {any} */ (placedOf(32)), sources, undefined, {}).same;

/** The calling thread's block and its stack in the cases' memory. */
const [BLOCK, LIMIT, TOP] = [DATA + 0x1000, DATA + 0x80, DATA + 0x100];

/**
 * One case at each width, `memory` as the program has it: where the state word and the thread's
 * stack are said differs by width.
 *
 * @param {'GetCurrentPosition' | 'GetStatus' | 'Lock' | 'Unlock'} name @param {number[]} stack
 * @param {Uint8Array} bytes @param {number} row @param {number} tsc
 */
function atBoth(name, stack, bytes, row, tsc){
    for (const wide of [false, true])
    {
        const own = bytes.slice();
        const block = new Uint8Array(0x40);
        const put = (/** @type {Uint8Array} */ into, /** @type {number} */ at,
            /** @type {number} */ value)=>
        {
            const view = new DataView(into.buffer);
            view.setUint32(at, value, true);
            if (wide)
            {
                view.setUint32(at + 4, 0, true);
            }
        };
        put(own, wide ? 8 : 4, row);
        put(block, wide ? TEB64.STACK_BASE : TEB.STACK_BASE, TOP);
        put(block, wide ? TEB64.STACK_LIMIT : TEB.STACK_LIMIT, LIMIT);
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, own], [BLOCK, block]]);
        (wide ? compiled.sameAt64 : only32)(name, { stack, memory, teb: BLOCK, tsc },
            { host: ()=>HANDED });
    }
}

/** An out pointer: on the stack, by its edges, or a bad one. @param {() => number} next @param {number} at */
const outOf = (next, at)=>(next() % 6 ? LIMIT + at
    : [0, 0x10, LIMIT - 1, LIMIT - 4, TOP - 8, TOP - 7, TOP - 4, TOP - 3, TOP][next() % 9]);

test('the places the guest code reads are the row\'s', async()=>{
    const text = await readFile(new URL('./inguest.js', import.meta.url), 'utf8');
    for (const name of ['TURN', 'ANSWERS', 'ASKED', 'AT', 'PLAY', 'WRITE', 'FLOOR', 'CARRIED',
        'CEILING', 'RATE', 'BYTES', 'FRAME', 'ADDRESS', 'STATE',
        'PLACES', 'STATUS', 'POLLED'])
    {
        const literal = new RegExp(`^const ${name} = (\\d+);`, 'm').exec(text)?.[1];
        assert.equal(Number(literal), /** @type {any} */ (ROW)[name], name);
    }
});

test('GetCurrentPosition in the guest answers and writes as its JavaScript at both widths', ()=>{
    const next = random(11);
    const [SELF, AT] = [DATA, DATA + 0x20];
    for (let round = 0; round < 300; round++)
    {
        const bytes = new Uint8Array(0x120).fill(0x5a);
        const view = new DataView(bytes.buffer);
        const row = next() % 10 === 0 ? 0 : AT;
        const size = 4 * (1 + next() % 5000);
        const tsc = next() * 2 ** 12 + next();
        const words = { TURN: next() % 6 === 0 ? 3 : 2 * (next() % 9), ANSWERS: next() % 8 ? 1 : 0,
            ASKED: 0, AT: tsc % 2 ** 32 - [0, 5000, 29_000_000, 31_000_000][next() % 4],
            PLAY: next() % size, WRITE: next() % size, FLOOR: next() % 50, CARRIED: next() % 2000,
            CEILING: next() % 3000, RATE: next() % 20000, BYTES: size, FRAME: 4 };
        for (const [name, value] of Object.entries(words))
        {
            view.setUint32(0x20 + /** @type {any} */ (ROW)[name], value >>> 0, true);
        }
        atBoth('GetCurrentPosition', [SELF, outOf(next, 0), outOf(next, 4)], bytes, row, tsc);
    }
});

test('GetStatus in the guest answers and writes as its JavaScript at both widths', ()=>{
    const next = random(13);
    const [SELF, AT] = [DATA, DATA + 0x20];
    for (let round = 0; round < 300; round++)
    {
        const bytes = new Uint8Array(0x120).fill(0x5a);
        const view = new DataView(bytes.buffer);
        const row = next() % 10 === 0 ? 0 : AT;
        const tsc = next() * 2 ** 12 + next();
        const words = { TURN: next() % 6 === 0 ? 3 : 2 * (next() % 9), ANSWERS: next() % 16,
            AT: tsc % 2 ** 32 - [0, 5000, 29_000_000, 31_000_000][next() % 4],
            STATUS: next() % 64, POLLED: next() % 3 - 1 };
        for (const [name, value] of Object.entries(words))
        {
            view.setUint32(0x20 + /** @type {any} */ (ROW)[name], value >>> 0, true);
        }
        atBoth('GetStatus', [SELF, outOf(next, 0)], bytes, row, tsc);
    }
});

/**
 * A buffer a device plays, its row, and both ways to ask it for its cursors.
 *
 * @param {{ ahead?: number }} [options]  `ahead`: how far, in ms, the processor's counter is past
 *     the guest's clock as it was last credited, which `pass` moves. The guest reads the counter,
 *     and so does the host for a device's cursor, each read past every one before it
 */
function played({ ahead = 0 } = {}){
    const memory = new DataView(new ArrayBuffer(0x20000));
    /** The program's samples. */
    const SAMPLES = 0x10000;
    let time = 1000;
    let last = 0;
    /** The counter, `later` ms on from the credited clock. */
    const counted = (later = 0)=>last = Math.max(last + 1,
        Math.floor((time + ahead + later) * TICKS));
    const readClock = ahead > 0 ? (/** @type {Float64Array} */ into, /** @type {number} */ at)=>{
        into[at] = counted() / TICKS;
    } : undefined;
    let next = 0x100;
    const guest = {
        u32: (/** @type {number} */ at)=>memory.getUint32(at, true),
        set32: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.setUint32(at, value >>> 0, true),
        setPtr: (/** @type {number} */ at, /** @type {number} */ value)=>
            memory.setUint32(at, value >>> 0, true),
        fill: (/** @type {number} */ at, /** @type {number} */ value, /** @type {number} */ count)=>
            new Uint8Array(memory.buffer, at, count).fill(value),
    };
    const compareExchange = (/** @type {number} */ at, /** @type {number} */ expected,
        /** @type {number} */ value)=>
    {
        const was = guest.u32(at);
        if (was === expected >>> 0)
        {
            guest.set32(at, value);
        }
        return was;
    };
    const mixer = createMixer({ made: soundMemory() });
    const device = playedIn(mixer.table);
    const format = { channels: 2, sampleRate: 44100, bitsPerSample: 16, blockAlign: 4 };
    const bytes = 17640;
    const buffer = createSoundBuffer({ bytes, address: SAMPLES, format, now: ()=>time,
        readClock });
    const rows = createBufferRows({ guest: /** @type {any} */ (guest), bits: 32, ticksPerMs: TICKS,
        now: ()=>time, allocateCode: ()=>0, windowStands: ()=>true,
        window: (at, length)=>new Uint8Array(memory.buffer, at, length),
        locksInGuest: ()=>true, statusOf: each=>each.status(),
        allocate: size=>{
            next += size;
            return next - size;
        } });
    const row = rows.rowOf(buffer);
    guest.set32(0x44, row);
    const voice = /** @type {any} */ (mixer.openVoice({ ...format, bytes }));
    /** What the device was given, by place. */
    const given = new Uint8Array(bytes);
    buffer.attachDevice(voice, (from, count)=>{
        given.fill(1, from, from + count);
        voice.writeMade(from, count, (/** @type {number} */ at, /** @type {number} */ length,
            /** @type {Uint8Array} */ into, /** @type {number} */ to)=>
            into.set(new Uint8Array(memory.buffer, at, length), to), SAMPLES + from);
    });
    const OUT = 0x80;
    // The thread's block, its stack the few words the answers go to.
    const THREAD = 0x20;
    guest.set32(THREAD + TEB.STACK_BASE, OUT + 0x40);
    guest.set32(THREAD + TEB.STACK_LIMIT, OUT);
    /** The guest's helpers over this memory, `host` answering what it leaves. */
    const helpers = (/** @type {() => number} */ host, later = 0)=>/** @type {any} */ ({ ...guest,
        setU32: guest.set32, ptr: guest.u32, pointerBytes: 4, teb: ()=>THREAD, compareExchange,
        tscLow: ()=>(ahead > 0 ? counted(later) : Math.floor((time + later) * TICKS)) >>> 0,
        host });
    /** Lock and Unlock as the host answers them. @type {Record<string, (...args: number[]) => number>} */
    const inHost = {
        Lock: (offset, length, first, firstBytes, second, secondBytes, flags)=>(
            buffer.lockRange(offset, length, flags, [], (_, ...answers)=>
                [first, firstBytes, second, secondBytes].forEach((at, n)=>
                    guest.set32(at, answers[n]))) ? 0 : 1),
        Unlock: (first, _firstBytes, second)=>(buffer.unlock(first, second) ? 0 : 1),
    };
    return {
        buffer, rows, row, guest, bytes,
        samples: new Uint8Array(memory.buffer, SAMPLES, bytes), given,
        /** The device plays `blocks`, and the clock goes on as told: what was heard. */
        pass(/** @type {number} */ blocks, /** @type {number} */ ms){
            const heard = Array.from({ length: blocks }, ()=>{
                const block = new Float32Array(256);
                mixBlock(device, block, 128);
                return block;
            });
            time += ms;
            return heard;
        },
        /** Calls of the guest the host had to answer. */
        crossed: 0,
        /**
         * Lock or Unlock through the guest's code, or all in the host.
         *
         * @param {'Lock' | 'Unlock'} name @param {number[]} args @param {boolean} guests
         * @param {() => void} [before]  run before each write and each exchange, as another
         *     thread would
         * @returns {number[]} the answer, and what Lock wrote
         */
        call(name, args, guests, before){
            const host = ()=>{
                this.crossed++;
                rows.asked(buffer, true);
                const answer = inHost[name](...args);
                rows.answered(buffer);
                return answer;
            };
            const store = (/** @type {number} */ at, /** @type {number} */ value)=>{
                before?.();
                guest.set32(at, value);
            };
            const answer = guests ? /** @type {any} */ (sources)[name]({ ...helpers(host),
                setU32: store, setPtr: store,
                compareExchange: (/** @type {[number, number, number]} */ ...exchange)=>{
                    before?.();
                    return compareExchange(...exchange);
                } }, 0x40, ...args)
                : inHost[name](...args);
            return [answer, ...name === 'Lock' && answer === 0
                ? args.slice(2, 6).map(at=>guest.u32(at)) : []];
        },
        /** The guest's answer, `later` ms after the clock was last moved; null for the host's. */
        inGuest(later = 0){
            const answer = sources.GetCurrentPosition(helpers(()=>HANDED, later), 0x40, OUT,
                OUT + 4);
            return answer === HANDED ? null : [guest.u32(OUT), guest.u32(OUT + 4)];
        },
        /** What the guest says the buffer does, `later` ms after the clock; null for the host's. */
        statusInGuest(later = 0){
            const answer = sources.GetStatus(helpers(()=>HANDED, later), 0x40, OUT);
            return answer === HANDED ? null : guest.u32(OUT);
        },
        cursors: ()=>[buffer.playCursor(), buffer.writeCursor(buffer.playCursor())],
    };
}

test('the guest says the cursors the host says, however the buffer is played', ()=>{
    const pick = random(5);
    const p = played();
    let asked = 0;
    p.rows.answered(p.buffer);
    for (let step = 0; step < 3000; step++)
    {
        const what = pick() % 20;
        if (what === 0)
        {
            p.buffer.play(pick() % 4 ? DSBPLAY_LOOPING : 0);
        }
        else if (what === 1)
        {
            p.buffer.stop();
        }
        else if (what === 2)
        {
            p.buffer.setCurrentPosition(pick() % p.bytes);
        }
        else if (what === 3)
        {
            p.buffer.setFrequency([0, 22050, 48000, 11025][pick() % 4]);
        }
        if (what < 4)
        {
            p.rows.answered(p.buffer);
        }
        p.pass(pick() % 3 ? pick() % 3 : pick() % 14, pick() % 70 / 10);
        p.rows.pumped(p.buffer);
        // Read some time after the pump, and the host asked when its clock is there too.
        const later = pick() % 90 / 10;
        const inGuest = p.inGuest(later);
        assert.ok(inGuest, `step ${step}: the row answers`);
        p.pass(0, later);
        asked++;
        const inHost = p.cursors();
        assert.equal(inGuest[0], inHost[0], `step ${step}: the play cursor`);
        const apart = (inGuest[1] - inHost[1] + p.bytes) % p.bytes;
        // Each floors what the clock carries, one in frames and one in bytes.
        assert.ok(apart <= 4 || apart >= p.bytes - 4, `step ${step}: ${inGuest} for ${inHost}`);
    }
    assert.equal(asked, 3000);
});

test('the guest says the status the host says: what a call changes at once, an end at its pump',
    ()=>{
        const pick = random(21);
        const p = played();
        p.rows.answered(p.buffer);
        /** Times each was said, and an end said late. */
        const said = { 0: 0, 1: 0, 5: 0, late: 0, hosts: 0 };
        for (let step = 0; step < 4000; step++)
        {
            const what = pick() % 12;
            if (what < 4)
            {
                [()=>p.buffer.play(DSBPLAY_LOOPING), ()=>p.buffer.play(0), ()=>p.buffer.stop(),
                    ()=>p.buffer.setCurrentPosition(pick() % p.bytes)][what]();
                p.rows.answered(p.buffer);
                assert.equal(p.statusInGuest(), p.buffer.status(), `step ${step}: after a call`);
            }
            const before = p.statusInGuest();
            p.pass(pick() % 9, pick() % 70 / 10);
            const unpumped = p.statusInGuest();
            // Left alone for long, the row is let be, and says of a sound played once no more.
            for (let pumps = pick() % 200 ? 1 : 100; pumps > 0; pumps--)
            {
                p.rows.pumped(p.buffer);
            }
            const inGuest = p.statusInGuest();
            const inHost = p.buffer.status();
            assert.ok(unpumped === null || unpumped === inHost
                || unpumped === before && inHost === 0, `step ${step}: ${unpumped} for ${inHost}`);
            said.late += unpumped !== null && unpumped !== inHost ? 1 : 0;
            if (inGuest === null)
            {
                said.hosts++;
                p.rows.answered(p.buffer);
                continue;
            }
            assert.equal(inGuest, inHost, `step ${step}: after the pump`);
            said[/** @type {0 | 1 | 5} */ (inGuest)]++;
        }
        for (const [which, count] of Object.entries(said))
        {
            assert.ok(count > 2, `${which}: ${count}`);
        }
    });

test('a buffer with a place to tell has its status asked of the host', ()=>{
    const p = played();
    p.rows.answered(p.buffer);
    assert.equal(p.statusInGuest(), 0);
    p.buffer.setNotifications([{ offset: 0, event: 5 }]);
    p.rows.answered(p.buffer);
    assert.equal(p.statusInGuest(), null);
    p.buffer.setNotifications([]);
    p.buffer.play(0);
    p.rows.answered(p.buffer);
    assert.equal(p.statusInGuest(9), 1);
    assert.equal(p.statusInGuest(11), null, 'no pump for 10 ms: it may have ended');
});

test('the write cursor never steps back, read by the clock between the pumps', ()=>{
    const pick = random(9);
    const p = played();
    p.buffer.play(DSBPLAY_LOOPING);
    p.rows.answered(p.buffer);
    let last = /** @type {number[]} */ (p.inGuest())[1];
    let went = 0;
    for (let step = 0; step < 4000; step++)
    {
        const later = pick() % 90 / 10;
        const [, write] = /** @type {number[]} */ (p.inGuest(later));
        const by = (write - last + p.bytes) % p.bytes;
        assert.ok(by < p.bytes / 2, `step ${step}: from ${last} to ${write}`);
        went += by;
        last = write;
        // The device reports in bursts, slower or faster than the clock.
        p.pass(pick() % 5 === 0 ? pick() % 9 : 0, Math.max(later, pick() % 40 / 10));
        p.rows.pumped(p.buffer);
    }
    assert.ok(went > 20 * p.bytes, `${went} bytes gone round`);
});

test('nor where the counter is ahead of the clock last credited, nor where the row is read once'
    + ' more after the host has looked at the device, nor where the host is asked between', ()=>{
    // 11025 frames a second are half a step of the row's rate off a whole one.
    for (const [ahead, frequency] of [[0.02, 44100], [0.2, 11025], [1, 48000]])
    {
        const pick = random(9);
        const p = played({ ahead });
        p.buffer.setFrequency(frequency);
        p.buffer.play(DSBPLAY_LOOPING);
        p.rows.answered(p.buffer);
        let last = /** @type {number[]} */ (p.inGuest())[1];
        let went = 0;
        let hosts = 0;
        const forward = (/** @type {number} */ write, /** @type {string} */ whose)=>{
            const by = (write - last + p.bytes) % p.bytes;
            assert.ok(by < p.bytes / 2, `${ahead} ms ahead, ${whose}: from ${last} to ${write}`);
            went += by;
            last = write;
        };
        /** The write cursor by the guest's code, or by the host for a row too old. */
        const asked = (/** @type {number} */ later)=>{
            const answer = p.inGuest(later);
            if (answer)
            {
                return answer[1];
            }
            const [, write] = p.cursors();
            p.rows.answered(p.buffer);
            return write;
        };
        for (let step = 0; step < 6000; step++)
        {
            const later = pick() % 90 / 10;
            forward(asked(later), `step ${step}, the guest`);
            p.pass(pick() % 5 === 0 ? pick() % 9 : 0, Math.max(later, pick() % 40 / 10));
            if (pick() % 4 === 0)
            {
                // The pump has seen the device, and a thread on another executor reads the row
                // as it still is.
                p.cursors();
                const more = pick() % 30 / 10;
                forward(asked(more), `step ${step}, the old row`);
                p.pass(0, more);
            }
            if (pick() % 7 === 0)
            {
                hosts++;
                forward(p.cursors()[1], `step ${step}, the host`);
            }
            p.rows.pumped(p.buffer);
        }
        assert.ok(went > 20 * p.bytes && hosts > 500, `${went} bytes gone round`);
    }
});

test('a row too old, unread, or whose buffer tells its positions is the host\'s', ()=>{
    const p = played();
    assert.equal(p.inGuest(), null, 'before the host answered once');
    p.buffer.play(DSBPLAY_LOOPING);
    p.rows.answered(p.buffer);
    assert.ok(p.inGuest(9));
    assert.equal(p.inGuest(11), null, 'no pump for 10 ms: the engine sleeps, the call wakes it');
    for (let pump = 0; pump < 200; pump++)
    {
        p.rows.pumped(p.buffer);
    }
    assert.equal(p.inGuest(), null, 'nobody read it: it is no longer kept up');
    p.rows.answered(p.buffer);
    assert.ok(p.inGuest());
    p.buffer.setNotifications([{ offset: 0, event: 5 }]);
    p.rows.answered(p.buffer);
    assert.equal(p.inGuest(), null, 'a position passed is told by the call');
});

test('Lock and Unlock in the guest answer and write as their JavaScript at both widths', ()=>{
    const next = random(17);
    const [SELF, AT, SAMPLES] = [DATA, DATA + 0x200, DATA + 0x400];
    for (let round = 0; round < 300; round++)
    {
        const bytes = new Uint8Array(0x300).fill(0x5a);
        const view = new DataView(bytes.buffer);
        const size = 4 * (1 + next() % 64);
        const [offset, length] = [next() % (size + 4), next() % (size + 4)];
        const place = next() % 8;
        const count = [0, 64, 0xffffffc0][next() % 3];
        const words = { ANSWERS: next() % 8 ? 3 : 1, BYTES: size, ADDRESS: SAMPLES,
            ADDRESS_HIGH: 0, STATE: count | (next() % 5 ? next() % 2 && (place << 3 | 1) : 2) };
        const [heldAt, heldFor] = [offset % size, length % size + 1];
        // Places before the lock's own, and now and then all, are other threads' or given back.
        const full = next() % 6 === 0;
        for (let one = 0; one < 8; one++)
        {
            const at = 0x200 + /** @type {any} */ (ROW).PLACES + one * 12;
            view.setUint32(at, one === place ? 2 : full || one < place ? next() % 3 * 64 + 1 : 0,
                true);
            view.setUint32(at + 4, heldAt, true);
            view.setUint32(at + 8, heldFor, true);
        }
        for (const [name, value] of Object.entries(words))
        {
            view.setUint32(0x200 + /** @type {any} */ (ROW)[name], value >>> 0, true);
        }
        const tsc = next();
        atBoth('Lock', [SELF, offset, length, ...[0, 8, 16, 24].map(at=>outOf(next, at)),
            [0, 0, 0, 2, 1][next() % 5]], bytes, AT, tsc);
        const wraps = heldAt + heldFor > size;
        atBoth('Unlock', [SELF, next() % 6 ? SAMPLES + heldAt : next() % 2 * SAMPLES, 0,
            wraps === (next() % 6 > 0) ? SAMPLES : 0, 0], bytes, AT, tsc);
    }
});

test('a buffer written through the guest sounds as one written through the host', ()=>{
    const pick = random(23);
    const [ours, theirs] = [played(), played()];
    const both = [ours, theirs];
    const OUT = 0x80;
    /** Ranges out, by the pointers they were answered with. @type {number[][]} */
    const out = [];
    let [writer, heard, refused] = [0, 0, 0];
    for (let step = 0; step < 6000; step++)
    {
        const what = pick() % 40;
        if (what < 4)
        {
            const position = pick() % ours.bytes;
            for (const p of both)
            {
                p.rows.asked(p.buffer, false);
                [()=>p.buffer.play(DSBPLAY_LOOPING), ()=>p.buffer.play(0), ()=>p.buffer.stop(),
                    ()=>p.buffer.setCurrentPosition(position)][what]();
                p.rows.answered(p.buffer);
            }
        }
        else if (what < 24)
        {
            // Mostly the next piece of a stream, now and then anywhere, whole or a second one.
            const length = [441 * 4, 882 * 4, pick() % ours.bytes, 0][pick() % 16 % 4];
            const offset = pick() % 6 ? writer : pick() % ours.bytes;
            const args = [offset, length, OUT, OUT + 4, OUT + 8, OUT + 12,
                pick() % 12 ? 0 : 1 + pick() % 2];
            const answers = both.map((p, n)=>p.call('Lock', args, n === 0));
            assert.deepEqual(answers[0], answers[1], `step ${step}: Lock(${args})`);
            const [answer, first, firstBytes, second, secondBytes] = answers[0];
            refused += answer;
            if (answer === 0)
            {
                out.push([first, firstBytes, second, secondBytes]);
                writer = (offset + firstBytes + secondBytes) % ours.bytes;
                const value = pick();
                for (const p of both)
                {
                    for (const [at, count] of [[first, firstBytes], [second, secondBytes]])
                    {
                        p.samples.fill(value, at - 0x10000, at - 0x10000 + count);
                    }
                }
            }
        }
        if (out.length > 0 && pick() % 8)
        {
            const range = out.splice(pick() % out.length, 1)[0];
            const args = pick() % 40 ? range : [range[0] + 4, range[1], range[2], range[3]];
            const answers = both.map((p, n)=>p.call('Unlock', args, n === 0));
            assert.deepEqual(answers[0], answers[1], `step ${step}: Unlock(${args})`);
            if (answers[0][0] !== 0)
            {
                out.push(range);
            }
        }
        // Calls follow one another with no pump between, and the device plays none meanwhile.
        if (pick() % 3 === 0)
        {
            continue;
        }
        const [blocks, ms] = [pick() % 3, pick() % 60 / 10];
        const sounds = both.map(p=>{
            p.rows.pumped(p.buffer);
            return p.pass(blocks, ms);
        });
        assert.deepEqual(sounds[0], sounds[1], `step ${step}: what is heard`);
        assert.deepEqual(ours.cursors(), theirs.cursors(), `step ${step}: the cursors`);
        heard += sounds[0].filter(block=>block.some(value=>value !== 0)).length;
    }
    assert.ok(heard > 1000 && refused > 50, `${heard} blocks heard, ${refused} locks refused`);
    assert.ok(ours.crossed > 100 && ours.crossed < 6000, `${ours.crossed} calls crossed`);
});

test('a thread stopped anywhere in the guest\'s code spoils no other thread\'s lock', ()=>{
    // Stopped before each write and each exchange in turn, while another thread locks, unlocks
    // and locks again; then the first goes on.
    for (const name of /** @type {const} */ (['Lock', 'Unlock']))
    {
        for (let step = 1; ; step++)
        {
            const at = `${name} stopped before its step ${step}`;
            const p = played();
            p.rows.answered(p.buffer);
            const out = (/** @type {number} */ to)=>[to, to + 4, to + 8, to + 12, 0];
            const lock = [400, 800, ...out(0x80)];
            const other = [4000, 80, ...out(0x90)];
            let mine = name === 'Unlock' ? p.call('Lock', lock, true).slice(1) : [];
            /** @type {number[][]} */
            const between = [];
            let seen = 0;
            const answer = p.call(name, name === 'Lock' ? lock : mine, true, ()=>{
                if (++seen === step)
                {
                    between.push(p.call('Lock', other, true));
                    between.push(p.call('Unlock', between[0].slice(1), true));
                    p.given.fill(0);
                    between.push(p.call('Lock', other, true));
                }
            });
            if (step > seen)
            {
                // Not reached: the call is over, and every step before was tried.
                assert.ok(step > (name === 'Lock' ? 8 : 2), `${name}: ${seen} steps`);
                break;
            }
            assert.deepEqual(between.map(([first])=>first), [0, 0, 0], `${at}: the other's calls`);
            assert.deepEqual(between[2].slice(1), [0x10000 + 4000, 80, 0, 0], at);
            assert.equal(answer[0], 0, `${at}: its own answer`);
            if (name === 'Lock')
            {
                mine = answer.slice(1);
                assert.deepEqual(mine, [0x10000 + 400, 800, 0, 0], at);
                assert.equal(p.call('Unlock', mine, true)[0], 0, `${at}: its own unlock`);
            }
            assert.equal(p.call('Unlock', between[2].slice(1), true)[0], 0,
                `${at}: the other's unlock`);
            p.rows.pumped(p.buffer);
            assert.ok(p.given.subarray(400, 1200).every(Boolean), `${at}: its range is given`);
            assert.ok(p.given.subarray(4000, 4080).every(Boolean), `${at}: the other's range`);
            assert.equal(p.buffer.locked, false, `${at}: nothing is left held`);
            assert.deepEqual(Array.from({ length: 8 }, (_, place)=>
                p.guest.u32(p.row + ROW.PLACES + place * 12)), new Array(8).fill(0),
            `${at}: every place is free`);
            const crossed = p.crossed;
            assert.equal(p.call('Unlock', p.call('Lock', lock, true).slice(1), true)[0], 0);
            assert.equal(p.crossed, crossed, `${at}: and the guest answers again`);
        }
    }
});

test('a thread ended in the middle of a lock takes one place, and the host answers for the rest',
    ()=>{
        const p = played();
        p.rows.answered(p.buffer);
        const lock = [400, 800, 0x80, 0x84, 0x88, 0x8c, 0];
        for (let ended = 0; ended < 12; ended++)
        {
            let steps = 0;
            assert.throws(()=>p.call('Lock', lock, true, ()=>{
                if (++steps === 2)
                {
                    throw new Error('ended');
                }
            }), /ended/);
            const range = p.call('Lock', lock, true);
            assert.equal(range[0], 0);
            assert.equal(p.call('Unlock', range.slice(1), true)[0], 0);
            p.rows.pumped(p.buffer);
        }
        assert.equal(p.buffer.locked, false);
    });

test('what was unlocked is with the device before a Play is, with no pump between', ()=>{
    const p = played();
    p.rows.answered(p.buffer);
    const OUT = 0x80;
    const [, first, firstBytes] = p.call('Lock', [0, 0, OUT, OUT + 4, OUT + 8, OUT + 12, 2], true);
    p.samples.fill(0x20);
    assert.equal(p.call('Unlock', [first, firstBytes, 0, 0], true)[0], 0);
    assert.equal(p.crossed, 0, 'both in the guest');
    p.rows.asked(p.buffer, false);
    p.buffer.play(DSBPLAY_LOOPING);
    p.rows.answered(p.buffer);
    assert.ok(p.pass(1, 0)[0].every(value=>value > 0), 'the first block is the new sound');
});

test('the count of locks goes over its end: a range given back there is not taken for a place'
    + ' some thread has', ()=>{
    // The state is then the smallest there is, place 0 of count 0, by the guest's Unlock and by
    // the host's.
    for (const byHost of [false, true])
    {
        const p = played();
        p.rows.answered(p.buffer);
        const at = p.row + /** @type {any} */ (ROW).STATE;
        p.guest.set32(at, 0xffffffc0);
        const OUT = 0x80;
        for (let lock = 0; lock < 3; lock++)
        {
            const [answer, first, firstBytes] = p.call('Lock',
                [0, 0, OUT, OUT + 4, OUT + 8, OUT + 12, 2], true);
            assert.equal(answer, 0, `lock ${lock}`);
            assert.equal(p.guest.u32(at), lock * 64 + 1, 'over the end, and on');
            p.samples.fill(0x20 + lock);
            if (byHost)
            {
                // It takes the guest's lock over, place and all, and then unlocks it.
                p.rows.asked(p.buffer, true);
            }
            assert.equal(p.call('Unlock', [first, firstBytes, 0, 0], !byHost)[0], 0);
            if (byHost)
            {
                p.rows.answered(p.buffer);
            }
            p.rows.pumped(p.buffer);
            assert.deepEqual(Array.from({ length: 8 }, (_, place)=>
                p.guest.u32(p.row + ROW.PLACES + place * 12)), new Array(8).fill(0),
            `lock ${lock}: every place free, the range with the device`);
            assert.equal(p.buffer.locked, false);
        }
        p.rows.asked(p.buffer, false);
        p.buffer.play(DSBPLAY_LOOPING);
        p.rows.answered(p.buffer);
        const [block] = p.pass(1, 0);
        assert.ok(block.length > 0 && block.every(value=>value > 0), 'what was written is heard');
    }
});
