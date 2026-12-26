/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { FRAME_CHECK, FRAME_CLOSED, FRAME_OUT, FRAME_TRIMMED, createMemory, openMemory }
    from '@bottlify/cellar';
import { settledBytes } from '../opengl/allocation.fixture.js';
import {
    STASH_BYTES, createBorrower, createLender, deltaAt, placeLending, placeOf, putOutOf,
} from './lending.js';
import { lendingOver } from './lending.fixture.js';
import { staleMemory } from '../../../system/stale-memory.fixture.js';
import { NumberList } from '../internal/number-list.js';

/** Room asked for and not waited for: -1 where there is none. */
const NO_WAIT = Object.freeze({ wait: false });

/** @param {string} detail */
const unexpected = detail=>assert.fail(`lost: ${detail}`);

/**
 * A lender and a borrower over one run's memory, on this thread.
 *
 * @param {number} [ramBytes] @param {number} [tableAt]  where in the RAM a frame table lies
 * @param {() => void} [beforeWait]  the lender's: what sends its batch before a claim waits
 * @param {{ lost?: (detail: string) => void, recordOpen?: () => boolean,
 *     frameCount?: number }} [more]  the
 *     lender's other options
 */
async function pair(ramBytes = 1 << 16, tableAt = -1, beforeWait = undefined, more = {}){
    const { run, ram, lending, frames, placed, borrowing } = await lendingOver(ramBytes, tableAt);
    const lender = createLender({ lending, identity: run.identity,
        ramAt: ram.byteOffset, ramBytes: ram.length, frames,
        lost: unexpected, ...beforeWait ? { beforeWait } : {}, ...more });
    const borrower = createBorrower(lending, placed, borrowing);
    /** @param {number} slot @param {number} address */
    const read = (slot, address)=>{
        /** @type {number[]} */
        let seen = [];
        assert.ok(borrower.lends.borrow(slot, (bytes, offset, length)=>{
            seen = [...seen, ...bytes.subarray(offset, offset + length)];
        }), `a lend at 0x${address.toString(16)} lent`);
        return seen;
    };
    return { run, ram, lender, borrower, read };
}

/** @param {Uint8Array} ram  a frame table at 0x30000 of it */
const tableIn = ram=>new Int32Array(ram.buffer, ram.byteOffset + 0x30000, 0x10000);

test('a lend the played side reads first is read in place, and a claim after it costs nothing',
    async()=>{
        const { ram, lender, read } = await pair();
        ram.set([1, 2, 3, 4], 0x100);
        const slot = lender.lend(0x100, 4);
        assert.ok(slot >= 0);
        assert.equal(lender.settled(slot), false, 'not read yet');
        assert.deepEqual(read(slot, 0x100), [1, 2, 3, 4]);
        assert.equal(lender.settled(slot), true, 'read: settled, nothing claimed');
        assert.equal(lender.claim(0x100, 4), true);
        ram.set([9, 9, 9, 9], 0x100);
        assert.equal(lender.diagnostics().stashed, 0);
        assert.equal(lender.diagnostics().waited, 0);
    });

test('a lend claimed before the played side reads it is read as it was at the lend', async()=>{
    const { ram, lender, read } = await pair();
    ram.set([1, 2, 3, 4], 0x100);
    const slot = lender.lend(0x100, 4);
    lender.claim(0x102, 8);
    ram.set([9, 9, 9, 9], 0x100);
    assert.deepEqual(read(slot, 0x100), [1, 2, 3, 4]);
    assert.equal(lender.diagnostics().stashed, 1);
});

test('a claim leaves the lends it does not overlap to be read in place', async()=>{
    const { ram, lender, read } = await pair();
    ram.set([1, 2, 3, 4], 0x100);
    const slot = lender.lend(0x100, 4);
    lender.claim(0x104, 4);
    lender.claim(0x0fc, 4);
    ram.set([7, 7, 7, 7], 0x100);
    assert.deepEqual(read(slot, 0x100), [7, 7, 7, 7]);
    assert.equal(lender.diagnostics().stashed, 0);
});

test('a block let go of is given back once every lend made of it is read, a stashed one too',
    async()=>{
        const { lender, read } = await pair();
        /** @type {string[]} */
        const given = [];
        lender.whenRead(0x4000, 0x1000, ()=>given.push('never lent'));
        assert.deepEqual(given, ['never lent'], 'at once');
        const lends = [lender.lend(0x0800, 0x900), lender.lend(0x1800, 0x100),
            lender.lend(0x1a00, 0x100, 'unlocked', false, true)];
        const beside = lender.lend(0x2000, 0x100);
        lender.whenRead(0x1000, 0x1000, ()=>given.push('block'));
        for (const lend of lends)
        {
            lender.sent();
            lender.giveHeard();
            assert.equal(given.length, 1, 'something of it is unread');
            read(lend, 0);
        }
        lender.giveHeard();
        assert.equal(given.length, 1, 'nothing heard of since: not looked at');
        lender.played();
        assert.equal(given.length, 1, 'nor given back from inside the hearing');
        assert.equal(lender.leaving(), 1);
        lender.giveHeard();
        assert.deepEqual([given.slice(1), lender.leaving()], [['block'], 0]);
        assert.equal(lender.settled(beside), false, 'what lies beside it held nothing up');

        lender.lend(0x3000, 4);
        lender.whenRead(0x3000, 4, ()=>given.push('at the end'));
        assert.equal(given.length, 2);
        lender.close();
        assert.deepEqual(given.slice(2), ['at the end']);
    });

test('a range outside the RAM or of no bytes is not lent; one longer than the stash is',
    async()=>{
        const { lender } = await pair();
        assert.equal(lender.lend((1 << 16) - 2, 4), -1);
        assert.equal(lender.lend(0x100, 0), -1);
        const big = await pair(STASH_BYTES + (1 << 16));
        assert.ok(big.lender.lend(0, STASH_BYTES + 1) >= 0, 'a lend takes no room of the stash');
        assert.ok(big.lender.lend(0, 32) >= 0, 'nor does the next beside it');
    });

test('a RAM whose first byte is not address 0 lends and claims by guest address', async()=>{
    const { run, ram, lending, borrowing } = await lendingOver();
    const base = 0x40000000;
    const lender = createLender({ lending, identity: run.identity,
        ramAt: ram.byteOffset, ramBytes: ram.length, base,
        lost: unexpected });
    const borrower = createBorrower(lending, address=>ram.byteOffset + address - base, borrowing);
    ram.set([1, 2, 3, 4], 0x100);
    const slot = lender.lend(base + 0x100, 4);
    lender.claim(base + 0x100, 4);
    ram.fill(0, 0x100, 0x104);
    assert.equal(borrower.placed(base + 0x100, 4), ram.byteOffset + 0x100);
    const seen = new Uint8Array(4);
    assert.ok(borrower.lends.copyInto(slot, seen));
    assert.deepEqual([...seen], [1, 2, 3, 4]);
});

test('a lend told is read where it lies until the reads are finished, then settled', async()=>{
    const { ram, lender, borrower } = await pair();
    const { lends } = borrower;
    const at = ram.byteOffset + 0x100;
    ram.set([1, 2, 3, 4], 0x100);
    const first = lender.lend(0x100, 4);
    assert.ok(lends.expect(first));
    const begun = /** @type {Uint8Array} */ (lends.viewOf(at, 4));
    assert.deepEqual([...begun], [1, 2, 3, 4]);
    ram[0x100] = 8;
    assert.equal(begun[0], 8, 'in place: the program\'s own bytes');
    assert.equal(lender.settled(first), false);
    lends.finish();
    assert.equal(lender.settled(first), true);
    // Claimed before it is begun: the stash's copy, the program's writes not seen.
    const second = lender.lend(0x100, 4);
    assert.ok(lends.expect(second));
    lender.claim(0x100, 4);
    ram[0x100] = 9;
    const read = new Uint8Array(6);
    lends.readInto(at - 1, 6, read);
    assert.deepEqual([...read], [0, 8, 2, 3, 4, 0], 'the lend\'s bytes, the memory\'s around');
    lends.finish();
    assert.equal(lends.expect(second), false, 'done: not lent');
});

test('a lending is the run\'s until the played side closes: then its range goes back',
    async()=>{
        const { run, lender, borrower } = await pair();
        const { runs } = run.figures().places;
        lender.lend(0x100, 4);
        lender.close();
        borrower.close();
        assert.equal(run.figures().places.runs, runs - 1, 'the run of pages the lending took');
        assert.throws(()=>lender.lend(0x100, 4), 'a closed side lends nothing');
    });

test('a lender that has ended answers from its last figures and claims nothing: its words are'
    + ' another\'s by then', async()=>{
    const { run, ram, lender, borrower } = await pair();
    const slot = lender.lend(0x100, 4);
    lender.claim(0x102, 8);
    lender.close();
    const before = lender.diagnostics();
    assert.equal(before.stashed, 1);
    borrower.close();
    // The place taken again and written, as by a program that goes on loading. Every slot
    // then seems lent and read, in a piece: a claim would wait for each.
    for (let at = run.place(1 << 16, NO_WAIT); at >= 0; at = run.place(1 << 16, NO_WAIT))
    {
        new Uint32Array(run.memory.buffer, at, (1 << 16) / 4).fill(1);
    }
    ram.set([9, 9, 9, 9], 0x100);
    assert.deepEqual(lender.diagnostics(), before);
    assert.equal(lender.claim(0x100, 4), true);
    lender.claimAtEnd(0x100, 4);
    lender.recordEnded();
    assert.deepEqual(lender.diagnostics(), before);
    assert.equal(lender.settled(slot), true);
    assert.equal(lender.readsInPlace(slot), false);
});

test('a claim on a lend the played side is reading waits for the read to finish', async()=>{
    const { run, ram, lending, placed } = await lendingOver();
    ram.fill(5, 0, 4096);
    const thread = new Worker(`
        const { parentPort, workerData } = require('node:worker_threads');
        Promise.all([import(workerData.module), import(workerData.cellar)])
            .then(([{ createBorrower }, { openMemory }])=>{
            const borrower = createBorrower(workerData.lending, address=>workerData.at + address,
                openMemory(workerData.lending.memory));
            parentPort.once('message', ({ slot })=>{
                borrower.lends.borrow(slot, (memory, offset, length)=>{
                    const bytes = memory.subarray(offset, offset + length);
                    parentPort.postMessage('reading');
                    // Read slowly, as a big upload is.
                    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
                    parentPort.postMessage(bytes.reduce((a, b)=>a + b, 0));
                });
            });
            parentPort.postMessage('ready');
        });
    `, { eval: true, workerData: { lending, at: placed(0, 1),
        module: new URL('./lending.js', import.meta.url).href,
        cellar: import.meta.resolve('@bottlify/cellar') } });
    const lender = createLender({ lending, identity: run.identity,
        ramAt: ram.byteOffset, ramBytes: ram.length,
        lost: unexpected });
    const slot = lender.lend(0, 4096);
    /** @type {any[]} */
    const said = [];
    const heard = ()=>new Promise(done=>thread.once('message', done));
    await heard();
    thread.on('message', message=>said.push(message));
    const reading = heard();
    thread.postMessage({ slot });
    await reading;
    lender.claim(0, 1);
    ram.fill(0, 0, 4096);
    while (said.length < 2)
    {
        await new Promise(done=>setTimeout(done, 5));
    }
    assert.equal(said[1], 5 * 4096, 'the played side read the bytes of the lend');
    assert.equal(lender.diagnostics().waited, 1);
    assert.equal(lender.diagnostics().stashed, 0);
    await thread.terminate();
});

test('a lend is read where the frame table puts it, a range over frames apart not lent',
    async()=>{
        // RAM of three frames, its table past it: frames 1 and 2 swapped.
        const { ram, lender, read } = await pair(0x30000 + 0x40000, 0x30000);
        const table = tableIn(ram);
        table[1] = 0x10000;
        table[2] = -0x10000;
        for (let address = 0; address < 0x30000; address++)
        {
            const frame = address >>> 16;
            const placed = address + (frame === 1 ? 0x10000 : frame === 2 ? -0x10000 : 0);
            ram[placed] = frame * 16 + (address & 15);
        }
        const slot = lender.lend(0x10040, 16);
        assert.ok(slot >= 0);
        assert.deepEqual(read(slot, 0x10040), Array.from({ length: 16 }, (_, k)=>16 + k),
            'the frame\'s own bytes');
        assert.equal(lender.lend(0x1fff8, 16), -1, 'across frames apart: not lent');
        // A claim over frames apart reaches each one where it lies.
        const second = lender.lend(0x20000, 16);
        lender.claim(0x1fff0, 0x20);
        ram.fill(0, 0x10000, 0x10010);
        assert.deepEqual(read(second, 0x20000), Array.from({ length: 16 }, (_, k)=>32 + k),
            'stashed as lent');
        assert.equal(lender.diagnostics().stashed, 1);
    });

test('a page away from its home that lies before the RAM\'s first is lent from there', async()=>{
    // The RAM's first frame is the memory's second; the program's first page lies before it.
    const FIRST = 0x10000;
    const { run, ram, lending, frames, placed, borrowing } = await lendingOver(0x70000, 0x30000);
    tableIn(ram)[1] = -FIRST;
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset + FIRST,
        base: FIRST, frames, lost: unexpected });
    const borrower = createBorrower(lending, placed, borrowing);
    ram.fill(7, 0x40, 0x50);
    const slot = lender.lend(FIRST + 0x40, 16);
    assert.ok(slot >= 0, JSON.stringify(lender.diagnostics()));
    lender.claim(FIRST + 0x40, 16);
    ram.fill(0, 0x40, 0x50);
    const bytes = new Uint8Array(16);
    assert.ok(borrower.lends.copyInto(slot, bytes));
    assert.deepEqual([...bytes], new Array(16).fill(7), 'as lent');
});

// An entry's reasons say whether its delta still places it (Cellar's `frame-table.js`): one
// with a page closed lies where it did, one out or trimmed does not, one not mapped has none.
test('a range beside a closed page is lent where it lies; none in a frame not mapped, out or'
    + ' trimmed', async()=>{
    const { ram, lender, read } = await pair(0x40000 + 0x40000, 0x40000);
    const table = new Int32Array(ram.buffer, ram.byteOffset + 0x40000, 0x10000);
    // Frames 1 and 2 lie one after another in the third and the fourth, frame 1 with a page
    // the program never committed: its vertices were read as zeros.
    table[1] = 0x10000 | FRAME_CHECK | FRAME_CLOSED;
    table[2] = 0x10000;
    ram.fill(7, 0x20040, 0x20050);
    ram.fill(8, 0x2fff8, 0x30008);
    const slot = lender.lend(0x10040, 16);
    assert.ok(slot >= 0);
    assert.deepEqual(read(slot, 0x10040), new Array(16).fill(7));
    const across = lender.lend(0x1fff8, 16);
    assert.deepEqual(read(across, 0x1fff8), new Array(16).fill(8), 'and into the next');
    for (const [why, bits] of /** @type {[string, number][]} */ ([['not mapped', FRAME_CHECK],
        ['out', FRAME_CHECK | FRAME_OUT], ['trimmed', FRAME_CHECK | FRAME_TRIMMED],
        ['closed and out', FRAME_CHECK | FRAME_CLOSED | FRAME_OUT]]))
    {
        table[1] = 0x10000 | bits;
        assert.equal(lender.lend(0x10040, 16), -1, why);
        assert.equal(lender.lend(0xfff8, 16), -1, `into a frame ${why}`);
    }
    assert.ok(lender.lend(0x40, 16) >= 0, 'a frame without CHECK is lent');
});

test('a lend in a frame closed since is claimed where it lies', async()=>{
    const { ram, lender, read } = await pair(0x30000 + 0x40000, 0x30000);
    const table = tableIn(ram);
    table[1] = 0x10000;
    ram.fill(7, 0x20040, 0x20050);
    const slot = lender.lend(0x10040, 16);
    assert.ok(slot >= 0);
    // The program closes a page of it: the entry keeps its delta, with CHECK and why.
    table[1] = 0x10000 | FRAME_CHECK | FRAME_CLOSED;
    lender.claim(0x10000, 0x10000);
    ram.fill(0, 0x20040, 0x20050);
    assert.deepEqual(read(slot, 0x10040), new Array(16).fill(7), 'stashed as lent');
    assert.equal(lender.diagnostics().stashed, 1);
});

test('memory past 4 GiB is lent and claimed in its own frames, not in those of its low dword',
    async()=>{
        // A table of three spans of 4 GiB, after RAM of four frames.
        const FRAMES = 0x20000;
        const FAR = 2 ** 32;
        const { ram, lender, borrower } = await pair(0x40000 + FRAMES * 4, 0x40000, undefined,
            { frameCount: FRAMES });
        const table = new Int32Array(ram.buffer, ram.byteOffset + 0x40000, FRAMES);
        table.fill(FRAME_CHECK);
        // The frames at 4 GiB lie in RAM's third and fourth, those at 0 in the first two; an
        // entry's delta is mod 2^32, where 4 GiB is 0.
        table[0] = table[1] = 0;
        table[0x10000] = table[0x10001] = 0x20000;
        /** The place of a far address in the run's memory. @param {number} address */
        const at = address=>ram.byteOffset + address - FAR + 0x20000;
        ram.fill(5, 0x0ff8, 0x1008);
        ram.fill(9, 0x20ff8, 0x21008);
        // Told where it lies, a far lend is told its own frames.
        const slot = lender.lend(FAR + 0x0ff8, 16);
        assert.ok(slot >= 0);
        assert.equal(lender.reader.reads(FAR + 0x0ff8, 16), slot);
        assert.equal(lender.reader.reads(0x0ff8, 16), -1, 'its low dword\'s memory is not lent');
        lender.claim(0x0ff8, 16);
        assert.ok(lender.readsInPlace(slot), 'nor does a claim there reach it');
        lender.claim(FAR + 0x0ff8, 16);
        assert.ok(!lender.readsInPlace(slot), 'one of its own does');
        ram.fill(0, 0x20ff8, 0x21008);
        /** @type {number[]} */
        const seen = [];
        borrower.lends.borrow(slot, (bytes, offset, length)=>{
            seen.push(...bytes.subarray(offset, offset + length));
        });
        assert.deepEqual(seen, new Array(16).fill(9), 'stashed as lent');

        assert.equal(placeOf(new Uint8Array(ram.buffer), ram.byteOffset + 0x40000, 0, FAR + 16, 16,
            4, FRAMES) + ram.byteOffset, at(FAR + 16));
        const runs = new NumberList();
        lender.pieces(FAR + 0xfff0, 0x20, runs);
        assert.deepEqual([runs.length, runs.at(0), runs.at(1)], [2, FAR + 0xfff0, 0x20]);
        // Not mapped, past the space, and across its end.
        assert.equal(lender.lend(FAR + 0x20000, 16), -1);
        assert.equal(lender.lend(2 * FAR, 16), -1);
        assert.equal(lender.lend(2 * FAR - 8, 16), -1);
        assert.equal(lender.reader.reads(2 * FAR, 16), -1);
    });

test('8-byte entries of a memory64 place a span past 4 GiB, and a span across frames apart is'
    + ' none', ()=>{
    // The table at 0: frame 3 of the space at 6 GiB, frame 4 right after it, frame 5 elsewhere.
    const memory = new Uint8Array(new ArrayBuffer(0x10000 * 8));
    const table = new BigInt64Array(memory.buffer, 0, 0x10000);
    const place = 6 * 2 ** 30;
    table[3] = BigInt(place - 3 * 0x10000);
    table[4] = BigInt(place - 3 * 0x10000);
    table[5] = BigInt(2 * place - 5 * 0x10000);
    assert.equal(placeOf(memory, 0, 0, 3 * 0x10000 + 16, 0x10000, 8), place + 16);
    assert.equal(placeOf(memory, 0, 0, 4 * 0x10000 + 16, 0x10000, 8), -1, 'frames apart');
    table[3] |= BigInt(FRAME_CHECK);
    assert.equal(placeOf(memory, 0, 0, 3 * 0x10000 + 16, 16, 8), -1, 'a frame with CHECK');
});

test('a frame out on the disk is told from one the program does not have', ()=>{
    for (const entryBytes of [4, 8])
    {
        const memory = new Uint8Array(new ArrayBuffer(0x10000 * 8));
        const set = (/** @type {number} */ frame, /** @type {number} */ bits)=>{
            if (entryBytes === 8)
            {
                new BigInt64Array(memory.buffer)[frame] = BigInt(bits);
            }
            else
            {
                new Int32Array(memory.buffer)[frame] = bits;
            }
        };
        set(4, FRAME_CHECK | FRAME_OUT);
        set(5, FRAME_CHECK | FRAME_CLOSED | FRAME_TRIMMED);
        set(6, FRAME_CHECK);
        const out = (/** @type {number} */ address, /** @type {number} */ length)=>
            putOutOf(memory, 0, address, length, entryBytes);
        assert.deepEqual([3, 4, 5, 6].map(frame=>out(frame * 0x10000 + 16, 16)),
            [false, true, true, false]);
        assert.equal(out(0x3fff8, 16), true, 'reaching into one');
        assert.equal(out(0x3fff0, 16), false, 'ending before it');
        assert.equal(putOutOf(memory, -1, 4 * 0x10000, 16, entryBytes), false, 'no table');
    }
});

test('looking where an address lies makes no view of the table, and a table of another width at a'
    + ' place given back is read as its own', async()=>{
    const memory = new Uint8Array(new ArrayBuffer(0x10000 * 8));
    new Int32Array(memory.buffer)[3] = 0x20000;
    let sum = 0;
    const look = ()=>{
        for (let k = 0; k < 20_000; k++)
        {
            // Kept whole and small: a number past 31 bits is made on the heap.
            sum = sum + placeOf(memory, 0, 0, 3 * 0x10000 + (k & 0xff), 16) & 0xffffff;
        }
    };
    look();
    const bytes = await settledBytes(look, 40_000);
    assert.ok(bytes <= 40_000, `${bytes / 20_000} bytes a look`);
    assert.ok(sum > 0);
    new BigInt64Array(memory.buffer)[3] = BigInt(6 * 2 ** 30);
    assert.equal(placeOf(memory, 0, 0, 3 * 0x10000, 16, 8), 6 * 2 ** 30 + 3 * 0x10000);
    memory.fill(0);
    new Int32Array(memory.buffer)[3] = 0x10000;
    assert.equal(placeOf(memory, 0, 0, 3 * 0x10000, 16), 4 * 0x10000);
});

test('a lend refused is counted by why: not in the memory',
    async()=>{
        const { lender } = await pair(24 << 20);
        assert.equal(lender.lend((24 << 20) - 8, 16), -1);
        // A lend takes no room of the stash, only a claim's copy does: lends whose
        // lengths add up past the stash are all lent.
        assert.ok(lender.lend(0, 12 << 20) >= 0);
        assert.ok(lender.lend(12 << 20, 8 << 20) >= 0);
        const figures = lender.diagnostics();
        assert.deepEqual([figures.unplaced, figures.tooLong, figures.noSlot, figures.unpinned],
            [1, 0, 0, 0]);
    });

test('a lend made ahead that no one room of the stash holds has its room in pieces, and is refused'
    + ' where the stash has less free than it', async()=>{
    const { lender, read } = await pair(40 << 20);
    // The stash filled by the copies of 16 claimed lends of 1 MiB, every other one
    // read: 8 MiB free, in rooms of 1 MiB.
    const kept = [];
    for (let at = 0; at < 16; at++)
    {
        kept.push(lender.lend(at << 20, 1 << 20));
    }
    assert.ok(kept.every(lend=>lend >= 0));
    for (let at = 0; at < 16; at++)
    {
        lender.claim(at << 20, 1);
    }
    for (let at = 1; at < 16; at += 2)
    {
        read(kept[at], at << 20);
    }
    assert.ok(lender.lend(16 << 20, 3 << 20, 'other', true) >= 0);
    assert.deepEqual([lender.diagnostics().pieced, lender.diagnostics().aheadRoomless], [1, 0]);
    assert.equal(lender.lend(20 << 20, 6 << 20, 'other', true), -1, 'to be fenced');
    assert.deepEqual([lender.diagnostics().pieced, lender.diagnostics().aheadRoomless], [1, 1]);
});

test('a claim whose copy finds no room sends the batch and waits for the read', async()=>{
    /** @type {() => void} */
    let send = ()=>{};
    let sent = 0;
    const { lender, borrower } = await pair(40 << 20, -1, ()=>{
        sent++;
        send();
    });
    // The stash filled by the copy of one claimed lend, not read.
    const full = lender.lend(0, STASH_BYTES - 4096);
    assert.ok(full >= 0);
    assert.equal(lender.claim(0, 1), true);
    assert.equal(sent, 0, 'its copy found room');
    const big = lender.lend(16 << 20, 20 << 20, 'texels');
    assert.ok(big >= 0, 'longer than the stash: lent');
    assert.equal(lender.reader.kindOf(lender.reader.reads(16 << 20, 4096)), 'texels',
        'read in place');
    // The batch sent, the played side reads it: here, as the claim asks for it.
    send = ()=>assert.ok(borrower.lends.borrow(big, ()=>{}));
    assert.equal(lender.claim(16 << 20, 4096), true);
    assert.equal(sent, 1, 'the batch sent before the claim waited');
    assert.equal(lender.reader.reads(16 << 20, 4096), -1, 'done: read in place no more');
});

test('a lend made ahead holds its copy\'s room from the lend: with the stash full of copies not'
    + ' read, its claim waits for no read, and the played side reads it as it was', async()=>{
    /** The lends the played side reads when the batch is sent. @type {number[]} */
    const batch = [];
    let sent = 0;
    const { ram, lender, read } = await pair(40 << 20, -1, ()=>{
        sent++;
        batch.splice(0).forEach(lend=>read(lend, 0));
    });
    ram.fill(7, 32 << 20, (32 << 20) + 4096);
    const ahead = lender.lend(32 << 20, 4096, 'other', true);
    assert.ok(ahead >= 0);
    // Calls' own lends claimed and not read fill the stash; the played side reads them
    // once a claim waits, as a sent batch is read. The lend made ahead it never reads.
    for (const [address, length] of [[0, STASH_BYTES - 4096], [24 << 20, 4096]])
    {
        const lend = lender.lend(address, length);
        assert.ok(lend >= 0);
        batch.push(lend);
        assert.equal(lender.claim(address, length), true);
    }
    const waits = sent;
    assert.equal(lender.claim(32 << 20, 4096), true);
    assert.equal(sent, waits, 'its claim waited for no read');
    ram.fill(9, 32 << 20, (32 << 20) + 4096);
    assert.ok(read(ahead, 32 << 20).every(byte=>byte === 7), 'read as it was at the lend');
    assert.equal(lender.diagnostics().aheadRoomless, 0);
});

test('a lend made ahead that finds no room in the stash is refused, and counted', async()=>{
    const { lender } = await pair(40 << 20);
    assert.ok(lender.lend(0, STASH_BYTES, 'other', true) >= 0, 'the whole stash its room');
    assert.equal(lender.lend(24 << 20, 4096, 'other', true), -1, 'to be fenced');
    assert.equal(lender.diagnostics().aheadRoomless, 1);
    assert.equal(lender.reader.reads(24 << 20, 4096), -1);
});

test('a claim inside an open record over a lend not sent whose copy finds no room is said lost'
    + ' at once; one over a lend sent waits for its read', async()=>{
    /** @type {string[]} */
    const lost = [];
    let open = false;
    /** @type {() => void} */
    let send = ()=>{};
    const { lender, borrower } = await pair(40 << 20, -1, ()=>send(),
        { lost: detail=>void lost.push(detail), recordOpen: ()=>open });
    // The stash filled by the copy of one claimed lend, not read.
    assert.ok(lender.lend(0, STASH_BYTES - 4096) >= 0);
    assert.equal(lender.claim(0, 1), true);
    const unsent = lender.lend(24 << 20, 8192);
    assert.ok(unsent >= 0);
    open = true;
    const { waited } = lender.diagnostics();
    assert.equal(lender.claim(24 << 20, 8192), false, 'not safe: the lend still reads it');
    assert.equal(lender.diagnostics().waited, waited, 'waited for no read that cannot come');
    assert.equal(lost.length, 1);
    assert.match(lost[0], /open record/);
    // Sent, its read comes: the claim waits for it as any.
    lender.sent();
    send = ()=>assert.ok(borrower.lends.borrow(unsent, ()=>{}));
    assert.equal(lender.claim(24 << 20, 8192), true);
    assert.equal(lost.length, 1);
    assert.equal(lender.reader.reads(24 << 20, 8192), -1);
});

test('a claim inside an open record made to be owed waits for the record\'s end, and then for'
    + ' the read', async()=>{
    let open = false;
    let sends = 0;
    /** @type {() => void} */
    let send = ()=>{};
    const { ram, lender, borrower } = await pair(40 << 20, -1, ()=>{
        sends++;
        send();
    }, { recordOpen: ()=>open });
    assert.ok(lender.lend(0, STASH_BYTES - 4096) >= 0);
    assert.equal(lender.claim(0, 1), true);
    ram.fill(7, 24 << 20, (24 << 20) + 8192);
    const unsent = lender.lend(24 << 20, 8192);
    const fits = lender.lend(26 << 20, 64);
    open = true;
    lender.claimAtEnd(24 << 20, 8192);
    lender.claimAtEnd(26 << 20, 64);
    assert.equal(sends, 0, 'nothing can be sent inside the record');
    assert.equal(lender.reader.reads(24 << 20, 8192), unsent, 'the one with no room is owed');
    assert.equal(lender.reader.reads(26 << 20, 64), -1, 'the one with room is copied at once');
    open = false;
    /** @type {number[]} */
    let seen = [];
    send = ()=>assert.ok(borrower.lends.borrow(unsent, (bytes, offset, length)=>{
        seen = [...bytes.subarray(offset, offset + length)];
    }));
    lender.recordEnded();
    assert.equal(sends, 1);
    assert.equal(seen.length, 8192);
    assert.ok(seen.every(byte=>byte === 7), 'read as it was lent');
    assert.equal(lender.reader.reads(24 << 20, 8192), -1, 'safe to write over');
    lender.recordEnded();
    assert.equal(sends, 1, 'owed once');
    assert.ok(fits >= 0);
});

test('a lend stashed at once inside an open record owes the older one over it that has no room',
    async()=>{
        let open = false;
        const { ram, lender, borrower, read } = await pair(40 << 20, -1,
            ()=>assert.ok(borrower.lends.borrow(older, ()=>{})), { recordOpen: ()=>open });
        assert.ok(lender.lend(0, STASH_BYTES - 8192, 'other', true) >= 0);
        const at = 24 << 20;
        ram.fill(7, at, at + 65536);
        const older = lender.lend(at, 65536);
        open = true;
        const stashed = lender.lend(at + 4096, 4096, 'dynamic', false, true);
        assert.ok(stashed >= 0);
        assert.equal(lender.reader.reads(at, 65536), older);
        open = false;
        lender.recordEnded();
        assert.equal(lender.reader.reads(at, 65536), -1, 'read before the program goes on');
        ram.fill(9, at, at + 65536);
        assert.ok(read(stashed, at + 4096).every(byte=>byte === 7));
    });

test('the page reader answers what reads a range in place by guest address, and claims it',
    async()=>{
        const { ram, lender, read } = await pair(0x30000 + 0x40000, 0x30000);
        const table = tableIn(ram);
        table[1] = 0x10000;
        table[2] = -0x10000;
        const lend = lender.lend(0x10040, 16, 'dynamic');
        assert.equal(lender.reader.reads(0x10000, 4096), lend);
        assert.equal(lender.reader.kindOf(lend), 'dynamic');
        assert.equal(lender.reader.reads(0x20000, 4096), -1, 'the frame it was swapped with');
        assert.equal(lender.reader.reads(0x0f000, 0x2000), lend, 'over frames apart');
        assert.equal(lender.reader.claim(0x10000, 4096), true);
        assert.equal(lender.reader.reads(0x10000, 4096), -1, 'stashed: read in place no more');
        assert.equal(read(lend, 0x10040).length, 16);
        lender.close();
        assert.equal(lender.reader.closed(), true);
        assert.equal(lender.reader.reads(0x10000, 4096), -1);
    });

test('the played side sees a place whole, though its thread sees the memory short', async()=>{
    const { ram, lending, placed, borrowing } = await lendingOver(1 << 16);
    ram.set([5, 6, 7], 0x200);
    const { memory, goStale } = staleMemory(/** @type {WebAssembly.Memory} */ (lending.memory));
    const from = ram.byteOffset;
    const borrower = createBorrower({ ...lending, memory }, placed, borrowing, unexpected, from);
    goStale();
    const at = from + 0x200;
    assert.deepEqual([...borrower.memory(at + 3).subarray(at, at + 3)], [5, 6, 7]);
    goStale();
    assert.deepEqual([...borrower.past(0x203).subarray(0x200, 0x203)], [5, 6, 7]);
    const { memory: seen } = borrower;
    goStale();
    assert.equal(seen(at), seen(at + 3), 'one that reaches is kept, the memory not asked');
    assert.throws(()=>borrower.memory(2 ** 33), RangeError, 'never one cut short');
    borrower.close();
});

test('in a bottle of 256 MB, whose stash is a share of it, the largest lend is read where it lies,'
    + ' and one that must be copied at once is refused, to be fenced', async()=>{
    const MIB = 1 << 20;
    const run = await createMemory({ memory: { hot: 256 * MIB } });
    const lending = placeLending(run);
    assert.equal(lending.stash, 4 * MIB);
    const length = 16 * MIB;
    const at = run.place(length);
    const ram = new Uint8Array(run.memory.buffer, at, length);
    const lender = createLender({ lending, identity: run.identity, ramAt: at, ramBytes: length,
        lost: unexpected });
    const borrower = createBorrower(lending, address=>at + address, openMemory(run.memory));
    ram[0] = 3;
    ram[length - 1] = 5;
    for (const ahead of [false, true])
    {
        const slot = lender.lend(0, length, 'level', ahead);
        assert.ok(slot >= 0, `ahead ${ahead}`);
        const seen = new Uint8Array(length);
        assert.ok(borrower.lends.copyInto(slot, seen));
        assert.deepEqual([seen[0], seen[length - 1]], [3, 5]);
        assert.ok(lender.settled(slot));
    }
    assert.equal(lender.lend(0, length, 'level', false, true), -1);
    assert.ok(lender.lend(0, 4 * MIB, 'level', false, true) >= 0, 'one the stash holds');
});

test('the roots of a thread read the memory through one view, that of the root that needed most',
    async()=>{
        const { ram, lending, placed, borrowing, run } = await lendingOver(1 << 16);
        const other = placeLending(run, STASH_BYTES);
        const from = ram.byteOffset;
        const idle = createBorrower(lending, placed, borrowing, unexpected, from);
        const busy = createBorrower(other, placed, borrowing, unexpected, from);
        const [whole, past] = [idle.memory(16), idle.past(16)];
        const { buffer } = whole;
        /** @type {WebAssembly.Memory} */ (lending.memory).grow(16);
        const { byteLength } = /** @type {WebAssembly.Memory} */ (lending.memory).buffer;
        assert.ok(byteLength > buffer.byteLength);
        const longer = busy.memory(byteLength);
        assert.equal(longer.byteLength, byteLength);
        assert.ok(idle.past(16).buffer === longer.buffer, 'one that asked for none is off the old');
        assert.ok(idle.memory(16) === longer && longer !== whole, 'the idle one\'s is it too');
        const further = busy.past(byteLength - from);
        assert.ok(idle.past(16) === further && further.buffer !== past.buffer);
        assert.ok(further.buffer === longer.buffer, 'one buffer for both');
        idle.close();
        assert.throws(()=>idle.close(), /closed/);
        assert.ok(busy.memory(16) === longer && busy.past(16) === further, 'the other reads on');
        busy.close();
        // Nobody reads: the next begins with a view of its own.
        const third = placeLending(run, STASH_BYTES);
        const later = createBorrower(third, placed, borrowing, unexpected, from);
        assert.ok(later.memory(16) !== longer && later.past(16) !== further);
        later.close();
    });

test('a frame whose bytes lie past 2 GiB of the memory is placed there, not below its first byte',
    ()=>{
        // The table alone: an entry's upper half has its sign bit set, and nothing is read there.
        const frames = 8;
        const table = new Int32Array(new SharedArrayBuffer(frames * 4));
        const memory = new Uint8Array(table.buffer);
        /** @param {number} address @param {number} length */
        const place = (address, length)=>placeOf(memory, 0, 0, address, length, 4, frames);
        table[1] = table[2] = 0x90000000;
        table[3] = 0x90010000;
        table[4] = 0xffff0000;
        assert.equal(deltaAt(table, 1), 0x90000000);
        assert.equal(place(0x10010, 16), 0x90010010);
        assert.equal(place(0x1fff0, 32), 0x9001fff0, 'over two frames together');
        assert.equal(place(0x2fff0, 32), -1, 'over two apart');
        assert.equal(deltaAt(table, 4), 0xffff0000);
        assert.equal(place(0x40010, 16), 0x30010, 'a frame lying below its address: mod 2^32');
        table[1] = 0x90000000 | FRAME_CHECK;
        assert.equal(place(0x10010, 16), -1, 'one not to be read');
        assert.equal(deltaAt(table, 1), 0x90000000, 'whose delta is without its bits');
    });
