/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Threads changed in wasm between slices run there (`switch_to` and `run_slice` of cork's
 * `run_slice.rs`) against the host's `captureContext`, `restoreContext` and `runSlice`: three
 * threads over one code, each with registers, flags, an x87 stack and vectors of its own, which
 * every slice's end finds and the next slice of the same thread goes on with.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { createCorkHost } from './cork-host.js';
import { contextStore } from './context.js';
import { liesIn } from '../../../system/buffer-now.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import * as engine from '../../../../../cork/src/index.js';

const FRAME = 0x10000;
const CODE = 0x400000, DATA = 0x500000, STACK = [0x600000, 0x600000 + FRAME];
const PORT = 0xb077;
const THREADS = 3, SLICES = 900;

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** What each thread does for ever: its own sums by the carry, a count on its x87 stack, a lane
 * moved round, a call, and now and then a call of the host's. @param {32 | 64} bits */
function codeOf(bits){
    const code = [
        // fld1; fld1; movd xmm1, eax
        0xd9, 0xe8, 0xd9, 0xe8, 0x66, 0x0f, 0x6e, 0xc8];
    const loop = code.length;
    code.push(0x15, ...le(0x9e3779b9)); //      adc eax, n
    code.push(0xd8, 0xc1); //                   fadd st(0), st(1)
    code.push(0x66, 0x0f, 0xfe, 0xc1); //       paddd xmm0, xmm1
    code.push(0x69, 0xf6, ...le(1103515245)); // imul esi, esi, n
    code.push(0x01, 0xc6); //                   add esi, eax
    code.push(0xe8, ...le(2), 0xeb, 3); //      call F; jmp past
    code.push(0x31, 0xf1, 0xc3); //             F: xor ecx, esi; ret
    code.push(0xf7, 0xc6, ...le(63), 0x75, 6); // test esi, 63; jnz past
    code.push(0xba, ...le(PORT), 0xef); //      mov edx, PORT; out dx, eax
    code.push(0xe9); //                         jmp loop
    code.push(...le(loop - code.length - 4));
    assert.ok(bits === 32 || bits === 64);
    return code;
}

/** @param {32 | 64} bits */
async function machine(bits){
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    const h = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        bits, memorySize: 2 ** 25, space: bits === 64 ? 2 ** 33 : 2 ** 32, trapPort: PORT,
        entryVector: 0x7000, initialStack: STACK[1] - 0x100,
        stack: /** @type {any} */ (STACK), closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 2, worker: false,
            clock: 'virtual' } }));
    for (const [from, to] of [[CODE, CODE + FRAME], [DATA, DATA + FRAME], STACK])
    {
        assert.ok(h.back(from, to));
    }
    h.writePhysical(CODE, Uint8Array.from(codeOf(bits)));
    const out = memory.place(32);
    return { h, memory, out, told: new Int32Array(memory.memory.buffer, out, 8), close: async()=>{
        await h.cork().flush();
        h.release?.();
        memory.close();
    } };
}

/**
 * @param {32 | 64} bits @param {number} seed
 * @param {'copied' | 'host' | 'wasm'} how  the threads' registers copied in JavaScript, as the host
 *     does where they lie outside the machine's memory; changed by the host there; or by a loop
 *     of slices in wasm
 */
async function run(bits, seed, how){
    const { h, memory, out, told, close } = await machine(bits);
    let traps = 0;
    /** @type {any[]} */
    let threads = [];
    let running = 0;
    h.onTrap((/** @type {number} */ value)=>{
        h.writeReg32('ebx', Math.imul(value, 31) + ++traps | 0);
        if (traps % 3 === 0 && threads.length > 0)
        {
            // Amid its slice a stopped thread is read, and goes on as it was read and changed.
            const own = h.captureContext(threads[running]);
            own.reg32[3] ^= 0x1234567;
            h.restoreContext(own);
        }
    });
    const store = contextStore(memory);
    threads = Array.from({ length: THREADS }, (_, k)=>{
        h.writeReg32('esp', STACK[1] - 0x100 - k * 0x1000);
        h.writeReg32('eip', CODE);
        h.writeReg32('eax', seed * 7919 + k);
        h.writeReg32('esi', seed + k);
        return how === 'copied' ? h.captureContext() : store.capture(h);
    });
    // By which of its two ways the host changes them.
    assert.equal(liesIn(threads[0].block, h.block()), how !== 'copied');
    assert.ok(how === 'copied' || h.sliceModule().switch_to !== undefined);
    h.restoreContext(threads[0]);
    const next = random(seed + 5);
    const seen = [];
    const met = { inside: 0, host: 0, changed: 0 };
    let opened = 0;
    for (let n = 0; n < SLICES; n++)
    {
        const asked = 1 + Math.floor(next() * 600), to = Math.floor(next() * THREADS);
        if (how === 'wasm' && opened === 0 && h.openSlices())
        {
            opened = 1 + n % 7;
        }
        let ran;
        if (opened > 0)
        {
            const module = h.sliceModule();
            const why = module.run_slice(0, 0, asked, out);
            met[why === 0 ? 'inside' : 'host']++;
            ran = why === 0 ? told[0] : h.goOnSlice(asked);
            module.switch_to(threads[running].block.byteOffset, threads[to].block.byteOffset);
            met.changed++;
            --opened === 0 && h.closeSlices();
        }
        else
        {
            ran = h.runSlice(asked);
            h.captureContext(threads[running]);
            h.restoreContext(threads[to]);
        }
        const { block, layout, reg32, eip } = threads[running];
        // The count of what retired is the machine's: a saved one says when it was saved.
        const own = block.slice();
        own.fill(0, layout.counter, layout.counter + 4);
        seen.push([ran, traps, running, eip, ...reg32, Buffer.from(own).toString('hex')].join(' '));
        running = to;
        n < 300 && await h.cork().translatePending();
    }
    opened > 0 && h.closeSlices();
    assert.equal(h.fault(), null);
    const { translatedShare } = h.corkDiagnostics();
    store.close();
    await close();
    return { seen, met, translatedShare, traps };
}

test('a slice is the host\'s to begin where what others write has changed', async()=>{
    const { h, out, told, close } = await machine(32);
    h.writeReg32('esp', STACK[1] - 0x100);
    h.writeReg32('eip', CODE);
    assert.ok(h.openSlices());
    const module = h.sliceModule();
    const { Slices } = engine;
    const words = h.cork().sliceWords();
    assert.equal(module.run_slice(0, 0, 50, out) === 0 || h.goOnSlice(50) > 0, true);
    let watched = 0;
    for (let k = 0; k < Slices.WATCHES; k++)
    {
        const at = words[Slices.WATCHED + 2 * k];
        if (at === 0)
        {
            continue;
        }
        watched++;
        // As the host last saw it is told apart from as it is, whichever of the two moved.
        words[Slices.WATCHED + 2 * k + 1] ^= 1;
        const why = module.run_slice(0, 0, 50, out);
        assert.deepEqual([why, told[0], told[4]], [2, 0, 16], `word ${k}`);
        assert.ok(h.goOnSlice(50) > 0);
    }
    assert.ok(watched > 0);
    words[Slices.PAGES]--;
    assert.equal(module.run_slice(0, 0, 50, out), 2, 'the memory grew');
    assert.ok(h.goOnSlice(50) > 0);
    words[Slices.COOL] = 0;
    assert.equal(module.run_slice(0, 0, 50, out), 2, 'the counts of hot starts are due');
    assert.ok(h.goOnSlice(50) > 0);
    h.closeSlices();
    assert.equal(module.run_slice(0, 0, 50, out), 2, 'none is open');
    await close();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`threads changed in wasm between its slices go on as the host's do, ${bits} bits`,
        async()=>{
            for (let seed = 1; seed <= 6; seed++)
            {
                const copied = await run(bits, seed, 'copied');
                const host = await run(bits, seed, 'host'), wasm = await run(bits, seed, 'wasm');
                copied.seen.forEach((one, k)=>{
                    assert.equal(host.seen[k], one, `seed ${seed}, slice ${k}, by the host`);
                    assert.equal(wasm.seen[k], one, `seed ${seed}, slice ${k}, in wasm`);
                });
                assert.ok(copied.traps > 30, `${copied.traps} calls`);
                assert.ok(wasm.met.inside > 200 && wasm.met.host > 20 && wasm.met.changed > 400,
                    JSON.stringify(wasm.met));
                assert.ok(wasm.translatedShare > 0.5, `${wasm.translatedShare}`);
            }
        });
}
