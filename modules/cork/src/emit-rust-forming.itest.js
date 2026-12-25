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
import { corpus } from '../../../tools/lib/emit-corpus.mjs';
import { Answer, PLACE_BYTES, createRustEmitter } from './emit-rust.js';
import { formRegion } from './region.js';
import { summaryOf } from './runtime/summary.js';
import { random } from './testing/sequences.js';
import { integerProgram } from './testing/integer-programs.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

/** At least so many of the corpus's regions are taken: raised with each layer, never lowered. */
const TAKEN = 1081;
const SEEDS = 1000;
const CODE_AT = 0x1234, EMITTER_AT = (2 << 20) + 0x4560;
const MARKS_AT = 1 << 20, MARKS = 1 << 12;
const KINDS = ['', 'fallthrough', 'jcc', 'jump', 'call', 'indirect', 'ret', 'hlt', 'cut',
    'trap', 'loop', 'fault', 'refused'];

before(placeTestWorkspace);

/** The slot a call of an import's stub goes through. @param {any} last */
const stubOf = last=>(last?.thunk === undefined ? [] : [last.operands[0].disp]);

/** A region as the words of `told.rs`, by the format's description and not by the writer's code.
 * @param {import('./region.js').Region} region */
const wordsOf = region=>[region.entry, region.blocks.length, ...region.blocks.flatMap(
    ({ start, end, exit, instructions })=>[start, end, KINDS.indexOf(exit.kind)
        | (exit.predicted ? 0x100 : 0) | (exit.quiet ? 0x200 : 0)
        | (stubOf(instructions.at(-1)).length > 0 ? 0x400 : 0)
        | exit.targets.reduce((bits, to, k)=>bits | (exit.cold?.includes(to) ? 1 << 16 + k : 0), 0),
    exit.next, ...stubOf(instructions.at(-1)), exit.targets.length,
    ...exit.targets, exit.table?.entries.length ?? 0, ...exit.table === undefined ? []
        : [exit.table.index, exit.table.address, ...exit.table.entries]])];

/** What a region is formed under, as a run tells it. @typedef {{ maxBlocks: number,
 *     maxBytes: number, stops: number[], shut: number[], marks?: Uint8Array,
 *     callTargets?: Map<number, number[]> }} Under  `marks`:
 *     a byte per four of code, wrapping, not zero where code was jumped to */
/** @type {Under} */
const PLAIN = { maxBlocks: 128, maxBytes: 8192, stops: [], shut: [] };
/** @typedef {{ name: string, code: Uint8Array, at: number, entry: number, top?: number,
 *     under?: Under }} Case */

/** @param {Case} asked */
function reference({ code, at, entry, top = 0, under: { shut, marks, ...under } = PLAIN }){
    const region = formRegion(address=>code[address - at] ?? 0xf4, entry, { ...under,
        translatable: address=>!shut.includes(address >>> 12),
        ...marks && { ran: address=>marks[address >>> 2 & marks.length - 1] > 0 } });
    const sources = /** @type {{ start: number, bytes: Uint8Array }[]} */ (region.sources);
    const pages = (/** @type {any} */ set)=>Array.from({ length: set.size }, (_, k)=>set.at(k));
    return { words: wordsOf(region), bytes: region.bytes, full: region.full === true,
        moved: region.moved === true, stops: region.stops ?? [],
        summary: [...summaryOf(region, top)],
        hash: region.hash, pages: pages(region.pages), reads: pages(region.reads),
        granted: pages(region.formable),
        sources: sources.flatMap(one=>[one.start, one.bytes.length]),
        sourceBytes: Buffer.concat(sources.map(one=>one.bytes)).toString('hex') };
}

/** @param {ReturnType<typeof createRustEmitter>} rust */
function answered({ words, bytes }){
    const list = (/** @type {number} */ at, by = 1)=>Array.from(new Uint32Array(bytes.buffer,
        words[at], words[at + 1] * by));
    const hex = (/** @type {number} */ at)=>words[at].toString(16).padStart(8, '0');
    return { words: list(Answer.WASM), bytes: words[Answer.BYTES], full: words[Answer.FULL] !== 0,
        moved: words[4] !== 0, stops: list(5), summary: list(7),
        hash: hex(Answer.HASH) + hex(Answer.HASH + 1), pages: list(Answer.PAGES),
        reads: list(Answer.READS), granted: list(Answer.GRANTED),
        sources: list(Answer.SOURCES, 2),
        sourceBytes: Buffer.from(bytes.subarray(words[Answer.SOURCE_BYTES],
            words[Answer.SOURCE_BYTES] + words[Answer.SOURCE_BYTES_LENGTH])).toString('hex') };
}

/** @param {Iterable<Case>} regions */
function compare(regions){
    const pages = Math.ceil((EMITTER_AT + PLACE_BYTES) / 65536);
    const rust = createRustEmitter(new WebAssembly.Memory({ initial: pages, maximum: pages,
        shared: true }), EMITTER_AT);
    let taken = 0;
    /** @type {Record<string, number>} */
    const left = {};
    for (const asked of regions)
    {
        rust.bytes.set(asked.code, CODE_AT);
        const { maxBlocks, maxBytes, stops, shut, marks, callTargets } = asked.under
            ?? PLAIN;
        marks && rust.bytes.set(marks, MARKS_AT);
        const words = [maxBlocks, maxBytes, marks ? MARKS_AT : 0, marks ? marks.length - 1 : 0,
            stops.length, ...stops, shut.length, ...shut,
            ...[...callTargets ?? []].flatMap(([site, places])=>[site, places.length, ...places])];
        const at = rust.exports.input(words.length, 0);
        new Uint32Array(rust.bytes.buffer, at, words.length).set(words);
        if (rust.exports.form_alone(CODE_AT, asked.code.length, asked.at, asked.entry,
            asked.top ?? 0, at,
            words.length) !== 0)
        {
            const why = rust.refusal().replace(/ at .*/, '');
            left[why] = (left[why] ?? 0) + 1;
            continue;
        }
        assert.deepEqual(answered(rust), reference(asked), asked.name);
        taken++;
    }
    return { taken, left };
}

test('the corpus: each region it forms is the JavaScript\'s', t=>{
    const { taken, left } = compare(corpus(32));
    t.diagnostic(`${taken} taken, left ${JSON.stringify(left)}`);
    assert.ok(taken >= TAKEN, `${taken} regions taken of the ${TAKEN} it is known to`);
    assert.deepEqual(Object.keys(left).filter(why=>/^(operation|form):/.test(why)), [],
        'one refused for what it cannot emit');
});

test('seeded integer programs: every one formed alike', ()=>{
    const { taken, left } = compare((function* (){
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            yield { name: `integer${seed}`, code: integerProgram(seed), at: 0x80000,
                entry: 0x80000 };
        }
    })());
    assert.deepEqual(left, {});
    assert.equal(taken, SEEDS);
});

const FUNCTIONS = 48, APART = 0x180, FLOW_AT = 0x401000, SLOTS_AT = FUNCTIONS * APART;

/** Functions some pages apart that call one another, branch near and to far code, and return:
 * what the corpus's small images have little of. @param {number} seed @returns {Case} */
function flowProgram(seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const code = new Uint8Array(SLOTS_AT + 4 * FUNCTIONS).fill(0xcc);
    const u32 = (/** @type {number} */ value)=>[value, value >> 8, value >> 16, value >> 24];
    for (let slot = 0; slot < FUNCTIONS; slot++)
    {
        code.set(u32(pick(8) === 0 ? 0 : FLOW_AT + pick(FUNCTIONS) * APART), SLOTS_AT + 4 * slot);
    }
    for (let f = 0; f < FUNCTIONS; f++)
    {
        let at = f * APART;
        const from = at;
        const put = (/** @type {number[]} */ ...bytes)=>{
            code.set(bytes, at);
            at += bytes.length;
        };
        const any = ()=>pick(FUNCTIONS) * APART;
        if (f > 0 && pick(6) === 0)
        {
            // An import's stub.
            put(0xff, 0x25, ...u32(FLOW_AT + SLOTS_AT + 4 * pick(FUNCTIONS)));
            continue;
        }
        for (let left = 1 + pick(f === 0 ? 24 : 9); left > 0; left--)
        {
            put(0x40 + pick(4), 0x8b, 0x44, 0x24, 4 * pick(8));
            const kind = pick(10);
            const target = kind < 4 ? any() : from;
            // A near jump may land in an instruction: on other code, or on none.
            // jcc near ahead, jcc anywhere, call, call through a register, a jump back.
            kind < 2 ? put(0x0f, 0x80 + pick(16), ...u32(target - at - 6))
                : kind < 5 ? put(0xe8, ...u32(any() - at - 5))
                    : kind < 6 ? pick(2) === 0 ? put(0xff, 0xd0)
                        : put(0xff, 0x15, ...u32(FLOW_AT + SLOTS_AT + 4 * pick(FUNCTIONS)))
                        : kind < 9 ? put(0x70 + pick(16), pick(6))
                            : put(0x75, from - at - 2 & 0xff);
        }
        pick(5) === 0 ? put(0xe9, ...u32(any() - at - 5)) : put(0xc3);
    }
    return { name: `flow${seed}`, code, at: FLOW_AT, entry: FLOW_AT };
}

/** Regions under conditions of their own: stops at their instructions, blocks and callees, a page
 * no code is formed on, caps that cut them, and a stop where a cap cut.
 * @param {Iterable<Case>} regions @param {number} seed */
function* conditioned(regions, seed){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    for (const one of regions)
    {
        const form = (/** @type {object} */ under)=>formRegion(
            address=>one.code[address - one.at] ?? 0xf4, one.entry, under);
        const plain = form({});
        const starts = plain.blocks.flatMap(({ start, exit, instructions })=>[start,
            ...exit.targets, ...instructions.map(({ eip })=>eip)]);
        const caps = pick(3) === 0 ? { maxBlocks: 1 + pick(40), maxBytes: 1 + pick(150) }
            : { maxBlocks: 128, maxBytes: 8192 };
        const cuts = form(caps).blocks.filter(({ exit })=>exit.kind === 'cut').map(({ end })=>end);
        const stops = Array.from({ length: pick(4) }, ()=>starts[pick(starts.length)]);
        const page = starts[pick(starts.length)] >>> 12;
        // Where its indirect calls and far branches were seen to go, or that they were looked at.
        const sites = plain.blocks.flatMap(({ exit, instructions })=>{
            const last = instructions.at(-1);
            const far = exit.kind === 'jcc' || exit.kind === 'indirect' && last?.op === 'call';
            return far && last !== undefined && pick(2) === 0 ? [{ last, exit }] : [];
        });
        const callTargets = new Map(pick(2) === 0 ? [] : sites.map(({ last, exit })=>[last.eip,
            pick(4) === 0 ? [] : exit.kind === 'jcc' ? [exit.targets[0]]
                : Array.from({ length: 1 + pick(4) }, ()=>starts[pick(starts.length)])]));
        // Some of what the region reaches ran, from little of it to nearly all.
        const share = next();
        const marks = pick(2) === 0 ? undefined : new Uint8Array(MARKS);
        marks && starts.forEach(start=>{
            marks[start >>> 2 & MARKS - 1] = next() < share ? 1 : 0;
        });
        yield { ...one, top: pick(8), under: { stops: [...stops, ...cuts],
            shut: pick(3) === 0 && page !== one.entry >>> 12 ? [page] : [], ...caps,
            marks, callTargets } };
    }
}

const flows = (/** @type {number} */ count)=>Array.from({ length: count },
    (_, seed)=>flowProgram(seed + 1));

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
