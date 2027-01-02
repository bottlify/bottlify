/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The lists of indices kept out of a program's memory (`kept_ranges.rs`) by random draws, the
 * side of the program and the side that draws, each beside the JavaScript it replaces
 * (`opengl/kept-ranges.js`): what is named, lent and taken, and what is kept after. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
    KEPT_FRAMES, RING_HANDED, RING_KEPT, indexKind, keptLooks, playedKeep, recordedKeep,
} from '../../opengl/kept-ranges.js';
import { portOver } from '../../../memory/pointers.fixture.js';

const KB = 1024;
/** A list by where it lies; by its name or by its record's copy a draw is as the ring has it. */
const PLACE = 0;
const TYPES = [0x1401, 0x1403, 0x1405];
const WIDTHS = [1, 2, 4];
const port = portOver(new Uint8Array(16));
const module = new WebAssembly.Module(readFileSync(new URL('./renderer.wasm', import.meta.url)));

/** The core alone, with the clock of a program's writes and what was lent to answer it. */
function core(){
    const memory = new WebAssembly.Memory({ initial: 512, maximum: 32768, shared: true });
    const [base, state] = [64 * KB, 64 * KB + 256 * KB];
    let next = state + 2048 * KB;
    const taken = new Map();
    /** @type {{ wrote: (address: number, length: number) => number | null, lent: () => boolean }} */
    const asks = { wrote: ()=>null, lent: ()=>false };
    /** @type {any} */
    const wasm = new WebAssembly.Instance(module, { env: { memory,
        __indirect_function_table: new WebAssembly.Table({ initial: 128, element: 'anyfunc' }),
        __memory_base: base, __table_base: 0,
        __stack_pointer: new WebAssembly.Global({ value: 'i32', mutable: true }, state),
        emit(/** @type {number} */ op, /** @type {number} */ address, /** @type {number} */ count){
            if (op === 38)
            {
                const at = next;
                next += count;
                const lacks = next - memory.buffer.byteLength;
                lacks > 0 && memory.grow(Math.ceil(lacks / 65536));
                taken.set(at, count);
                return at;
            }
            if (op === 39)
            {
                assert.ok(taken.delete(count), 'what was taken is given back once');
                return 0;
            }
            if (op === 105)
            {
                return Number(asks.lent());
            }
            const words = new Uint32Array(memory.buffer, address, 2);
            const tick = asks.wrote(words[0] + words[1] * 2 ** 32, count);
            words.set([tick ?? 0, (tick ?? 0) / 2 ** 32]);
            return Number(tick !== null);
        } } }).exports;
    wasm.__wasm_apply_data_relocs();
    return { memory, wasm, asks, taken, out: state };
}

/** @param {number} seed */
function chance(seed){
    let state = seed;
    return (/** @type {number} */ below)=>{
        state = Math.imul(state, 1664525) + 1013904223 >>> 0;
        return Math.floor((state >>> 8) / 0x1000000 * below);
    };
}

/** @param {ReturnType<import('../../opengl/kept-ranges.js').Keep['figures']>} of */
const flat = of=>[of.ranges, of.bytes, of.aged, of.agedBytes, of.drawnLast.count,
    of.drawnLast.bytes, of.older.count, of.older.bytes];

test('what is kept, named, lent and taken is as it was in JavaScript, on both sides', ()=>{
    const seen = { kept: 0, handed: 0, written: 0, lent: 0, bound: 0, aged: 0 };
    for (let seed = 1; seed <= 60; seed++)
    {
        const next = chance(seed * 7919);
        const { memory, wasm, asks, taken, out } = core();
        /** Each page's last write. */
        const clock = new Map();
        // Some programs have no clock, and one may end for others.
        let blind = seed % 7 === 0;
        const wrote = (/** @type {number} */ address, /** @type {number} */ length)=>{
            let last = 0;
            for (let page = address >>> 12; page <= address + length - 1 >>> 12; page++)
            {
                last = Math.max(last, clock.get(page) ?? 0);
            }
            return blind ? null : last;
        };
        /** @type {string[]} */
        const lentThere = [];
        /** @type {string[]} */
        const lentHere = [];
        const record = recordedKeep(port, wrote, (address, length)=>
            void lentThere.push(`${address} ${length}`));
        let lent = false;
        const play = playedKeep(port, ()=>lent);
        asks.wrote = wrote;
        asks.lent = ()=>lent;
        const [ours, theirs] = [wasm.kept_open(false), wasm.kept_open(true)];
        // A few places and lengths, some too long to be kept beside many.
        const places = Array.from({ length: 12 }, ()=>(next(1 << 16) << 2) + (seed % 3) * 2 ** 33);
        const lengths = [12, 96, 4096, 6000, 9 << 20, seed % 5 === 0 ? 33 << 20 : 3 << 20];
        // Since when the records are newer, on either count of looks.
        let since = [keptLooks(), 0];
        // The clock's numbers go past 32 bits.
        let tick = seed % 2 * 0xffffffe0;
        for (let step = 0; step < 400; step++)
        {
            const what = next(20);
            if (what < 3)
            {
                clock.set(places[next(12)] + next(2) * 4096 >>> 12, ++tick);
            }
            else if (what === 3)
            {
                for (let k = next(4) === 0 ? 61 : 1; k > 0; k--)
                {
                    record.frame();
                    play.frame();
                    wasm.kept_frame(ours);
                    wasm.kept_frame(theirs);
                }
            }
            else if (what === 4)
            {
                since = [keptLooks(), wasm.kept_looks(ours)];
                wasm.kept_asks(ours, since[1]);
            }
            else if (what === 5 && next(4) === 0)
            {
                record.doubt();
                wasm.kept_doubt(ours);
            }
            else if (what === 6 && next(20) === 0)
            {
                blind = !blind;
            }
            else
            {
                const at = places[next(12)], length = lengths[next(next(4) ? 4 : 6)];
                const kind = next(3);
                const where = [WIDTHS[kind], at % 2 ** 32, Math.floor(at / 2 ** 32), length];
                let by = PLACE;
                if (what > 12)
                {
                    const how = record.stillAt(indexKind(TYPES[kind]), at, length, since[0]);
                    how && seen[how]++;
                    by = how === 'kept' ? RING_KEPT : how === 'handed' ? RING_HANDED : 0;
                    assert.equal(wasm.kept_still(ours, ...where), by,
                        `still, seed ${seed}.${step}`);
                }
                const ring = by === PLACE ? null : { at, from: 0,
                    ...by === RING_HANDED ? { copy: new Uint8Array(4) } : {} };
                const before = lentThere.length;
                const had = record(indexKind(TYPES[kind]), at, length, ring).bytes !== null;
                const mine = wasm.kept_draw(ours, ...where, by);
                by === PLACE && mine && lentHere.push(`${at} ${length}`);
                lent = lentThere.length > before;
                by === PLACE || assert.equal(!!mine, had, `recorded, seed ${seed}.${step}`);
                assert.deepEqual(lentHere.slice(-2), lentThere.slice(-2), `seed ${seed}.${step}`);
                const bytes = play(indexKind(TYPES[kind]), at, length, ring).bytes !== null;
                assert.equal(!!wasm.kept_draw(theirs, ...where, by), bytes,
                    `played, seed ${seed}.${step}`);
                seen[bytes ? 'lent' : 'bound']++;
            }
            for (const [root, keep] of /** @type {const} */ ([[ours, record], [theirs, play]]))
            {
                wasm.kept_figures(root, out);
                assert.deepEqual([...new Uint32Array(memory.buffer, out, 8)], flat(keep.figures()),
                    `figures, seed ${seed}.${step}`);
            }
        }
        seen.aged += record.figures().aged;
        wasm.kept_close(ours);
        wasm.kept_close(theirs);
        assert.deepEqual([...taken.values()].filter(size=>size !== 65536), [], 'nothing is left');
    }
    assert.ok(Object.values(seen).every(count=>count > 100), JSON.stringify(seen));
});

test('a copy let go of is the next list\'s, and given back with the rest', ()=>{
    const { wasm, taken } = core();
    const lists = wasm.kept_open(1);
    /** Copies out of the run's memory: of half a megabyte each. */
    const copies = ()=>[...taken.values()].filter(size=>size === 512 * KB).length;
    const draw = (/** @type {number} */ at)=>wasm.kept_draw(lists, 4, at, 0, 300 * KB, RING_HANDED);
    draw(128);
    for (let frame = 1; frame < KEPT_FRAMES; frame++)
    {
        wasm.kept_frame(lists);
    }
    draw(512);
    assert.equal(copies(), 2, 'the first is kept yet');
    wasm.kept_frame(lists);
    draw(1024);
    assert.equal(copies(), 2);
    draw(2048);
    assert.equal(copies(), 3);
    wasm.kept_close(lists);
    assert.equal(copies(), 0);
});
