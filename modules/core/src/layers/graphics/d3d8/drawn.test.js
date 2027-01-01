/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    createIndexRanges, forgetStrips, noIndexReads, noStrips, reportDynamicReads,
    reportProcessorReads,
} from './drawn.js';
import { D3DFMT_INDEX, D3DPT } from './constants.js';
import { ringPlay, ringTally } from '../seam/ring-tally.js';
import { portOver } from '../../memory/pointers.fixture.js';

const DYNAMIC = 0x200;

/** @param {number} seed */
const random = seed=>()=>{
    seed = (seed * 1103515245 + 12345) >>> 0;
    return seed / 0x100000000;
};

test('an indexed draw reports the vertices its indices name, never fewer than it reads', ()=>{
    // A program that appends batches to one dynamic buffer and declares the
    // rest of the buffer as each draw's range had the whole of it compared
    // at every draw -- 35 MB a frame in a shooter. Over random draws: what is
    // reported covers every vertex an index names, and never more than was
    // declared.
    const next = random(7);
    for (let round = 0; round < 300; round++)
    {
        const stride = 4 * (1 + Math.floor(next() * 12));
        const vertices = 64 + Math.floor(next() * 4000);
        const vertexBuffer = { usage: DYNAMIC, length: vertices * stride };
        const wide = next() < 0.5;
        const size = wide ? 4 : 2;
        const memory = new Uint8Array(0x40000);
        const indexBase = 0xf00 + Math.floor(next() * 4);
        const indexCount = 3 * (1 + Math.floor(next() * 200));
        const startIndex = Math.floor(next() * 50);
        const indices = { usage: next() < 0.5 ? DYNAMIC : 0, base: indexBase,
            length: (startIndex + indexCount) * size,
            format: wide ? D3DFMT_INDEX.INDEX32 : D3DFMT_INDEX.INDEX16 };
        const base = Math.floor(next() * 16);
        const low = Math.floor(next() * (vertices - base - 1));
        const span = 1 + Math.floor(next() * Math.min(300, vertices - base - low));
        const named = [];
        for (let k = 0; k < indexCount; k++)
        {
            const index = low + Math.floor(next() * span);
            named.push(index);
            const at = indexBase + (startIndex + k) * size;
            for (let byte = 0; byte < size; byte++)
            {
                memory[at + byte] = (index >>> (8 * byte)) & 0xff;
            }
        }
        /** @type {[any, number, number][]} */
        const reported = [];
        const drawsFrom = (/** @type {any} */ buffer, /** @type {number} */ from,
            /** @type {number} */ to)=>reported.push([buffer, from, to]);
        const declaredCount = vertices - base;
        // The streams as the devices pass them: read by the scan of the indices and again
        // for the report.
        const streams = [{ buffer: vertexBuffer, offset: 0, stride }];
        reportDynamicReads(drawsFrom, streams, base, declaredCount, indices, startIndex, indexCount,
            { guest: portOver(memory, {
                window(at, n){
                    assert.ok((at & 0xfff) + n <= 0x1000);
                    return memory.subarray(at, at + n);
                },
            }), base });
        const vertexRange = reported.find(([buffer])=>buffer === vertexBuffer);
        assert.ok(vertexRange, `round ${round}: the vertices are reported`);
        const [, from, to] = /** @type {[any, number, number]} */ (vertexRange);
        for (const index of named)
        {
            const at = (base + index) * stride;
            assert.ok(at >= from && at + stride <= to,
                `round ${round}: vertex ${base + index} in [${from}, ${to})`);
        }
        assert.ok(to - from <= declaredCount * stride, 'never more than declared');
        if ((indices.usage & DYNAMIC) !== 0)
        {
            assert.deepEqual(reported.find(([buffer])=>buffer === indices)?.slice(1),
                [startIndex * size, (startIndex + indexCount) * size]);
        }
    }
});

test('a declared range no larger than its indices is compared as it is', ()=>{
    // Reading the indices costs about what comparing so few vertices does.
    const memory = new Uint8Array(0x100);
    const vertexBuffer = { usage: DYNAMIC, length: 0x1000 };
    const indices = { usage: 0, base: 0x10, length: 0x60, format: D3DFMT_INDEX.INDEX16 };
    /** @type {number[][]} */
    const reported = [];
    reportDynamicReads((_, from, to)=>reported.push([from, to]),
        [{ buffer: vertexBuffer, offset: 0, stride: 4 }], 2, 6, indices, 0, 48,
        { guest: portOver(memory), base: 2 });
    assert.deepEqual(reported, [[8, 32]]);
});

/** The number of the last write to a range's pages, as the engine's clock gives it. */
function testClock(){
    let writes = 0;
    /** @type {Map<number, number>} */
    const writtenAt = new Map();
    return {
        /** @param {number} address @param {number} length */
        written(address, length){
            writes++;
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                writtenAt.set(page, writes);
            }
        },
        /** @param {number} address @param {number} length */
        lastWrite(address, length){
            let last = 0;
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                last = Math.max(last, writtenAt.get(page) ?? 0);
            }
            return last;
        },
    };
}

test('kept ranges of index buffers report what reading them at every draw does', ()=>{
    // Against the indices read at every draw, over random draws and writes of two buffers, one
    // dynamic, that lie over one another as a freed one and the next do: the same address may
    // hold indices of either size.
    const next = random(11);
    const total = noIndexReads();
    for (let round = 0; round < 200; round++)
    {
        const memory = new Uint8Array(0x20000);
        const clock = testClock();
        const reads = noIndexReads();
        const ranges = createIndexRanges(clock.lastWrite, reads);
        const base = 0x2000 + Math.floor(next() * 4) * 4;
        const bytes = 4 * (1000 + Math.floor(next() * 12000));
        const buffers = [0, DYNAMIC].map(usage=>{
            const wide = next() < 0.5;
            return { usage, base, length: bytes, size: wide ? 4 : 2,
                format: wide ? D3DFMT_INDEX.INDEX32 : D3DFMT_INDEX.INDEX16 };
        });
        const stride = 32;
        const vertexBuffer = { usage: DYNAMIC, length: 60000 * stride };
        /** Indices of either size, small enough read as the other. @param {number} from @param {number} to */
        const fill = (from, to)=>{
            for (let at = from; at < to; at++)
            {
                memory[base + at] = at % 4 < 2 ? Math.floor(next() * 200) : 0;
            }
        };
        fill(0, bytes);
        // A few ranges a frame draws again and again, and some of their own.
        const some = (/** @type {number} */ size)=>{
            const count = 3 * (1 + Math.floor(next() * 300));
            return [Math.floor(next() * (bytes / size - count)), count];
        };
        const drawn = buffers.map(({ size })=>Array.from({ length: 6 }, ()=>some(size)));
        for (let step = 0; step < 120; step++)
        {
            if (next() < 0.15)
            {
                // A write through a lock or through a pointer kept past one.
                const at = Math.floor(next() * bytes);
                const end = Math.min(bytes, at + 1 + Math.floor(next() * 160));
                fill(at, end);
                clock.written(base + at, end - at);
                continue;
            }
            const which = next() < 0.5 ? 0 : 1;
            const indices = buffers[which];
            const [startIndex, indexCount] = next() < 0.8
                ? drawn[which][Math.floor(next() * 6)] : some(indices.size);
            const first = Math.floor(next() * 8);
            /** @param {any} kept */
            const reported = kept=>{
                /** @type {[number, number][]} */
                const got = [];
                reportDynamicReads((buffer, from, to)=>{
                    if (buffer === vertexBuffer)
                    {
                        got.push([from, to]);
                    }
                }, [{ buffer: vertexBuffer, offset: 0, stride }], first, 60000 - first, indices,
                startIndex, indexCount,
                { guest: portOver(memory), base: first, ranges: kept });
                return got;
            };
            assert.deepEqual(reported(ranges), reported(null),
                `round ${round}, step ${step}: indices ${startIndex}+${indexCount}`);
        }
        total.kept += reads.kept;
        total.dynamicKept += reads.dynamicKept;
    }
    assert.ok(total.kept - total.dynamicKept > 1000 && total.dynamicKept > 1000,
        `both kinds are answered from what was kept: ${JSON.stringify(total)}`);
});

test('a kept range is taken for no other that shares its place, its address or its length', ()=>{
    const next = random(5);
    const memory = Uint8Array.from({ length: 0x20000 }, ()=>Math.floor(next() * 256));
    const view = new DataView(memory.buffer);
    const ranges = /** @type {import('./drawn.js').IndexRanges} */ (createIndexRanges(()=>1));
    // Near one another, and as far apart as shares a place in any table of a power of two.
    const starts = Array.from({ length: 40 }, ()=>4 * Math.floor(next() * 0x4000))
        .flatMap(at=>[at, at + 2, (at + 0x4000) % 0x10000, (at + 0x8000) % 0x10000])
        // Address 0 has one place for indices of either size.
        .concat(new Array(20).fill(0));
    let kept = 0;
    for (let step = 0; step < 40000; step++)
    {
        const at = next() < 0.5 ? starts[Math.floor(next() * starts.length)]
            : 2 * Math.floor(next() * 0x8000);
        const size = next() < 0.5 ? 2 : 4;
        const count = 3 * (1 + Math.floor(next() * 3));
        const read = Array.from({ length: count }, (_, k)=>(size === 2
            ? view.getUint16(at + k * size, true) : view.getUint32(at + k * size, true)));
        const wanted = [Math.min(...read), Math.max(...read)];
        if (ranges.named(at, count, size, false))
        {
            kept++;
            assert.deepEqual([ranges.low, ranges.high], wanted, `step ${step}`);
        }
        else if (next() < 0.9)
        {
            // Now and then a draw reads nothing, and the place stays empty.
            ranges.keep(wanted[0], wanted[1]);
        }
    }
    assert.ok(kept > 1000, `${kept} answered from the table`);
});

test('the index reads say why a range was read: new, written since, or pushed out', ()=>{
    const reads = noIndexReads();
    let writes = 1;
    const ranges = /** @type {import('./drawn.js').IndexRanges} */ (createIndexRanges(()=>writes,
        reads));
    /** @param {number} at @param {number} high */
    const ask = (at, high)=>{
        if (!ranges.named(at, 300, 2, true))
        {
            ranges.keep(10, high, 1000);
        }
    };
    ask(0x1000, 59);
    ask(0x1000, 59);
    assert.deepEqual({ ...reads }, { asked: 2, kept: 1, dynamic: 2, dynamicKept: 1, read: 300,
        again: 0, same: 0, pushedOut: 0, declared: 1000, named: 50 });
    writes++;
    ask(0x1000, 59);
    writes++;
    ask(0x1000, 69);
    assert.deepEqual([reads.again, reads.same, reads.pushedOut], [2, 1, 0]);
    assert.deepEqual([reads.declared, reads.named], [3000, 50 + 50 + 60]);
    for (let at = 0; at < 20000; at++)
    {
        ask(0x10000 + at * 2, 59);
    }
    assert.equal(reads.again, 2);
    assert.ok(reads.pushedOut >= 20000 - 4096 && reads.pushedOut < 20000, `${reads.pushedOut}`);
});

test('a write forgets the index ranges on its pages and no other', ()=>{
    const memory = new Uint8Array(0x10000).fill(1);
    const clock = testClock();
    const reads = noIndexReads();
    const ranges = createIndexRanges(clock.lastWrite, reads);
    const indices = { usage: 0, base: 0x1000, length: 0xf000, format: D3DFMT_INDEX.INDEX16 };
    const draw = (/** @type {number} */ page)=>{
        const before = reads.read;
        reportDynamicReads(()=>{}, [{ buffer: { usage: DYNAMIC, length: 1 << 20 }, stride: 32 }], 0,
            30000, indices, page * 2048, 300, { guest: portOver(memory), base: 0, ranges });
        return reads.read - before;
    };
    assert.deepEqual([0, 1, 2, 0, 1, 2].map(draw), [300, 300, 300, 0, 0, 0]);
    clock.written(0x2010, 2);
    assert.deepEqual([0, 1, 2, 1].map(draw), [0, 300, 0, 0]);
});

test('the indices of strips are handed over where the restart value is among what the strips drawn'
    + ' since a writing lock span, and looked through once', ()=>{
    const draw = random(9);
    const next = { below: (/** @type {number} */ n)=>Math.floor(draw() * n) };
    const ram = new Uint8Array(0x20000);
    const views = portOver(ram);
    let looked = 0;
    /** Memory that hands each page as a place in the bytes it lies in. @type {any} */
    const places = { ...views };
    /** @param {number} address @param {number} length @param {any} take @param {any} state */
    places.foldRuns = (address, length, take, state)=>{
        looked += length;
        for (let at = 0; at < length;)
        {
            const part = Math.min(length - at, 0x1000 - (address + at) % 0x1000);
            state = take(state, at, ram, address + at, part);
            at += part;
        }
        return state;
    };
    const base = 0x10000;
    const length = 9000;
    let named = 0;
    let clean = 0;
    for (let round = 0; round < 400; round++)
    {
        const wide = next.below(2) === 1;
        const bytes = wide ? 4 : 2;
        const buffer = { base, length, usage: 0, pool: 1, locks: { count: 0 }, strips: noStrips(),
            format: wide ? D3DFMT_INDEX.INDEX32 : D3DFMT_INDEX.INDEX16 };
        let at = 0;
        const write = ()=>{
            ram.fill(1, base, base + length);
            at = next.below(length / bytes) * bytes;
            ram.fill(0xff, base + at, base + at + bytes);
            // Half of the value, and one lying across two indices: neither names it.
            ram.fill(0xff, base + bytes / 2, base + bytes * 3 / 2);
        };
        write();
        let from = 0;
        let to = 0;
        looked = 0;
        for (let step = 0; step < 12; step++)
        {
            if (next.below(4) === 0)
            {
                // A lock past what was drawn leaves it as it was; any other has it looked at anew.
                const offset = next.below(length);
                const size = next.below(4) === 0 ? 0 : 1 + next.below(length - offset);
                forgetStrips(buffer, offset, size);
                if (offset < to && (size === 0 || offset + size > from))
                {
                    write();
                    from = 0;
                    to = 0;
                    looked = 0;
                }
                continue;
            }
            const start = next.below(1000);
            const count = 1 + next.below(1200);
            from = to === 0 ? start * bytes : Math.min(from, start * bytes);
            to = Math.max(to, Math.min((start + count) * bytes, length));
            /** @type {number[][]} */
            const read = [];
            reportProcessorReads((...one)=>void read.push(one), round % 2 ? views : places,
                new Map(), D3DPT.TRIANGLESTRIP, { buffer: null, stride: 0 }, 0, 0, buffer,
                start, count);
            const wanted = at >= from && at < to;
            assert.deepEqual(read, wanted ? [[base + start * bytes,
                Math.min(count * bytes, length - start * bytes)]] : [],
            `${round}.${step}: ${at} of ${bytes} in ${from}-${to}`);
            assert.ok(looked <= to - from, 'nothing is looked at twice');
            named += Number(wanted);
            clean += Number(!wanted);
        }
    }
    assert.ok(named > 100 && clean > 100, `${named} named it, ${clean} did not`);
});

test('a count of draws tells which of their buffers the program may be writing', ()=>{
    const kept = { usage: 0, length: 64, base: 0 };
    const written = { usage: DYNAMIC, length: 64, base: 0 };
    const locked = { usage: 0, length: 64, base: 0, locks: { count: 1 } };
    let sends = true;
    /** @param {any[]} buffers @param {any} [indices] */
    const drawn = (buffers, indices)=>reportDynamicReads(()=>sends,
        buffers.map(buffer=>({ buffer, stride: 16 })), 0, 1, indices, 0, 3);
    drawn([written]);
    ringPlay(true);
    try
    {
        drawn([kept]);
        drawn([kept, null], kept);
        drawn([kept, written], kept);
        drawn([kept], locked);
        drawn([written], written);
        assert.deepEqual(ringTally.draws, { none: 2, vertices: 1, indices: 1,
            'vertices and indices': 1 });
        assert.deepEqual(ringTally.unfed, { none: 2, vertices: 0, indices: 0,
            'vertices and indices': 0 });
        sends = false;
        drawn([kept, written], kept);
        assert.deepEqual([ringTally.draws.vertices, ringTally.unfed.vertices], [2, 1]);
    }
    finally
    {
        ringPlay(false);
    }
    drawn([kept]);
    assert.deepEqual(ringTally.draws, {}, 'off, none is counted');
});
