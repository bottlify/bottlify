/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A string instruction left half way, and gone on with: at a page the program closed, one with
 * no memory under it, one put out to the page file, one held for a reader, one that holds
 * translated code, one watched for stores, at the end of a slice, and inside a long one as the
 * turn's budget is spent. At each fault a handler meets, and at the end, the registers, the
 * flags and every byte are the interpreter's: a count or a pointer left as it came has the
 * elements before it moved twice. So on the process's own executor and on another of it, what
 * stands in the way put there by the first.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount, testAccountCalls, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';

const FRAME = 0x10000, PAGE = 0x1000;
const RAM = 2 ** 30;
const CODE = 0x20000;
/** The source's and the destination's, two frames each, their middles where a case is left. */
const [FROM, TO] = [0x200000, 0x300000];
const SPAN = 4 * FRAME;
const FILE = 0x1000000;
/** Where the case's code goes on: the word that says it, a hlt, and the laps' count. */
const LEAVES = CODE + 0x2000, ENDS = CODE + 0x700, LAPS = CODE + 0x600;
/** The edges where 16-bit pointers go, which reach no further than 64 KiB. */
const [LOW_FROM, LOW_TO] = [0x5000, 0xb000];
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
const SEGMENT = 0x1230;
const [CF, DF] = [1, 0x400];
/** A page's flags: watched for a store, and stored into since. */
const [WATCH, WRITTEN] = [4, 64];
/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];
const NAMES = ['ax', 'cx', 'dx', 'bx', 'sp', 'bp', 'si', 'di'];

const OPS = { movs: 0xa4, cmps: 0xa6, stos: 0xaa, lods: 0xac, scas: 0xae };
/** What stands in the way of the element at the edge, and is mended by who meets it. */
const CAUSES = ['closed', 'no memory', 'put out', 'held', 'code', 'watched', 'slice',
    'turn'];

/**
 * @typedef {{ op: string, repne: boolean, low: boolean, name: string, code: number[],
 *     cause: string, side: 'from' | 'to', down: boolean, size: number, count: number,
 *     from: number, to: number, edge: number, seed: number, budget: number,
 *     segment: boolean }} Case
 */

/** @param {number} seed @param {32 | 64} bits @returns {Case} */
function caseOf(seed, bits){
    const next = random(seed);
    const pick = (/** @type {number} */ of)=>Math.floor(next() * of);
    const op = /** @type {keyof typeof OPS} */ (Object.keys(OPS)[pick(5)]);
    const size = [1, 2, 4, 8][pick(bits === 64 ? 4 : 3)];
    const compares = op === 'cmps' || op === 'scas';
    const prefix = compares && pick(2) ? 0xf2 : 0xf3;
    const reads = op !== 'stos' && op !== 'scas', writes = op === 'movs' || op === 'stos';
    const segment = reads && pick(3) === 0;
    const short = pick(5) === 0;
    const down = pick(3) === 0;
    // A 16-bit pointer's pages all lie in one frame.
    const low = short && bits === 32;
    const causes = CAUSES.filter(one=>!low || !['no memory', 'put out', 'turn'].includes(one));
    const cause = causes[pick(causes.length)];
    /** @type {('from' | 'to')[]} */
    const sides = [];
    const stored = cause === 'code' || cause === 'watched';
    reads && !stored && sides.push('from');
    op !== 'lods' && (!stored || writes) && sides.push('to');
    const side = sides[pick(sides.length)] ?? 'from';
    // Long enough for a turn to end inside, half of it on each side.
    const long = cause === 'turn' ? [1030, 5000, 12000, 16000][pick(4)] : 0;
    // Off a multiple of the element in some, so that one lies across the edge.
    const before = (long > 0 ? long >> 1 : [0, 1, 2, 3, 7, 40, 200][pick(7)]) * size
        + (pick(3) === 0 ? pick(size) : 0);
    const count = long > 0 ? long : Math.floor(before / size) + 1 + [0, 1, 5, 64, 300][pick(5)];
    const [fromBase, toBase] = low ? [LOW_FROM, LOW_TO] : [FROM + SPAN / 2, TO + SPAN / 2];
    /** Where the first element lies so that the edge comes after `before` bytes.
     * @param {number} edge @param {number} off */
    const start = (edge, off)=>(down ? edge + before - size + off : edge - before + off);
    const slip = [0, 0, 1, 8, 100][pick(5)];
    return { op, repne: prefix === 0xf2, low, cause, side, down, size, count, segment, seed,
        budget: 1 + pick(6),
        from: start(fromBase, side === 'from' ? 0 : slip),
        to: start(toBase, side === 'to' ? 0 : slip),
        edge: (side === 'from' ? fromBase : toBase) - (down ? PAGE : 0),
        // inc ebx first: over the run no region begins with what may leave at once.
        code: [0xff, 0xc3, ...short ? [0x67] : [], ...segment ? [0x64] : [],
            ...size === 2 ? [0x66] : [],
            prefix, ...size === 8 ? [0x48] : [], OPS[op] + (size === 1 ? 0 : 1)],
        name: `${down ? 'std ' : ''}${segment ? 'fs ' : ''}${short ? 'short ' : ''}${
            prefix === 0xf2 ? 'repne' : 'rep'} ${op}${size}, ${cause} ${side}, ${count}` };
}

/** The bytes the case begins with. @param {Case} one */
function dataOf({ op, repne, low, from, to, size, count, down, seed }){
    const next = random(seed * 7 + 1);
    const bytes = (/** @type {number} */ length)=>
        Uint8Array.from({ length }, ()=>Math.floor(next() * 256));
    const at = low ? { from: LOW_FROM - 2 * PAGE, to: LOW_TO - 2 * PAGE, span: 4 * PAGE }
        : { from: FROM, to: TO, span: SPAN };
    const [source, target] = [bytes(at.span), bytes(at.span)];
    const eax = [...bytes(8)];
    if ((op === 'cmps' || op === 'scas') && !repne)
    {
        // Equal to where one element is not, in some.
        const last = next() < 0.4 ? Math.floor(next() * count) : -1;
        for (let i = 0; i < count; i++)
        {
            for (let k = 0; k < size; k++)
            {
                const off = (down ? -i : i) * size + k;
                target[to - at.to + off] = op === 'scas' ? eax[k] : source[from - at.from + off];
            }
            if (i === last)
            {
                target[to - at.to + (down ? -i : i) * size] ^= 0x41;
            }
        }
    }
    return { ...at, source, target, eax };
}

/**
 * @param {Case} one @param {32 | 64} bits @param {object} cork @param {object} [memoryOf]
 * @param {boolean} [elsewhere]  on another executor of the process than its own
 */
async function run(one, bits, cork, memoryOf, elsewhere = false){
    const { cause, edge, low, segment } = one;
    // inc ebx; the instruction; jmp [LEAVES]: to a hlt, or back by way of a count of laps till
    // it is hot. In no loop of a region's own, where all is stored at each turn.
    const code = [...one.code, 0xff, 0x24, 0x25, ...le(LEAVES)];
    const data = dataOf(one);
    const memory = await createMemory({ memory: { hot: RAM, ...memoryOf }, threads: 8 });
    /** @type {any} */
    const config = { memoryBudget: testAccount(), run: memory, memorySize: RAM,
        executors: elsewhere ? 2 : 1,
        ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 }, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK[1], stack: STACK, closedBelow: PAGE,
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', checkReads: true, ...cork } };
    const h = createCorkHost({ ...config, engine, pageFile: testPageFile() });
    const remote = !elsewhere ? null : await createRemoteExecutor({ host: h, config, run: memory,
        index: 1, bell: createBell(memory), engineUrl: new URL('../../../../../cork/src/index.js',
            import.meta.url).href, account: testAccountCalls, storeFailed: assert.fail });
    /** A slice where the case runs, the state in the process's block. @param {number} budget */
    const slice = budget=>{
        h.wake();
        if (remote === null)
        {
            return h.runSlice(budget);
        }
        remote.block().set(h.block());
        const { instructions, fault } = remote.runSlice(budget);
        assert.equal(fault, null);
        h.block().set(remote.block());
        return instructions;
    };
    const retired = async()=>(remote === null ? h.corkFigures()
        : /** @type {any} */ (await remote.diagnostics())).retired;
    for (const [at, length] of [[CODE, FRAME], [STACK[0], FRAME], ...low ? [[0, FRAME]]
        : [[FROM, SPAN], [TO, SPAN]]])
    {
        assert.ok(h.back(at, at + length));
    }
    h.writePhysical(data.from, data.source);
    h.writePhysical(data.to, data.target);
    h.writePhysical(CODE, Uint8Array.from(code));
    h.writePhysical(LEAVES, Uint8Array.from([...le(ENDS), 0, 0, 0, 0]));
    h.writePhysical(ENDS, Uint8Array.of(0xf4));
    // dec edx; jnz CODE; hlt
    h.writePhysical(LAPS, Uint8Array.from([0xff, 0xca, 0x0f, 0x85, ...le(CODE - LAPS - 8), 0xf4]));
    // Code is made for the stack the thread is on.
    h.writeReg32('esp', STACK[1] - 0x100);
    const translates = !('translate' in cork);
    const made = async(/** @type {number} */ at)=>{
        h.cork().noteHot(at, 0);
        await h.cork().translatePending();
        return h.cork().entryOf(at, 0) >= 0;
    };
    const frame = edge - edge % FRAME;
    // A file's pages not read yet: while a page of the run is away others may be put out.
    assert.ok(h.source(FILE, FILE + 17 * FRAME, { fill: ()=>true, writable: ()=>false,
        wait: ()=>true }));
    // What the run is known to be settles as a slice begins, and has code made anew.
    h.writePhysical(CODE + 0x800, Uint8Array.of(0xf4));
    const settle = ()=>{
        h.writeReg32('eip', CODE + 0x800);
        h.wake();
        h.runSlice(1);
    };
    h.readPhysical(FILE, 1);
    settle();
    let mend = ()=>{};
    if (cause === 'closed')
    {
        assert.ok(h.pageAccess(edge, PAGE, false));
        mend = ()=>assert.ok(h.pageAccess(edge, PAGE, true));
    }
    else if (cause === 'no memory')
    {
        h.unback(frame, frame + FRAME, 'the test');
        mend = ()=>assert.ok(h.back(frame, frame + FRAME));
    }
    else if (cause === 'put out')
    {
        const frames = /** @type {any} */ (h.frames());
        assert.equal(frames.evictNow(frame, FRAME), 1);
        frames.settle();
    }
    else if (cause === 'held')
    {
        assert.ok(h.holdPages(edge, PAGE, true));
        h.onHeldPage(()=>h.holdPages(edge, PAGE, false));
    }
    else if (cause === 'code')
    {
        // mov eax, 1; ret - where the page's far end is, whichever way the elements go.
        const at = edge + (one.down ? 0x20 : PAGE - 0x20);
        h.writePhysical(at, Uint8Array.of(0xb8, 1, 0, 0, 0, 0xc3));
        assert.ok(!translates || await made(at));
    }
    settle();
    const entered = translates && await made(CODE);
    const { pages } = /** @type {any} */ (h.cork());
    if (cause === 'watched')
    {
        pages.markRange(edge - PAGE, 3 * PAGE, WATCH);
    }
    /** @type {object[]} */
    const seen = [];
    const state = ()=>({ rip: h.readReg32('eip'), flags: h.readReg32('eflags').toString(16),
        registers: NAMES.map(name=>(bits === 64
            ? h.readReg64(/** @type {'rax'} */ (`r${name}`)).toString(16)
            : (h.readReg32(/** @type {'eax'} */ (`e${name}`)) >>> 0).toString(16))).join(' ') });
    h.onFault((/** @type {any} */ fault)=>{
        seen.push({ vector: fault.vector, address: fault.address, write: fault.errorCode,
            ...state(),
            stored: Buffer.from(h.readPhysical(data.to, data.span)).toString('base64') });
        mend();
        return true;
    });
    const block = h.block();
    new DataView(block.buffer, block.byteOffset).setUint32(h.blockLayout().fsBase,
        segment ? SEGMENT : 0, true);
    // The halves an access of 16 or 32 bits leaves as they are, set.
    const count = low ? 0xabcd0000 + one.count : one.count;
    const eax = new DataView(Uint8Array.from(data.eax).buffer);
    /** @type {[string, number][]} */
    const registers = [['cx', count], ['bx', 0x1111], ['dx', 0x2222], ['bp', 0x3333],
        ['sp', STACK[1] - 0x100], ['si', one.from - (segment ? SEGMENT : 0)], ['di', one.to]];
    for (const [name, value] of registers)
    {
        bits === 64 ? h.writeReg64(/** @type {'rax'} */ (`r${name}`), BigInt(value))
            : h.writeReg32(/** @type {'eax'} */ (`e${name}`), value);
    }
    bits === 64 ? h.writeReg64('rax', eax.getBigUint64(0, true))
        : h.writeReg32('eax', eax.getUint32(0, true));
    h.writeReg32('eflags', 2 | CF | (one.down ? DF : 0));
    h.writeReg32('eip', CODE);
    const end = ENDS + 1;
    if (remote !== null)
    {
        // Run there for nothing until it is translated: no element is due.
        const kept = h.block().slice();
        h.writePhysical(LEAVES, Uint8Array.from(le(LAPS)));
        for (let k = 0, first = await retired(); k < 40 && await retired() === first; k++)
        {
            h.block().set(kept);
            h.writeReg32('edx', 3000);
            bits === 64 ? h.writeReg64('rcx', 0n)
                : h.writeReg32('ecx', low ? 0xabcd0000 : 0);
            slice(100_000);
            await new Promise(resolve=>setTimeout(resolve, 1));
        }
        h.block().set(kept);
        h.writePhysical(LEAVES, Uint8Array.from(le(ENDS)));
    }
    const before = await retired();
    let counted = 0, turns = 0;
    for (; turns < 400 && h.readReg32('eip') !== end; turns++)
    {
        counted += slice(cause === 'slice' || cause === 'turn' ? one.budget : 100_000);
    }
    const text = (/** @type {number} */ at)=>
        Buffer.from(h.readPhysical(at, data.span)).toString('base64');
    const left = { seen, ...state(), source: text(data.from), target: text(data.to) };
    const ran = await retired() - before;
    const marks = Array.from({ length: 5 }, (_, k)=>
        pages.get(edge / PAGE - 2 + k) & (WATCH | WRITTEN));
    await remote?.close();
    memory.close();
    // Each instruction once, however often the string one was left.
    return { left: { ...left, marks, ...cause === 'turn' ? { counted } : {} }, entered,
        ran, turns, faults: seen.length };
}

/** @type {[string, object, boolean][]} */
const PLACES = [false, true].flatMap(elsewhere=>[['by the frame table', {}, elsewhere],
    ['over one run', { window: 2 ** 31 }, elsewhere]]);
/** Of the cases on another executor a third: each opens a worker and makes its code hot. */
const SEEDS = [150, 50];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [place, memory, elsewhere] of PLACES)
    {
        test(`a string instruction left half way goes on where it was: ${bits} bits, ${place}${
            elsewhere ? ', on another executor' : ''}`,
        { timeout: 600_000 }, async()=>{
            /** @type {string[]} */
            const wrong = [];
            const met = { translated: 0, faults: 0, cases: 0 };
            for (let seed = 1; seed <= SEEDS[Number(elsewhere)]; seed++)
            {
                const one = caseOf(seed, bits);
                if (one.cause === 'put out' && ('window' in memory || elsewhere))
                {
                    // A frame of the run is let go of only for want of RAM, and the test's page
                    // file is the first executor's alone.
                    continue;
                }
                const wanted = await run(one, bits,
                    { translate: false, wasmInterpreter: false }, memory);
                const { left, ran, faults } = await run(one, bits, {}, memory,
                    elsewhere);
                met.cases++;
                met.translated += Number(ran > 0);
                met.faults += Number(faults > 0);
                try
                {
                    assert.deepEqual(left, wanted.left);
                }
                catch {
                    wrong.push(`seed ${seed}: ${one.name}: ${left.registers}, not ${
                        wanted.left.registers}`);
                }
            }
            assert.deepEqual(wrong, []);
            assert.equal(met.translated, met.cases);
            assert.ok(met.faults > SEEDS[Number(elsewhere)] / 10, JSON.stringify(met));
        });
    }
}
