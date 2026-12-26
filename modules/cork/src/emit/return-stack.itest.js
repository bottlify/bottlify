/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a guest call leaves esp (`fillReturnCheck` in region.js). A function goes on after
 * its call with the stack's frame delta it had before, proven by esp's place in the stack's
 * bounds it holds: seeded programs whose callees come back with esp moved - `ret n`, by a
 * constant, onto a stack of the program's own, to both ends of the thread's - and whose
 * caller pushes, pops and reads off esp at once. The frames about the stack lie elsewhere
 * in the memory, so an access through the wrong delta is a byte in the wrong place: the
 * translated run and the interpreted one must leave the same memory and registers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createMachine } from '../machine.js';
import { writeStackBounds } from '../runtime/layout.js';
import { scrambleFrames } from '../testing/frames.js';
import { CORPUS, load, machine, run } from '../testing/long-machine.js';
import { random } from '../testing/sequences.js';
import { CallStack } from '../runtime/state-places.js';

/** The turns a program makes, and how many of them before its callee moves esp: the two are
 * translated by then. */
const TURNS = 48;
const WARM = 32;
/** Under the stack's top, esp as a program starts. */
const START = 0x80;
const TRAP_PORT = 0xb077;

/** @param {number} value */
const le = value=>[value & 0xff, value >> 8 & 0xff, value >> 16 & 0xff, value >>> 24];

/**
 * A program at `at` with a table at `table`: each turn calls one function, which moves esp by
 * the turn's entry of the table or pops a constant, then works off esp at once and takes esp
 * back from ebp.
 *
 * @param {32 | 64} bits @param {number} seed
 * @param {{ at: number, table: number, low: number, high: number, other: number,
 *     asks?: boolean }} where  the thread's stack, `[low, high)`, and the top of a stack
 *     elsewhere; `asks`: the function writes to the trap port first
 */
function generate(bits, seed, { table, low, high, other, asks = false }){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const wide = bits === 64 ? [0x48] : [];
    const slot = bits / 8;
    const pushes = pick(4);
    // mov edi, TURNS; L: mov ebp, esp; push edi (some); call F
    const code = [0xbf, ...le(TURNS)];
    const loop = code.length;
    code.push(...wide, 0x89, 0xe5, ...new Array(pushes).fill(0x57), 0xe8);
    const call = code.length;
    code.push(0, 0, 0, 0);
    // push edi; mov eax, [esp + d]; xor ebx, eax; pop ecx
    code.push(0x57, 0x8b, 0x44, 0x24, 4 * pick(8), 0x31, 0xc3, 0x59);
    if (pick(2) === 0)
    {
        code.push(0x53, 0x53, 0x5a, 0x59); // push ebx; push ebx; pop edx; pop ecx
    }
    // mov esp, ebp; dec edi; jnz L; hlt, with room for a harness's jump out in its place
    code.push(...wide, 0x89, 0xec, 0xff, 0xcf, 0x0f, 0x85);
    code.push(...le(loop - (code.length + 4)));
    const end = code.length;
    code.push(0xf4, 0x90, 0x90, 0x90, 0x90);
    code.splice(call, 4, ...le(code.length - (call + 4)));
    if (asks)
    {
        code.push(0xba, ...le(TRAP_PORT), 0xef); // mov edx, TRAP_PORT; out dx, eax
    }
    if (seed % 4 === 0)
    {
        // add ebx, edi; ret n
        code.push(0x01, 0xfb, 0xc2, slot * pick(5), 0);
    }
    else
    {
        // pop ecx; add esp, [edi * slot + table]; push ecx; ret
        code.push(0x59, ...wide, 0x03, 0x24, bits === 64 ? 0xfd : 0xbd, ...le(table), 0x51, 0xc3);
    }
    // Where the call leaves esp with nothing moved, and places to move it to: a little off,
    // onto another stack, to the bottom of the thread's own and to its top.
    const esp = high - START - pushes * slot;
    const places = [()=>esp + slot * (pick(17) - 8), ()=>other - slot * pick(32),
        ()=>low + slot * pick(16), ()=>high - slot * pick(16)];
    const moves = Array.from({ length: TURNS + 1 }, (_, turn)=>(turn > TURNS - WARM ? 0
        : places[pick(places.length)]() - esp));
    return { code, end, table: moves.flatMap(by=>[...le(by),
        ...new Array(slot - 4).fill(by < 0 ? 0xff : 0)]) };
}

/** What a run comes back with, and how much of it ran where it is judged. */
/** @typedef {{ seen: unknown, missed: number, waiting?: number }} Ran
 *     waiting: the traps the host answered with a wasm call of the program's waiting */

/** The times translated code left where esp had taken the window off the stack.
 * @param {{ diagnostics(): any }} runtime */
const missesOf = runtime=>runtime.diagnostics().untranslatedBy.stackFrame;

/** @param {number} seed @param {boolean} translate @returns {Promise<Ran>} */
async function run32(seed, translate){
    const at = 0x401000;
    const table = 0x500000;
    const [low, high] = [0xef0000, 0xf00000];
    const other = 0x680040;
    const m = await createMachine({ ramSize: 16 << 20,
        config: { hotThreshold: 2, leafCalls: false, translate } });
    try
    {
        // The stack is one run of frames, what lies about it anywhere.
        scrambleFrames(m.memory, m.layout, seed * 7919, [[low, high]]);
        m.runtime.framesWritten?.();
        const program = generate(32, seed, { at, table, low, high, other });
        m.load(at, program.code);
        m.load(table, program.table);
        const areas = [[low - 0x100, 0x200], [high - 0x200, 0x400], [other - 0x200, 0x300]];
        for (const [from, size] of areas)
        {
            m.load(from, Array.from({ length: size }, (_, i)=>(from + i) * 13 & 0xff));
        }
        writeStackBounds(new DataView(m.memory.buffer), m.layout, low, high);
        m.setReg('esp', high - START);
        m.setReg('eip', at);
        const stop = await m.run({ maxInstructions: 100_000 });
        assert.equal(stop.reason, 'halt', `seed ${seed}`);
        return { missed: missesOf(m.runtime), seen: {
            registers: ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'edi'].map(name=>m.reg(name)),
            memory: areas.map(([from, size])=>[...m.read(from, size)]) } };
    }
    finally
    {
        m.dispose();
    }
}

/**
 * @param {number} seed @param {boolean} translate
 * @param {{ renamed?: boolean, codeHigh?: number }} [options]  `renamed`: the host names other
 *     bounds for the stack at each trap the function makes, its caller's call waiting: what a
 *     thread's never do; `codeHigh`: how far past its place the code lies
 * @returns {Promise<Ran>}
 */
async function run64(seed, translate, { renamed = false, codeHigh = 0 } = {}){
    // The data area across a frame's end below 4 GiB, its second part's frame elsewhere: the
    // thread's stack is what lies before that end, the other stack past it.
    const past = 0xf000;
    const low = CORPUS.dataAt + past;
    const high = low + 0x1000;
    const m = machine({ space: 8 * 2 ** 30, high: past, apart: 0x40000, codeHigh,
        config: { precise: false, leafCalls: false },
        ...renamed ? { trapPort: TRAP_PORT } : {} });
    const at = CORPUS.codeAt;
    // In the other stack's area, above its top: reached by a disp32 wherever the code is.
    const table = high + 0xc00;
    const program = generate(64, seed, { at, table, low: low + 0x40, high, other: high + 0x800,
        asks: renamed });
    // The program ends past its code, where the harness's jump out lies.
    const { code } = program;
    code.splice(program.end, 5, 0xe9, ...le(code.length - (program.end + 5)));
    writeStackBounds(m.view, m.layout, low, high);
    load(m, { code: Buffer.from(code).toString('hex'), seed, flags: 0,
        regs: Array.from({ length: 16 }, (_, r)=>(r === 4 ? high - START : r * 0x1111)
            .toString(16)) });
    new Uint8Array(m.memory.buffer).set(program.table, m.place(table) ?? 0);
    writeStackBounds(m.view, m.layout, low, high);
    let traps = 0;
    let waiting = 0;
    if (renamed)
    {
        // The thread's own bounds, a stack elsewhere's, and half of its own.
        const bounds = [[low, high], [high, high + 0x1000], [low + 0x800, high]];
        const next = random(seed ^ 0x5bd1);
        m.state.trapped.push = ()=>{
            traps++;
            waiting += m.view.getInt32(m.layout.regs + CallStack.DEPTH, true) > 0 ? 1 : 0;
            const [from, to] = bounds[traps < WARM ? 0 : Math.floor(next() * bounds.length)];
            writeStackBounds(m.view, m.layout, from, to);
            return traps;
        };
    }
    const { fault, regs, data } = run(m, translate, 10_000);
    assert.equal(traps, renamed ? TURNS : 0);
    assert.equal(fault, 'exit', `seed ${seed}`);
    return { missed: missesOf(m.runner.runtime), waiting,
        seen: { regs, data: createHash('sha256').update(data).digest('hex') } };
}

for (const [bits, runOne] of /** @type {const} */ ([[32, run32], [64, run64]]))
{
    test(`a callee that comes back with esp elsewhere leaves what the interpreter leaves, ${
        bits}-bit`, async()=>{
        let missed = 0;
        for (let seed = 1; seed <= 80; seed++)
        {
            const interpreted = await runOne(seed, false);
            const ran = await runOne(seed, true);
            assert.deepEqual(ran.seen, interpreted.seen, `seed ${seed}`);
            missed += ran.missed > 0 ? 1 : 0;
        }
        assert.ok(missed > 40, `${missed} of 80 programs left for an esp elsewhere`);
    });
}

test('a stack\'s bounds named anew while a call is out change nothing a program sees, 64-bit',
    async()=>{
        let missed = 0;
        let waiting = 0;
        for (let seed = 1; seed <= 80; seed++)
        {
            const interpreted = await run64(seed, false, { renamed: true });
            const ran = await run64(seed, true, { renamed: true });
            assert.deepEqual(ran.seen, interpreted.seen, `seed ${seed}`);
            missed += ran.missed > 0 ? 1 : 0;
            waiting += Number(ran.waiting);
        }
        assert.ok(missed > 40, `${missed} of 80 programs left for an esp elsewhere`);
        assert.ok(waiting > 80 * TURNS / 2, `${waiting} traps with a call waiting`);
    });

test('a function met off its thread\'s stack is translated again without the stack\'s delta,'
    + ' its code past 4 GiB too', async()=>{
    for (const codeHigh of [0, 2 ** 32])
    {
        let missed = 0;
        let most = 0;
        for (let seed = 1; seed <= 40; seed++)
        {
            const interpreted = await run64(seed, false, { codeHigh });
            const ran = await run64(seed, true, { codeHigh });
            assert.deepEqual(ran.seen, interpreted.seen, `seed ${seed}, code at ${codeHigh}`);
            missed += ran.missed > 0 ? 1 : 0;
            most = Math.max(most, ran.missed);
        }
        assert.ok(missed > 20, `${missed} of 40 programs left for an esp elsewhere`);
        // Each region once, and every instruction may start one here: not again each turn.
        assert.ok(most < TURNS - WARM, `${most} ways out of one program, code at ${codeHigh}`);
    }
});
