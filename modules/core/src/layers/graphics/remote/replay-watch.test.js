/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The recorder's gate for buffers it lends by what a write watch (`watchWrites`)
 * says was written, beside the same recorder lending every range a draw reads:
 * seeded runs of stores, locks and draws over dynamic buffers that share pages,
 * played through both over the program's memory read in place. What each played
 * draw reads is what the program left in its memory, on both paths, and the
 * watched one lends no more than the other.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { serveWhileWaiting } from '@bottlify/cellar';
import { deviceRooms } from '../../cache/testing.fixture.js';
import { playedDirect3D, recordedDirect3D } from './direct3d.js';
import { carriedTo, nothingWrittenBack } from './ring-fixtures.js';
import { D3D_OK } from '../d3d9/constants.js';
import { sharedGuest } from './lending.fixture.js';
import { STASH_BYTES } from './lending.js';
import { lendPlay, lendTally } from './lend-tally.js';
import { WRITTEN_SPANS, unsentOf, writtenSpans } from '../webgpu/internal/changed.js';
import { testSpanSets } from '../../../system/byte-spans.fixture.js';

/** A seeded generator. @param {number} seed */
function random(seed){
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
}

/**
 * A root with buffers and a draw that reads a range of one: the recorded side
 * tells the recording what it draws from (`drawsFrom`) where the buffers are
 * dynamic, the played side reads the program's memory where it lies.
 *
 * @param {Uint8Array[][]} seen  the played draws' bytes, pushed to the last list
 * @param {boolean} [dynamic]
 */
const toy = (seen, dynamic = true)=>(/** @type {any} */ services)=>{
    const played = services.backend !== undefined;
    return {
        /** @param {number} length @param {{ buffer?: any }} out */
        CreateBuffer(length, out){
            const base = services.allocate(length);
            out.buffer = {
                base,
                length,
                /** @param {number} offset @param {number} size @param {{ pBits?: number }} locked @param {number} flags */
                Lock(offset, size, locked, flags){
                    void size;
                    void flags;
                    locked.pBits = base + offset;
                    return D3D_OK;
                },
                Unlock: ()=>D3D_OK,
            };
            return D3D_OK;
        },
        /** @param {any} buffer @param {number} from @param {number} to */
        Draw(buffer, from, to){
            if (played)
            {
                seen[seen.length - 1].push(services.guest.snapshot(buffer.base + from, to - from)
                    .slice());
            }
            else if (dynamic)
            {
                services.drawsFrom?.(buffer, from, to);
            }
            return D3D_OK;
        },
    };
};

/**
 * The engine's write watch as the recorder is promised it: each watch takes
 * the pages written since its own last look at them.
 */
function watches(){
    /** @type {Set<{ first: number, last: number, dirty: Set<number> }>} */
    const all = new Set();
    return {
        /** A store of the program's. @param {number} address @param {number} length */
        stored(address, length){
            for (const watch of all)
            {
                for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
                {
                    if (page >= watch.first && page <= watch.last)
                    {
                        watch.dirty.add(page);
                    }
                }
            }
        },
        /** @param {number} address @param {number} length */
        watchWrites(address, length){
            const watch = { first: address >>> 12, last: (address + length - 1) >>> 12,
                dirty: new Set() };
            all.add(watch);
            return { sets: testSpanSets,
                /** @param {number} from @param {number} bytes */
                take(from, bytes){
                    const pages = [];
                    for (let page = Math.max(watch.first, from >>> 12);
                        page <= Math.min(watch.last, (from + bytes - 1) >>> 12); page++)
                    {
                        if (watch.dirty.delete(page))
                        {
                            pages.push(page);
                        }
                    }
                    return pages;
                },
            };
        },
    };
}

/**
 * One seeded run through a recorder, watched or not: what its played draws
 * read and what the program's memory held for each, the bytes compared and
 * the bytes unlocks sent. A program writes buffers that are not dynamic only
 * under a lock, a few stores at a time.
 *
 * @param {number} seed @param {boolean} watched @param {boolean} [dynamic]
 * @param {((step: number) => number) | null} [checking]  the draw check's switch at each step
 *     (`checkDraws`): how many times it was turned on, 0 while off
 */
async function run(seed, watched, dynamic = true, checking = null){
    const next = random(seed);
    let turn = 0;
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const ram = shared.ram;
    let free = 0x1000;
    const engine = watches();
    const services = {
        allocate: (/** @type {number} */ bytes)=>{
            // One after another, so that small buffers share pages.
            const at = free;
            free += bytes;
            return at;
        },
        guest: shared.guest,
        watchWrites: watched ? engine.watchWrites : null,
        ...(checking ? { checkDraws: ()=>turn } : {}),
    };
    /** @type {Uint8Array[][]} */
    const seen = [];
    const played = playedDirect3D(toy(seen, dynamic), { ...deviceRooms(), ...services,
        writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(toy(seen, dynamic), { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    const buffers = [0x1800, 0x1800, 0x900, 0x5000].map(length=>{
        /** @type {{ buffer?: any }} */
        const out = {};
        assert.equal(root.CreateBuffer(length, out), D3D_OK);
        return out.buffer;
    });
    /** A store of the program's into a buffer. @param {any} buffer */
    const store = buffer=>{
        const length = 1 + next(Math.min(600, buffer.length));
        const at = buffer.base + next(buffer.length - length + 1);
        shared.writing(at, length);
        for (let byte = 0; byte < length; byte++)
        {
            ram[at + byte] = next(256);
        }
        engine.stored(at, length);
    };
    /** @type {{ read: Uint8Array, held: Uint8Array }[]} */
    const draws = [];
    for (let step = 0; step < 600; step++)
    {
        turn = checking?.(step) ?? 0;
        const buffer = buffers[next(buffers.length)];
        const what = next(10);
        if (what < 5 && dynamic)
        {
            store(buffer);
        }
        else if (what < 7)
        {
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(buffer.Lock(0, 0, locked, 0), D3D_OK);
            for (let stores = dynamic ? 1 : 1 + next(3); stores > 0; stores--)
            {
                store(buffer);
            }
            assert.equal(buffer.Unlock(), D3D_OK);
        }
        else
        {
            const from = next(buffer.length);
            const to = from + 1 + next(buffer.length - from);
            seen.push([]);
            assert.equal(root.Draw(buffer, from, to), D3D_OK);
            const read = seen[seen.length - 1];
            assert.equal(read.length, 1, 'played once');
            draws.push({ read: read[0], held: ram.slice(buffer.base + from, buffer.base + to) });
        }
    }
    const lent = sender.lentBy();
    return { draws, dynamic: lent.dynamic ?? 0, unlocked: lent.unlocked ?? 0,
        checks: sender.drawChecks() };
}

test('a draw from buffers lent by the write watch reads what the program wrote, as one lending'
    + ' what each draw reads does', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        const full = await run(seed, false);
        const watched = await run(seed, true);
        assert.equal(watched.draws.length, full.draws.length);
        watched.draws.forEach((draw, index)=>{
            assert.deepEqual(draw.read, draw.held, `seed ${seed}, draw ${index}: watched`);
            assert.deepEqual(full.draws[index].read, full.draws[index].held,
                `seed ${seed}, draw ${index}: lent in full`);
        });
        assert.ok(watched.dynamic <= full.dynamic,
            `seed ${seed}: ${watched.dynamic} bytes lent watched, ${full.dynamic} in full`);
    }
});

test('an unlock of a buffer lent whole before lends what was written since, watched, and a draw '
    + 'reads what the program wrote, as one lending every unlock whole does', async()=>{
    let sent = 0;
    let whole = 0;
    for (let seed = 1; seed <= 12; seed++)
    {
        const full = await run(seed, false, false);
        const watched = await run(seed, true, false);
        assert.equal(watched.draws.length, full.draws.length);
        watched.draws.forEach((draw, index)=>{
            assert.deepEqual(draw.read, draw.held, `seed ${seed}, draw ${index}: watched`);
            assert.deepEqual(full.draws[index].read, full.draws[index].held,
                `seed ${seed}, draw ${index}: sent whole`);
        });
        assert.ok(watched.unlocked <= full.unlocked,
            `seed ${seed}: ${watched.unlocked} bytes unlocked watched, ${full.unlocked} whole`);
        sent += watched.unlocked;
        whole += full.unlocked;
    }
    // A store touches a page or two of buffers of two to six pages, three at
    // most an unlock: watched, a little over half of what whole unlocks send.
    assert.ok(sent < whole * 0.75, `${sent} bytes sent watched, ${whole} whole`);
});

test('a draw check switched on as the program runs compares from then on, finds nothing stale in '
    + 'a recording that sends what it should, and starts afresh each time it is turned on',
async()=>{
    // `app.debug.checkDraws`, turned on once a fault shows: what was sent
    // before is unknown to it, never stale, and what was sent while it was
    // off is unknown to the next one, which a check kept across would read
    // as stale.
    for (let seed = 1; seed <= 6; seed++)
    {
        for (const watched of [false, true])
        {
            const { checks } = await run(seed, watched, true,
                step=>(step < 150 ? 0 : step < 300 ? 1 : step < 450 ? 0 : 2));
            assert.equal(checks.length, 2, `seed ${seed}: one check each time it was turned on`);
            for (const check of checks)
            {
                assert.ok(check.draws > 0, `seed ${seed}: the check compared draws`);
                assert.equal(check.stale, 0, `seed ${seed}: ${check.stale} stale (watched `
                    + `${watched}): ${JSON.stringify(check.samples[0])}`);
            }
        }
    }
});

test('a buffer moved between storages of its own is lent whole once a storage, then what was '
    + 'written since, and a draw reads the storage it was made after', async()=>{
    const LENGTH = 0x4000;
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const ram = shared.ram;
    let free = 0x1000;
    const engine = watches();
    const services = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = free;
            free += bytes;
            return at;
        },
        guest: shared.guest,
        watchWrites: engine.watchWrites,
    };
    /** @type {Uint8Array[][]} */
    const seen = [];
    // A buffer with two storages, as `d3d8/storages.js` makes one: a draw
    // reads the one it is on, and Rename moves it.
    const twoStorages = (/** @type {any} */ use)=>({
        /** @param {{ buffer?: any }} out */
        CreateBuffer(out){
            const storages = [use.allocate(LENGTH), use.allocate(LENGTH)];
            out.buffer = { base: storages[0], length: LENGTH, usage: 0x200, storages,
                /** @param {number} address */
                Rename(address){
                    this.base = address;
                    return D3D_OK;
                } };
            return D3D_OK;
        },
        /** @param {any} buffer */
        Draw(buffer){
            if (use.backend !== undefined)
            {
                seen[seen.length - 1].push(use.guest.snapshot(buffer.base, LENGTH).slice());
            }
            else
            {
                use.drawsFrom?.(buffer, 0, LENGTH);
            }
            return D3D_OK;
        },
    });
    const played = playedDirect3D(twoStorages, { ...deviceRooms(), ...services,
        writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(twoStorages, { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    /** @type {{ buffer?: any }} */
    const out = {};
    assert.equal(root.CreateBuffer(out), D3D_OK);
    const buffer = out.buffer;
    const [first, second] = buffer.storages;
    /** @param {number} at @param {number} value */
    const store = (at, value)=>{
        shared.writing(at, 16);
        ram.fill(value, at, at + 16);
        engine.stored(at, 16);
    };
    /** What a draw sends and reads. */
    const draw = ()=>{
        const before = sender.lentBy().dynamic ?? 0;
        seen.push([]);
        assert.equal(root.Draw(buffer), D3D_OK);
        assert.deepEqual(seen[seen.length - 1][0], ram.slice(buffer.base, buffer.base + LENGTH),
            'the draw reads the storage the buffer is on, as the program left it');
        return (sender.lentBy().dynamic ?? 0) - before;
    };
    store(first + 0x100, 1);
    assert.equal(draw(), LENGTH, 'the first storage, whole at its first draw');
    assert.equal(buffer.Rename(second), D3D_OK);
    store(second + 0x2100, 2);
    assert.equal(draw(), LENGTH, 'the second, whole at its first');
    assert.equal(buffer.Rename(first), D3D_OK);
    store(first + 0x3100, 3);
    assert.equal(draw(), 0x1000, 'back on the first: the page written since');
    assert.equal(buffer.Rename(second), D3D_OK);
    assert.equal(draw(), 0, 'and on the second: nothing written since');
});

test('a buffer a draw read is drawn as it was at the draw, though the program writes it before'
    + ' the draw is played, watched or not', async()=>{
    for (const watched of [true, false])
    {
        const shared = await sharedGuest({ ramBytes: 1 << 16 });
        const engine = watches();
        const services = {
            allocate: ()=>0x1000,
            guest: shared.guest,
            watchWrites: watched ? engine.watchWrites : null,
        };
        /** @type {Uint8Array[][]} */
        const seen = [[]];
        const played = playedDirect3D(toy(seen), { ...deviceRooms(), ...services,
            writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
        const { sender, pump } = carriedTo(played, { lending: shared.lent, held: true });
        const root = recordedDirect3D(toy(seen), { ...deviceRooms(), ...services,
            holdPages: shared.holdPages }, sender);
        /** @type {{ buffer?: any }} */
        const out = {};
        assert.equal(root.CreateBuffer(0x3000, out), D3D_OK);
        shared.writing(0x1000, 0x3000);
        shared.ram.fill(7, 0x1000, 0x4000);
        assert.equal(root.Draw(out.buffer, 0x100, 0x200), D3D_OK);
        // Before the draw is played: the store waits on the pages the draw's lend holds.
        shared.writing(0x1000, 0x3000);
        shared.ram.fill(9, 0x1000, 0x4000);
        sender.flush();
        pump();
        assert.deepEqual([...seen[0][0]], Array(0x100).fill(7),
            `drawn as it was at the draw (watched ${watched})`);
    }
});

test('a dynamic buffer another thread writes between two draws of one call, or of two calls'
    + ' around an unlock, is sent for the second draw as written then', async()=>{
    // The program's other threads run while a call is recorded or a host entry
    // makes its calls, and write where the next draw reads, apart from what the
    // last one read (a NOOVERWRITE append): what was sent before is not what it reads.
    for (const how of ['call', 'unlock'])
    {
        const shared = await sharedGuest({ ramBytes: 1 << 16 });
        /** @type {Uint8Array[][]} */
        const seen = [[]];
        /** What another thread does between the two draws of `DrawTwice`. */
        let between = ()=>{};
        const twice = (/** @type {any} */ services)=>{
            const device = toy(seen)(services);
            return Object.assign(device, {
                /** @param {any} buffer @param {number[]} first @param {number[]} second */
                DrawTwice(buffer, first, second){
                    device.Draw(buffer, first[0], first[1]);
                    if (services.backend === undefined)
                    {
                        between();
                    }
                    return device.Draw(buffer, second[0], second[1]);
                },
            });
        };
        // The draw check stands for the played side: what it was sent, compared
        // with what each draw reads (the fixture's played side reads in place).
        const services = { allocate: ()=>0x1000, guest: shared.guest,
            watchWrites: shared.watchWrites, checkDraws: ()=>1 };
        const played = playedDirect3D(twice, { ...deviceRooms(), ...services,
            writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
        const { sender, pump } = carriedTo(played, { lending: shared.lent, held: true });
        const root = recordedDirect3D(twice, { ...deviceRooms(), ...services,
            holdPages: shared.holdPages }, sender);
        /** @type {{ buffer?: any }} */
        const out = {};
        assert.equal(root.CreateBuffer(0x3000, out), D3D_OK);
        const buffer = out.buffer;
        /** A store of another thread's into the buffer. @param {number} value @param {number} from @param {number} to */
        const store = (value, from, to)=>{
            shared.writing(0x1000 + from, to - from);
            shared.ram.fill(value, 0x1000 + from, 0x1000 + to);
        };
        store(7, 0, 0x3000);
        const first = [0x100, 0x1200];
        const second = [0x2400, 0x2c00];
        if (how === 'call')
        {
            between = ()=>store(9, second[0], second[1]);
            assert.equal(root.DrawTwice(buffer, first, second), D3D_OK);
        }
        else
        {
            assert.equal(root.Draw(buffer, first[0], first[1]), D3D_OK);
            /** @type {{ pBits?: number }} */
            const locked = {};
            assert.equal(buffer.Lock(0, 0, locked, 0), D3D_OK);
            store(8, 0x1800, 0x2000);
            assert.equal(buffer.Unlock(), D3D_OK);
            store(9, second[0], second[1]);
            assert.equal(root.Draw(buffer, second[0], second[1]), D3D_OK);
        }
        sender.flush();
        pump();
        assert.equal(seen[0].length, 2, `${how}: both draws played`);
        const [check] = sender.drawChecks();
        assert.equal(check.draws, 2, `${how}: both draws checked`);
        assert.equal(check.stale, 0, `${how}: ${JSON.stringify(check.samples[0])}`);
    }
});

test('a lock that begins inside the word the last one ended in has its first bytes sent', async()=>{
    // 16-bit indices appended batch after batch, both batches written before the first unlock
    // is recorded, as locks answered in the guest are. The first unlock is handed over in whole
    // words, and its last word is not noted as sent: the played side left the next batch's
    // first index in it out.
    const shared = await sharedGuest({ ramBytes: 1 << 16 });
    const services = { allocate: ()=>0x1000, guest: shared.guest,
        watchWrites: shared.watchWrites };
    const played = playedDirect3D(toy([[]]), { ...deviceRooms(), ...services,
        writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(toy([[]]), { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    /** @type {{ buffer?: any }} */
    const out = {};
    assert.equal(root.CreateBuffer(0x3000, out), D3D_OK);
    const buffer = out.buffer;
    /** @param {number} from @param {number} length */
    const unlocked = (from, length)=>{
        const before = sender.lentBy().unlocked ?? 0;
        assert.equal(buffer.Lock(from, length, {}, 0), D3D_OK);
        assert.equal(buffer.Unlock(), D3D_OK);
        return (sender.lentBy().unlocked ?? 0) - before;
    };
    assert.equal(unlocked(0, 0x3000), 0x3000, 'all of it, known from here on');
    shared.writing(0x1000, 18);
    shared.ram.fill(5, 0x1000, 0x1000 + 18);
    assert.deepEqual([unlocked(0, 10), unlocked(10, 8)], [12, 12]);
});

test('a draw of a range the draw before it sent lends nothing more, and what another thread wrote'
    + ' between them is lent again', async()=>{
    // A mesh drawn in several passes from a buffer its pages share with the
    // next mesh: the pages it covers in part were lent again by every pass.
    const shared = await sharedGuest({ ramBytes: 1 << 16 });
    /** @type {Uint8Array[][]} */
    const seen = [[]];
    const services = { allocate: ()=>0x1000, guest: shared.guest,
        watchWrites: shared.watchWrites, checkDraws: ()=>1 };
    const played = playedDirect3D(toy(seen), { ...deviceRooms(), ...services,
        writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(toy(seen), { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    /** @type {{ buffer?: any }} */
    const out = {};
    assert.equal(root.CreateBuffer(0x3000, out), D3D_OK);
    const buffer = out.buffer;
    /** @param {number} value @param {number} from @param {number} to */
    const store = (value, from, to)=>{
        shared.writing(0x1000 + from, to - from);
        shared.ram.fill(value, 0x1000 + from, 0x1000 + to);
    };
    /** What a draw of the mesh lends. */
    const draw = ()=>{
        const before = sender.lentBy().dynamic ?? 0;
        assert.equal(root.Draw(buffer, 0x100, 0x1200), D3D_OK);
        return (sender.lentBy().dynamic ?? 0) - before;
    };
    store(1, 0, 0x3000);
    assert.equal(draw(), 0x3000, 'all of it at its first draw');
    store(2, 0x100, 0x1200);
    assert.equal(draw(), 0x1100, 'the mesh as written');
    assert.equal(draw(), 0, 'a second pass: nothing');
    assert.equal(draw(), 0, 'and a third');
    store(3, 0x400, 0x500);
    assert.equal(draw(), 0xf00, 'the page another thread wrote, of what the mesh reaches');
    assert.equal(draw(), 0, 'then nothing again');
    const [check] = sender.drawChecks();
    assert.equal(check.draws, 6);
    assert.equal(check.stale, 0, JSON.stringify(check.samples[0]));
});

test('a range a draw sends that could not be lent, read in place by the played side, is among what'
    + ' the played memory\'s watch takes, and the draw check knows it was sent', async()=>{
    // A played renderer keeps a copy of a dynamic buffer on the GPU and uploads
    // what the played memory's watch says changed (`readLoose`); a range fenced
    // and read in place was left out of that watch, and the copy drew the bytes
    // of the lap before.
    for (const refused of [false, true])
    {
        const shared = await sharedGuest({ ramBytes: 1 << 16 });
        /** What the played root holds of the buffer, as a GPU copy kept by the watch. */
        let held = /** @type {Uint8Array | null} */ (null);
        /** @type {Uint8Array[][]} */
        const seen = [[]];
        const keeping = (/** @type {any} */ services)=>{
            const device = toy(seen)(services);
            if (services.backend === undefined)
            {
                return device;
            }
            /** @type {any} */
            let tracked = null;
            return Object.assign(device, {
                /** @param {any} buffer @param {number} from @param {number} to */
                Draw(buffer, from, to){
                    if (!tracked)
                    {
                        const watch = services.watchWrites(buffer.base, buffer.length);
                        tracked = { watch,
                            dirty: unsentOf(watch, buffer.base, buffer.length, true) };
                        held = new Uint8Array(buffer.length);
                    }
                    const count = writtenSpans(tracked, from, to);
                    const spans = Array.from(WRITTEN_SPANS.subarray(0, count));
                    for (let index = 0; index < spans.length; index += 2)
                    {
                        held?.set(services.guest.view(buffer.base + spans[index],
                            spans[index + 1] - spans[index]), spans[index]);
                    }
                    seen[seen.length - 1].push(/** @type {Uint8Array} */ (held).slice(from, to));
                    return D3D_OK;
                },
            });
        };
        const services = { allocate: ()=>0x1000, guest: shared.guest,
            watchWrites: shared.watchWrites, checkDraws: ()=>1 };
        const played = playedDirect3D(keeping, { ...deviceRooms(), ...services,
            writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
        const { sender } = carriedTo(played, { lending: shared.lent });
        const root = recordedDirect3D(keeping, { ...deviceRooms(), ...services,
            holdPages: refused ? ()=>null : shared.holdPages }, sender);
        /** @type {{ buffer?: any }} */
        const out = {};
        assert.equal(root.CreateBuffer(0x3000, out), D3D_OK);
        const buffer = out.buffer;
        /** @param {number} value @param {number} from @param {number} to */
        const store = (value, from, to)=>{
            shared.writing(0x1000 + from, to - from);
            shared.ram.fill(value, 0x1000 + from, 0x1000 + to);
        };
        store(1, 0, 0x3000);
        for (const [value, from, to] of [[2, 0x100, 0x500], [3, 0x500, 0x900], [4, 0x100, 0x900],
            [5, 0x1f00, 0x2100]])
        {
            store(value, from, to);
            seen.push([]);
            assert.equal(root.Draw(buffer, from, to), D3D_OK);
            sender.flush();
            assert.deepEqual([...seen[seen.length - 1][0]], Array(to - from).fill(value),
                `refused ${refused}: the played draw of ${from.toString(16)}..${to.toString(16)}`
                + ' reads what the program wrote');
        }
        // An unlock sends what was written under it; the draw after it sends nothing more.
        assert.equal(buffer.Lock(0, 0, {}, 0), D3D_OK);
        store(6, 0x2400, 0x2600);
        assert.equal(buffer.Unlock(), D3D_OK);
        seen.push([]);
        assert.equal(root.Draw(buffer, 0x2400, 0x2600), D3D_OK);
        sender.flush();
        assert.deepEqual([...seen[seen.length - 1][0]], Array(0x200).fill(6),
            `refused ${refused}: the played draw after the unlock`);
        const [check] = sender.drawChecks();
        assert.equal(check.stale, 0, `refused ${refused}: ${JSON.stringify(check.samples[0])}`);
    }
});

/**
 * A seeded program whose calls are played in runs (`commands`): draws over buffers of two
 * storages, moves between them, and copies the device itself makes into them.
 *
 * @param {number} seed @param {boolean} runs  whether its calls go in runs, or one by one
 */
async function runInRuns(seed, runs){
    const next = random(seed);
    const LENGTH = 0x9000;
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    let free = 0x1800;
    const engine = watches();
    let asked = 0;
    const services = {
        allocate: (/** @type {number} */ bytes)=>{
            const at = free;
            free += bytes;
            return at;
        },
        guest: shared.guest,
        checkDraws: ()=>1,
        watchWrites: (/** @type {number} */ address, /** @type {number} */ length)=>{
            const watch = engine.watchWrites(address, length);
            return { sets: testSpanSets,
                take: (/** @type {number} */ from, /** @type {number} */ bytes)=>{
                    asked += Math.floor((from + bytes - 1) / 4096) - Math.floor(from / 4096) + 1;
                    return watch.take(from, bytes);
                } };
        },
    };
    /** Pages asked for by the runs that close each step, the same both ways. */
    let closing = 0;
    /** Draws sent without a store made beside their run. */
    let allowed = 0;
    /** Another executor's store, made while a run is played. @type {(() => void) | null} */
    let beside = null;
    const factory = (/** @type {any} */ use)=>{
        const device = {
            /** @param {{ buffer?: any }} out */
            CreateBuffer(out){
                const storages = [use.allocate(LENGTH), use.allocate(LENGTH)];
                out.buffer = { base: storages[0], length: LENGTH, usage: 0x200, storages };
                return D3D_OK;
            },
            /** @param {any} buffer @param {number} from @param {number} to */
            Draw(buffer, from, to){
                use.drawsFrom?.(buffer, from, to);
                return D3D_OK;
            },
            /** @param {any} buffer @param {number} which */
            Move(buffer, which){
                const left = buffer.base;
                buffer.base = buffer.storages[which];
                use.leftStorage?.(left, LENGTH, buffer);
                return D3D_OK;
            },
            /** @param {any} buffer @param {number} at @param {number} value */
            Fill(buffer, at, value){
                if (use.backend === undefined)
                {
                    use.guest.setBytes(buffer.base + at, new Uint8Array(32).fill(value));
                    engine.stored(buffer.base + at, 32);
                }
                return D3D_OK;
            },
            /** @param {[string, number, number, number][]} records @param {any[]} objects */
            commands(records, objects){
                for (const [name, object, a, b] of records)
                {
                    /** @type {any} */ (device)[name](objects[object], a, b);
                    if (use.backend === undefined)
                    {
                        beside?.();
                    }
                }
                return D3D_OK;
            },
        };
        return device;
    };
    const played = playedDirect3D(factory, { ...deviceRooms(), ...services, backend: {},
        writeBack: nothingWrittenBack, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(factory, { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    const buffers = [0, 1, 2].map(()=>{
        /** @type {{ buffer?: any }} */
        const out = {};
        root.CreateBuffer(out);
        return out.buffer;
    });
    const store = ()=>{
        const at = 0x1800 + next(6 * LENGTH - 64);
        shared.writing(at, 64);
        shared.ram.fill(next(256), at, at + 64);
        engine.stored(at, 64);
    };
    const stale = ()=>sender.drawChecks().at(-1)?.stale ?? 0;
    for (let step = 0; step < 120; step++)
    {
        const before = stale();
        for (let stores = next(4); stores > 0; stores--)
        {
            store();
        }
        const records = Array.from({ length: 1 + next(12) }, ()=>{
            const object = next(buffers.length);
            const what = next(24);
            const from = next(LENGTH - 64);
            return /** @type {[string, number, number, number]} */ (what < 2
                ? ['Move', object, next(2), 0] : what === 2 ? ['Fill', object, from, next(256)]
                    : ['Draw', object, from, from + 1 + next(LENGTH - from)]);
        });
        if (runs)
        {
            beside = next(6) === 0 ? store : null;
            const read = beside === null;
            root.commands(records, buffers);
            beside = null;
            // A draw may be sent without what another thread stores while its run is played.
            allowed += read ? 0 : stale() - before;
        }
        else
        {
            for (const [name, object, a, b] of records)
            {
                root[name](buffers[object], a, b);
            }
        }
        const soFar = asked;
        // The next run's draws see what was stored beside this one.
        root.commands(buffers.map((_, object)=>['Draw', object, 0, LENGTH]), buffers);
        closing += asked - soFar;
    }
    return { asked: asked - closing, allowed, checks: sender.drawChecks() };
}

/**
 * What the last of some runs of draws lent as dynamic, each draw read as the memory held it:
 * buffers lent whole first, then stored to whole before each run.
 *
 * @param {number[]} lengths  the buffers', one after another in the memory
 * @param {[number, number, number][][]} runs  of each draw the buffer, from, to
 */
async function lentInRun(lengths, ...runs){
    const shared = await sharedGuest({ ramBytes: 1 << 20 });
    const engine = watches();
    let free = 0x10000;
    const services = { guest: shared.guest, watchWrites: engine.watchWrites,
        allocate: (/** @type {number} */ bytes)=>{
            const at = free;
            free += bytes;
            return at;
        } };
    /** @type {Uint8Array[][]} */
    const seen = [[]];
    const factory = (/** @type {any} */ use)=>{
        const device = /** @type {any} */ (toy(seen)(use));
        device.commands = (/** @type {number[][]} */ records, /** @type {any[]} */ objects)=>{
            for (const [object, from, to] of records)
            {
                device.Draw(objects[object], from, to);
            }
            return D3D_OK;
        };
        return device;
    };
    const played = playedDirect3D(factory, { ...deviceRooms(), ...services, backend: {},
        writeBack: nothingWrittenBack, borrower: shared.borrower });
    const { sender } = carriedTo(played, { lending: shared.lent });
    const root = recordedDirect3D(factory, { ...deviceRooms(), ...services,
        holdPages: shared.holdPages }, sender);
    const buffers = lengths.map(length=>{
        /** @type {{ buffer?: any }} */
        const out = {};
        root.CreateBuffer(length, out);
        return out.buffer;
    });
    root.commands(buffers.map((buffer, at)=>[at, 0, buffer.length]), buffers);
    let lent = { lends: 0, bytes: 0 };
    for (const [number, draws] of runs.entries())
    {
        for (const { base, length } of buffers)
        {
            shared.writing(base, length);
            for (let at = 0; at < length; at++)
            {
                shared.ram[base + at] = ((base + at) * 31 >>> 3) + number & 0xff;
            }
            engine.stored(base, length);
        }
        seen[0].length = 0;
        lendPlay(true);
        root.commands(draws, buffers);
        const { lends, bytes } = lendTally.kinds.dynamic;
        lendPlay(false);
        lent = { lends, bytes };
        assert.deepEqual(seen[0], draws.map(([object, from, to])=>shared.ram.slice(
            buffers[object].base + from, buffers[object].base + to)),
        'every draw read the program\'s bytes');
    }
    return lent;
}

test('what a run draws of a buffer piece after piece is lent as one, the buffers by turns',
    async()=>{
        /** @type {[number, number, number][]} */
        const draws = Array.from({ length: 40 }, (_, k)=>[k & 1, (k >> 1) * 96,
            (k >> 1) * 96 + 96]);
        assert.deepEqual(await lentInRun([0x3000, 0x3000], draws),
            { lends: 2, bytes: 40 * 96 });
    });

test('two buffers that touch are lent apart, and so are pieces with a gap or past 64 KiB',
    async()=>{
        assert.equal((await lentInRun([0x1000, 0x1000], [[0, 0xf00, 0x1000], [1, 0, 0x100]]))
            .lends, 2, 'a buffer takes in a lend that lies in it whole');
        assert.equal((await lentInRun([0x1000, 0x1000], [[1, 0, 0x100]],
            [[0, 0xf00, 0x1000], [1, 0, 0x100]])).lends, 2, 'nor by the place of a run before');
        assert.equal((await lentInRun([0x3000], [[0, 0, 96], [0, 100, 196]])).lends, 2);
        assert.equal((await lentInRun([0x18000], [[0, 0, 0xc000], [0, 0xc000, 0x18000]])).lends,
            2, 'a lend is copied into one room, which a long one may not find');
    });

test('a run of draws asks the write watch of a page once, and sends what the program and the'
    + ' device wrote', async()=>{
    let once = 0;
    let each = 0;
    for (let seed = 1; seed <= 20; seed++)
    {
        const inRuns = await runInRuns(seed, true);
        const alone = await runInRuns(seed, false);
        for (const { checks, allowed } of [inRuns, alone])
        {
            assert.equal(checks.length, 1);
            assert.ok(checks[0].draws > 300, 'the check compared the draws');
            assert.equal(checks[0].stale, allowed, `seed ${seed}: ${checks[0].stale} stale: `
                + JSON.stringify(checks[0].samples[0]));
        }
        once += inRuns.asked;
        each += alone.asked;
    }
    assert.ok(once < each * 0.8, `${once} pages asked in runs, ${each} a draw at a time`);
});

test('a buffer locked again under a draw not sent is drawn as it was, the stash having no room',
    async t=>{
        // A program that fills a large buffer, draws it and locks it whole again: the copy of
        // what the draw reads found no room, and the lock's record was still open.
        const base = 0x40000000;
        const bytes = 1 << 20;
        const shared = await sharedGuest({ ramBytes: 24 << 20, base });
        let next = base + (20 << 20);
        const memory = { guest: shared.guest, allocate: (/** @type {number} */ length)=>{
            const at = next;
            next += (length + 0xfff) & ~0xfff;
            return at;
        } };
        /** @type {Uint8Array[][]} */
        const seen = [[]];
        /** @type {string[]} */
        const lost = [];
        const played = playedDirect3D(toy(seen), { ...deviceRooms(), ...memory,
            writeBack: nothingWrittenBack, backend: {}, borrower: shared.borrower });
        const { sender, pump } = carriedTo(played, { lending: shared.lent, held: true,
            later: ()=>{}, now: ()=>0,
            on: { divergence: (/** @type {string} */ _, /** @type {string} */ detail)=>
                void lost.push(detail) } });
        const d3d = recordedDirect3D(toy(seen), { ...deviceRooms(), ...memory, watchWrites: null,
            holdPages: shared.holdPages }, sender);
        const stop = serveWhileWaiting(pump);
        t.after(stop);
        /** @type {{ buffer?: any }} */
        const out = {};
        d3d.CreateBuffer(bytes, out);
        sender.flush();
        pump();
        // The stash's room taken by a lend nothing reads yet, but for what is kept for a record.
        assert.ok(/** @type {any} */ (sender.lender).lend(base, STASH_BYTES * 7 / 8 - 4096,
            'other', true) >= 0);
        const at = out.buffer.base;
        for (let frame = 1; frame <= 3; frame++)
        {
            /** @type {{ pBits?: number }} */
            const locked = {};
            out.buffer.Lock(0, 0, locked, 0);
            shared.writing(at, bytes);
            shared.ram.fill(frame, at - base, at - base + bytes);
            out.buffer.Unlock();
            d3d.Draw(out.buffer, 0, bytes);
        }
        sender.flush();
        pump();
        assert.deepEqual(lost, []);
        assert.deepEqual(seen[0].map(drawn=>[drawn[0], drawn[bytes - 1], drawn.length]),
            [1, 2, 3].map(frame=>[frame, frame, bytes]));
    });
