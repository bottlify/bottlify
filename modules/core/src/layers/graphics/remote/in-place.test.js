/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createInPlace } from './in-place.js';
import { bytesMadeIn } from '../opengl/allocation-by-file.fixture.js';
import { bytesAllocatedBy, settledBytes } from '../opengl/allocation.fixture.js';
import { createBorrower, createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';
import { createWriteStamps } from './write-stamps.js';
import { heapPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createPort, verifyGuestRange } from '../../../system/port.js';
import { liesIn } from '../../../system/buffer-now.js';
import { GuestSpan } from '../internal/guest-span.js';
import { GL } from '../opengl/constants.js';
import { indexBounds } from '../opengl/gpu-layout.js';
import { createDynamicBuffer } from '../webgpu/internal/buffers.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.fixture.js';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

/**
 * A RAM of `length` bytes whose first byte is guest address `base` in a run's memory,
 * the lender of a recording side over it and the program's memory as a played device
 * reads it, through the lending's borrower.
 *
 * @param {number} base @param {number} [length] @param {boolean} [takesIn]
 */
async function inPlaceOver(base, length = 1 << 16, takesIn = false){
    const { run, ram, lending, borrowing } = await lendingOver(length);
    /** @type {[number, number[]][]} */
    const forwarded = [];
    /** @type {string[]} */
    const lost = [];
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: length, base, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, (address, bytes)=>(address >= base
        && address + bytes <= base + length ? ram.byteOffset + address - base : -1), borrowing,
    detail=>void lost.push(detail));
    const memory = createInPlace({ borrower, takesIn,
        forward: (address, bytes)=>void forwarded.push([address, [...bytes]]) });
    return { ram, memory, forwarded, lender, borrower, lost };
}

test('the played memory is the RAM itself to the port: every width read where it lies and across'
    + ' a page\'s edge, past 4 GiB too', async()=>{
    const base = 2 ** 32 + 0x10000;
    const { ram, memory, lost } = await inPlaceOver(base);
    const port = createPort(memory, 8);
    const edge = base + 0x7ffe;
    ram.set([1, 2, 3, 4, 5, 6, 7, 8], edge - 2 - base);
    assert.equal(port.u8(edge), 3);
    assert.equal(port.u16(edge), 0x0403, 'across the edge');
    assert.equal(port.u32(edge - 2), 0x04030201);
    assert.equal(port.u32(edge), 0x06050403, 'across the edge');
    assert.equal(port.u64(edge - 2), 0x0807060504030201n);
    assert.ok(liesIn(port.view(edge - 2, 4), ram.buffer), 'a view of the RAM, no copy');
    // Copied into a caller's array where it says, from where the bytes lie.
    assert.deepEqual([...port.snapshot(edge - 2, 4, new Uint8Array(8), 3)],
        [0, 0, 0, 1, 2, 3, 4, 0]);
    assert.deepEqual(lost, []);
    // Past the RAM's end, zeros, and said: no byte the caller held before is left.
    const past = new Uint8Array(8).fill(0xee);
    ram.set([5, 6], 0xfffe);
    assert.deepEqual([...port.snapshot(base + 0xfffe, 4, past, 2)], [0xee, 0xee, 5, 6, 0, 0, 0xee,
        0xee]);
    port.snapshot(base + 0x20000, 2);
    assert.equal(lost.length, 2, 'the first and the second');
    assert.match(lost[0], /2 bytes at 0x100020000 .* read as zeros/);
    ram[edge - base] = 9;
    assert.equal(port.u8(edge), 9, 'what the RAM holds now');
});

test('a range the played memory is asked to check is answered with no window made', async t=>{
    const base = 0x10000;
    const { memory } = await inPlaceOver(base);
    const port = createPort(memory, 4);
    const windows = t.mock.method(memory, 'window');
    // A kept index range a draw uploads is checked first: before, one view a page.
    verifyGuestRange(port, base + 0x0ffc, 0x2008);
    verifyGuestRange(port, base + 0x20000, 16, 'write');
    assert.equal(windows.mock.callCount(), 0);
    assert.deepEqual([...port.snapshot(base + 0x20000, 2)], [0, 0], 'past the RAM: zeros');
});

test('the device\'s own writes outside a call are handed on and watched; during one they go'
    + ' nowhere, as the recorded device made them', async()=>{
    const base = 0x40000000;
    const { ram, memory, forwarded } = await inPlaceOver(base);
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
    const room = new Uint8Array(8192);
    room[17] = 9;
    memory.playing(true);
    port.setBytes(base + 0xfff, room, 17, 1);
    memory.playing(false);
    assert.deepEqual(watch.take(base, 0x2000), [base / 4096], 'only the mapped byte');
    assert.equal(forwarded.length, 2);
    port.setBytes(base + 0xfff, room, 17, 1);
    assert.deepEqual(forwarded.at(-1), [base + 0xfff, [9]]);
});

test('a range a call is lent or reads in place, fenced, is watched as written: the device keeps'
    + ' no copy of it that is current', async()=>{
    const base = 0x40000000;
    const { memory, lender } = await inPlaceOver(base);
    const watch = memory.watch(base, 0x4000);
    watch.take(base, 0x4000);
    memory.take(lender.lend(base + 0x100, 0x10), base + 0x100, 0x10);
    memory.inPlace(base + 0x2ff0, 0x20);
    memory.unlend();
    assert.deepEqual(watch.take(base, 0x4000), [base / 4096, base / 4096 + 2, base / 4096 + 3]);
    assert.deepEqual(watch.take(base, 0x4000), [], 'each once');
});

test('an address a bitwise operator made negative is the dword it names', async()=>{
    const base = 0x8001_0000;
    const { ram, memory, forwarded } = await inPlaceOver(base);
    const address = 0x8001_fff0;
    const signed = address | 0;
    ram.set([1, 2], address - base);
    assert.equal(memory.readU16(signed), 0x0201);
    assert.deepEqual([...memory.window(signed, 2)], [1, 2]);
    memory.writeU32(signed + 4, 0x04030201);
    assert.deepEqual(forwarded, [[address + 4, [1, 2, 3, 4]]], 'handed on at the dword it names');
});

test('a lend made ahead is begun at the first read that reaches it, read where the lend says, and'
    + ' done once the call is played; the newest lend over a byte decides', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    ram.fill(7, 0x100, 0x200);
    const first = lender.lend(0x100, 0x100);
    // The program claimed the first before the read: its bytes went to the stash.
    lender.claim(0x100, 0x100);
    ram.fill(1, 0x100, 0x200);
    const second = lender.lend(0x180, 0x10);
    memory.ahead(first, 0x100, 0x100);
    memory.ahead(second, 0x180, 0x10);
    assert.equal(memory.readU8(0x10), 0, 'a read elsewhere begins nothing');
    assert.equal(memory.readU8(0x100), 7, 'from the stash');
    assert.equal(memory.readU8(0x180), 1, 'the newer lend, in place, over the older');
    assert.deepEqual([...memory.window(0x17e, 4)], [7, 7, 1, 1], 'a read across both, pieced');
    assert.equal(lender.settled(first) || lender.settled(second), false, 'begun, not done');
    memory.unlend();
    assert.equal(lender.settled(first) && lender.settled(second), true, 'done once played');
    assert.equal(memory.readU8(0x100), 1, 'once played, the RAM itself');
});

test('a lend a call was given that no read reached is done once the call is played; one made'
    + ' ahead stays for the call that reads it', async()=>{
    const { memory, lender } = await inPlaceOver(0);
    const ahead = lender.lend(0x1000, 0x40);
    const taken = lender.lend(0x100, 0x40);
    memory.ahead(ahead, 0x1000, 0x40);
    memory.take(taken, 0x100, 0x40);
    assert.equal(memory.lentWhole(0x100, 0x40), true);
    assert.equal(memory.lentWhole(0x1000, 0x41), false, 'one byte past what was lent');
    memory.unlend();
    assert.equal(lender.settled(taken), true);
    assert.equal(lender.settled(ahead), false);
    assert.equal(memory.lentWhole(0x1000, 0x40), true, 'still told');
    memory.readU8(0x1000);
    memory.unlend();
    assert.equal(lender.settled(ahead), true);
});

test('a range the device took in is done during the call: its lends settled, a store there waits'
    + ' for nothing, and what a lend beside it holds is read as lent', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0, 1 << 16, true);
    const watch = memory.watch(0x1000, 0x1000);
    const lends = [[0x1000, 0x100], [0x1800, 0x100], [0x3000, 0x100]].map(([at, length])=>{
        const lend = lender.lend(at, length);
        memory.take(lend, at, length);
        return lend;
    });
    const texels = lender.lend(0x4000, 0x100);
    const beside = lender.lend(0x4100, 0x100);
    memory.ahead(texels, 0x4000, 0x100);
    memory.ahead(beside, 0x4100, 0x100);
    memory.playing(true);
    ram.fill(5, 0x3000, 0x3100);
    memory.readBytes(0x1000, 0x1000);
    memory.readBytes(0x3000, 0x100);
    memory.readBytes(0x4000, 0x200);
    memory.tookIn(0x1000, 0x1000);
    assert.equal(lender.settled(lends[0]), false, 'not answered as brought yet: still to read');
    assert.equal(watch.brought?.(0x1000, 0x1000, []), 4);
    memory.tookIn(0x1000, 0x800);
    memory.tookIn(0x1080, 0x1000);
    assert.equal(lender.settled(lends[0]), true, 'the range\'s own');
    assert.equal(lender.settled(lends[1]), true);
    memory.tookIn(0x3000, 0x100);
    assert.equal(lender.settled(lends[2]), false, 'another\'s, not brought');
    memory.tookIn(0x4000, 0xff);
    memory.tookIn(0x4001, 0x200);
    assert.equal(lender.settled(texels), false, 'reaches past the range');
    memory.tookIn(0x4000, 0x100);
    assert.deepEqual([lender.settled(texels), lender.settled(beside)], [true, false]);
    // This thread is the reader too: a claim that had to wait would throw.
    assert.equal(lender.claim(0x1000, 0x1000) && lender.claim(0x4000, 0x100), true);
    assert.equal(memory.readU8(0x3000), 5);
    memory.playing(false);
    memory.unlend();
    assert.deepEqual([...lends, texels, beside].map(lend=>lender.settled(lend)),
        [true, true, true, true, true]);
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
            return { sets: testSpanSets,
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
    + ' 4 GiB and past it', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed;
        const below = (/** @type {number} */ n)=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const high = seed % 2 === 0 ? 2 ** 32 : 0;
        const stamps = createWriteStamps(run);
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
        stamps.close();
    }
});

test('a write below 4 GiB is not one at the same place above it', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const stamps = createWriteStamps(run);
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

test('a read of a texture whose pages lends cover in part reads each byte from the newest, and'
    + ' begins only the lends it reaches while many wait elsewhere', async()=>{
    // The shape a game made: hundreds of small lends made ahead and not read, and a texture
    // update reading 2 MiB whose pages lends begun for the call cover in part.
    const base = 0x1000_0000;
    const pages = 512;
    const { ram, memory, lender } = await inPlaceOver(base, (pages + 512) * 4096);
    ram.forEach((_, at)=>void (ram[at] = at & 0xff));
    const sizes = [16, 32, 48, 112, 368, 1392];
    const elsewhere = [];
    for (let at = 0; at < 800; at++)
    {
        const address = base + (pages + 1) * 4096 + at * 512;
        const lend = lender.lend(address, sizes[at % sizes.length]);
        memory.ahead(lend, address, sizes[at % sizes.length]);
        elsewhere.push(lend);
    }
    // A lend over the middle of every eighth page of the texture, stashed with bytes of
    // its own.
    const over = [];
    for (let page = 0; page < pages; page += 8)
    {
        const address = base + page * 4096 + 0x800;
        ram.fill((page + 1) & 0xff, address - base, address - base + 0x100);
        const lend = lender.lend(address, 0x100);
        lender.claim(address, 0x100);
        ram.fill(0, address - base, address - base + 0x100);
        memory.ahead(lend, address, 0x100);
        over.push(lend);
    }
    const read = memory.readBytes(base, pages * 4096);
    for (let page = 0; page < pages; page++)
    {
        const at = page * 4096;
        const lent = page % 8 === 0;
        assert.equal(read[at + 0x7ff], (at + 0x7ff) & 0xff, 'the RAM beside a lend');
        assert.equal(read[at + 0x800], lent ? (page + 1) & 0xff : (at + 0x800) & 0xff);
        assert.equal(read[at + 0x8ff], lent ? (page + 1) & 0xff : (at + 0x8ff) & 0xff);
        assert.equal(read[at + 0x900], (at + 0x900) & 0xff);
    }
    memory.unlend();
    assert.ok(over.every(lend=>lender.settled(lend)), 'the lends the read reached done');
    assert.ok(elsewhere.every(lend=>!lender.settled(lend)), 'those elsewhere still lent');
});

test('seeded lends, writes, reads and calls answer as a walk over every lend and every byte'
    + ' does', async()=>{
    const base = 0x2000_0000;
    const size = 16 * 4096;
    let seed = 0x1234567;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % below;
    };
    for (let round = 0; round < 40; round++)
    {
        const { ram, memory, lender } = await inPlaceOver(base, size);
        ram.forEach((_, at)=>void (ram[at] = next(256)));
        // The reference: every lend told and not done, its bytes as they were at the lend,
        // walked byte by byte, newest last.
        /** @type {{ lend: number, address: number, bytes: Uint8Array, begun: boolean, taken: boolean }[]} */
        let told = [];
        /** @type {[number, number][]} */
        let unlent = [];
        const overlaps = (/** @type {{ address: number, bytes: Uint8Array }} */ one,
            /** @type {number} */ address, /** @type {number} */ length)=>address
            < one.address + one.bytes.length && address + length > one.address;
        const byteAt = (/** @type {number} */ address)=>{
            for (let index = told.length - 1; index >= 0; index--)
            {
                const one = told[index];
                if (address >= one.address && address < one.address + one.bytes.length)
                {
                    return one.bytes[address - one.address];
                }
            }
            return ram[address - base];
        };
        /** Lends made since the last call played: a write between calls claims them. */
        let between = true;
        for (let step = 0; step < 200; step++)
        {
            const address = base + next(size - 0x2000);
            const length = 1 + next(next(2) ? 64 : 0x1800);
            const kind = next(11);
            if (kind < 4)
            {
                // A call's lends are told as it is played; those made ahead between calls
                // (the wire's LENT records), with no call's lends out.
                const taken = kind === 0 || told.some(one=>one.taken);
                const lend = lender.lend(address, length, 'other', !taken);
                assert.ok(lend >= 0);
                told.push({ lend, address, bytes: ram.slice(address - base, address - base
                    + length), begun: false, taken });
                if (taken)
                {
                    memory.take(lend, address, length);
                }
                else
                {
                    memory.ahead(lend, address, length);
                    // An older lend with a newer over each byte of it is read by nothing more:
                    // given back.
                    const under = told.filter((one, index)=>one.bytes.every((_, at)=>
                        told.slice(index + 1).some(newer=>overlaps(newer, one.address + at, 1))));
                    for (const one of under)
                    {
                        assert.ok(lender.settled(one.lend), `round ${round} step ${step}:`
                            + ` lend ${one.lend} given back under a newer one`);
                    }
                    told = told.filter(one=>!under.includes(one));
                }
            }
            else if (kind < 5 && between)
            {
                // The program writes between calls: what it writes over was claimed.
                lender.claim(address, length);
                ram.fill(next(256), address - base, address - base + length);
            }
            else if (kind < 6)
            {
                between = false;
                unlent.push([address, length]);
                memory.inPlace(address, length);
            }
            else if (kind < 8)
            {
                between = false;
                for (const one of told)
                {
                    one.begun ||= overlaps(one, address, length);
                }
                const want = Uint8Array.from({ length }, (_, at)=>byteAt(address + at));
                assert.deepEqual(memory.readBytes(address, length), want, `round ${round}`);
                // The same bytes into a caller's array, past what it held before them.
                const into = new Uint8Array(length + 3).fill(0xee);
                assert.equal(memory.readInto(address, length, into, 2), length);
                assert.deepEqual(into.subarray(2, 2 + length), want, `round ${round} readInto`);
                assert.deepEqual([into[0], into[1], into[length + 2]], [0xee, 0xee, 0xee]);
                // And handed run by run where they lie, in order and none twice.
                const folded = new Uint8Array(length);
                /** @type {Parameters<typeof memory.foldRuns<number>>[2]} */
                const put = (done, offset, bytes, from = 0, run = bytes.length)=>{
                    assert.equal(offset, done, `round ${round} foldRuns' order`);
                    folded.set(bytes.subarray(from, from + run), offset);
                    return done + run;
                };
                const seen = memory.foldRuns(address, length, put, 0);
                assert.equal(seen, length);
                assert.deepEqual(folded, want, `round ${round} foldRuns`);
                // Each width a field is read at, from the same bytes.
                const word = (/** @type {number} */ k)=>want[k] | want[k + 1] << 8;
                const width = length >= 4 ? 4 : length >= 2 ? 2 : 1;
                const scalar = width === 4 ? memory.readU32(address)
                    : width === 2 ? memory.readU16(address) : memory.readU8(address);
                assert.equal(scalar, width === 4 ? (word(0) | word(2) << 16) >>> 0
                    : width === 2 ? word(0) : want[0], `round ${round} a ${width}-byte read`);
            }
            else if (kind < 9)
            {
                const ranges = [...told.map(one=>[one.address, one.address + one.bytes.length]),
                    ...unlent.map(([start, bytes])=>[start, start + bytes])];
                let at = address;
                for (let moved = true; moved && at < address + length;)
                {
                    moved = false;
                    for (const [from, to] of ranges)
                    {
                        if (from <= at && to > at)
                        {
                            at = to;
                            moved = true;
                        }
                    }
                }
                assert.equal(memory.lentWhole(address, length), at >= address + length,
                    `round ${round} step ${step}`);
            }
            else
            {
                memory.unlend();
                for (const one of told)
                {
                    assert.equal(lender.settled(one.lend), one.begun || one.taken,
                        `round ${round} step ${step}: lend ${one.lend} done once played`);
                }
                told = told.filter(one=>!one.begun && !one.taken);
                unlent = [];
                between = true;
            }
        }
    }
});

test('seeded lends, a call\'s and those made ahead of it, read as lent while the program frees'
    + ' frames under them and is given its ranges in other frames: each byte from the newest'
    + ' lend, else where it lies now', async()=>{
    // RAM of four 64 KiB frames, the table past them; guest frames 0-3 placed by it.
    const FRAMES = 4;
    let seed = 0x5eed1;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % below;
    };
    for (let round = 0; round < 30; round++)
    {
        const { run, ram, lending, frames, placed, borrowing } = await lendingOver(
            FRAMES * 0x10000 + 0x40000, FRAMES * 0x10000);
        const table = new Int32Array(ram.buffer, ram.byteOffset + FRAMES * 0x10000, 0x10000);
        const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
            ramBytes: ram.length, frames, lost: detail=>assert.fail(detail) });
        const memory = createInPlace({ borrower: createBorrower(lending, placed, borrowing),
            forward: ()=>{} });
        // The frames' bytes, not the table's.
        ram.subarray(0, FRAMES * 0x10000).forEach((_, at)=>void (ram[at] = next(256)));
        /** Where guest frame `frame` lies. @param {number} frame */
        const frameAt = frame=>frame + table[frame] / 0x10000;
        /** @param {number} address */
        const ramAt = address=>frameAt(address >>> 16) * 0x10000 + (address & 0xffff);
        /** @type {{ lend: number, address: number, bytes: Uint8Array, taken: boolean, read?: boolean }[]} */
        let told = [];
        const byteAt = (/** @type {number} */ address)=>{
            for (let index = told.length - 1; index >= 0; index--)
            {
                const one = told[index];
                if (address >= one.address && address < one.address + one.bytes.length)
                {
                    return one.bytes[address - one.address];
                }
            }
            return ram[ramAt(address)];
        };
        /** No read of a call under way: a claim then waits for none (one thread here). */
        let between = true;
        for (let step = 0; step < 300; step++)
        {
            const frame = next(FRAMES);
            const address = frame * 0x10000 + next(0x10000 - 0x2000);
            const length = 1 + next(next(2) ? 64 : 0x1800);
            const kind = next(10);
            if (kind < 3)
            {
                // Those made ahead come between calls, as the wire's LENT records do.
                const taken = kind < 2 || !between || told.some(one=>one.taken);
                const lend = lender.lend(address, length);
                assert.ok(lend >= 0);
                told.push({ lend, address, taken, bytes: Uint8Array.from({ length },
                    (_, at)=>ram[ramAt(address + at)]) });
                if (taken)
                {
                    memory.take(lend, address, length);
                }
                else
                {
                    memory.ahead(lend, address, length);
                    // With a newer over each byte of it, read by nothing more.
                    told = told.filter((one, index)=>!one.bytes.every((_, at)=>
                        told.slice(index + 1).some(newer=>one.address + at >= newer.address
                            && one.address + at < newer.address + newer.bytes.length)));
                }
            }
            else if (kind < 5 && between)
            {
                // The program frees two frames, their lends claimed, and is given each
                // range in the other's frame, which it writes.
                const other = (frame + 1 + next(FRAMES - 1)) % FRAMES;
                lender.claim(frame * 0x10000, 0x10000);
                lender.claim(other * 0x10000, 0x10000);
                const a = frameAt(frame);
                const b = frameAt(other);
                table[frame] = (b - frame) * 0x10000;
                table[other] = (a - other) * 0x10000;
                ram.fill(next(256), b * 0x10000, b * 0x10000 + 0x10000);
                ram.fill(next(256), a * 0x10000 + next(0x8000), a * 0x10000 + 0x10000);
            }
            else if (kind < 8)
            {
                between = false;
                const want = Uint8Array.from({ length }, (_, at)=>byteAt(address + at));
                for (const one of told)
                {
                    one.read ||= one.address < address + length
                        && one.address + one.bytes.length > address;
                }
                const got = memory.readBytes(address, length);
                assert.deepEqual(got, want, `round ${round} step ${step}`);
                const into = new Uint8Array(length + 3).fill(0xee);
                memory.readInto(address, length, into, 1);
                assert.deepEqual(into.subarray(1, 1 + length), want, `round ${round} readInto`);
                assert.deepEqual([into[0], into[length + 1]], [0xee, 0xee]);
                // Each width a field is read at, from the same bytes.
                const word = (/** @type {number} */ k)=>want[k] | want[k + 1] << 8;
                const width = length >= 4 ? 4 : length >= 2 ? 2 : 1;
                const scalar = width === 4 ? memory.readU32(address)
                    : width === 2 ? memory.readU16(address) : memory.readU8(address);
                assert.equal(scalar, width === 4 ? (word(0) | word(2) << 16) >>> 0
                    : width === 2 ? word(0) : want[0],
                `round ${round} step ${step} a ${width}-byte read`);
            }
            else if (kind < 10)
            {
                memory.unlend();
                between = true;
                told = told.filter(one=>!one.taken && !one.read);
            }
        }
    }
});

test('a lend made ahead whose copy lies in pieces of the stash is read at any place and length by'
    + ' every road, as it was lent, and gives its room back', async()=>{
    const LENT = 0x40000;
    const { run, ram, lending, placed, borrowing } = await lendingOver(0x140000, -1, 1, 0, 0,
        1 << 20);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, placed, borrowing);
    const memory = createInPlace({ borrower, forward: ()=>{} });
    const free = lender.diagnostics().stashFree;
    // The stash full of copies of 32 KiB, every other one read.
    const small = Array.from({ length: 32 }, (_, at)=>lender.lend(LENT + at * 0x8000, 0x8000));
    small.forEach((_, at)=>assert.equal(lender.claim(LENT + at * 0x8000, 1), true));
    small.forEach((lend, at)=>at % 2 && borrower.lends.borrow(lend, ()=>{}));
    ram.subarray(0, LENT).forEach((_, at)=>void (ram[at] = at * 7 + (at >> 8)));
    const was = ram.slice(0, LENT);
    const lend = lender.lend(0, LENT, 'other', true);
    assert.ok(lend >= 0);
    memory.ahead(lend, 0, LENT);
    assert.equal(lender.claim(0, LENT), true);
    assert.equal(lender.diagnostics().pieced, 1, 'in pieces');
    ram.fill(0xee, 0, LENT);
    // A newer one, in one place, over the middle.
    const over = lender.lend(0x9000, 0x100);
    memory.take(over, 0x9000, 0x100);
    was.fill(0xee, 0x9000, 0x9100);
    for (const [at, length] of [[0, LENT], [0x7fff, 3], [0x7ffe, 4], [0x8000, 0x8000], [1, 1],
        [0x8f00, 0x300], [0x3fffc, 4], [0xffff, 0x10002], [0x12345, 0x4321]])
    {
        const want = was.subarray(at, at + length);
        const said = `${length} at ${at}`;
        assert.deepEqual(memory.readBytes(at, length), want, said);
        assert.deepEqual(new Uint8Array(memory.window(at, length)), want, `a window of ${said}`);
        const into = new Uint8Array(length + 2);
        memory.readInto(at, length, into, 1);
        assert.deepEqual(into.subarray(1, 1 + length), want, `into another, ${said}`);
        const folded = new Uint8Array(length);
        memory.foldRuns(at, length, (seed, done, bytes, from = 0, size = 0)=>{
            folded.set(bytes.subarray(from, from + size), done);
            return seed;
        }, 0);
        assert.deepEqual(folded, want, `folded, ${said}`);
    }
    assert.equal(memory.readU32(0x7ffe), new DataView(was.buffer).getUint32(0x7ffe, true));
    memory.unlend();
    assert.equal(lender.settled(lend), true);
    small.forEach((one, at)=>at % 2 || borrower.lends.borrow(one, ()=>{}));
    lender.lend(0, 1);
    assert.equal(lender.diagnostics().stashFree, free, 'its room and its list of pieces are back');
});

/**
 * A lend of guest frame 1 made ahead and claimed, the frame out since and guest frame 2 come to
 * lie in the page it left: 0xaa as it was lent, 0xcc what lies there now.
 */
async function aheadAndGone(){
    const { run, ram, lending, frames, placed, borrowing } = await lendingOver(0x30000 + 0x40000,
        0x30000);
    const table = new Int32Array(ram.buffer, ram.byteOffset + 0x30000, 0x10000);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, frames, lost: detail=>assert.fail(detail) });
    let out = false;
    const memory = createInPlace({ borrower: createBorrower(lending, (address, length)=>
        (out && address >= 0x10000 && address < 0x20000 ? -1 : placed(address, length)),
    borrowing), forward: ()=>{} });
    ram.fill(0xaa, 0x10000, 0x20000);
    memory.ahead(lender.lend(0x10100, 0x2000), 0x10100, 0x2000);
    const later = lender.lend(0x18000, 0x100);
    assert.equal(lender.claim(0x10000, 0x10000), true);
    out = true;
    table[2] = -0x10000;
    ram.fill(0xcc, 0x10000, 0x20000);
    return { memory, later };
}

test('a lend made ahead and claimed is read as it was lent though its frame is out since, one'
    + ' told only then too', async()=>{
    const { memory, later } = await aheadAndGone();
    memory.ahead(later, 0x18000, 0x100);
    assert.equal(memory.readU32(0x10104), 0xaaaaaaaa);
    assert.deepEqual([...new Set(memory.readBytes(0x10100, 0x2000))], [0xaa]);
    assert.deepEqual([...new Set(memory.readBytes(0x18000, 0x100))], [0xaa]);
});

test('a range come to lie where a lend made ahead was made reads its own bytes, not the lend\'s',
    async()=>{
        const { memory } = await aheadAndGone();
        assert.equal(memory.readU32(0x20100), 0xcccccccc);
        assert.deepEqual([...new Set(memory.readBytes(0x20000, 0x10000))], [0xcc]);
        memory.unlend();
        assert.deepEqual([...new Set(memory.readBytes(0x10100, 0x2000))], [0xaa],
            'and the lend waits for its own reader');
    });

test('a block given to a new object reads as the memory, not as a lend made ahead of the old one',
    async()=>{
        const { ram, memory, lender } = await inPlaceOver(0);
        const old = lender.lend(0x100, 0x100);
        memory.ahead(old, 0x100, 0x100);
        lender.claim(0x100, 0x100);
        ram.fill(0xdd, 0, 0x1000);
        memory.renewed(0, 0x1000);
        assert.equal(lender.settled(old), true);
        assert.equal(memory.readU32(0x100), 0xdddddddd);
    });

test('a lend claimed and its frame given another place before the call is played is read as it'
    + ' was lent, and the frame\'s new owner reads its own bytes', async()=>{
    // RAM of three 64 KiB frames, the table past them: guest frame 1 lies in frame 1.
    const { run, ram, lending, frames, placed, borrowing } = await lendingOver(0x30000 + 0x40000,
        0x30000);
    const table = new Int32Array(ram.buffer, ram.byteOffset + 0x30000, 0x10000);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, frames, lost: detail=>assert.fail(detail) });
    const memory = createInPlace({ borrower: createBorrower(lending, placed, borrowing),
        forward: ()=>{} });
    ram.fill(0xaa, 0x10000, 0x20000);
    const lend = lender.lend(0x10100, 0x200);
    // The program frees the block (its frame claimed and given back) and is given guest
    // frame 1 again in what was frame 2, which it fills; frame 1 now lies under guest
    // frame 2, which it fills too. The call that read the block is played after.
    assert.equal(lender.claim(0x10000, 0x10000), true);
    table[1] = 0x10000;
    table[2] = -0x10000;
    ram.fill(0xbb, 0x20000, 0x30000);
    ram.fill(0xcc, 0x10000, 0x20000);
    memory.take(lend, 0x10100, 0x200);
    assert.deepEqual([...new Set(memory.readBytes(0x10100, 0x200))], [0xaa],
        'the block as it was lent');
    assert.deepEqual([...new Set(memory.readBytes(0x20100, 0x200))], [0xcc],
        'guest frame 2 now lies where the block was lent: its own bytes, not the lend\'s');
    assert.deepEqual([...new Set(memory.readBytes(0x10300, 0x100))], [0xbb],
        'guest frame 1 past the lend: where it lies now');
    memory.unlend();
});

test('a played root returns the stamp tables to the run with its borrower', async()=>{
    const { run, lending, borrowing, placed } = await lendingOver();
    const borrower = createBorrower(lending, placed, borrowing);
    const memory = createInPlace({ borrower, forward: ()=>{} });
    const used = ()=>borrowing.figures().places.small.used;
    const before = used();
    const watch = memory.watch(0, 4096);
    assert.equal(used(), before);
    memory.inPlace(0, 8);
    assert.ok(used() > before);
    assert.deepEqual(watch.take(0, 8), [0]);
    borrower.close();
    assert.equal(used(), before);
    assert.throws(()=>watch.take(0, 8), /closed/);
    borrowing.close();
    run.close();
});

test('a refused stamp leaves no call ranges or pending loans on the played side', async()=>{
    const { memory, lender, borrower } = await inPlaceOver(0);
    const mark = borrower.stamps.mark;
    borrower.stamps.mark = ()=>{ throw new Error('test stamp refused'); };
    for (const kind of /** @type {const} */ (['take', 'ahead']))
    {
        const number = lender.lend(0x100, 64);
        assert.throws(()=>memory[kind](number, 0x100, 64), /test stamp refused/);
        assert.equal(memory.lentWhole(0x100, 64), false);
        assert.equal(lender.settled(number), true);
    }
    assert.throws(()=>memory.inPlace(0x200, 64), /test stamp refused/);
    assert.equal(memory.lentWhole(0x200, 64), false);
    borrower.stamps.mark = mark;
    const valid = lender.lend(0x100, 64);
    memory.take(valid, 0x100, 64);
    memory.unlend();
    assert.equal(lender.settled(valid), true);
});

test('a call read in place and asked whether it was handed its range makes nothing',
    async()=>{
        const { memory } = await inPlaceOver(0);
        const calls = ()=>{
            for (let n = 0; n < 2000; n++)
            {
                memory.inPlace(0x100, 0x40);
                memory.inPlace(0x140, 0x40);
                assert.equal(memory.lentWhole(0x100, 0x80), true);
                memory.unlend();
            }
        };
        // Warm: what compiling and tiering the loop makes is not the calls'.
        for (let round = 0; round < 5; round++)
        {
            calls();
        }
        // Lists emptied by their length grew their storage again at each call: 1 MB here.
        const bytes = await bytesMadeIn('remote/in-place.js', calls, { windows: 5 });
        assert.ok(bytes < 8192, `${bytes} bytes for 2000 calls`);
    });

test('reading a newer lend also retires a lend made ahead beneath it', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    ram.fill(8, 0x100, 0x110);
    const earlier = lender.lend(0x100, 16);
    memory.ahead(earlier, 0x100, 16);
    lender.claim(0x100, 16);
    ram.fill(9, 0x100, 0x110);
    memory.take(lender.lend(0x100, 16), 0x100, 16);
    const into = new Uint8Array(16);
    memory.readInto(0x100, 16, into, 0);
    assert.ok(into.every(byte=>byte === 9));
    memory.unlend();
    assert.ok(lender.settled(earlier));
    assert.equal(memory.readU8(0x100), 9);
});

test('a mapped store reads only the gaps between the lends it was given', async t=>{
    const { ram, memory, lender, borrower } = await inPlaceOver(0);
    ram.fill(8, 0x100, 0x110);
    memory.take(lender.lend(0x102, 8), 0x102, 8);
    lender.claim(0x102, 8);
    ram.fill(9, 0x100, 0x110);
    memory.take(lender.lend(0x106, 6), 0x106, 6);
    const reads = t.mock.method(borrower.lends, 'readInto');
    const into = new Uint8Array(18).fill(1);
    memory.readInto(0x100, 16, into, 1);
    assert.deepEqual([...into], [1, 9, 9, 8, 8, 8, 8, 9, 9, 9, 9, 9, 9, 9, 9, 9, 9, 1]);
    assert.deepEqual(reads.mock.calls.map(call=>call.arguments[1]), [2, 4]);
    memory.unlend();
});

test('a mapped range goes straight from its lend into the store', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    ram.fill(19, 0x100, 0x140);
    const into = new Uint8Array(80).fill(91);
    const copy = ()=>{
        for (let n = 0; n < 2000; n++)
        {
            memory.take(lender.lend(0x100, 64), 0x100, 64);
            memory.readInto(0x108, 48, into, 8);
            memory.unlend();
        }
    };
    copy();
    copy();
    const bytes = await bytesMadeIn('remote/in-place.js', copy, { windows: 5 });
    assert.equal(into[7], 91);
    assert.ok(into.subarray(8, 56).every(value=>value === 19));
    assert.equal(into[56], 91);
    assert.ok(bytes < 16384, `${bytes} bytes for 2000 reads`);
});

test('a buffer takes in what the program wrote under a draw that reads it, and makes nothing',
    async()=>{
        // On the played side's own port, into a copy in the run's memory as the cache gives one.
        const { ram, memory, lender } = await inPlaceOver(0);
        const guest = createPort(memory);
        const copy = ram.subarray(0x8000, 0xc000);
        const gpu = createFakeDevice({ quiet: true });
        const room = /** @type {any} */ ({ bytes: (/** @type {number} */ size)=>
            copy.subarray(0, size), release(){} });
        const dynamic = createDynamicBuffer({ room, device: gpu.device, queue: gpu.queue,
            size: 0x3000, usage: 0x2c, label: 'vertices',
            frames: { presents: 0, submits: 0, aside: 0 } });
        for (let at = 0; at < 0x3000; at++)
        {
            ram[0x1000 + at] = at * 7;
        }
        dynamic.takeIn(0, 0x3000, guest, 0x1000);
        dynamic.markRead(0, 0x3000);
        const calls = ()=>{
            for (let n = 0; n < 500; n++)
            {
                // The last page lent, as a lock's, and the others read as the memory lies.
                memory.take(lender.lend(0x3000, 0x1000), 0x3000, 0x1000);
                dynamic.takeIn(0x100, 0x2f00, guest, 0x1100);
                memory.unlend();
            }
        };
        calls();
        assert.equal(await bytesMadeIn(['remote/in-place.js', 'internal/buffers.js',
            'system/byte-source.js', 'system/port.js'], calls, { windows: 6 }), 0);
        assert.equal(dynamic.renames, 0, 'the same bytes');
        ram[0x3fff]++;
        dynamic.takeIn(0x100, 0x2f00, guest, 0x1100);
        assert.equal(dynamic.renames, 1, 'the last byte of the last page is another');
        assert.deepEqual(copy.subarray(0, 0x3000), ram.subarray(0x1000, 0x4000));
    });

test('a call given lends read in place reads a range they reach in part as the memory, with no'
    + ' record or copy made', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    ram.fill(7, 0, 0x400);
    const call = ()=>{
        for (let n = 0; n < 2000; n++)
        {
            // A draw's vertices lent, and its buffer's written page read around them.
            memory.take(lender.lend(0x100 + (n & 3) * 0x40, 0x40), 0x100 + (n & 3) * 0x40, 0x40);
            const bytes = memory.window(0xc0, 0x200);
            assert.equal(bytes[0x40 + (n & 3) * 0x40], 7);
            memory.unlend();
        }
    };
    for (let round = 0; round < 5; round++)
    {
        call();
    }
    // The window answered is a view, about 100 bytes a call. A record a lend, and a copy of the
    // range with a view of each lend laid over it, came to 270 more.
    const bytes = await bytesMadeIn('remote/in-place.js', call, { windows: 5 });
    assert.ok(bytes < 2000 * 128, `${bytes} bytes for 2000 calls`);
});

test('a draw\'s indices read in place on the played side make no view of their pages', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    const indices = new Uint16Array(ram.buffer, ram.byteOffset + 0x1000, 0x1000);
    indices.forEach((_, at)=>void (indices[at] = 3 + at % 100));
    const bytes = new GuestSpan(createPort(memory), 0x1002, 0x1800);
    const bounds = { min: 0, max: 0, format: /** @type {'uint16' | 'uint32'} */ ('uint16') };
    let right = 0;
    const calls = ()=>{
        for (let n = 0; n < 2000; n++)
        {
            // Half of them lent with the call, as a client array's are.
            if (n & 1)
            {
                memory.take(lender.lend(0x1002, 0x1800), 0x1002, 0x1800);
            }
            indexBounds(bytes, GL.UNSIGNED_SHORT, 0xc00, 0, bounds);
            // Counted, for `assert` makes 25 bytes a call of its own.
            right += bounds.min === 3 && bounds.max === 102 ? 1 : 0;
            memory.unlend();
        }
    };
    for (let round = 0; round < 5; round++)
    {
        calls();
    }
    assert.equal(right, 10_000);
    // Built-in functions' own bytes, `subarray`'s, count too: a view a page was 420 KB here.
    const lends = await bytesAllocatedBy(()=>{
        for (let n = 1; n < 2000; n += 2)
        {
            memory.take(lender.lend(0x1002, 0x1800), 0x1002, 0x1800);
            memory.unlend();
        }
    }, { windows: 5 });
    const made = await settledBytes(calls, lends + 16384) - lends;
    assert.ok(made <= 16384, `${made} bytes for 2000 draws`);
});

test('a copy the played device makes in the program\'s memory reads nothing during a call, and is'
    + ' the program\'s outside one', async()=>{
    const base = 0x10000;
    const { ram, memory, forwarded, lost } = await inPlaceOver(base);
    const port = createPort(memory);
    ram.set([1, 2, 3, 4], 0x100);
    memory.playing(true);
    port.copy(base + 0x200, base + 0x100, 4);
    // Its source given back since: no memory there.
    port.copy(base + 0x200, base + 0x20000, 0x2000);
    assert.deepEqual([forwarded, lost], [[], []]);
    memory.playing(false);
    port.copy(base + 0x200, base + 0x100, 4);
    assert.deepEqual([forwarded, lost], [[[base + 0x200, [1, 2, 3, 4]]], []]);
});

test('a read of a frame out on the disk no call was lent is said apart from one of no memory of the'
    + ' program, each counted and said as its count doubles', async()=>{
    const { memory, borrower, lost } = await inPlaceOver(0x10000);
    // All past the memory, so in no place of it.
    borrower.putOut = address=>address < 0x38000;
    for (const address of [0x30000, 0x31000, 0x32000, 0x38000])
    {
        assert.deepEqual([...memory.readBytes(address, 4)], [0, 0, 0, 0]);
    }
    assert.deepEqual(lost, [
        '4 bytes at 0x30000 a call reads are out on the disk, and no call was lent them:'
            + ' read as zeros',
        '4 bytes at 0x31000 a call reads are out on the disk, and no call was lent them:'
            + ' read as zeros, 2 such reads by now, 8 bytes',
        '4 bytes at 0x38000 a call reads lie in no memory of the program: read as zeros',
    ]);
});

test('a read of what was lent and lies nowhere says that it was lent', async()=>{
    const { memory, borrower, lost, lender } = await inPlaceOver(0x10000);
    memory.take(lender.lend(0x1000, 16), 0x1000, 16);
    borrower.placed = ()=>-1;
    borrower.putOut = ()=>true;
    memory.readBytes(0x1000, 4);
    assert.deepEqual(lost, ['4 bytes at 0x1000 a call reads were lent to it, and are out on the'
        + ' disk: nothing kept them: read as zeros']);
});

/**
 * A played memory whose lends are numbers alone, for what a call costs of its own.
 * @param {number} base
 */
const countedLends = base=>{
    const ended = { done: /** @type {number[]} */ ([]), released: /** @type {number[]} */ ([]) };
    const lends = { begin: ()=>16, readInto: ()=>{}, readBegun: ()=>true, figures: ()=>({}),
        done: (/** @type {number} */ lend)=>void ended.done.push(lend),
        release: (/** @type {number} */ lend)=>void ended.released.push(lend) };
    const quiet = { ...lends, done: ()=>{}, release: ()=>{} };
    /** @param {any} by */
    const over = by=>createInPlace({ takesIn: true, forward: ()=>{},
        borrower: /** @type {any} */ ({ lends: by, from: 0,
            memory: ()=>new Uint8Array(1 << 17), stamps: { mark: ()=>{}, watch: ()=>({}) },
            placed: (/** @type {number} */ address)=>address - base }) });
    return { ended, told: over(lends), quiet: over(quiet) };
};

test('what a device takes in of a call makes nothing, however many lends wait and however high they'
    + ' lie', async()=>{
    // Past 2^31, where node makes an object of a number, as Chrome does past 2^30.
    for (const base of [0x10000000, 0xa0000000, 2 ** 33])
    {
        for (const waiting of [0, 20, 300])
        {
            const memory = countedLends(base).quiet;
            for (let k = 0; k < waiting; k++)
            {
                memory.ahead(k, base + 0x4000000 + k * 0x20000, 4096);
            }
            const watch = /** @type {any} */ (memory.watch(base, 16));
            /** @type {number[]} */
            const out = [];
            // Among other values a number is an object already: the test hands over none it makes.
            /** @type {any[]} */
            const at = ['', '', '', ''];
            at.forEach((_, k)=>{
                at[k] = base + k * 0x3000;
            });
            const call = ()=>{
                for (let k = 0; k < at.length; k++)
                {
                    memory.take(5000 + k, at[k], 4096);
                }
                for (let k = 0; k < at.length; k++)
                {
                    watch.brought(at[k], 4096, out);
                    memory.tookIn(at[k], 4096);
                }
                memory.unlend();
            };
            // 19,200 bytes over 300 lends, 192 over none, while each lend kept made a number.
            const bytes = await heapPerCall(call, { calls: 5000 });
            assert.ok(bytes < 40, `${bytes} bytes a call, ${waiting} waiting at ${base}`);
        }
    }
});

test('a lend read before others are taken in is done with the call, and one not read waits', ()=>{
    const { ended, told: memory } = countedLends(0);
    const watch = /** @type {any} */ (memory.watch(0, 16));
    memory.ahead(1, 0x10000, 64);
    memory.ahead(2, 0x20000, 64);
    memory.take(3, 0x30000, 64);
    memory.take(4, 0x40000, 64);
    memory.readBytes(0x10000, 4);
    watch.brought(0x40000, 64, []);
    memory.tookIn(0x40000, 64);
    assert.deepEqual(ended, { done: [], released: [4] });
    memory.unlend();
    assert.deepEqual(ended, { done: [1], released: [4, 3] });
    memory.readBytes(0x20000, 4);
    memory.unlend();
    assert.deepEqual(ended, { done: [1, 2], released: [4, 3] });
});

test('only fragmented synchronous windows take scratch, leaving owned reads alone', async()=>{
    const { ram, memory, lender } = await inPlaceOver(0);
    ram.fill(7, 0x100, 0x200);
    const first = lender.lend(0x100, 0x100);
    lender.claim(0x100, 0x100);
    ram.fill(1, 0x100, 0x200);
    memory.ahead(first, 0x100, 0x100);
    memory.ahead(lender.lend(0x180, 0x10), 0x180, 0x10);
    const port = createPort(memory);
    const offered = new Uint8Array(4);
    let calls = 0;
    const scratch = ()=>{
        calls++;
        return offered;
    };
    assert.deepEqual([...port.view(0x180, 4, 0, 0, scratch)], [1, 1, 1, 1]);
    assert.equal(calls, 0);
    const kept = port.view(0x17e, 4);
    assert.equal(port.view(0x17e, 4, 0, 0, scratch), offered);
    assert.deepEqual([...offered], [7, 7, 1, 1]);
    assert.equal(port.view(0x17f, 4, 0, 0, scratch), offered);
    assert.deepEqual([...offered], [7, 1, 1, 1]);
    assert.deepEqual([...kept], [7, 7, 1, 1]);
    assert.equal(calls, 2);
    assert.throws(()=>port.view(0x17e, 3, 0, 0, scratch), RangeError);
    memory.unlend();
});
