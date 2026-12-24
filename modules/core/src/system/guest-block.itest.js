/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Gate: a block opened once (`guest-block.js`) against the same reads by address. Seeded reads of
 * every length and alignment, over frames of the machine that lie apart, are put out to the page
 * file, come clean from a source or are shared between two ranges, at both widths: the bytes
 * both ways are those written, and where words are said to lie together they lie there. Writes
 * go between the reads, by address, from the run's memory and from bytes of its own.
 */

import { createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as engine from '../../../cork/src/index.js';
import { createCorkHost } from '../layers/cpu/internal/cork-host.js';
import { testAccount, testPageFile } from '../layers/cpu/testing.fixture.js';
import { testLog } from '../layers/log/testing.fixture.js';
import { cpuForMemory } from '../layers/memory/cpu.fixture.js';
import { memoryModule } from '../layers/memory/module.js';
import { GuestSpan, putBytes } from './byte-source.js';
import { GuestBlock } from './guest-block.js';

const RAM = 64 << 20;
const FRAME = 0x10000;
const FRAMES = 6;
const BYTES = FRAMES * FRAME;

/** @param {number} seed @returns {(below: number) => number} */
function random(seed){
    let state = seed;
    return below=>{
        state = Math.imul(state ^ state >>> 15, 0x2c1b3c6d) + 0x9e3779b9 | 0;
        return ((state ^ state >>> 13) >>> 0) % below;
    };
}

/** What byte `at` of the block is. @param {number} at */
const byteAt = at=>(at * 7 + (at >>> 8) * 13 + 5) & 0xff;

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    // Past 2 GiB, where an address is no small integer; at 64 bits past 4 GiB as well.
    const base = bits === 64 ? 0x300000000 : 0x90000000;
    for (const kind of /** @type {const} */ (['apart', 'away', 'clean', 'shared']))
    {
        test(`a block reads as its addresses do, its frames ${kind}: ${bits} bits`, async()=>{
            const run = await createMemory({ memory: { hot: RAM } });
            const pageFile = testPageFile();
            const h = createCorkHost({ memoryBudget: testAccount(), run, engine, pageFile,
                memorySize: RAM, space: bits === 64 ? 2 ** 34 : 2 ** 32, bits, trapPort: 0x1234,
                entryVector: 0x7000, initialStack: 0x300000,
                cork: { sliceMs: Infinity, hashSlots: 1 << 16 } });
            const frames = h.frames();
            const content = Uint8Array.from({ length: BYTES }, (_, at)=>byteAt(at));
            if (kind === 'clean')
            {
                assert.equal(h.source(base, base + BYTES, {
                    fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ into)=>{
                        const at = (frame - base / FRAME) * FRAME;
                        into.set(content.subarray(at, at + FRAME));
                        return true;
                    },
                    writable: ()=>false }), true);
            }
            else
            {
                // The last first, and a frame of others' between: no two follow one another.
                for (let k = FRAMES - 1; k >= 0; k--)
                {
                    assert.ok(h.back(base + k * FRAME, base + (k + 1) * FRAME));
                    assert.ok(h.back(base + (16 + k) * FRAME, base + (17 + k) * FRAME));
                }
                h.writePhysical(base, content);
            }
            if (kind === 'shared')
            {
                // A frame a time: one share is of frames that follow one another in the memory.
                for (let k = 0; k < FRAMES; k++)
                {
                    assert.ok(h.back(base + (32 + k) * FRAME, base + (33 + k) * FRAME));
                    const own = h.shareFrames(base + k * FRAME, FRAME);
                    assert.ok(own !== null
                        && h.shareFrames(base + (32 + k) * FRAME, FRAME, own) !== null);
                }
            }
            const log = await testLog();
            const cpu = cpuForMemory(h);
            const memory = await memoryModule.create({}, /** @type {any} */ ({
                requireApi: (/** @type {string} */ name)=>(name === 'log' ? log : cpu),
                provide: ()=>{} }));
            const at = kind === 'shared' ? base + 32 * FRAME : base;
            memory.register({ name: 'ring', base: at, size: BYTES, kind: 'heap', access: 'rw' });
            const guest = memory.port(bits / 8);
            const next = random(bits * 31 + kind.length);
            // One in the run's memory as a graphics ring's room is, and one of its own.
            const room = kind === 'shared' ? base : base + 16 * FRAME;
            const inRun = kind === 'clean' ? null
                : h.ramView().subarray(h.placed(room), h.placed(room) + FRAME);
            const place = { words: new Int32Array(0), at: 0 };
            let together = 0;
            let written = 0;
            for (let k = 0; k < 600; k++)
            {
                // A block need not begin with a frame, nor on a whole dword.
                const first = next(4) === 0 ? next(FRAME) : next(FRAME / 4) * 4;
                // An address past 2 GiB comes signed from a 32-bit program's call.
                const given = bits === 32 && next(2) === 0 ? at + first | 0 : at + first;
                const block = new GuestBlock(guest, given, BYTES - first);
                const offset = next(3) === 0 ? next(BYTES - first) : next((BYTES - first) >> 2) * 4;
                const most = Math.min(BYTES - first - offset, next(8) === 0 ? BYTES : 600, 0x8000);
                const length = next(3) === 0 ? next(most + 1) : next(most + 1) & ~3;
                if (kind === 'away' && k % 5 === 0)
                {
                    frames.evictNow(base, BYTES);
                    frames.settle();
                }
                const wanted = content.subarray(first + offset, first + offset + length);
                const by = [new GuestSpan(guest, at + first + offset, length),
                    new GuestSpan(guest, at + first, BYTES - first, block)
                        .subarray(offset, offset + length)];
                const cases = by.map(span=>{
                    const into = new Uint8Array(length + 8).fill(0xee);
                    putBytes(into, 4, span);
                    return into;
                });
                const said = `seed ${k}: ${length} at ${first} + ${offset}`;
                assert.deepEqual(cases[1], cases[0], said);
                assert.deepEqual(cases[1].subarray(4, 4 + length), wanted, said);
                if (inRun !== null && kind !== 'shared' && kind !== 'away')
                {
                    const to = next(2) === 0 ? next(1000) : next(250) * 4;
                    inRun.fill(0xee);
                    putBytes(inRun, to, by[1]);
                    assert.deepEqual(inRun.slice(to, to + length), wanted.slice(), said);
                    assert.ok(to === 0 || inRun[to - 1] === 0xee, said);
                    assert.equal(inRun[to + length], 0xee, said);
                }
                if (next(3) === 0)
                {
                    // Bytes of the run's memory, off a dword and across a frame's line or not.
                    const from = next(2) === 0 ? next(1000) : next(250) * 4;
                    const source = inRun !== null && kind !== 'away' && kind !== 'shared'
                        && next(2) === 0 ? inRun : new Uint8Array(FRAME);
                    for (let n = 0; n < length + 8; n++)
                    {
                        source[from + n] = next(256);
                    }
                    guest.setBytes(at + first + offset, source, from, length);
                    wanted.set(source.subarray(from, from + length));
                    written++;
                    const edge = Math.max(0, first + offset - 8);
                    const until = Math.min(BYTES, first + offset + length + 8);
                    const around = new Uint8Array(until - edge);
                    putBytes(around, 0, new GuestSpan(guest, at + edge, until - edge));
                    assert.deepEqual(around, content.slice(edge, until), `${said}, written`);
                }
                const count = length >> 2;
                if (block.placedWords(offset, count, place))
                {
                    together++;
                    assert.ok(guest.placedWords(at + first + offset, count,
                        { words: place.words, at: 0 }), said);
                    const found = new Uint8Array(place.words.slice(place.at, place.at + count)
                        .buffer);
                    assert.deepEqual(found, content.slice(first + offset,
                        first + offset + count * 4), said);
                }
                else
                {
                    const last = first + offset + Math.max(0, count * 4 - 1);
                    assert.ok(((first + offset) & 3) !== 0
                        || Math.floor((first + offset) / FRAME) !== Math.floor(last / FRAME), said);
                }
            }
            assert.ok(together > 100, `${together} found together`);
            assert.ok(written > 100, `${written} writes`);
            const past = new GuestBlock(guest, at, BYTES);
            assert.equal(past.placedWords(BYTES - 4, 2, place), false, 'past its end');
            assert.equal(past.placedWords(-4, 1, place), false, 'before its start');
        });
    }
}
