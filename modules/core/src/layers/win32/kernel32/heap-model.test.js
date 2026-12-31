/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The heap's allocator against the simplest one there is, a list of live blocks: random programs
 * down both, each block full of bytes of its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHeapAllocator } from './heap.js';

const FRAME = 0x10000;
const SIZE = 32 * FRAME;

/** @typedef {{ at: number, bytes: number, room: number, tag: number, reserving: boolean }} Live */

/**
 * An arena with memory behind it, and the list of what lives there.
 * @param {number} seed
 */
function arenaOf(seed){
    let state = seed * 7919;
    /** @param {number} n */
    const pick = n=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    const wide = seed % 3 === 0;
    const base = 0x50000000;
    const alignment = wide ? 16 : 8;
    const split = wide ? base + SIZE / 2 : base + SIZE;
    const memory = new Uint8Array(SIZE);
    /** What a gone process left below here, the block of it unseen. */
    const dirtyTo = seed % 2 === 1 ? base + SIZE / 2 : base;
    memory.fill(0xee, 0, dirtyTo - base);
    const backed = new Set();
    /** @type {Live[]} */
    const live = [];
    /** @type {number[]} */
    const leaving = [];
    const counts = { placed: 0, freed: 0, refused: 0, cameBack: 0, unbacked: 0, again: 0, told: 0,
        putOff: 0, old: 0 };
    /** Frames another thread reads, and whether a free is under way, which waits for none. */
    const reading = new Set();
    let freeing = false;
    /** @param {number} from @param {number} to @param {(frame: number) => void} each */
    const frames = (from, to, each)=>{
        for (let frame = Math.floor(from / FRAME); frame < Math.ceil(to / FRAME); frame++)
        {
            each(frame);
        }
    };
    const clock = { ms: 0 };
    const heap = createHeapAllocator({ base, size: SIZE, alignment, split, dirtyTo,
        now: ()=>clock.ms,
        keep: [0, 2, 8][seed % 5 % 3],
        isRead(from, to){
            let read = false;
            frames(from, to, frame=>{
                read ||= reading.has(frame);
            });
            return read;
        },
        back(from, to){
            frames(from, to, frame=>backed.add(frame));
            return true;
        },
        unback(from, to){
            assert.ok(live.every(({ at, room, reserving })=>reserving || at + room <= from
                || at >= to), 'no frame goes from under a block');
            frames(from, to, frame=>{
                assert.ok(!freeing || !reading.has(frame), 'a free waits for no reader');
                reading.delete(frame);
                counts.unbacked += Number(backed.delete(frame));
                // Given again, a frame comes zeroed.
                memory.fill(0, frame * FRAME - base, (frame + 1) * FRAME - base);
            });
        },
        clean(address, length){
            memory.fill(0, address - base, address - base + length);
            return true;
        },
        returning(){
            const at = leaving.shift();
            at !== undefined && give(at);
            counts.cameBack += Number(at !== undefined);
            return at !== undefined;
        } });
    /** The bytes of a block, whole. @param {Live} block */
    const bytesOf = ({ at, room })=>memory.subarray(at - base, at - base + room);
    /** @param {Live} block */
    const intact = block=>assert.ok(block.reserving
        || bytesOf(block).every(byte=>byte === block.tag), 'a block\'s bytes are its own');
    /** @param {number} at */
    const give = at=>{
        const [block] = live.splice(live.findIndex(one=>one.at === at), 1);
        intact(block);
        if (pick(8) === 0)
        {
            frames(at, at + block.room, frame=>void (backed.has(frame) && reading.add(frame)));
        }
        freeing = true;
        assert.equal(heap.free(at), true);
        assert.equal(heap.free(at), false, 'once');
        freeing = false;
        counts.freed++;
    };
    /** The room between the blocks, in order. @returns {{ base: number, size: number }[]} */
    const gaps = ()=>{
        const found = [];
        let from = base;
        for (const { at, room } of [...live, { at: base + SIZE, room: 0 }])
        {
            for (const [low, high] of [[from, Math.min(at, split)], [Math.max(from, split), at]])
            {
                high > low && found.push({ base: low, size: high - low });
            }
            from = at + room;
        }
        return found;
    };
    /** A block the allocator says it placed, put in the list and filled.
     * @param {number} at @param {number} bytes @param {boolean} reserving */
    const placed = (at, bytes, reserving)=>{
        const said = heap.block(at);
        assert.ok(said);
        const { capacity: room, recycledTo = at, stale } = said;
        assert.deepEqual([said.address, said.size, at % alignment], [at, bytes, 0]);
        assert.ok(room >= bytes && at >= base && at + room <= base + SIZE);
        const place = live.findIndex(one=>one.at > at);
        const index = place < 0 ? live.length : place;
        const [below, above] = [live[index - 1], live[index]];
        assert.ok(below === undefined || below.at + below.room <= at, 'over the block below');
        assert.ok(above === undefined || at + room <= above.at, 'over the block above');
        // A gone process's bytes are told of a reservation alone, and only those in it.
        assert.ok(stale === undefined || reserving && stale.length > 0 && stale.every(one=>
            one.from >= at && one.to <= at + room && one.from < one.to), 'whose bytes are left');
        counts.told += Number(stale !== undefined);
        const block = { at, bytes, room, reserving, tag: 1 + counts.placed++ % 200 };
        live.splice(index, 0, block);
        if (reserving)
        {
            return;
        }
        frames(at, at + room, frame=>assert.ok(backed.has(frame), 'on memory it has'));
        const zeroFrom = said.fresh ? at : recycledTo;
        assert.ok(memory.subarray(zeroFrom - base, at - base + room).every(byte=>byte === 0),
            'what is said to be fresh reads as zeroes');
        bytesOf(block).fill(block.tag);
    };
    /** The reader is done with all it had. */
    const readOut = ()=>{
        counts.putOff += [...reading].filter(frame=>backed.has(frame)).length;
        reading.clear();
    };
    return { heap, clock, readOut, backed, pick, live, leaving, counts, gaps, give, placed, intact,
        base, split, wide, alignment };
}

test('random programs find the blocks of a list: apart, aligned, whole, and none refused that fits',
    ()=>{
        const all = { placed: 0, freed: 0, refused: 0, cameBack: 0, unbacked: 0, again: 0,
            told: 0, putOff: 0, old: 0 };
        for (let seed = 1; seed <= 24; seed++)
        {
            const { heap, clock, readOut, backed, pick, live, leaving, counts, gaps, give, placed,
                intact, base, split, wide, alignment } = arenaOf(seed);
            // Rounds that fill the arena and rounds that empty it.
            for (let turn = 0; turn < 600; turn++)
            {
                const what = pick(20);
                clock.ms += pick(1500);
                pick(3) === 0 && heap.giveBackOld();
                const filling = turn % 200 < 130;
                if (what < (filling ? 12 : 5))
                {
                    const most = [300, 300, 300, 9000, 9000, 3 * FRAME][pick(6)];
                    const bytes = pick(most);
                    const reserving = pick(4) === 0;
                    const asked = [alignment, 64, 4096, FRAME][pick(12) % 7 % 4];
                    const options = pick(3) === 0 ? 5 : { owner: [5, 6, 'image'][pick(3)],
                        reserving, alignment: asked, past: wide && pick(4) === 0,
                        lowest: pick(4) === 0 };
                    const said = typeof options === 'number' ? null : options;
                    const at = heap.allocate(bytes, options);
                    if (at !== 0)
                    {
                        assert.equal(at % (said?.alignment ?? alignment), 0);
                        placed(at, bytes, said?.reserving ?? false);
                        continue;
                    }
                    counts.refused++;
                    assert.equal(leaving.length, 0, 'what was on its way back was waited for');
                    // A block past a frame begins on one, which may cost another of room.
                    const need = bytes + 2 * FRAME;
                    const least = bytes < 4096 && (said?.alignment ?? alignment) === alignment
                        ? Math.max(alignment, Math.ceil(bytes / alignment) * alignment) : need;
                    const part = said?.past ? 1 : 0;
                    assert.ok(gaps().every(gap=>gap.size < least
                        || (gap.base >= split ? 1 : 0) !== part), `seed ${seed}: it fits`);
                }
                else if (what < 17 && live.length > 0)
                {
                    const { at } = live[pick(live.length)];
                    if (pick(6) > 0)
                    {
                        const on = leaving.indexOf(at);
                        on >= 0 && leaving.splice(on, 1);
                        give(at);
                    }
                    else if (!leaving.includes(at))
                    {
                        leaving.push(at);
                    }
                }
                else if (what === 17)
                {
                    const at = base + pick(SIZE / 4096) * 4096;
                    const bytes = 1 + pick(FRAME);
                    const room = Math.ceil(bytes / alignment) * alignment;
                    const free = gaps().some(gap=>gap.base <= at
                        && gap.base + gap.size >= at + room);
                    assert.equal(heap.allocateAt(at, bytes, { owner: 7 }), free, 'where it asks');
                    free && placed(at, bytes, false);
                    counts.again += Number(free);
                }
                else if (what === 18 && live.length > 0)
                {
                    const block = live[pick(live.length)];
                    const bytes = pick(block.room + 2);
                    const fits = bytes <= block.room;
                    if (fits)
                    {
                        // Its tail is free as the call is made.
                        block.bytes = bytes;
                        block.room = Math.max(alignment, Math.ceil(bytes / alignment) * alignment);
                    }
                    assert.equal(heap.resize(block.at, bytes, true), fits);
                }
                else if (what === 19)
                {
                    pick(2) === 0 && readOut();
                    heap.giveBackKept();
                }
            }
            const spans = heap.freeSpans().sort((a, b)=>a.base - b.base);
            assert.deepEqual(spans, gaps(), `seed ${seed}: the free room is what the blocks leave`);
            assert.equal(heap.freeTotal(), spans.reduce((sum, { size })=>sum + size, 0));
            live.forEach(block=>{
                intact(block);
                const { address, size, capacity } = /** @type {any} */ (heap.block(block.at));
                assert.deepEqual([address, size, capacity], [block.at, block.bytes, block.room]);
            });
            [...live].forEach(({ at })=>give(at));
            readOut();
            counts.old = Number(heap.reserve().givenOld);
            heap.giveBackKept();
            assert.equal(backed.size, 0, 'what was put off is given back once it is read');
            assert.deepEqual(heap.freeSpans().sort((a, b)=>a.base - b.base), gaps(),
                'and all of it once they are gone');
            for (const key of /** @type {(keyof typeof all)[]} */ (Object.keys(all)))
            {
                all[key] += counts[key];
            }
        }
        assert.ok(Object.values(all).every(count=>count > 20), JSON.stringify(all));
    });
