/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Locked instructions on the interpreter tier in wasm, in a process whose threads run on more
 * than one executor (`atomic`): seeded programs of every form `lock` may stand before, and of
 * `xchg`, against the JavaScript interpreters, at both widths; and two threads on the same words,
 * a tier each and a tier beside a JavaScript interpreter, where a step not indivisible loses
 * counts; and one that writes an instruction the other runs.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { blockState, interpret } from './interp.js';
import { blockState64, interpret64 } from './interp64.js';
import {
    WASM_INTERPRETER_AREA, WasmExit, createWasmInterpreter,
    loadInterpreter,
} from './interp-wasm.js';
import { PAGE, executorBytes, executorLayout, ownLayout, pagesFor, tablesSize }
    from './runtime/layout.js';
import { PageFlag, createPageTable } from './runtime/pages.js';

const RAM = 1 << 20;
const CODE = 0x1000;
const DATA = 0x8000;
const DATA_BYTES = 128;
const TIMES = 50_000;
/** Rounds of one thread's writes into code another runs. */
const ROUNDS = 20_000;

/** @typedef {32 | 64} Bits */

/**
 * Two executors' tiers and JavaScript interpreters over one shared memory.
 *
 * @param {Bits} bits @param {WebAssembly.Memory} [given]
 */
function machine(bits, given){
    const own = ownLayout({ ramSize: RAM, hashSlots: 1 << 16, bits, processors: 2 });
    const first = pagesFor(own, tablesSize(own) + WASM_INTERPRETER_AREA);
    const pages = first + Math.ceil((executorBytes(own) + WASM_INTERPRETER_AREA) / PAGE);
    const memory = given
        ?? new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
    const sides = [own, executorLayout(own, first * PAGE)].map(layout=>{
        const table = createPageTable(memory, layout);
        const tier = createWasmInterpreter({ memory, layout, atomic: true, hotThreshold: 2,
            area: layout.tables + tablesSize(layout),
            trapPort: 0xb077, parkBase: 0x100000 });
        assert.ok(tier);
        // The JavaScript interpreter's, which keeps the 32-bit code it met decoded.
        const fresh = ()=>/** @type {any} */ ((bits === 64 ? blockState64 : blockState)({ memory,
            layout, atomic: true }));
        return { layout, table, tier, fresh, state: fresh() };
    });
    return { bits, memory, sides, bytes: new Uint8Array(memory.buffer),
        view: new DataView(memory.buffer) };
}

/** @typedef {ReturnType<typeof machine>} Machine */
/** @typedef {Machine['sides'][number]} Side */

/** Registers, as each width keeps them. @param {Machine} m @param {Side} side @param {number} r */
const regAt = (m, side, r)=>side.layout.regs + r * m.bits / 8;

/** A side stood at `eip`, with `regs`. @param {Machine} m @param {Side} side
 * @param {number} eip @param {number[]} regs @param {number} flags */
function stand(m, side, eip, regs, flags){
    m.bytes.fill(0, side.layout.regs, side.layout.regs + m.bits * 2);
    regs.forEach((value, r)=>m.view.setUint32(regAt(m, side, r), value, true));
    m.view.setUint32(side.layout.eip, eip, true);
    m.view.setUint32(side.layout.eflags, flags | 0x202, true);
}

/** One instruction on the side's JavaScript interpreter. @param {Machine} m @param {Side} side
 * @param {number} budget */
function runJs(m, side, budget){
    const { state } = side;
    state.syncIn();
    state.halted = false;
    (m.bits === 64 ? interpret64 : interpret)(state, budget);
    state.syncOut();
    return state.halted === true;
}

/** To its halt on the tier; answers how many instructions it left.
 * @param {Machine} m @param {Side} side */
function runTier(m, side){
    for (let left = 0;;)
    {
        const code = side.tier.run(1 << 20);
        if (code === WasmExit.HALT)
        {
            return left;
        }
        assert.notEqual(code, WasmExit.FAULT);
        if (code === WasmExit.UNSUPPORTED)
        {
            left++;
            if (runJs(m, side, 1))
            {
                return left;
            }
        }
    }
}

/** @param {number} seed */
function random(seed){
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
}

const EDGES = [0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000, 0xffffffff,
    0x12345678];

/**
 * A locked instruction on `[ebx + d8]`, at an address aligned to its width, or with `odd` at one
 * that is not.
 *
 * @param {(n: number) => number} next @param {Bits} bits @param {boolean} odd
 */
function locked(next, bits, odd){
    const size = odd ? [2, 4, bits / 8][next(3)] : [1, 2, 4, bits / 8][next(4)];
    const wide = size === 1 ? 0 : 1;
    const at = next(DATA_BYTES / 2 / size) * size + (odd ? 1 + next(size - 1) : 0);
    // A byte's 3 and 7 are bl and bh, the address's own.
    const reg = [0, 1, 2, 5, 6, wide ? 7 : 4][next(6)];
    const on = (/** @type {number} */ g)=>[0x43 | g << 3, at];
    const before = [...size === 2 ? [0x66] : [], 0xf0, ...size === 8 ? [0x48] : []];
    /** @type {number[]} */
    let body;
    switch (next(10))
    {
        case 0:
            // xchg, which locks with no prefix.
            return [...before.filter(byte=>byte !== 0xf0), 0x86 | wide, ...on(reg)];
        case 1:
            body = [0xf6 | wide, ...on(2 + next(2))];
            break;
        case 2:
            body = [0xfe | wide, ...on(next(2))];
            break;
        case 3:
            body = [0x80 | wide, ...on(next(7)),
                ...Array.from({ length: Math.min(size, 4) }, ()=>next(256))];
            break;
        case 4:
            body = [0x0f, 0xb0 | wide, ...on(reg)];
            break;
        case 5:
            body = [0x0f, 0xc0 | wide, ...on(reg)];
            break;
        case 6:
            // bts btr btc by an immediate: the operand a word or wider.
            body = wide ? [0x0f, 0xba, ...on(5 + next(3)), next(256)]
                : [0x80, ...on(1), next(256)];
            break;
        case 7:
        {
            // cmpxchg8b, and with REX.W cmpxchg16b, which takes no address off its alignment.
            const half = bits === 64 && !odd && next(2) === 0 ? 8 : 4;
            return [0xf0, ...half === 8 ? [0x48] : [], 0x0f, 0xc7, 0x4b,
                next(3) * half * 2 + (odd ? 1 + next(7) : 0)];
        }
        case 8:
            body = wide ? [0x83, ...on(next(7)), next(256)] : [0x20, ...on(1)];
            break;
        default:
            body = [next(7) << 3 | wide, ...on(reg)];
    }
    return [...before, ...body];
}

/** What a program can see. @param {Machine} m @param {Side} side */
function seen(m, side){
    return { regs: Buffer.from(m.bytes.subarray(regAt(m, side, 0), regAt(m, side, 8)))
        .toString('hex'),
    eip: m.view.getUint32(side.layout.eip, true),
    flags: m.view.getUint32(side.layout.eflags, true) & 0x8d5,
    data: Buffer.from(m.bytes.subarray(side.layout.ramBase + DATA,
        side.layout.ramBase + DATA + DATA_BYTES)).toString('hex') };
}

/** Both sides on the same words: each adds, exchanges and swaps, ecx times over. */
function counting(){
    const body = [
        0xf0, 0xff, 0x03, //                     lock inc dword [ebx]
        0xba, 1, 0, 0, 0, //                     mov edx, 1
        0xf0, 0x0f, 0xc1, 0x53, 0x08, //         lock xadd [ebx+8], edx
        0x66, 0xf0, 0x83, 0x43, 0x10, 0x01, //   lock add word [ebx+16], 1
        0xf0, 0xfe, 0x43, 0x15, //               lock inc byte [ebx+21]
        0x8b, 0x43, 0x18, //                     L: mov eax, [ebx+24]
        0x8d, 0x50, 0x01, //                     lea edx, [eax+1]
        0xf0, 0x0f, 0xb1, 0x53, 0x18, //         lock cmpxchg [ebx+24], edx
        0x75, 0xf3, //                           jnz L
        0xba, 1, 0, 0, 0, //                     mov edx, 1
        0xf0, 0x0f, 0xc1, 0x53, 0x1e, //         lock xadd [ebx+30], edx: across two quadwords
        0xba, 1, 0, 0, 0, //                     mov edx, 1
        0xf0, 0x0f, 0xc1, 0x53, 0x29, //         lock xadd [ebx+41], edx: within one
        0x83, 0xe9, 0x01, //                     sub ecx, 1
    ];
    return [...body, 0x75, -(body.length + 2) & 0xff, 0xf4];
}

if (isMainThread)
{
    for (const bits of /** @type {Bits[]} */ ([32, 64]))
    {
        test('rdtsc answers what the host puts in the block, told what is left, at '
            + `${bits} bits`, ()=>{
            const m = machine(bits);
            const { layout } = m.sides[0];
            /** @type {number[]} */
            const told = [];
            const tier = createWasmInterpreter({ memory: m.memory, layout, hotThreshold: 2,
                area: layout.tables + tablesSize(layout),
                trapPort: 0xb077, parkBase: 0x100000, rdtsc: budget=>{
                    told.push(budget);
                    m.view.setFloat64(layout.tsc, 0x12_3456_789a, true);
                } });
            assert.ok(tier);
            m.bytes.set([0x90, 0x0f, 0x31, 0xf4], layout.ramBase + CODE); // nop; rdtsc; hlt
            stand(m, m.sides[0], CODE, [1, 0, 2], 0);
            assert.equal(tier.run(100), WasmExit.HALT);
            assert.deepEqual([0, 2].map(r=>m.view.getUint32(regAt(m, m.sides[0], r), true)),
                [0x3456_789a, 0x12]);
            assert.deepEqual(told, [99]);
        });
    }

    for (const bits of /** @type {Bits[]} */ ([32, 64]))
    {
        for (const odd of [false, true])
        {
            test(`seeded locked programs run on the tier as on the JavaScript interpreter, at`
                + ` ${bits} bits, ${odd ? 'off' : 'on'} their alignment`, ()=>{
                const m = machine(bits);
                const next = random(bits + (odd ? 1 : 0));
                let left = 0;
                for (let index = 0; index < 3000; index++)
                {
                    const code = Array.from({ length: 1 + next(8) }, ()=>locked(next, bits, odd))
                        .flat();
                    // Zeros now and then: edx:eax meets them.
                    const zeros = next(4) === 0;
                    const data = Array.from({ length: DATA_BYTES }, ()=>(zeros ? 0 : next(256)));
                    const regs = Array.from({ length: 8 }, (_, r)=>(r === 3 ? DATA
                        : zeros && (r === 0 || r === 2) ? 0
                            : r === 0 && next(2) === 0 ? data[0] | data[1] << 8
                                : EDGES[next(EDGES.length)]));
                    const flags = next(0x1000) & 0x8d5;
                    const [expected, actual] = m.sides.map((side, i)=>{
                        m.bytes.set([...code, 0xf4], side.layout.ramBase + CODE);
                        m.bytes.set(data, side.layout.ramBase + DATA);
                        stand(m, side, CODE, regs, flags);
                        side.state = side.fresh();
                        if (i === 0)
                        {
                            for (let run = 0; !runJs(m, side, 1000); run++)
                            {
                                assert.ok(run < 100, 'it halts');
                            }
                        }
                        else
                        {
                            left += runTier(m, side);
                        }
                        return seen(m, side);
                    });
                    assert.deepEqual(actual, expected, `program ${index}: `
                        + Buffer.from(code).toString('hex'));
                }
                assert.equal(left, 0, `${left} instructions left to JavaScript`);
            });
        }

        test('a locked store into code is told, a page closed and a lock out of place left, at '
            + `${bits} bits`, ()=>{
            const m = machine(bits);
            const [side] = m.sides;
            const at = side.layout.ramBase;
            /** @param {number[]} code */
            const run = code=>{
                m.bytes.set([...code, 0xf4], at + CODE);
                stand(m, side, CODE, [0, 0, 0, DATA, 0, 0, 0, 0], 0);
                return side.tier.run(100);
            };
            const inc = [0xf0, 0xff, 0x03]; // lock inc dword [ebx]
            m.view.setUint32(at + DATA, 41, true);
            side.table.markCode(DATA, 0x20);
            assert.equal(run(inc), WasmExit.CODE_WRITE);
            assert.deepEqual([side.tier.exitValue(), side.tier.exitSize(),
                m.view.getUint32(at + DATA, true)], [DATA, 4, 42], 'after it, once');
            side.table.set(DATA >>> 12, PageFlag.INACCESSIBLE);
            assert.equal(run(inc), WasmExit.FAULT);
            assert.equal(m.view.getUint32(at + DATA, true), 42);
            // lock mov, and lock inc of a register: #UD, by the tier or by whom it leaves it to.
            for (const code of [[0xf0, 0x89, 0x03], [0xf0, 0xff, 0xc3]])
            {
                const exit = run(code);
                assert.ok(exit === WasmExit.UNSUPPORTED
                    || exit === WasmExit.FAULT && side.tier.exitValue() === 6, `ended ${exit}`);
                assert.equal(m.view.getUint32(side.layout.eip, true), CODE, 'nothing of it ran');
                side.state = side.fresh();
                assert.throws(()=>runJs(m, side, 1), { vector: 6 });
            }
        });

        for (const beside of ['the tier', 'JavaScript'])
        {
            test(`two threads lose no count on the same words, the tier beside ${beside}, at`
                + ` ${bits} bits`, async()=>{
                const m = machine(bits);
                const { ramBase } = m.sides[0].layout;
                m.bytes.set(counting(), ramBase + CODE);
                // The JavaScript interpreter is some ten times slower: the tier turns meanwhile.
                const times = [beside === 'JavaScript' ? 10 * TIMES : TIMES, TIMES];
                m.sides.forEach((side, i)=>stand(m, side, CODE,
                    [0, times[i], 0, DATA, 0, 0, 0, 0], 0));
                const all = times[0] + times[1];
                const gate = new Int32Array(new SharedArrayBuffer(4));
                const worker = new Worker(new URL(import.meta.url), { workerData:
                    { bits, memory: m.memory, gate, beside } });
                const ended = new Promise((done, fail)=>{
                    worker.once('exit', done);
                    worker.once('error', fail);
                });
                await Promise.race([once(worker, 'message'), ended]);
                Atomics.store(gate, 0, 1);
                assert.equal(runTier(m, m.sides[0]), 0, 'none left to JavaScript');
                assert.equal(await ended, 0);
                const at = ramBase + DATA;
                assert.deepEqual([m.view.getUint32(at, true), m.view.getUint32(at + 8, true),
                    m.view.getUint16(at + 16, true), m.view.getUint8(at + 21),
                    m.view.getUint32(at + 24, true), m.view.getUint32(at + 30, true),
                    m.view.getUint32(at + 41, true)],
                [all, all, all & 0xffff, all & 0xff, all, all, all]);
            });
        }

        test('an instruction another thread writes as it is read is run as its bytes then say, at '
            + `${bits} bits`, async()=>{
            const m = machine(bits);
            const [side] = m.sides;
            const at = side.layout.ramBase + CODE;
            // nop; nop; nop; mov eax, imm32; hlt - the immediate at a dword of its own
            m.bytes.set([0x90, 0x90, 0x90, 0xb8, 0, 0, 0, 0, 0xf4], at);
            const gate = new Int32Array(new SharedArrayBuffer(8));
            const worker = new Worker(new URL(import.meta.url), { workerData:
                { bits, memory: m.memory, gate, writes: at + 4, rounds: ROUNDS } });
            const ended = once(worker, 'exit');
            let stale = 0;
            for (let round = 1; round <= ROUNDS; round++)
            {
                const run = ()=>{
                    stand(m, side, CODE, [0, 0, 0, DATA, 0, 0, 0, 0], 0);
                    assert.equal(side.tier.run(100), WasmExit.HALT);
                };
                Atomics.store(gate, 0, round);
                while (Atomics.load(gate, 1) !== round)
                {
                    run();
                }
                run();
                const [ran, says] = [regAt(m, side, 0), at + 4].map(place=>
                    m.view.getUint32(place, true));
                stale += ran === says ? 0 : 1;
            }
            await ended;
            assert.equal(stale, 0, `${stale} of ${ROUNDS} ran what the bytes no longer say`);
        });
    }
}
else if (workerData.writes !== undefined)
{
    // The writer of an instruction's immediate: a round of it, and then it stands.
    const { memory, writes, rounds } = workerData;
    const gate = /** @type {Int32Array} */ (workerData.gate);
    const words = new Int32Array(memory.buffer);
    for (let round = 1; round <= rounds; round++)
    {
        while (Atomics.load(gate, 0) !== round);
        for (let k = 0; k < 40 + round % 60; k++)
        {
            Atomics.store(words, writes / 4, round * 256 + k);
        }
        Atomics.store(gate, 1, round);
    }
}
else
{
    const { bits, memory, beside } = workerData;
    const gate = /** @type {Int32Array} */ (workerData.gate);
    await loadInterpreter({ bits });
    const m = machine(bits, memory);
    const [, side] = m.sides;
    parentPort?.postMessage('here');
    while (Atomics.load(gate, 0) === 0);
    if (beside === 'the tier')
    {
        runTier(m, side);
    }
    else
    {
        while (!runJs(m, side, 1 << 20));
    }
}
