/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of forming in Rust (`emit-rust/form.rs`) with nothing emitted: every region of the emit
 * corpus it takes has the JavaScript's blocks, ways out and tables, and keeps the same hash,
 * pages and bytes. One it leaves names why, and it leaves no more than the count here says.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { once as onceOf } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { BEFORE, createRustEmitter } from './emit-rust.js';
import { MODE_64, decode } from './decode/decoder.js';
import { basesBy } from './region-told.js';
import { formRegion } from './region.js';
import { ANY_TOP, createEntries } from './runtime/entries.js';
import { formFirst } from './runtime/first-form.js';
import { heldTables } from './runtime/held-reader.js';
import { mmuAt, ownLayout, pageFlagsAt, pagesFor, tablesSize } from './runtime/layout.js';
import { createLiveBytes } from './runtime/live-bytes.js';
import { PageRuns } from './runtime/page-runs.js';
import { PageFlag } from './runtime/pages.js';
import { createRegionFacts } from './runtime/region-facts.js';
import { relinkBatch } from './runtime/emit-built.js';
import { relinkPages } from './runtime/emit-jobs.js';
import { formBatch } from './runtime/first-forming.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { ROOM as ROOM_WHY, RUST_MOST } from './runtime/emitters.js';
import { batchOptions, SETS } from './testing/emit-rust.fixture.js';
import { APART, FLOW_AT, FUNCTIONS, LIVE, MARKS, PLAIN, ROOM, answered, compare, conditioned,
    flowProgram, formHere, heldWords, keptOf, optionsOf, readerOf, reference, withHelpers,
} from './testing/emit-rust-forming.fixture.js';
import { WIDTHS } from './runtime/region-words.js';
import { summaryOf } from './runtime/summary.js';
import { sourcesOf } from './runtime/standing-region.js';
import { SUMMARY_PARTS } from './runtime/summary-words.js';
import { builtWords } from './testing/built-words.fixture.js';
import { random } from './testing/sequences.js';
import { integerProgram } from './testing/integer-programs.js';
import { CORPUS, FAR_SWITCH, HOISTED_SWITCHES, MASKED_SWITCHES, OVERWRITTEN_SWITCH, SWITCHES,
    nested, pool, program, stacked } from './testing/long-machine.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();

/** @typedef {import('./testing/emit-rust-forming.fixture.js').Case} Case
 * @typedef {import('./testing/emit-rust-forming.fixture.js').Under} Under */

/** At least so many of the corpus's regions are taken: raised with each layer, never lowered. */
const TAKEN = 1081;
const SEEDS = 1000;
before(placeTestWorkspace);

test('the corpus: each region it forms is the JavaScript\'s', t=>{
    const { taken, left } = compare(corpus(32));
    t.diagnostic(`${taken} taken, left ${JSON.stringify(left)}`);
    assert.ok(taken >= TAKEN, `${taken} regions taken of the ${TAKEN} it is known to`);
});

test('seeded programs, of integer instructions and of any: every one formed alike', ()=>{
    const { taken, left } = compare((function* (){
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            yield { name: `integer${seed}`, code: integerProgram(seed), at: 0x80000,
                entry: 0x80000 };
            yield { name: `any${seed}`, at: 0x80000, entry: 0x80000,
                code: integerProgram(seed, undefined, seed % 3 * 0.1, 0.1, 0, 0, 0, 0.4) };
        }
    })());
    assert.deepEqual(left, {});
    assert.equal(taken, 2 * SEEDS);
});

test('bytes at random, prefixes and the longer opcodes often: what is refused is named alike', t=>{
    const next = random(808);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const names = new Set();
    const cases = Array.from({ length: 30_000 }, (_, k)=>{
        const code = Uint8Array.from({ length: 48 }, ()=>pick(256));
        const prefixes = [0x66, 0x67, 0xf0, 0xf2, 0xf3, 0x2e, 0x64];
        let at = 0;
        for (let left = pick(12) === 0 ? 15 : pick(3); left > 0; left--)
        {
            code[at++] = prefixes[pick(prefixes.length)];
        }
        pick(2) === 0 && (code[at++] = 0x0f) && pick(3) === 0
            && (code[at] = [0x38, 0x3a][pick(2)]);
        return { name: `bytes${k}`, code, at: 0x80000, entry: 0x80000 };
    });
    const { left } = compare(cases);
    assert.deepEqual(left, {});
    cases.forEach(one=>reference(one).refused.forEach(([name])=>names.add(name)));
    t.diagnostic(`${names.size} opcodes refused`);
    assert.ok(names.size >= 1000 && names.has(''), `${names.size} opcodes`);
});

const flows = (/** @type {number} */ count, /** @type {32 | 64} */ bits = 32)=>
    Array.from({ length: count }, (_, seed)=>flowProgram(seed + 1, bits));
/** @param {32 | 64} bits @returns {Iterable<Case>} */
const images = bits=>Array.from(corpus(bits), one=>({ ...one, bits }));

test('seeded flow over several pages: every region formed alike', ()=>{
    const { taken, left } = compare(flows(600));
    assert.deepEqual(left, {});
    assert.equal(taken, 600);
});

test('code that runs into a block begun before it, and into a page of zeros', ()=>{
    // jmp 10; at 8 inc eax, then mov eax, imm32 over 10's first bytes; at 10 jnz 8; ret.
    const over = [0xeb, 0x0e, 0x90, 0x90, 0x90, 0x90, 0x90, 0x90, 0x40, 0x40, 0x40, 0x40, 0x40,
        0xb8, 1, 2, 0x75, 0xf6, 0x40, 0x40, 0xc3];
    const zeros = [0x40, 0, 0, 0, 0, 0, 0];
    const once = [0x40, 0, 0, 0x40, 0, 0, 0xc3];
    const { taken, left } = compare([over, zeros, once, [0, 0, 0, 0]].map((code, at)=>({
        name: `code${at}`, code: Uint8Array.from(code), at: FLOW_AT, entry: FLOW_AT })));
    assert.deepEqual([taken, left], [4, {}]);
});

test('code that never ran, met again by another way than the one it was left at', ()=>{
    // By case, the bytes from the entry that ran.
    const ran = [4, 4, 4, 12];
    const cases = [
        // A call into the block it is in, and one to code run into: neither never ran.
        [0x40, 0x40, 0x40, 0x40, 0xe8, 0xfb, 0xff, 0xff, 0xff, 0xc3],
        [0x40, 0x40, 0x40, 0x40, 0x40, 0x40, 0x75, 0x02, 0x40, 0x40, 0x40, 0xe8, 0xf8, 0xff,
            0xff, 0xff, 0xc3],
        // A loop left by a jump, to a switch whose cases wait though what follows a loop is taken.
        [0x49, 0x74, 5, 0xeb, 0xfb, 0x90, 0x90, 0x90, 0x83, 0xe0, 1, 0xff, 0x24, 0x85, 0x18,
            0x10, 0x40, 0, 0x40, 0xc3, 0x41, 0xc3, 0x90, 0x90, 0x12, 0x10, 0x40, 0, 0x14, 0x10,
            0x40, 0],
        // A callee that never ran, which what follows the loop runs into.
        [0xe8, 8, 0, 0, 0, 0x49, 0x74, 4, 0xeb, 0xf6, 0x90, 0x90, 0x90, 0xc3]];
    const { taken, left } = compare(cases.map((code, at)=>({ name: `never${at}`, at: FLOW_AT,
        code: Uint8Array.from(code), entry: FLOW_AT, under: { ...PLAIN,
            marks: new Uint8Array(MARKS).map((_, k)=>((k << 2) - FLOW_AT % (4 * MARKS) < ran[at]
                && k << 2 >= FLOW_AT % (4 * MARKS) ? 1 : 0)) } })));
    assert.deepEqual([taken, left], [4, {}]);
});

test('callees seen at a call fill the room they have past the caps, and no more', ()=>{
    // call eax; ret; then leaves of sixteen blocks each.
    const leaf = [...Array(15).fill([0x74, 0]).flat(), 0xc3];
    const code = Uint8Array.from([0xff, 0xd0, 0xc3, 0xcc, ...Array(40).fill(leaf).flat()]);
    const callTargets = new Map([[FLOW_AT,
        Array.from({ length: 40 }, (_, k)=>FLOW_AT + 4 + leaf.length * k)]]);
    const { taken, left } = compare([1, 4, 20, 128].map(maxBlocks=>({ name: `room${maxBlocks}`,
        code, at: FLOW_AT, entry: FLOW_AT, under: { ...PLAIN, maxBlocks, callTargets } })));
    assert.deepEqual([taken, left], [4, {}]);
});

/** Programs of long mode's switches, as compilers lay them out and with some bytes changed: tables
 * by address and from a base, made in the block, once in the region or before it.
 * @param {number} count @returns {Case[]} */
function switches64(count){
    const next = random(64);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const at = CORPUS.codeAt;
    const programs = [SWITCHES, HOISTED_SWITCHES, OVERWRITTEN_SWITCH, MASKED_SWITCHES, FAR_SWITCH]
        .map(code=>Buffer.from(code, 'hex'));
    return Array.from({ length: count }, (_, k)=>{
        const code = Uint8Array.from(programs[k % programs.length]);
        for (let left = k < programs.length ? 0 : pick(4); left > 0; left--)
        {
            code[pick(code.length)] = pick(2) === 0 ? pick(256) : pick(9);
        }
        // From any of its instructions: the base is then the program's register's.
        /** @type {number[]} */
        const starts = [];
        for (let eip = at; eip < at + code.length;)
        {
            const one = decode(address=>code[address - at] ?? 0xf4, eip, MODE_64);
            starts.push(eip);
            eip += 'refused' in one ? 1 : one.length;
        }
        return { name: `switches${k}`, code, at, bits: 64, entry: pick(3) === 0 ? at
            : starts[pick(starts.length)],
        // The base `HOISTED_SWITCHES` has in r13, whichever register is asked for.
        under: { ...PLAIN, bases: Array.from({ length: 16 }, (_empty, reg)=>[reg, at + 0xe4]) } };
    });
}

test('long mode: images, seeded programs, flow, switches and bytes at random, each region alike',
    t=>{
        const met = { switches: 0, wide: 0, before: 0, bases: 0, far: 0, cut: 0, predicted: 0 };
        const parts = pool(), next = random(6464);
        const programs = Array.from({ length: 600 }, (_, k)=>[program(parts, k + 1, 60),
            nested(parts, k + 1), stacked(parts, k + 1, 40)]).flat().map(({ text, code })=>
            /** @type {Case} */ ({ name: text, code: Uint8Array.from(Buffer.from(code, 'hex')),
                at: CORPUS.codeAt, entry: CORPUS.codeAt, bits: 64 }));
        const bytes = Array.from({ length: 20_000 }, (_, k)=>/** @type {Case} */ ({
            name: `bytes${k}`, code: Uint8Array.from({ length: 48 }, (__, n)=>(n === 0 && k % 2
                ? 0x40 + next() * 16 : next() * 256)), at: 0x80000, entry: 0x80000, bits: 64 }));
        const plain = [...images(64), ...programs, ...flows(600, 64), ...switches64(2000)];
        const regions = [...plain, ...bytes, ...[1, 2, 3].flatMap(seed=>
            [...conditioned(plain, seed)])];
        const { left } = compare(regions);
        assert.deepEqual(left, {});
        for (const one of regions)
        {
            const region = formRegion(readerOf(one), one.entry, optionsOf(one));
            const exits = region.blocks.map(({ exit })=>exit);
            const tables = exits.flatMap(({ table })=>table ?? []);
            met.switches += tables.length > 0 ? 1 : 0;
            met.wide += tables.some(({ entrySize })=>entrySize === 8) ? 1 : 0;
            met.before += tables.some(({ before: at })=>at !== undefined) ? 1 : 0;
            met.bases += tables.length > 0 && region.bases !== undefined ? 1 : 0;
            met.far += exits.some(({ targets })=>targets.some(to=>to < 0 || to >= 2 ** 32)) ? 1 : 0;
            met.cut += exits.some(({ kind })=>kind === 'cut') ? 1 : 0;
            met.predicted += exits.some(({ predicted })=>predicted) ? 1 : 0;
        }
        t.diagnostic(`${regions.length} regions, ${JSON.stringify(met)}`);
        assert.ok(Object.values(met).every(count=>count >= 50), JSON.stringify(met));
    });

test('a summary: starts that do nothing, what goes through esp, the tops calls are made at', ()=>{
    const jumps = (/** @type {number} */ count, /** @type {number[]} */ ...end)=>
        [...Array(count).fill([0xeb, 0]).flat(), ...end];
    // To code of its own that no leaf is, so the call stays one out of the region.
    const call = [0xe8, 0, 1, 0, 0, 0xc3];
    const cases = [
        ...[0, 1, 2, 3, 4, 5].map(count=>jumps(count, 0xc3)),
        ...[0, 4, 248, 250, 252, 256].map(popped=>jumps(1, 0xc2, popped & 0xff, popped >> 8)),
        [0x66, 0xc3], jumps(1, 0x66, 0xc3), [0xf3, 0xc3],
        // Pushes with no operation of the emitter's, and what is no push.
        ...[[0x06], [0x0e], [0x16], [0x1e], [0x0f, 0xa0], [0x0f, 0xa8], [0x60], [0x61], [0x9c],
            [0x9d], [0xc8, 8, 0, 0], [0xc9], [0x50], [0x58], [0x8b, 0x44, 0x24, 4],
            [0x8b, 0x04, 0x0c]].map(one=>[...one, 0xc3]),
        // fld1, fstp st0, fxch, fninit, emms, movd mm0, eax, movd xmm0, eax and fbld before a call.
        ...[[0xd9, 0xe8], [0xdd, 0xd8], [0xd9, 0xc9], [0xdb, 0xe3], [0xd9, 0xe8, 0x0f, 0x77],
            [0xd9, 0xe8, 0x0f, 0x6e, 0xc0], [0x0f, 0x77, 0xd9, 0xe8],
            [0xd9, 0xe8, 0x66, 0x0f, 0x6e, 0xc0], [0x0f, 0x77], [0xdf, 0x20]]
            .map(one=>[...one, ...call])];
    const { taken, left } = compare(cases.flatMap((code, at)=>[0, 3, 7].map(top=>({ top,
        name: `summary${at}`, code: Uint8Array.from(code), at: FLOW_AT, entry: FLOW_AT }))));
    assert.deepEqual([taken, left], [3 * cases.length, {}]);
});

test('stops, shut pages, caps, marks and calls seen: each region alike', t=>{
    const met = { stopped: 0, shut: 0, cut: 0, moved: 0, cold: 0, unmet: 0,
        predicted: 0, quiet: 0 };
    for (let seed = 1; seed <= 6; seed++)
    {
        const regions = [...conditioned([...corpus(32), ...flows(400)], seed)];
        const { left } = compare(regions);
        assert.deepEqual(left, {});
        for (const one of regions)
        {
            const { stops, shut, maxBlocks, marks } = /** @type {Under} */ (one.under);
            const { words } = reference({ ...one, under: PLAIN });
            const own = reference(one);
            const other = own.words.join() !== words.join();
            const plain = maxBlocks === 128 && marks === undefined
                && /** @type {Under} */ (one.under).callTargets?.size === 0;
            met.stopped += other && plain && stops.length > 0 && shut.length === 0 ? 1 : 0;
            met.shut += other && plain && stops.length === 0 ? 1 : 0;
            met.cut += own.full ? 1 : 0;
            met.moved += own.moved ? 1 : 0;
            const { blocks } = formRegion(address=>one.code[address - one.at] ?? 0xf4, one.entry,
                { callTargets: one.under?.callTargets });
            met.predicted += blocks.some(({ exit })=>exit.predicted) ? 1 : 0;
            met.quiet += blocks.some(({ exit })=>exit.quiet) ? 1 : 0;
            met.unmet += marks !== undefined && own.stops.length > new Set(stops).size ? 1 : 0;
            met.cold += /(^|,)(65538|131074|196610)(,|$)/.test(own.words.join()) ? 1 : 0;
        }
    }
    t.diagnostic(JSON.stringify(met));
    assert.ok(Object.values(met).every(count=>count >= 10), 'each condition changes regions');
});

/** A loop round a switch of sixteen cases, each with a way out and one back: under the caps few of
 * them come in. By how many ways out are code already in the region, it is worth keeping or not.
 * @param {number} maxBlocks @param {number} apart  cases of code of their own
 * @param {number[]} stops @returns {Case} */
function switchLoop(maxBlocks, apart, stops){
    const LOOP = 1, CASES = 32, TABLE = 32 + 16 * 8;
    const code = new Uint8Array(TABLE + 64).fill(0xcc);
    const u32 = (/** @type {number} */ value)=>[value, value >> 8, value >> 16, value >> 24];
    // inc eax; then and ecx, 15; jmp [table + ecx * 4].
    code.set([0x40, 0x83, 0xe1, 15, 0xff, 0x24, 0x8d, ...u32(FLOW_AT + TABLE)]);
    for (let k = 0; k < 16; k++)
    {
        const at = CASES + 8 * k;
        // jz to the next case; jmp back to the loop; ret.
        code.set([0x74, 6, 0xeb, LOOP - at - 4 & 0xff, 0xc3], at);
        code.set(u32(FLOW_AT + CASES + 8 * (k < apart ? k : 0)), TABLE + 4 * k);
    }
    return { name: `switch${maxBlocks},${apart}`, code, at: FLOW_AT, entry: FLOW_AT,
        beside: [FLOW_AT + LOOP], under: { ...PLAIN, maxBlocks, stops } };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`calls of a runtime's functions, by their prints: each alike, ${bits} bits`, t=>{
        const next = random(515);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const met = { regions: 0, direct: 0, slot: 0, stub: 0, word: 0, body: 0, cut: 0 };
        const cases = [...conditioned(flows(2500, bits), 31)].map(one=>withHelpers(one, pick));
        const { left } = compare(cases);
        assert.deepEqual(left, {});
        for (const one of cases)
        {
            const { blocks } = formRegion(readerOf(one), one.entry, optionsOf(one));
            const made = blocks.flatMap(({ instructions })=>instructions)
                .filter(({ helper, thunk })=>helper !== undefined && thunk === undefined);
            met.regions += made.length > 0 ? 1 : 0;
            met.direct += made.some(({ op, crtSlot })=>op === 'crt' && crtSlot === undefined)
                ? 1 : 0;
            met.slot += made.some(({ crtSlot, stub })=>crtSlot !== undefined && !stub) ? 1 : 0;
            met.stub += made.some(({ stub })=>stub !== undefined) ? 1 : 0;
            met.word += made.some(({ crtWord })=>crtWord !== undefined) ? 1 : 0;
            met.body += made.some(({ op })=>op !== 'crt') ? 1 : 0;
            met.cut += made.length > 0 && blocks.some(({ exit })=>exit.kind === 'cut') ? 1 : 0;
        }
        t.diagnostic(JSON.stringify(met));
        // Long mode's have no body: each is an operation of its own.
        bits === 64 && (met.body += 15);
        assert.ok(Object.values(met).every(count=>count >= 15), JSON.stringify(met));
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test('formed for the first time beside regions that run: the same stops, and the same region, '
        + `${bits} bits`, async t=>{
        const run = /** @type {any} */ (await createMemory({ memory: { hot: 64 << 20 } }));
        const entries = createEntries({ run });
        const facts = createRegionFacts(run);
        const places = { code: run.place(1 << 20), marks: run.place(MARKS) };
        const rust = createRustEmitter(run.memory, run.place(ROOM), MODULE, ROOM);
        const told = run.place(1 << 16);
        const next = random(77);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const loops = [1, 2, 3, 4, 6, 9, 14, 20].flatMap(most=>[1, 2, 3, 4, 5, 8, 16].flatMap(
            apart=>Array.from({ length: 8 }, (_, k)=>switchLoop(most, apart,
                k < 4 ? [] : [FLOW_AT + 32 + 8 * (k - 3)]))));
        const met = { held: 0, unmet: 0, both: 0 };
        const mode = bits === 64 ? { mode: MODE_64 } : {};
        for (const one of [...bits === 32 ? loops : [...conditioned(switches64(600), 23)],
            ...conditioned([...images(bits), ...flows(400, bits)], 21),
            ...conditioned([...images(bits), ...flows(400, bits)], 22)])
        {
            const { marks, stops } = /** @type {Under} */ (one.under);
            const top = one.top ?? 0;
            const read = readerOf(one);
            const { ran: ranHere, baseOf, ...under } = optionsOf(one);
            // Others run: regions from starts of this one, at its top, another or whichever.
            const starts = formRegion(read, one.entry, mode).entries;
            const beside = one.beside
                ?? Array.from({ length: pick(4) }, ()=>starts[pick(starts.length)]);
            const others = beside.map((/** @type {number} */ begun)=>{
                const region = formRegion(read, begun,
                    { ...mode, maxBlocks: 1 + pick(one.beside === undefined ? 40 : 2) });
                const at = facts.put(summaryOf(region, top), builtWords({}), 0);
                const its = [top, ANY_TOP, pick(8)][pick(3)];
                const slots = region.entries.filter(start=>entries.entryOf(start, its) < 0)
                    .map((start, i)=>entries.add(start, ()=>0, i, its));
                slots.forEach(slot=>entries.hold(slot, at));
                return { facts: at, slots };
            });
            const { mask, words } = heldWords(entries, facts, run.memory.buffer);
            new Uint32Array(run.memory.buffer, told, words.length + 1).set([mask, ...words]);
            const switchOnce = pick(2) === 0;
            const seam = stops[0];
            const wanted = formFirst({ seen: ranHere ?? null,
                running: { holderAt: entries.holderAt, holds: facts.holds, switchOnce },
                form: ({ stops: given, ran, bases }, first)=>formRegion(read, one.entry, { ...under,
                    stops: given, ...ran && { ran }, ...bases !== undefined
                        ? { baseOf: basesBy(bases) } : first && baseOf && { baseOf } }) },
            top, seam);
            const { unrun, held } = wanted;
            const why = formHere(rust, { ...one, under: { .../** @type {Under} */ (one.under),
                marks, stops: seam === undefined ? [] : [seam] } }, places,
            [1 | (switchOnce ? 2 : 0), told]);
            assert.equal(why, 0, one.name);
            assert.deepEqual([rust.formed[9], rust.formed[10]], [unrun.length, held.length],
                one.name);
            assert.deepEqual(answered(rust), keptOf(wanted.region, top, bits), one.name);
            met.held += held.length > 0 ? 1 : 0;
            met.unmet += unrun.length > 0 ? 1 : 0;
            met.both += held.length > 0 && unrun.length > 0 ? 1 : 0;
            others.forEach(({ facts: at, slots })=>{
                slots.forEach(slot=>entries.remove(slot));
                facts.drop({ facts: at });
            });
        }
        t.diagnostic(JSON.stringify(met));
        assert.ok(Object.values(met).every(count=>count >= 50), JSON.stringify(met));
    });
}

test('read where it runs, through frames, closed pages, stubs and stacks: each region alike', t=>{
    const layout = ownLayout({ ramSize: 16 << 20, hashSlots: 1 << 12 });
    const at = pagesFor(layout, tablesSize(layout)) << 16;
    const pages = (at + ROOM >> 16) + 1;
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const rust = createRustEmitter(memory, at, MODULE, ROOM);
    const view = new DataView(memory.buffer);
    const told = at + ROOM, words = new Uint32Array(memory.buffer, told, 256);
    const bits = new Int32Array(memory.buffer, 0x100000 + layout.ramBase, 1 << 15);
    const next = random(909);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const met = { closed: 0, shut: 0, stubs: 0, stacks: 0, moved: 0 };
    for (const one of [...[...corpus(32)].filter(
        (/** @type {Case} */ { code })=>code.length < 1 << 18), ...flows(600)])
    {
        const first = one.at >>> 12, last = one.at + one.code.length - 1 >>> 12;
        // Its frames wherever in RAM, past where the stacks' bits lie, their pages open or not.
        const frame = 0x20 + pick(0x80);
        const from = one.at >>> 16, to = one.at + one.code.length - 1 >>> 16;
        for (let k = from; k <= to; k++)
        {
            const delta = (frame + k - from << 16) - (k << 16);
            view.setUint32(mmuAt(layout) + 4 * k, (delta | pick(2)) >>> 0, true);
        }
        const ram = relinkPages(memory.buffer, layout, []);
        rust.bytes.set(one.code, layout.ramBase + (frame << 16) + (one.at & 0xffff));
        const flags = Array.from({ length: last - first + 1 },
            ()=>(pick(5) > 0 ? [0, PageFlag.HAS_CODE][pick(2)] : 1 << pick(6)));
        rust.bytes.set(flags, pageFlagsAt(layout) + first);
        const some = ()=>Array.from({ length: pick(3) }, ()=>first + pick(last - first + 1));
        const stubs = some();
        const runs = new PageRuns();
        some().forEach(page=>runs.add(page, page + pick(2)));
        const asBits = pick(2) === 0;
        const onStack = (/** @type {number} */ address)=>runs.has(address >>> 12);
        for (let page = first; page <= last + 1; page++)
        {
            bits[page >>> 5] |= Number(runs.has(page)) << (page & 31);
        }
        const list = [layout.ramBase, mmuAt(layout), pageFlagsAt(layout), pages, stubs.length,
            ...stubs, ...asBits ? [0xffffffff, bits.byteOffset]
                : [runs.bounds.length, ...runs.bounds]];
        words.set(list);
        const open = (/** @type {number} */ address)=>(rust.bytes[pageFlagsAt(layout)
            + (address >>> 12)] & (PageFlag.VOLATILE | PageFlag.INACCESSIBLE
            | PageFlag.NO_EXECUTE)) === 0;
        const { entry, top = 0 } = /** @type {Case} */ (one);
        const inStubs = stubs.includes(entry >>> 12);
        const region = formRegion(createLiveBytes(ram, null).stable, entry, { maxBlocks: 128,
            translatable: address=>open(address) && (inStubs ? address >>> 12 === entry >>> 12
                : !stubs.includes(address >>> 12) && (!onStack(address) || onStack(entry))) });
        const why = formHere(rust, { ...one, code: new Uint8Array(list.length) },
            { code: told, marks: 0 }, [LIVE, 0]);
        assert.equal(why, 0, one.name);
        assert.deepEqual(answered(rust), keptOf(region, top), one.name);
        met.closed += flags.includes(PageFlag.INACCESSIBLE) ? 1 : 0;
        met.shut += flags.includes(PageFlag.VOLATILE) ? 1 : 0;
        met.stubs += inStubs ? 1 : 0;
        met.stacks += runs.bounds.length > 0 ? 1 : 0;
        met.moved += frame !== from ? 1 : 0;
        bits.fill(0);
        rust.bytes.fill(0, pageFlagsAt(layout) + first, pageFlagsAt(layout) + last + 1);
        rust.bytes.fill(0, layout.ramBase + (frame << 16), layout.ramBase + (frame + to - from + 1
            << 16));
        for (let k = from; k <= to; k++)
        {
            view.setUint32(mmuAt(layout) + 4 * k, 0, true);
        }
    }
    t.diagnostic(JSON.stringify(met));
    assert.ok(Object.values(met).every(count=>count >= 50), JSON.stringify(met));
});

test('code written as it is read: what is decoded, hashed and kept is one text', async t=>{
    const layout = ownLayout({ ramSize: 1 << 20, hashSlots: 1 << 12 });
    const at = pagesFor(layout, tablesSize(layout)) << 16;
    const pages = (at + ROOM >> 16) + 1;
    const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const rust = createRustEmitter(memory, at, MODULE, ROOM);
    const told = at + ROOM, FROM = 0x2000, LENGTH = 1200;
    new Uint32Array(memory.buffer, told, 6).set([layout.ramBase, mmuAt(layout),
        pageFlagsAt(layout), pages, 0, 0]);
    // `inc eax` or `mov al, imm8`, a branch or a compare: another decoding from there on.
    const writer = new Worker(`
        const { workerData: { buffer, from, length } } = require('node:worker_threads');
        const bytes = new Uint8Array(buffer, from, length);
        const texts = [0x40, 0xb0, 0x90, 0x3c, 0x0f, 0x74];
        for (let k = 0; ; k = Math.imul(k, 1103515245) + 12345 >>> 0)
        {
            Atomics.store(bytes, (k >>> 8) % length, texts[(k >>> 3) % texts.length]);
        }`, { eval: true, workerData: { buffer: memory.buffer, from: layout.ramBase + FROM,
        length: LENGTH } });
    try
    {
        await onceOf(writer, 'online');
        const texts = new Set();
        // On a busy machine the writer may get little time of its own: on till it wrote enough.
        for (let k = 0; k < 4000 || texts.size <= 100 && k < 400000; k++)
        {
            const why = formHere(rust, { name: '', code: new Uint8Array(6), at: 0, entry: FROM },
                { code: told, marks: 0 }, [LIVE, 0]);
            assert.equal(why, 0);
            const got = answered(rust);
            const kept = Buffer.from(got.sourceBytes, 'hex');
            /** @type {Map<number, number>} */
            const text = new Map();
            for (let span = 0, from = 0; span < got.sources.length; span += 2)
            {
                for (let n = 0; n < got.sources[span + 1]; n++)
                {
                    text.set(got.sources[span] + n, kept[from++]);
                }
            }
            const again = formRegion(address=>text.get(address) ?? 0, FROM, { maxBlocks: 128,
                stops: got.stops });
            assert.equal(got.hash, again.hash, `forming ${k}`);
            texts.add(got.hash);
        }
        t.diagnostic(`${texts.size} texts`);
        assert.ok(texts.size > 100, `${texts.size} texts met: nothing was written`);
    }
    finally
    {
        await writer.terminate();
    }
});

/** Where a summary's sources begin, and how many words they are. @param {Uint32Array} summary */
function sourceWords(summary){
    const from = WIDTHS.reduce((at, width, part)=>at + width * summary[part], SUMMARY_PARTS);
    return { from, length: 3 * summary[WIDTHS.length] };
}

/** That the Rust read of a region all the JavaScript did: that looks at a callee once for all of
 * a batch, and tells what was read for it with one region alone. The summary is then given the
 * other's sources, for the rest to be compared.
 * @param {any} got @param {any} wanted */
function readsAll(got, wanted){
    if (got.summary === undefined || wanted.summary === undefined)
    {
        return;
    }
    const spans = [got, wanted].map(({ summary })=>sourcesOf(summary,
        (start, end)=>new Uint8Array(end - start)));
    const read = new Set(spans[0].flatMap(({ start, bytes })=>
        Array.from(bytes, (_, k)=>start + k)));
    assert.ok(spans[1].every(({ start, bytes })=>bytes.every((_, k)=>read.has(start + k))),
        'a byte the JavaScript read and the Rust did not');
    const mine = sourceWords(got.summary), other = sourceWords(wanted.summary);
    got.summary[WIDTHS.length] = wanted.summary[WIDTHS.length];
    got.summary = Uint32Array.from([...got.summary.slice(0, mine.from),
        ...wanted.summary.slice(other.from, other.from + other.length),
        ...got.summary.slice(mine.from + mine.length)]);
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test('a translator\'s batch: what is told of its regions, its module and rows are the same, '
        + `${bits} bits`, async t=>{
        const run = /** @type {any} */ (await createMemory({ memory: { hot: 64 << 20 } }));
        const entries = createEntries({ run });
        const facts = createRegionFacts(run);
        const ram = { buffer: run.memory.buffer, tables: 0, mmu: run.place(1 << 19),
            pageFlags: run.place(1 << 21),
            entryBytes: undefined, ramBase: run.place(5 << 20), codeBase: 0, pages: [] };
        const [seenAt, bitsAt, claimsAt] = [1 << 12, 1 << 17, 1 << 16].map(size=>run.place(size));
        const emitterIn = (/** @type {number} */ room)=>
            rustEmitter(run.memory, run.place(room), MODULE, { room, guest: true,
                widths: [bits] });
        const rust = emitterIn(RUST_MOST);
        const buffer = ram.buffer = run.memory.buffer;
        const bytes = new Uint8Array(buffer);
        let next = random(4242);
        const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
        const long = bits === 64, mode = long ? { mode: MODE_64 } : {};
        const { layout: usual, features, options, job } = batchOptions(SETS[0]);
        const layout = long ? ownLayout({ ramSize: 16 << 20, ramBase: 0, bits }) : usual;
        const met = { made: 0, covered: 0, nothing: 0, brought: 0, unrun: 0, held: 0, stubs: 0,
            unformed: 0, again: 0, missed: 0, refused: 0, empty: 0 };
        /** By arm, the regions it formed once more to emit them. @type {Map<any, number>} */
        const again = new Map();
        /** Each batch down the JavaScript's path and by each of `arms`: all the same. `between`:
         * called when one has formed a batch and not begun to emit it.
         * @param {any[]} arms
         * @param {(arm: any, at: number, length: number) => void} between */
        const play = (arms, between)=>{
            next = random(4242);
            Object.keys(met).forEach(name=>{ met[/** @type {'made'} */ (name)] = 0; });
            for (let seed = 1; seed <= 300; seed++)
            {
                // Each fifth a loop round a switch, the loop held by a region of a block or two.
                const most = seed % 5 === 0 ? 1 + pick(20) : 128;
                const { code, at, beside, under } = most < 128 && !long
                    ? switchLoop(most, 1 + pick(16), [])
                    : /** @type {Case} */ (flowProgram(seed, bits));
                // Its code past the first 4 GiB, by the tables of there.
                ram.codeBase = long && seed % 2 === 0 ? 2 ** 32 : 0;
                const flagsAt = ram.pageFlags + ram.codeBase / 4096;
                const registers = long ? Array.from({ length: 16 }, (_, reg)=>
                    under?.bases?.find(([one])=>one === reg)?.[1] ?? null) : undefined;
                // Each third finds a runtime's functions among its own.
                const form = { ...mode, maxBlocks: most, leafCalls: true, ...seed % 3 > 0 ? {}
                    : { helpers: withHelpers({ name: '', code, at, entry: at, bits },
                        pick).helpers } };
                bytes.set(code, ram.ramBase + at);
                const first = at >>> 12, count = (code.length >>> 12) + 1;
                for (let page = first; page < first + count; page++)
                {
                    bytes[flagsAt + page] = pick(12) === 0 ? PageFlag.VOLATILE : 0;
                }
                const start = ()=>(beside === undefined ? at + APART * pick(FUNCTIONS) : at);
                for (let k = 0; k < 1 << 12; k++)
                {
                    bytes[seenAt + k] = pick(6) === 0 ? 0 : 1;
                }
                // Some of its functions are held by regions that run.
                const slots = Array.from({ length: beside?.length ?? pick(6) }, (_, k)=>{
                    const region = formRegion(address=>code[address - at] ?? 0,
                        beside?.[k] ?? start(),
                        { ...mode, maxBlocks: beside === undefined ? 128 : 1 + pick(2) });
                    const place = facts.put(summaryOf(region, 0), builtWords({}), 0);
                    const its = region.entries.filter(one=>entries.entryOf(one, ANY_TOP) < 0)
                        .map((one, i)=>entries.add(one, ()=>0, i, ANY_TOP));
                    its.forEach(slot=>entries.hold(slot, place));
                    return { its, place };
                });
                const jobs = Array.from({ length: 1 + pick(10) }, ()=>({ ...job, registers,
                    entry: start() + (pick(8) === 0 ? pick(40) : 0),
                    entryTop: pick(3) === 0 ? pick(8) : 0, checked: pick(2) === 0,
                    ...pick(6) === 0 ? { seam: start() } : {} }));
                // Some run, and are formed again for where their calls were seen to go.
                const running = jobs.filter(()=>pick(4) === 0).map(one=>{
                    const { blocks } = formRegion(address=>code[address - at] ?? 0, one.entry,
                        mode);
                    const places = blocks.flatMap(({ start: from, exit })=>[from, ...exit.targets]);
                    const sites = blocks.flatMap(({ exit, instructions })=>
                        (exit.kind === 'indirect' || exit.kind === 'call' || exit.kind === 'jcc')
                            && pick(2) === 0 ? [instructions.at(-1)?.eip ?? 0] : []);
                    const targets = sites.map(site=>/** @type {[number, number[]]} */ ([site,
                        Array.from({ length: pick(4) }, ()=>(pick(2) === 0 ? start()
                            : places[pick(places.length)]))]));
                    return { ...one, seam: undefined, copies: pick(2) === 0, again: {
                        targets: targets.filter(()=>pick(8) > 0),
                        added: targets.map(([site, to])=>/** @type {[number, number[]]} */ ([site,
                            to.filter(()=>pick(2) === 0)])).filter(([, to])=>to.length > 0),
                        worth: pick(4) === 0, ...pick(3) > 0 ? {}
                            : { stops: [places[pick(places.length)]].sort((a, b)=>a - b) } } };
                });
                jobs.push(...running);
                const others = pick(4) === 0 ? null : heldTables(entries, facts, buffer);
                const around = { buffer, held: others,
                    seen: pick(4) === 0 ? null : { at: seenAt, mask: (1 << 12) - 1 },
                    stacks: [null, { at: bitsAt }, { runs: [first + 1, first + 2] }][pick(3)],
                    stubs: pick(4) === 0 ? [first + pick(count)] : [], most: 4 + pick(40),
                    fresh: { ...job, checked: false }, switchOnce: pick(2) === 0,
                    claimed: { buffer, at: claimsAt, length: 1 << 14, ticket: 1, before: [] } };
                const batch = (/** @type {any} */ apart, formedAll = ()=>{})=>{
                    bytes.fill(0, claimsAt, claimsAt + (1 << 16));
                    const { over, ...formed } = formBatch({ jobs, ram, form, around,
                        former: apart?.former });
                    const told = structuredClone(formed);
                    formedAll();
                    const once = apart?.told.formed.regions;
                    const { module, rows, bodies } = relinkBatch({ jobs: formed.jobs,
                        ram: { ...ram, pages: formed.pages }, form }, layout, features, options,
                    undefined, over, apart);
                    bytes.set(code, ram.ramBase + at);
                    again.set(apart, (again.get(apart) ?? 0) + apart?.told.formed.regions - once);
                    return { told, module: Buffer.from(module), rows: structuredClone(rows),
                        bodies };
                };
                const wanted = batch(null);
                arms.forEach((arm, k)=>{
                    const got = batch(arm, ()=>between(arm, at, code.length));
                    const what = `program ${seed}, arm ${k}`;
                    got.told.firsts.forEach((/** @type {any} */ one, /** @type {number} */ n)=>
                        readsAll(one, wanted.told.firsts[n]));
                    got.told.jobs.forEach((/** @type {any} */ one, /** @type {number} */ n)=>
                        readsAll(one, wanted.told.jobs[n]));
                    assert.deepEqual(got.told, wanted.told, what);
                    assert.deepEqual(got.rows, wanted.rows, what);
                    assert.deepEqual(got.bodies, wanted.bodies, what);
                    assert.ok(got.module.equals(wanted.module), `${what}: the module`);
                });
                const { firsts, stops } = wanted.told;
                firsts.forEach((/** @type {any} */ one)=>{
                    met[/** @type {'made'} */ (one.none ?? 'made')]++;
                });
                met.brought += firsts.length - jobs.length;
                met.unrun += stops.unrun;
                met.held += stops.held;
                met.stubs += around.stubs.length;
                firsts.forEach((/** @type {any} */ one)=>{
                    met.again += one.none === 'unformed' || one.targets !== undefined ? 1 : 0;
                    met.empty += one.summary?.[0] === 0 ? 1 : 0;
                    met.missed += one.missed?.length > 0 ? 1 : 0;
                    met.refused += one.refused?.length > 0 ? 1 : 0;
                });
                slots.forEach(({ its, place })=>{
                    its.forEach(slot=>entries.remove(slot));
                    facts.drop({ facts: place });
                });
            }
        };
        if (long)
        {
            // None is emitted in Rust yet: the JavaScript emits what was formed here.
            // One that holds none forms each again as its job says, and comes as far with it.
            const bare = emitterIn(RUST_MOST);
            bare.former.hold = ()=>0;
            play([rust, bare], ()=>{});
            assert.equal(again.get(rust), 0, 'each formed once');
            assert.ok(Number(again.get(bare)) >= 1000, 'each formed again');
            assert.deepEqual([...bare.told.why], [...rust.told.why], 'and the same');
            const formed = [...rust.told.why].filter(([why])=>!/^(long mode|shape)/.test(why));
            assert.deepEqual(formed, [], 'each formed here');
            t.diagnostic(JSON.stringify(met));
            assert.ok(Object.values(met).every(count=>count >= 20), JSON.stringify(met));
            return;
        }
        // The code is written once all are formed: those held are emitted as they were then, and
        // none is formed again.
        play([rust], (_, at, length)=>{
            bytes.fill(0xf4, ram.ramBase + at, ram.ramBase + at + length);
        });
        assert.equal(again.get(rust), 0, 'each formed once');
        // Where one has no room to be formed beside those held, or to be emitted - told so here of
        // each third held - they are let go: as many are taken as where none is held.
        const room = BEFORE + (rust.rust.exports.arena_most() - (32 << 10) & ~15);
        const [tight, bare, refusing] = [room, room, RUST_MOST].map(emitterIn);
        bare.former.hold = ()=>0;
        const { emitFormed, former: { take } } = refusing;
        let asked = 0;
        let held = false;
        refusing.former.take = (at, length)=>held = take(at, length);
        refusing.emitFormed = (context, told)=>{
            const refused = held && ++asked % 3 === 0;
            held = false;
            refusing.emitter.why = refused ? ROOM_WHY : '';
            return refused ? null : emitFormed(context, told);
        };
        play([tight, bare, refusing], ()=>{});
        const twice = [tight, bare, refusing].map(one=>again.get(one) ?? 0);
        t.diagnostic(`formed once more: ${twice[0]} in a room of ${room}, ${twice[1]} none held,`
            + ` ${twice[2]} with a third of ${asked} refused`);
        assert.equal(tight.told.taken.regions, bare.told.taken.regions, 'as many taken');
        assert.ok(twice[0] > 0 && twice[0] < twice[1], 'some held and some let go');
        assert.equal(refusing.told.taken.regions, rust.told.taken.regions, 'taken once let go');
        assert.ok(twice[2] >= 20 && twice[2] < twice[1], 'let go for one refused');
        assert.equal(rust.told.why.get('room') ?? 0, 0, 'a worker\'s room does for all');
        t.diagnostic(JSON.stringify({ ...met, taken: rust.told.taken.regions,
            left: Object.fromEntries(rust.told.why) }));
        assert.ok(Object.values(met).every(count=>count >= 20), JSON.stringify(met));
        assert.deepEqual([...rust.told.why], [['shape', met.empty]], 'only those with no code');
    });
}
