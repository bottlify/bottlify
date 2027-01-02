/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The rounds of a slice made in wasm (`run_slice.rs`) against the host's own (`roundHere`): seeded
 * programs that call, leave for the host, work the x87 stack, step themselves for an instruction
 * and write over code that runs, their own loop's among it, leave the same registers and memory
 * at the end of every slice, having retired as many instructions by then.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { random } from '../../../../../cork/src/testing/seeded-pieces.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, CODE = 0x20000, FUNCTIONS = CODE + 0x1000, DATA = 0x40000, PORT = 0x1234;
const STACK = [0x80000, 0x90000];
/** Where the run the translated code reads flat has nothing. */
const PAST_RUN = 0x50000000;
const TURNS = 1500, SEEDS = 24;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi', 'eip'];

/** @param {32 | 64} bits @param {number} seed */
function programOf(bits, seed){
    const next = random(seed);
    const pick = (/** @type {number} */ most)=>Math.floor(next() * most);
    const wide = bits === 64 ? [0x48] : [];
    /** @type {number[]} */
    const functions = [];
    /** @type {number[]} */
    const starts = [];
    for (let k = 0; k < 4; k++)
    {
        starts.push(functions.length);
        // adc eax, n, by the carry of whoever called; imul eax, eax, n; xor eax, m; fld1 and
        // fstp st(0), or neither; ret
        functions.push(0x15, ...le(pick(2 ** 31)), 0x69, 0xc0, ...le(pick(2 ** 31) | 1), 0x35,
            ...le(pick(2 ** 31)));
        pick(2) && functions.push(0xd9, 0xe8, 0xdd, 0xd8);
        functions.push(0xc3);
    }
    /** @type {number[]} */
    const code = [];
    const here = ()=>CODE + code.length;
    const piece = [
        // add edx, eax; call one of them
        ()=>code.push(0x01, 0xc2, 0xe8, ...le(FUNCTIONS + starts[pick(4)] - here() - 7)),
        // mov edx, PORT; out dx, eax: to the host, which answers in ebx
        ()=>code.push(0xba, ...le(PORT), 0xef),
        // the constant of a function written over: mov byte [f + 2], al
        ()=>code.push(0xa2, ...le(FUNCTIONS + starts[pick(4)] + 2), ...bits === 64 ? le(0) : []),
        // the next instruction's own constant: mov byte [next + 1], al; mov esi, n
        ()=>{
            const store = bits === 64 ? 9 : 5;
            code.push(0xa2, ...le(here() + store + 1), ...bits === 64 ? le(0) : []);
            code.push(0xbe, ...le(pick(2 ** 31)));
        },
        // the same by a repeated string: mov edi, f + 1; mov ecx, 3; rep stosb; mov edi, DATA
        ()=>code.push(0xbf, ...le(FUNCTIONS + starts[pick(4)] + 1), 0xb9, ...le(3), 0xf3, 0xaa,
            0xbf, ...le(DATA)),
        // add edx, eax; mov esi, PAST_RUN; mov ecx, [esi]; adc edx, n: the region leaves for the
        // load, the carry still in its record
        ()=>code.push(0x01, 0xc2, 0xbe, ...le(PAST_RUN + 4 * pick(16)), 0x8b, 0x0e, 0x81, 0xd2,
            ...le(pick(2 ** 31))),
        // pushf; or dword [esp], TF; popf; nop; pushf; and dword [esp], ~TF; popf
        ()=>code.push(0x9c, 0x81, 0x0c, 0x24, ...le(0x100), 0x9d, 0x90, 0x9c, 0x81, 0x24, 0x24,
            ...le(~0x100), 0x9d),
        // fld1, left there till the end of the turn
        ()=>code.push(0xd9, 0xe8, 0xd9, 0xe8, 0xde, 0xc1, 0xdb, 0x1d, ...bits === 64
            ? le(DATA + 0x80 - here() - 10) : le(DATA + 0x80)),
        // mov ecx, n; L: add eax, ecx; rol eax, 3; dec ecx; jnz L
        ()=>code.push(0xb9, ...le(1 + pick(60)), 0x01, 0xc8, 0xc1, 0xc0, 3, 0xff, 0xc9, 0x75, 0xf7),
        // add [edi], eax; add edi, 4; and edi, DATA | 0x7c
        ()=>code.push(0x01, 0x07, ...wide, 0x83, 0xc7, 4, 0x81, 0xe7, ...le(DATA | 0x7c)),
    ];
    const outer = code.length;
    for (let n = 4 + pick(8); n > 0; n--)
    {
        // Every other program writes no code, which stays translated.
        const of = seed % 2 ? piece.filter((_, k)=>k < 2 || k > 4) : piece;
        of[pick(of.length)]();
    }
    // dec ebp; jnz outer; hlt
    code.push(0xff, 0xcd, 0x0f, 0x85);
    code.push(...le(outer - code.length - 4), 0xf4);
    return { code, functions };
}

/** Slices as a loop of Rust's own runs them: `run_slice`, and the host where it says so, a few
 * to an opening. @param {any} h @param {any} memory */
function insideOf(h, memory){
    const out = memory.place(32);
    const told = new Int32Array(memory.memory.buffer, out, 8);
    let left = 0;
    const met = { inside: 0, host: 0, closed: 0 };
    return { met,
        /** @param {number} asked */
        run(asked){
            if (left === 0 && h.openSlices())
            {
                left = 5;
            }
            if (left === 0)
            {
                met.closed++;
                return h.runSlice(asked);
            }
            const why = h.sliceModule().run_slice(0, 0, asked, out);
            met[why === 0 ? 'inside' : 'host']++;
            const ran = why === 0 ? told[0] : h.goOnSlice(asked);
            --left === 0 && h.closeSlices();
            return ran;
        },
        over(){
            left > 0 && h.closeSlices();
            left = 0;
        } };
}

/** Slices asked for many at a time, as an executor in a thread of its own asks for them while its
 * thread may go on: its words are others' to read.
 * @param {any} memory @param {() => number} next */
function manyOf(memory, next){
    const at = memory.place(64);
    const words = new Int32Array(memory.memory.buffer, at, 16).fill(0);
    const counted = { memory: memory.memory, state: words, epoch: 0, retired: 1, plays: 2,
        bell: words, go: 3 };
    return { counted, words, met: { many: 0, calls: 0 },
        /** @param {any} h @param {number} asked */
        run(h, asked){
            words[3] = next() < 0.9 ? 1 : 0;
            words[1] = 0;
            const epoch = words[0];
            h.slicesUntil[0] = performance.now() + next();
            const ran = h.runSlices(asked, true);
            assert.ok((words[0] - epoch) % 2 === 0 && words[0] > epoch, 'outside after it');
            assert.equal(words[1], ran, 'what all retired, told as it is answered');
            const { length } = this.slicesOf(epoch);
            this.met.calls++;
            this.met.many += length > 1 ? 1 : 0;
            return { ran, length };
        },
        /** One for each run of guest code begun and ended. @param {number} epoch */
        slicesOf: epoch=>({ length: (words[0] - epoch) / 2 }) };
}

/** @param {32 | 64} bits @param {number} seed @param {boolean | 'inside' | 'many'} by  the host
 * alone, its rounds in wasm, or the slices whole: one by one, or many at a time
 * @param {number} [each]  instructions a slice, where all are alike */
async function run(bits, seed, by, each){
    const wasmRuntime = by !== false;
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    const next = random(seed + 99);
    const many = by === 'many' ? manyOf(memory, next) : null;
    const h = createCorkHost({ ...many && { counted: many.counted },
        memoryBudget: testAccount(), engine, run: memory, bits,
        memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: PORT,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100, stack: /** @type {any} */ (STACK),
        closedBelow: FRAME, pageFile: testPageFile(), cork: { sliceMs: Infinity,
            // One program in three is interpreted to its end.
            hashSlots: 1 << 16, hotThreshold: seed % 3 === 0 ? 2 ** 20 : 2, worker: false,
            clock: 'virtual', wasmRuntime } });
    for (const [from, to] of [[CODE, CODE + FRAME], [DATA, DATA + FRAME], STACK,
        [PAST_RUN, PAST_RUN + FRAME]])
    {
        assert.ok(h.back(from, to));
    }
    let traps = 0, retired = 0;
    const quiet = /** @type {import('@bottlify/cellar').Quiet} */ (h.framesQuiet());
    let ticket = quiet.ticket();
    h.onTrap((/** @type {number} */ value)=>{
        traps++;
        // A page given back now waits for this thread, which may hold its address.
        ticket = quiet.ticket();
        assert.ok(!quiet.passed(ticket), 'a slice is inside the section');
        h.writeReg32('ebx', Math.imul(value, 31) + traps | 0);
    });
    let stepped = 0;
    h.onFault?.((/** @type {{ vector: number }} */ fault)=>{
        // The trap of one instruction stepped: it goes on.
        stepped += fault.vector === 1 ? 1 : 0;
        return fault.vector === 1;
    });
    const { code, functions } = programOf(bits, seed);
    h.writePhysical(CODE, Uint8Array.from(code));
    h.writePhysical(FUNCTIONS, Uint8Array.from(functions));
    for (const [name, value] of Object.entries({ eax: seed, ebp: TURNS, edi: DATA,
        esp: STACK[1] - 0x100, eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    // Told of, not done: whoever ends the slices is to see it.
    h.writeMxcsr(0x9fc0);
    /** @type {string[]} */
    const slices = [];
    // An instruction stepped halts the machine too, its trap taken: it goes on.
    const ended = ()=>h.halted() && h.readReg32('eip') === CODE + code.length;
    const inside = by === 'inside' ? insideOf(h, memory) : null;
    while (slices.length < 90_000 && !ended() && h.fault() === null)
    {
        // Long ones too, in which so much is interpreted that the clock is looked at.
        const asked = each ?? 1 + Math.floor(next() * (slices.length % 9 === 2 ? 40_000 : 900));
        const made = many?.run(h, asked);
        for (let k = 1; k < (made?.length ?? 1); k++)
        {
            // Between two of them nobody looked.
            slices.push('');
        }
        const ran = made?.ran ?? (inside === null ? h.runSlice(asked) : inside.run(asked));
        const sum = h.readPhysical(DATA, 0x100).reduce((/** @type {number} */ all,
            /** @type {number} */ byte)=>Math.imul(all, 31) + byte | 0, 0);
        retired += ran;
        slices.push([each === undefined ? ran : retired, traps, stepped, sum,
            ...REGISTERS.map(name=>h.readReg32(/** @type {'eax'} */ (name)) >>> 0),
            h.eflags?.() ?? 0].join(' '));
        assert.ok(inside !== null || quiet.passed(ticket), 'no slice\'s section is left open');
        await h.cork().translatePending();
    }
    const { translatedShare, rounds, turnsInWasm, exits,
        exitsByTarget } = h.corkDiagnostics();
    inside?.over();
    const done = ended();
    const tiny = h.corkDiagnostics().tinyFloats.slices;
    await h.cork().flush();
    memory.close();
    return { slices, ended: done, tiny, met: inside?.met, many: many?.met, fault: h.fault(),
        translatedShare, rounds, turnsInWasm, exits,
        left: exitsByTarget.map((/** @type {any} */ of)=>[of.address, of.count, of.held]) };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a slice's rounds leave the same made in wasm as by the host, ${bits} bits`, async()=>{
        let regions = 0, shares = 0;
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const host = await run(bits, seed, false), wasm = await run(bits, seed, true);
            assert.deepEqual([wasm.ended, wasm.fault], [host.ended, host.fault], `seed ${seed}`);
            assert.ok(host.ended, `seed ${seed}: ${JSON.stringify(host.fault)}`);
            wasm.slices.forEach((slice, k)=>assert.equal(slice, host.slices[k],
                `seed ${seed}, slice ${k}`));
            assert.equal(wasm.slices.length, host.slices.length);
            assert.equal(host.rounds.calls, 0);
            regions += wasm.turnsInWasm;
            assert.deepEqual(wasm.exits, host.exits, `seed ${seed}`);
            assert.deepEqual(wasm.left, host.left, `seed ${seed}`);
            shares += wasm.translatedShare;
        }
        assert.ok(regions > 1000 && shares > SEEDS / 4, `${regions} regions, ${shares / SEEDS}`);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`slices run by a loop of Rust's own leave the same as the host's, ${bits} bits`, async()=>{
        const met = { inside: 0, host: 0, closed: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const host = await run(bits, seed, true), loop = await run(bits, seed, 'inside');
            assert.deepEqual([loop.ended, loop.fault], [host.ended, host.fault], `seed ${seed}`);
            loop.slices.forEach((slice, k)=>assert.equal(slice, host.slices[k],
                `seed ${seed}, slice ${k}`));
            assert.equal(loop.slices.length, host.slices.length);
            assert.equal(host.tiny, host.slices.length);
            assert.ok(loop.tiny > (loop.met?.closed ?? 0), `${loop.tiny} told of, seed ${seed}`);
            assert.deepEqual(loop.exits, host.exits, `seed ${seed}`);
            assert.deepEqual(loop.left, host.left, `seed ${seed}`);
            for (const name of /** @type {(keyof typeof met)[]} */ (Object.keys(met)))
            {
                met[name] += loop.met?.[name] ?? 0;
            }
        }
        assert.ok(met.inside > 200 && met.host > 200, JSON.stringify(met));
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`slices made many at a time leave what they leave one by one, ${bits} bits`, async()=>{
        let calls = 0, many = 0;
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const one = await run(bits, seed, true, 40), all = await run(bits, seed, 'many', 40);
            assert.deepEqual([all.ended, all.fault], [one.ended, one.fault], `seed ${seed}`);
            all.slices.forEach((slice, k)=>slice === '' || assert.equal(slice, one.slices[k],
                `seed ${seed}, slice ${k}`));
            assert.equal(all.slices.length, one.slices.length);
            assert.deepEqual(all.exits, one.exits, `seed ${seed}`);
            calls += all.many?.calls ?? 0;
            many += all.many?.many ?? 0;
        }
        assert.ok(many > 100, `${many} of ${calls} calls made more than one`);
    });
}
