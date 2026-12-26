/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
    KEPT_BYTES, KEPT_FRAMES, WATCHED_RANGES, createKeptRanges, keptLooks, localKeep, playedKeep,
    recordedKeep,
} from './kept-ranges.js';
import { GuestSpan } from '../internal/guest-span.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { lendingOver } from '../remote/lending.fixture.js';
import { createWriteStamps } from '../remote/write-stamps.js';

const port = portOver(new Uint8Array(0x10000));
const AT = 0x4000;
const LENGTH = 12;

/** A side whose write watch is told by hand which ranges were written. */
const side = ()=>{
    /** @type {Set<number>} */
    const written = new Set();
    let taken = 0;
    const keep = createKeptRanges(port, ()=>{
        taken++;
        return false;
    }, address=>({
        take: at=>(written.delete(at) ? [at >>> 12] : []),
        address,
    }));
    return { keep, write: (/** @type {number} */ at)=>written.add(at), taken: ()=>taken };
};

test('a range is watched from its first ask, and a copy made after that look is handed',
    ()=>{
        const { keep } = side();
        const before = keptLooks();
        assert.equal(keep.stillAt('indices', AT, LENGTH, before), null,
            'a range not watched yet is not known unwritten');
        assert.equal(keep.stillAt('indices', AT, LENGTH, before), 'written',
            'a copy made before the watch began is not known to be the bytes');
        assert.equal(keep.stillAt('indices', AT, LENGTH, keptLooks()), 'handed',
            'a copy made after it, unwritten since, is handed: no draw keeps it yet');
    });

test('a range kept from a handed copy is named by address until it is written', ()=>{
    const { keep, write, taken } = side();
    keep.stillAt('indices', AT, LENGTH, 0);
    const records = new Uint8Array(24).fill(7);
    const handed = keep('indices', AT, LENGTH, { at: AT, copy: records, from: 8 });
    assert.equal(handed.bytes, records, 'the records holding the copy, not a view made of them');
    assert.equal(handed.at, 8, 'the range\'s bytes from where the record\'s copy begins');
    assert.equal(taken(), 0, 'a ring draw is not looked at');
    assert.equal(keep.stillAt('indices', AT, LENGTH, keptLooks()), 'kept');
    assert.equal(keep('indices', AT, LENGTH, { at: AT, from: 0 }).bytes, null);
    write(AT);
    const since = keptLooks();
    assert.equal(keep.stillAt('indices', AT, LENGTH, since), 'written');
    assert.equal(keep.stillAt('indices', AT, LENGTH, since), 'written',
        'a copy made before the write was found is still not the bytes');
    assert.equal(keep.stillAt('indices', AT, LENGTH, keptLooks()), 'handed',
        'the range written is kept again only from a copy handed');
});

test('a side with no write watch never names a range by address', ()=>{
    const keep = createKeptRanges(port, ()=>false);
    keep.stillAt('indices', AT, LENGTH, 0);
    assert.equal(keep.stillAt('indices', AT, LENGTH, keptLooks()), null);
});

test('past their bytes the least recently drawn ranges go, and only then', ()=>{
    const keep = createKeptRanges(port, ()=>false);
    const quarter = KEPT_BYTES / 4;
    /** @type {number[]} */
    const dropped = [];
    /** @param {number} address */
    const draw = address=>{
        const entry = keep('indices', address, quarter);
        entry.drop ??= range=>dropped.push(range.address);
    };
    for (const address of [0, 1, 2, 3, 0, 1, 2, 3])
    {
        draw(address);
    }
    assert.deepEqual(dropped, [], 'ranges that fit their bytes are all kept');
    draw(0);
    draw(4);
    assert.deepEqual(dropped, [1], 'the range drawn longest ago goes, not one drawn again');
    draw(5);
    draw(6);
    assert.deepEqual(dropped, [1, 2, 3]);
});

test('a range is its kind, address and length: one let go is not found again', ()=>{
    const keep = createKeptRanges(port, ()=>false);
    const quarter = KEPT_BYTES / 4;
    /** @type {string[]} */
    const dropped = [];
    /** @param {string} kind @param {number} address @param {number} length */
    const draw = (kind, address, length)=>{
        const entry = keep(kind, address, length);
        entry.drop ??= ()=>dropped.push(`${kind} ${address} ${length}`);
        return entry;
    };
    const indices = draw('indices', 0, quarter);
    const vertices = draw('v', 0, quarter);
    assert.notEqual(vertices, indices, 'another kind at the address is its own');
    assert.equal(draw('indices', 0, quarter), indices);
    // Two more of a kind at the address, then two elsewhere: the two drawn longest ago go.
    draw('indices', 0, quarter - 4);
    draw('indices', 0, quarter - 8);
    draw('indices', 0x10000, quarter);
    draw('indices', 0x20000, quarter);
    assert.deepEqual(dropped, [`v 0 ${quarter}`, `indices 0 ${quarter}`]);
    assert.notEqual(draw('v', 0, quarter), vertices, 'a range let go is kept anew');
    assert.notEqual(draw('indices', 0, quarter), indices);
    assert.deepEqual(dropped.slice(2), [`indices 0 ${quarter - 4}`, `indices 0 ${quarter - 8}`],
        'each pushing out the next drawn longest ago');
});

test('a new range is kept in a record long let go, with nothing of the range it held', ()=>{
    const keep = createKeptRanges(port, ()=>true);
    const half = KEPT_BYTES / 2;
    /** @type {Map<any, number>} */
    const letGo = new Map();
    let taken = 0;
    for (let k = 0; k < 400; k++)
    {
        const entry = keep('indices', k * 4, half);
        assert.equal(entry.address, k * 4);
        assert.equal(entry.bytes, entry, 'its bytes are read at its own address');
        assert.deepEqual([entry.buffer, entry.drop, entry.watch, entry.stale, entry.min, entry.max],
            [null, null, undefined, false, 0, 0], 'nothing of the range before');
        const since = letGo.get(entry);
        if (since !== undefined)
        {
            taken++;
            assert.ok(k - since > 32, 'a draw of 32 ranges still reads the first it kept');
        }
        Object.assign(entry, { buffer: {}, watch: 7, stale: true, min: 3, max: 9 });
        entry.drop = range=>letGo.set(range, k);
    }
    assert.ok(taken > 300, `${taken} of 400 were kept in a record let go`);
});

test('ranges by the thousand are each found by kind, address and length, as a plain list has '
    + 'them', ()=>{
    const keep = createKeptRanges(port, ()=>false);
    /** Drawn longest ago first. @type {Map<string, any>} */
    const model = new Map();
    let held = 0;
    let seed = 7;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 16) % below;
    };
    let found = 0;
    for (let step = 0; step < 40_000; step++)
    {
        const kind = next(2) === 0 ? 'v' : 'indices';
        const address = (next(3000) * 4096 + next(3)) >>> 0;
        const length = 8192 + next(2) * 4096;
        const key = `${kind} ${address} ${length}`;
        const entry = keep(kind, address, length);
        const known = model.get(key);
        if (known)
        {
            found++;
            assert.equal(entry.mark, known, `step ${step}: ${key}`);
            model.delete(key);
        }
        else
        {
            entry.mark = { step };
            held += length;
        }
        model.set(key, entry.mark);
        for (const [oldest] of model)
        {
            if (held <= KEPT_BYTES)
            {
                break;
            }
            held -= Number(oldest.split(' ')[2]);
            model.delete(oldest);
        }
    }
    assert.ok(model.size > 2000 && found > 3000, `${model.size} kept, ${found} found again`);
});

test('a program whose lists move every frame has them kept with nothing made', async()=>{
    const keep = createKeptRanges(port, ()=>true);
    const length = KEPT_BYTES / 1024;
    let at = 0;
    const draws = ()=>{
        for (let k = 0; k < 2000; k++)
        {
            at = (at + 0x3000) & 0x3ffffff;
            keep('indices', at, length);
        }
    };
    for (let k = 0; k < 10; k++)
    {
        draws();
    }
    const made = await bytesMadeIn('opengl/kept-ranges.js', draws, { windows: 5, interval: 128 });
    assert.ok(made / 2000 < 8, `${(made / 2000).toFixed(1)} bytes a range new to the list`);
});

test('ranges watched past the bytes watched, each new one in a record another let go, are '
    + 'each watched from their own first ask, by their own watch', ()=>{
    const length = KEPT_BYTES / 8;
    const keep = createKeptRanges(port, ()=>false, address=>({
        take: (/** @type {number} */ at)=>{
            assert.equal(at, address, 'a range looked at through its own watch');
            return [];
        },
    }));
    for (let i = 0; i < 40; i++)
    {
        const at = AT + i * length;
        const before = keptLooks();
        assert.equal(keep.stillAt('indices', at, length, before), null, `range ${i}: new`);
        assert.equal(keep.stillAt('indices', at, length, before), 'written',
            `range ${i}: a copy from before its watch began is not its bytes`);
        assert.equal(keep.stillAt('indices', at, length, keptLooks()), 'handed', `range ${i}`);
    }
});

test('past the ranges watched the one asked longest ago goes, however few its bytes', ()=>{
    const { keep } = side();
    keep.stillAt('indices', AT, LENGTH, 0);
    for (let i = 1; i <= WATCHED_RANGES; i++)
    {
        assert.equal(keep.stillAt('indices', AT + i * 16, LENGTH, 0), null, `range ${i}: new`);
    }
    assert.equal(keep.stillAt('indices', AT, LENGTH, keptLooks()), null,
        'the first range, asked once, was let go: watched anew');
    assert.equal(keep.stillAt('indices', AT + WATCHED_RANGES * 16, LENGTH, keptLooks()),
        'handed', 'the newest is still watched');
});

test('a watched range asked again is the most recently asked: new ones push others out', ()=>{
    const { keep } = side();
    keep.stillAt('indices', AT, LENGTH, 0);
    for (let i = 1; i <= WATCHED_RANGES * 2; i++)
    {
        keep.stillAt('indices', AT + i * 16, LENGTH, 0);
        if (i % (WATCHED_RANGES >> 1) === 0)
        {
            assert.notEqual(keep.stillAt('indices', AT, LENGTH, keptLooks()), null,
                `asked again after ${i} new ranges, the first is still watched`);
        }
    }
});

test('a watched range kept from its copy no longer counts among the ranges watched', ()=>{
    const { keep } = side();
    const records = new Uint8Array(LENGTH);
    for (let i = 0; i < WATCHED_RANGES; i++)
    {
        keep.stillAt('indices', AT + i * 16, LENGTH, 0);
        keep('indices', AT + i * 16, LENGTH, { at: AT + i * 16, copy: records, from: 0 });
    }
    const late = AT + WATCHED_RANGES * 16;
    keep.stillAt('indices', AT - 16, LENGTH, 0);
    keep.stillAt('indices', late, LENGTH, 0);
    assert.equal(keep.stillAt('indices', AT - 16, LENGTH, keptLooks()), 'handed',
        'two ranges watched, far fewer than the most, and neither let go');
});

test('a range written and asked about again through Cellar\'s write stamps asks how many pages'
    + ' changed, never for a list of them, and still finds a write', async()=>{
    const { run, ram } = await lendingOver(1 << 20);
    const stamps = createWriteStamps(run);
    // Lists asked for, by a watch's `take`: one made at every look was a look's garbage.
    let lists = 0;
    /** @param {number} address @param {number} length */
    const watch = (address, length)=>{
        const one = /** @type {import('./kept-ranges.js').RangeWatch} */ (
            stamps.watch(address, length));
        return { take: (/** @type {number} */ from, /** @type {number} */ bytes)=>{
            lists++;
            return one.take(from, bytes);
        }, changed: (/** @type {number} */ from, /** @type {number} */ bytes)=>
            /** @type {NonNullable<typeof one.changed>} */ (one.changed).call(one, from, bytes) };
    };
    const keep = createKeptRanges(port, ()=>false, watch);
    const at = 0x10000;
    keep.stillAt('indices', at, 0x8000, keptLooks());
    for (let n = 0; n < 64; n++)
    {
        stamps.mark(at + (n & 7) * 0x1000, 4);
        keep.stillAt('indices', at, 0x8000, keptLooks());
    }
    assert.equal(lists, 0);
    ram[at + 0x4000] = 1;
    stamps.mark(at + 0x4000, 1);
    assert.equal(keep.stillAt('indices', at, 0x8000, keptLooks()), 'written');
    assert.equal(keep.stillAt('indices', at, 0x8000, keptLooks()), 'handed');
    stamps.close();
    run.close();
});

test('a client range is the span read on either side, also after a draw needed no bytes',
    async()=>{
        const guest = portOver(new Uint8Array(0x10000));
        let tick = 0;
        let lent = true;
        const local = localKeep(guest, ()=>tick);
        const played = playedKeep(guest, ()=>lent);
        const draws = ()=>{
            for (let at = 0; at < 1000; at++)
            {
                tick++;
                lent = true;
                local('v', AT, LENGTH);
                played('v', AT, LENGTH);
                lent = false;
                local('v', AT, LENGTH);
                played('v', AT, LENGTH);
            }
        };
        draws();
        const bytes = await bytesMadeIn('opengl/kept-ranges.js', draws,
            { windows: 5, interval: 128 });
        assert.ok(bytes < 8192, `${bytes} bytes for 1000 writes and reads`);
        for (const keep of [local, played])
        {
            assert.equal(keep('v', AT, LENGTH).bytes, null);
            tick++;
            lent = true;
            const range = keep('v', AT, LENGTH);
            assert.equal(range.bytes, range);
            assert.ok(range.bytes instanceof GuestSpan);
            assert.equal(range.bytes.address, AT);
            assert.equal(range.bytes.guest, guest);
            lent = false;
        }
    });

test('a range kept again is handed the span it was handed before, and lent only once written',
    async()=>{
        /** @type {number[]} */
        const lent = [];
        let written = 0;
        const guest = portOver(new Uint8Array(0x20000));
        const keep = recordedKeep(guest, ()=>({ take: ()=>(written-- > 0 ? [1] : []) }),
            address=>lent.push(address));
        const first = keep('indices', 0x10000, 0x400).bytes;
        assert.ok(first instanceof GuestSpan);
        const keeps = ()=>{
            for (let n = 0; n < 2000; n++)
            {
                keep('indices', 0x10000, 0x400);
            }
        };
        // Warm: what compiling and tiering the loop makes is not the keeps'.
        for (let round = 0; round < 3; round++)
        {
            keeps();
        }
        const bytes = await bytesMadeIn('opengl/kept-ranges.js', keeps, { windows: 5 });
        // A span made at every keep came to 170 KB here.
        assert.ok(bytes < 8192, `${bytes} bytes for 2000 keeps`);
        assert.equal(keep('indices', 0x10000, 0x400).bytes, first);
        assert.deepEqual(lent, [0x10000]);
        written = 1;
        keep('indices', 0x10000, 0x400);
        assert.deepEqual(lent, [0x10000, 0x10000], 'lent again once written');
    });

test('a whole range takes a write tick through the ring and notices a later store', ()=>{
    let tick = 0;
    const keep = createKeptRanges(port, ()=>false, ()=>tick);
    assert.equal(keep.stillAt('i', AT, LENGTH, 0), null);
    assert.equal(keep.stillAt('i', AT, LENGTH, keptLooks()), 'handed');
    keep('i', AT, LENGTH, { at: AT, copy: new Uint8Array(LENGTH), from: 0 });
    assert.equal(keep.stillAt('i', AT, LENGTH, keptLooks()), 'kept');
    tick++;
    assert.equal(keep.stillAt('i', AT, LENGTH, keptLooks()), 'written');
    assert.equal(keep.stillAt('i', AT, LENGTH, keptLooks()), 'handed');
});

test('a range not drawn for so many frames goes, one drawn within them stays', ()=>{
    const keep = createKeptRanges(port, ()=>false);
    /** @type {number[]} */
    const dropped = [];
    const draw = (/** @type {number} */ address)=>{
        const entry = keep('v', address, LENGTH);
        entry.drop = range=>dropped.push(range.address);
        return entry;
    };
    draw(0);
    const often = draw(0x1000);
    for (let frame = 1; frame < KEPT_FRAMES; frame++)
    {
        keep.frame();
        assert.equal(draw(0x1000), often);
    }
    assert.deepEqual(dropped, []);
    assert.deepEqual(keep.figures(), { ranges: 2, bytes: 2 * LENGTH, aged: 0, agedBytes: 0,
        drawnLast: { count: 1, bytes: LENGTH }, older: { count: 1, bytes: LENGTH } });
    keep.frame();
    assert.deepEqual(dropped, [0]);
    assert.deepEqual(keep.figures(), { ranges: 1, bytes: LENGTH, aged: 1, agedBytes: LENGTH,
        drawnLast: { count: 1, bytes: LENGTH }, older: { count: 0, bytes: 0 } });
    assert.equal(draw(0x1000), often);
});

test('both sides keep the same ranges whatever is drawn, by age and by bytes', ()=>{
    let seed = 11;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 16) % below;
    };
    /** @type {Set<number>} */
    const written = new Set();
    /** @type {string[]} */
    let lent = [];
    const recorded = recordedKeep(port,
        address=>({ take: ()=>(written.delete(address) ? [1] : []) }),
        (address, length)=>lent.push(`${address} ${length}`));
    const played = playedKeep(port, (address, length)=>lent.includes(`${address} ${length}`));
    /** What the played side has a copy of. @type {Set<any>} */
    const copies = new Set();
    let bound = 0;
    for (let frame = 0; frame < 2000; frame++)
    {
        // The ranges drawn drift, so that some rest for longer than they are kept.
        for (let draws = next(12); draws > 0; draws--)
        {
            const at = (next(40) + (frame >> 5) % 60) * 0x1000;
            const length = (1 + at / 0x1000 % 7) << (frame % 500 < 60 ? 20 : 8);
            if (next(8) === 0)
            {
                written.add(at);
            }
            lent = [];
            recorded('v', at, length);
            const range = played('v', at, length);
            if (range.bytes)
            {
                copies.add(range);
                range.drop = gone=>copies.delete(gone);
            }
            bound += range.bytes ? 0 : 1;
            assert.ok(copies.has(range), `frame ${frame}: a range named and not there`);
        }
        recorded.frame();
        played.frame();
        assert.deepEqual(recorded.figures(), played.figures(), `frame ${frame}`);
    }
    assert.ok(bound > 1000 && played.figures().aged > 100, `${bound} bound`);
});
