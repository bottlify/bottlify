/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInPlace } from './in-place.js';
import { createWriteStamps } from './write-stamps.js';
import { createPort } from '../../../system/port.js';

/**
 * A RAM of `length` bytes whose first byte is guest address `base`, and the
 * program's memory over it as a played device reads it. Lends begun and done are
 * written down.
 *
 * @param {number} base @param {number} [length]
 */
function inPlaceOver(base, length = 1 << 16){
    const ram = new Uint8Array(length);
    /** @type {[number, number[]][]} */
    const forwarded = [];
    /** @type {string[]} */
    const lends = [];
    /** The bytes each lend gives where it is begun: a stash of its own. @type {Map<number, Uint8Array>} */
    const stashed = new Map();
    const memory = createInPlace({
        spanAt: (address, bytes)=>(address >= base && address + bytes <= base + length
            ? ram.subarray(address - base, address - base + bytes) : null),
        forward: (address, bytes)=>void forwarded.push([address, [...bytes]]),
        begin: (slot, address, bytes)=>{
            lends.push(`begin ${slot}`);
            return stashed.get(slot) ?? ram.subarray(address - base, address - base + bytes);
        },
        done: slot=>void lends.push(`done ${slot}`),
    });
    return { ram, memory, forwarded, lends, stashed };
}

test('the played memory is the RAM itself to the port: every width read where it lies and across'
    + ' a page\'s edge, past 4 GiB too', ()=>{
    const base = 2 ** 32 + 0x10000;
    const { ram, memory } = inPlaceOver(base);
    const port = createPort(memory, 8);
    const edge = base + 0x7ffe;
    ram.set([1, 2, 3, 4, 5, 6, 7, 8], edge - 2 - base);
    assert.equal(port.u8(edge), 3);
    assert.equal(port.u16(edge), 0x0403, 'across the edge');
    assert.equal(port.u32(edge - 2), 0x04030201);
    assert.equal(port.u32(edge), 0x06050403, 'across the edge');
    assert.equal(port.u64(edge - 2), 0x0807060504030201n);
    assert.equal(port.view(edge - 2, 4).buffer, ram.buffer, 'a view of the RAM, no copy');
    ram[edge - base] = 9;
    assert.equal(port.u8(edge), 9, 'what the RAM holds now');
});

test('the device\'s own writes outside a call are handed on and watched; during one they go'
    + ' nowhere, as the recorded device made them', ()=>{
    const base = 0x40000000;
    const { ram, memory, forwarded } = inPlaceOver(base);
    const port = createPort(memory, 4);
    const watch = memory.watch(base, 0x2000);
    watch.take(base, 0x2000);
    port.set32(base + 0x1ffe, 0xaabbccdd);
    port.fill(base + 0x10, 0x44, 3);
    assert.deepEqual(forwarded, [[base + 0x1ffe, [0xdd, 0xcc, 0xbb, 0xaa]],
        [base + 0x10, [0x44, 0x44, 0x44]]], 'each as it was made');
    assert.deepEqual(watch.take(base, 0x2000), [base / 4096, base / 4096 + 1]);
    memory.playing(true);
    port.set32(base + 0x100, 0x01020304);
    memory.playing(false);
    assert.equal(forwarded.length, 2, 'nothing handed on during a call');
    assert.deepEqual([...ram.subarray(0x100, 0x104)], [0, 0, 0, 0], 'nor written');
    assert.deepEqual(watch.take(base, 0x2000), [base / 4096], 'but watched, as written');
});

test('a range a call is lent or reads in place, fenced, is watched as written: the device keeps'
    + ' no copy of it that is current', ()=>{
    const base = 0x40000000;
    const { memory } = inPlaceOver(base);
    const watch = memory.watch(base, 0x4000);
    watch.take(base, 0x4000);
    memory.lend(base + 0x100, new Uint8Array(0x10));
    memory.inPlace(base + 0x2ff0, 0x20);
    memory.unlend();
    assert.deepEqual(watch.take(base, 0x4000), [base / 4096, base / 4096 + 2, base / 4096 + 3]);
    assert.deepEqual(watch.take(base, 0x4000), [], 'each once');
});

test('an address a bitwise operator made negative is the dword it names', ()=>{
    const base = 0x8001_0000;
    const { ram, memory, forwarded } = inPlaceOver(base);
    const address = 0x8001_fff0;
    const signed = address | 0;
    ram.set([1, 2], address - base);
    assert.equal(memory.readU16(signed), 0x0201);
    assert.deepEqual([...memory.window(signed, 2)], [1, 2]);
    memory.writeU32(signed + 4, 0x04030201);
    assert.deepEqual(forwarded, [[address + 4, [1, 2, 3, 4]]], 'handed on at the dword it names');
});

test('a lend made ahead is begun at the first read that reaches it, read where the lend says, and'
    + ' done once the call is played; the newest lend over a byte decides', ()=>{
    const base = 0;
    const { ram, memory, lends, stashed } = inPlaceOver(base);
    ram.fill(1, 0x100, 0x200);
    // The program claimed the first before the read: its bytes went to a stash.
    stashed.set(1, new Uint8Array(0x100).fill(7));
    memory.ahead(1, 0x100, 0x100);
    memory.ahead(2, 0x180, 0x10);
    assert.deepEqual(lends, [], 'nothing begun before a read');
    assert.equal(memory.readU8(0x10), 0, 'a read elsewhere begins nothing');
    assert.deepEqual(lends, []);
    assert.equal(memory.readU8(0x100), 7, 'from the stash');
    assert.equal(memory.readU8(0x180), 1, 'the newer lend, in place, over the older');
    assert.deepEqual([...memory.window(0x17e, 4)], [7, 7, 1, 1], 'a read across both, pieced');
    assert.deepEqual(lends, ['begin 1', 'begin 2']);
    memory.unlend();
    assert.deepEqual(lends, ['begin 1', 'begin 2', 'done 1', 'done 2']);
    assert.equal(memory.readU8(0x100), 1, 'once played, the RAM itself');
});

test('a lend of a range made again before any read of it is superseded: done unread', ()=>{
    const { memory, lends } = inPlaceOver(0);
    memory.ahead(1, 0x100, 0x40);
    memory.ahead(2, 0x100, 0x40);
    assert.deepEqual(lends, ['begin 1', 'done 1']);
    memory.readU8(0x100);
    memory.unlend();
    assert.deepEqual(lends, ['begin 1', 'done 1', 'begin 2', 'done 2']);
});

/** Watches that look at every page, the reference the stamps are held to. */
const watchesAskingEachPage = ()=>{
    /** @type {Map<number, number>} */
    const stamps = new Map();
    let stamp = 0;
    return {
        /** @param {number} address @param {number} length */
        write(address, length){
            stamp++;
            const last = Math.floor((address + length - 1) / 4096);
            for (let page = Math.floor(address / 4096); page <= last; page++)
            {
                stamps.set(page, stamp);
            }
        },
        /** @param {number} address @param {number} length */
        watch(address, length){
            /** @type {Map<number, number>} */
            const seen = new Map();
            const first = Math.floor(address / 4096);
            const end = Math.floor((address + Math.max(length, 1) - 1) / 4096);
            return {
                /** @param {number} from @param {number} bytes */
                take(from, bytes){
                    const taken = [];
                    const last = Math.min(end, Math.floor((from + Math.max(bytes, 1) - 1) / 4096));
                    for (let page = Math.max(first, Math.floor(from / 4096)); page <= last; page++)
                    {
                        const at = stamps.get(page);
                        if (at !== undefined && at !== seen.get(page))
                        {
                            seen.set(page, at);
                            taken.push(page);
                        }
                    }
                    return taken;
                },
            };
        },
    };
};

test('the stamps\' watches take what watches asking each page take, over seeded writes, below'
    + ' 4 GiB and past it', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed;
        const below = (/** @type {number} */ n)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const high = seed % 2 === 0 ? 2 ** 32 : 0;
        const stamps = createWriteStamps();
        const reference = watchesAskingEachPage();
        /** @type {{ base: number, length: number, one: any, two: any }[]} */
        const watches = [];
        for (let step = 0; step < 300; step++)
        {
            const kind = below(4);
            if (kind === 0 || watches.length === 0)
            {
                const base = high + below(1 << 12) * 4096 + (below(2) === 0 ? 0 : below(4096));
                const length = 1 + below(below(2) === 0 ? 1 << 14 : 3 << 20);
                watches.push({ base, length, one: stamps.watch(base, length),
                    two: reference.watch(base, length) });
            }
            else if (kind === 1)
            {
                const address = high + below(1 << 12) * 4096 + below(4096);
                const length = 1 + below(below(3) === 0 ? 1 << 18 : 300);
                stamps.mark(address, length);
                reference.write(address, length);
            }
            else
            {
                const { base, length, one, two } = watches[below(watches.length)];
                const whole = below(3) === 0;
                const from = whole ? base : base + below(length);
                const bytes = whole ? length : 1 + below(base + length - from);
                assert.deepEqual(one.take(from, bytes), two.take(from, bytes),
                    `seed ${seed} step ${step}: ${bytes} bytes from ${from}`);
            }
        }
    }
});

test('a write below 4 GiB is not one at the same place above it', ()=>{
    const stamps = createWriteStamps();
    const low = 0x1ff80;
    const high = 2 ** 32 + low;
    const lowWatch = stamps.watch(low, 0x200);
    const highWatch = stamps.watch(high, 0x200);
    stamps.mark(low, 3);
    assert.deepEqual(highWatch.take(high, 0x200), []);
    assert.deepEqual(lowWatch.take(low, 0x200), [low >>> 12]);
    stamps.mark(high + 0x7e, 4);
    assert.deepEqual(highWatch.take(high, 0x200),
        [Math.floor(high / 4096), Math.floor(high / 4096) + 1]);
    assert.deepEqual(lowWatch.take(low, 0x200), []);
});

test('a read of a texture whose pages lends cover in part costs a page, not a byte, while many'
    + ' lends wait elsewhere', ()=>{
    // The shape a game made: hundreds of small lends made ahead and not read, and a texture
    // update reading 2 MiB whose pages lends begun for the call cover in part.
    const base = 0x1000_0000;
    const pages = 512;
    const ram = new Uint8Array((pages + 512) * 4096).map((_, at)=>at & 0xff);
    let spans = 0;
    /** @type {string[]} */
    const lends = [];
    const memory = createInPlace({
        spanAt: (address, bytes)=>{
            spans++;
            return address >= base && address + bytes <= base + ram.length
                ? ram.subarray(address - base, address - base + bytes) : null;
        },
        forward: ()=>{},
        begin: (slot, address, bytes)=>{
            lends.push(`begin ${slot}`);
            return new Uint8Array(bytes).fill(slot & 0xff);
        },
        done: slot=>void lends.push(`done ${slot}`),
    });
    const sizes = [16, 32, 48, 112, 368, 1392];
    for (let at = 0; at < 800; at++)
    {
        memory.ahead(10_000 + at, base + (pages + 1) * 4096 + at * 512, sizes[at % sizes.length]);
    }
    // A lend over the middle of every eighth page of the texture, made for this call.
    for (let page = 0; page < pages; page += 8)
    {
        memory.ahead(page + 1, base + page * 4096 + 0x800, 0x100);
    }
    spans = 0;
    const read = memory.readBytes(base, pages * 4096);
    assert.ok(spans <= 2 * pages, `the RAM asked ${spans} times for ${pages} pages`);
    for (let page = 0; page < pages; page++)
    {
        const at = page * 4096;
        const lent = page % 8 === 0;
        assert.equal(read[at + 0x7ff], (at + 0x7ff) & 0xff, 'the RAM beside a lend');
        assert.equal(read[at + 0x800], lent ? (page + 1) & 0xff : (at + 0x800) & 0xff);
        assert.equal(read[at + 0x8ff], lent ? (page + 1) & 0xff : (at + 0x8ff) & 0xff);
        assert.equal(read[at + 0x900], (at + 0x900) & 0xff);
    }
    assert.equal(lends.length, pages / 8, 'only the lends the read reached begun');
    memory.unlend();
    assert.equal(lends.length, pages / 4, 'and each done once played');
});

test('seeded lends, reads and calls answer as a walk over every lend and every byte does', ()=>{
    const base = 0x2000_0000;
    const size = 16 * 4096;
    let seed = 0x1234567;
    const next = (/** @type {number} */ below)=>{
        seed = seed * 1103515245 + 12345 >>> 0;
        return seed % below;
    };
    for (let round = 0; round < 40; round++)
    {
        const { ram, memory, lends } = inPlaceOver(base, size);
        ram.forEach((_, at)=>void (ram[at] = next(256)));
        // The reference: every waiting lend and every lent range walked, byte by byte.
        /** @type {{ slot: number, address: number, length: number }[]} */
        let waiting = [];
        /** @type {{ address: number, bytes: Uint8Array }[]} */
        let lent = [];
        /** @type {[number, number][]} */
        let unlent = [];
        /** @type {string[]} */
        const expected = [];
        const begun = /** @type {number[]} */ ([]);
        const reach = (/** @type {number} */ address, /** @type {number} */ length)=>{
            waiting = waiting.filter(one=>{
                if (address < one.address + one.length && address + length > one.address)
                {
                    expected.push(`begin ${one.slot}`);
                    lent.push({ address: one.address, bytes: ram.slice(one.address - base,
                        one.address - base + one.length) });
                    begun.push(one.slot);
                    return false;
                }
                return true;
            });
        };
        const byteAt = (/** @type {number} */ address)=>{
            for (let index = lent.length - 1; index >= 0; index--)
            {
                const one = lent[index];
                if (address >= one.address && address < one.address + one.bytes.length)
                {
                    return one.bytes[address - one.address];
                }
            }
            return ram[address - base];
        };
        let slot = 1;
        for (let step = 0; step < 200; step++)
        {
            const address = base + next(size - 0x2000);
            const length = 1 + next(next(2) ? 64 : 0x1800);
            const kind = next(10);
            if (kind < 4)
            {
                const same = waiting.findIndex(one=>one.address === address
                    && one.length === length);
                if (same >= 0)
                {
                    expected.push(`begin ${waiting[same].slot}`, `done ${waiting[same].slot}`);
                    waiting.splice(same, 1);
                }
                waiting.push({ slot, address, length });
                memory.ahead(slot++, address, length);
            }
            else if (kind < 5)
            {
                const bytes = new Uint8Array(length).fill(next(256));
                lent.push({ address, bytes });
                memory.lend(address, bytes);
            }
            else if (kind < 6)
            {
                unlent.push([address, length]);
                memory.inPlace(address, length);
            }
            else if (kind < 8)
            {
                reach(address, length);
                const want = Uint8Array.from({ length }, (_, at)=>byteAt(address + at));
                assert.deepEqual(memory.readBytes(address, length), want, `round ${round}`);
            }
            else if (kind < 9)
            {
                reach(address, length);
                let at = address;
                for (let moved = true; moved && at < address + length;)
                {
                    moved = false;
                    const ranges = [...lent.map(one=>[one.address, one.address + one.bytes.length]),
                        ...unlent.map(([start, bytes])=>[start, start + bytes])];
                    for (const [from, to] of ranges)
                    {
                        if (from <= at && to > at)
                        {
                            at = to;
                            moved = true;
                        }
                    }
                }
                assert.equal(memory.lentWhole(address, length), at >= address + length);
            }
            else
            {
                memory.unlend();
                expected.push(...begun.map(one=>`done ${one}`));
                begun.length = 0;
                lent = [];
                unlent = [];
            }
            assert.deepEqual(lends, expected, `round ${round} step ${step}`);
        }
    }
});
