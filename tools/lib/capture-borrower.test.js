/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capturedBatches, captureRecords, createCapture, CAPTURE }
    from '../../modules/core/src/layers/graphics/remote/capture.js';
import { createBorrower, createLender } from '../../modules/core/src/layers/graphics/remote/lending.js';
import { lendingOver } from '../../modules/core/src/layers/graphics/remote/lending.fixture.js';
import { playedInPlace } from '../../modules/core/src/layers/graphics/remote/replay.js';
import { OP, SECTION, WAIT } from '../../modules/core/src/layers/graphics/remote/wire.js';
import { writerOverRing } from '../../modules/core/src/layers/graphics/remote/wire.fixture.js';
import { createWriteStamps } from '../../modules/core/src/layers/graphics/remote/write-stamps.js';
import { createCaptureBorrower } from './capture-borrower.mjs';

const RAM = 1 << 20;
const FRAME = 0x10000;
/** The slot a range is given that a call reads in place, not lent (`replay.js`). */
const READ_IN_PLACE = 2 ** 52;
const KINDS = ['u8', 'u16', 'u32', 'snapshot', 'into', 'view', 'fold', 'runs'];

/** Seeded numbers below `n`. @param {number} seed */
const random = seed=>(/** @type {number} */ n)=>{
    seed = Math.imul(seed, 1103515245) + 12345 | 0;
    return (seed >>> 8) % n;
};

/** @typedef {{ kind: string, at: number, length: number }} Read */

/**
 * A device that reads what its call says, every way a device reads, and writes down what it
 * was answered: the bytes, whether the range was lent whole, the pages said to be written.
 *
 * @param {any} memory @param {any[]} log
 */
const readingDevice = (memory, log)=>{
    const { guest } = memory;
    const watch = memory.watch(memory.base, RAM);
    /** @param {Read} read */
    const bytesOf = ({ kind, at, length })=>{
        if (kind === 'u8' || kind === 'u16' || kind === 'u32')
        {
            return guest[kind](at);
        }
        if (kind === 'snapshot' || kind === 'view')
        {
            return [...guest[kind](at, length)];
        }
        if (kind === 'into')
        {
            return [...guest.snapshot(at, length, new Uint8Array(length + 3), 3)];
        }
        /** @type {number[]} */
        const out = [];
        /**
         * @param {null} seed @param {number} offset @param {Uint8Array} part
         * @param {number} [from] @param {number} [size]
         */
        const take = (seed, offset, part, from = 0, size = part.length)=>{
            part.subarray(from, from + size).forEach((byte, k)=>{
                out[offset + k] = byte;
            });
            return seed;
        };
        guest[kind === 'fold' ? 'foldBytes' : 'foldRuns'](at, length, take, null);
        return out;
    };
    return {
        /** @param {string} said */
        step(said){
            for (const read of JSON.parse(said))
            {
                log.push([read, memory.lent(read.at, read.length), bytesOf(read)]);
                if (read.tookIn)
                {
                    const out = /** @type {number[]} */ ([]);
                    const count = watch.brought?.(read.at, read.length, out) ?? 0;
                    log.push(out.slice(0, count));
                    memory.tookIn(read.at, read.length);
                }
            }
            log.push(watch.take(memory.base, RAM));
        },
        destroyed: false,
        refCount: 1,
    };
};

/**
 * A program of `seed` run live, its calls captured or not: ranges lent once and twice, over
 * one another, ahead of the calls that read them, or read in place; stored to after the call,
 * freed after it, so that a claim stashes them, and got back with other bytes.
 *
 * @param {number} seed @param {boolean} keeps  through a capture, or by the device alone
 */
async function live(seed, keeps){
    const next = random(seed);
    const base = seed % 2 === 0 ? 0x400000 : 2 ** 32 + 0x70000;
    const { run, ram, lending, borrowing } = await lendingOver(RAM);
    /** Frames the program gave back: they lie nowhere. @type {Set<number>} */
    const freed = new Set();
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: RAM, base, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, (address, length)=>{
        const from = address - base;
        for (let at = Math.floor(from / FRAME); at * FRAME < from + length; at++)
        {
            if (at < 0 || at * FRAME >= RAM || freed.has(at))
            {
                return -1;
            }
        }
        return ram.byteOffset + from;
    }, borrowing);
    /** @type {Uint8Array[]} */
    const pieces = [];
    const capture = createCapture({ out: piece=>void pieces.push(piece.slice()) });
    capture.open('count');
    let captured = 0;
    if (keeps)
    {
        borrower.reading = memory=>capture.reading(()=>captured, memory);
    }
    /** @type {any[]} */
    const log = [];
    const played = playedInPlace(memory=>readingDevice({ ...memory, base }, log),
        { write: ()=>{}, borrower, takesIn: seed % 3 === 0 });
    captured = capture.root({ api: 'test', options: { base, takesIn: seed % 3 === 0 },
        lending: true, memory: RAM });
    const counts = { stashed: 0, inPlace: 0, ahead: 0, twice: 0, freed: 0 };
    /** A store of the program's over a range: what is lent of it goes to the stash first. */
    const store = (/** @type {number} */ at, /** @type {number} */ length)=>{
        lender.claim(at, length);
        for (let k = 0; k < length; k++)
        {
            ram[at - base + k] = next(256);
        }
    };
    const range = ()=>{
        const length = next(6) === 0 ? 1 + next(FRAME * 2) : 1 + next(600);
        return { at: base + next(RAM - length), length };
    };
    const isFree = (/** @type {{ at: number, length: number }} */ { at, length })=>{
        for (let frame = Math.floor((at - base) / FRAME); frame * FRAME < at - base + length;
            frame++)
        {
            if (freed.has(frame))
            {
                return true;
            }
        }
        return false;
    };
    ram.forEach((_, at)=>{
        ram[at] = next(256);
    });
    const writer = writerOverRing();
    /** @param {{ at: number, length: number, slot: number }[]} lends */
    const lendsWritten = lends=>{
        writer.u32(lends.length);
        for (const { at, length, slot } of lends)
        {
            writer.address(at);
            writer.u32(length);
            writer.whole(slot);
        }
    };
    /** @type {{ at: number, length: number }[]} */
    let waiting = [];
    /** The lends made ahead, whose frames stay the program's until they are read. */
    const ahead = /** @type {{ at: number, length: number, slot: number }[]} */ ([]);
    for (let batch = 0; batch < 12; batch++)
    {
        let fenced = false;
        for (let call = next(6); call >= 0 && !fenced; call--)
        {
            if (next(3) === 0)
            {
                const one = range();
                if (!isFree(one))
                {
                    const slot = lender.lend(one.at, one.length);
                    writer.u8(OP.LENT);
                    lendsWritten([{ ...one, slot }]);
                    waiting.push(one);
                    ahead.push({ ...one, slot });
                    counts.ahead++;
                }
            }
            const lends = [];
            for (let count = next(4); count > 0; count--)
            {
                /** @type {{ at: number, length: number }} */
                const one = lends.length > 0 && next(3) === 0 ? lends[0]
                    : waiting.length > 0 && next(3) === 0
                        ? { at: waiting[0].at, length: Math.ceil(waiting[0].length / 2) }
                        : range();
                if (isFree(one))
                {
                    continue;
                }
                counts.twice += one === lends[0] ? 1 : 0;
                fenced ||= next(8) === 0;
                const slot = fenced ? READ_IN_PLACE : lender.lend(one.at, one.length);
                counts.inPlace += fenced ? 1 : 0;
                lends.push({ at: one.at, length: one.length, slot });
            }
            /** @type {{ kind: string, at: number, length: number, tookIn: boolean }[]} */
            const reads = [];
            for (let count = next(5); count > 0; count--)
            {
                const from = [...lends, ...waiting][next(lends.length + waiting.length + 1)]
                    ?? range();
                const whole = next(2) === 0;
                const at = whole ? from.at : from.at + next(from.length);
                const length = whole ? from.length
                    : Math.min(1 + next(from.length + 40), base + RAM - at);
                // What a device took in it reads no more during the call.
                if (reads.some(one=>one.tookIn && one.at < at + length
                    && one.at + one.length > at))
                {
                    continue;
                }
                reads.push({ kind: length < 4 ? 'u8' : KINDS[next(KINDS.length)], at, length,
                    tookIn: next(4) === 0 });
            }
            writer.u8(OP.CALL);
            writer.u32(0);
            writer.string('step');
            writer.u8(1);
            writer.value(JSON.stringify(reads), ()=>undefined);
            writer.u8(SECTION.LENT);
            lendsWritten(lends);
            writer.u8(WAIT.NONE);
            // The program runs on: over what it lent, or gives its memory back.
            for (const one of fenced ? [] : lends)
            {
                if (next(3) === 0)
                {
                    store(one.at, one.length);
                    counts.stashed++;
                }
                else if (next(8) === 0)
                {
                    const frame = Math.floor((one.at - base) / FRAME);
                    const from = base + frame * FRAME;
                    if (ahead.every(({ at, length, slot })=>lender.settled(slot)
                        || at >= from + FRAME || at + length <= from))
                    {
                        store(from, FRAME);
                        freed.add(frame);
                        counts.freed++;
                    }
                }
            }
        }
        const { buffer, length } = writer.give();
        capture.calls(captured, buffer, length);
        played.read(buffer, call=>{
            played.play(call);
        }, length);
        waiting = waiting.slice(-3);
        // Got back, with what the program puts there next.
        freed.forEach(frame=>{
            store(base + frame * FRAME, FRAME);
        });
        freed.clear();
    }
    capture.finish();
    const { failed } = capture.counts();
    borrower.close();
    run.close();
    return { log, pieces, counts, failed };
}

/**
 * The capture's calls played again on a device of the same kind: its log.
 *
 * @param {Uint8Array[]} pieces
 * @param {(memory: any, base: number) => void} [more]  what the device reads beside at a call
 */
async function replayed(pieces, more){
    const { run } = await lendingOver(1 << 16);
    /** @type {any[]} */
    const log = [];
    /** @type {string[]} */
    const lost = [];
    const borrower = createCaptureBorrower(createWriteStamps(run),
        detail=>void lost.push(detail), true);
    /** @type {any} */
    let played;
    for await (const record of capturedBatches(captureRecords(pieces)))
    {
        assert.ok(!record.cut, 'no batch without its memory');
        if (record.kind === CAPTURE.ROOT)
        {
            const { base, takesIn } = record.json.options;
            played = playedInPlace(memory=>{
                const device = readingDevice({ ...memory, base }, log);
                return { ...device, step(/** @type {string} */ said){
                    device.step(said);
                    more?.(memory, base);
                } };
            }, { write: ()=>{}, borrower: /** @type {any} */ (borrower), takesIn });
        }
        else if (record.kind === CAPTURE.CALLS)
        {
            borrower.prepare(record.reads ?? []);
            played.read(record.buffer, (/** @type {any} */ call)=>{
                played.play(call);
            });
        }
    }
    const missing = { ...borrower.missing() };
    borrower.close();
    run.close();
    return { log, lost, missing };
}

/**
 * Two devices' logs are one: told by the first entry that differs, as a difference of whole
 * logs takes gigabytes to draw.
 *
 * @param {any[]} actual @param {any[]} expected @param {string} label
 */
const sameLog = (actual, expected, label)=>{
    assert.equal(actual.length, expected.length, label);
    expected.forEach((entry, k)=>{
        const [was, is] = [JSON.stringify(entry), JSON.stringify(actual[k])];
        assert.ok(was === is, `${label}, entry ${k}: ${is.slice(0, 200)} for ${was.slice(0, 200)}`);
    });
};

test('a capture that keeps the program\'s memory plays again the bytes the device read, over'
    + ' seeded programs that store to, free and lend again what a call was lent', async()=>{
    const seen = { stashed: 0, inPlace: 0, ahead: 0, twice: 0, freed: 0,
        reads: 0 };
    for (let seed = 1; seed <= 60; seed++)
    {
        const kept = await live(seed, true);
        assert.equal(kept.failed, '', `seed ${seed}`);
        const plain = await live(seed, false);
        sameLog(kept.log, plain.log, `seed ${seed}: the device reads what it did`);
        const again = await replayed(kept.pieces);
        sameLog(again.log, plain.log, `seed ${seed}: played again`);
        assert.deepEqual([again.lost, again.missing.reads], [[], 0], `seed ${seed}`);
        for (const kind of /** @type {const} */ (['stashed', 'inPlace', 'ahead', 'twice',
            'freed']))
        {
            seen[kind] += kept.counts[kind];
        }
        seen.reads += plain.log.length;
    }
    for (const [kind, count] of Object.entries(seen))
    {
        assert.ok(count > 100, `${kind} ${count}: too few to say anything`);
    }
});

test('a read the capture has no bytes for is counted, beside ones it has as well as far from any',
    async()=>{
        const { pieces } = await live(4, true);
        const { log, missing } = await replayed(pieces, ({ guest }, base)=>{
            guest.u32(base + RAM + 64 * FRAME);
        });
        const steps = log.filter(entry=>typeof entry[0] === 'number' || entry.length === 0).length;
        const { reads = 0 } = missing;
        assert.ok(reads > 0 && reads <= steps, `${reads} of ${steps}`);
        assert.match(missing.first ?? '', /^4 bytes at 0x/);

        // All of the memory, of which each call read a little: near, so nothing else says it.
        const near = await replayed(pieces, ({ guest }, base)=>{
            guest.view(base, RAM);
        });
        assert.equal(near.missing.reads, missing.reads, 'once a call');
    });
