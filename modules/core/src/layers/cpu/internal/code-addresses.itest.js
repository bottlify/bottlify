/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of what translated code reads at addresses of its own beside its operands: an
 * import's slot a routine of a C runtime is called through, and the table of a switch. In an
 * image inside the space's run and in one laid past it, where flat code's memory holds nothing
 * and a read not asked first is a trap that ends the engine; at a frame put out, and written
 * over as the program runs. As interpreted each time, and past the run by the frame table
 * after a few misses, not one a call. A space's code in long mode is formed as no such routine
 * (`slotHelpers`): its calls through a slot are held to the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { fingerprint } from '../../../../../cork/src/fingerprint.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000, PORT = 0x1234;
const CODE = 0x20000, ROUTINE = CODE + 0x1000, OTHER = CODE + 0x2000, THUNK = CODE + 0x3000;
const STACK = [0x700000, 0x720000];
/** The image's data: the slot, the switch's table and the string. */
const IN_RUN = 0x300000, PAST_TOP = 0x7f00000, PAST_RUN = 0x50000000;
const SLOT = 0x10, TABLE = 0x100, TEXT = 0x200;
const TURNS = 4000, EVERY = 64;

/** strlen by each convention: the argument at [esp + 4], and in rcx. */
const STRLEN = {
    32: [0x8b, 0x44, 0x24, 0x04, 0x80, 0x38, 0x00, 0x74, 0x03, 0x40, 0xeb, 0xf8, 0x2b, 0x44, 0x24,
        0x04, 0xc3],
    64: [0x48, 0xc7, 0xc0, 0xff, 0xff, 0xff, 0xff, 0x48, 0xff, 0xc0, 0x80, 0x3c, 0x01, 0x00, 0x75,
        0xf7, 0xc3],
};
/** @param {32 | 64} bits */
const strlen = bits=>({ name: 'strlen', does: /** @type {const} */ ('strlen'), bits,
    length: STRLEN[bits].length,
    hash: fingerprint(at=>STRLEN[bits][at] ?? 0, 0, STRLEN[bits].length) });

/** The loop's body: ebx adds what it finds, edi counts down.
 * @type {Record<string, (bits: 32 | 64, data: number) => number[]>} */
const BODIES = {
    // The argument; call [SLOT]; the stack as it was; add ebx, eax
    'a slot': (bits, data)=>(bits === 32
        ? [0x68, ...le(data + TEXT), 0xff, 0x15, ...le(data + SLOT), 0x83, 0xc4, 4, 0x01, 0xc3]
        : [0xb9, ...le(data + TEXT), 0xff, 0x15, ...le(data + SLOT - (CODE + 11)), 0x01, 0xc3]),
    'a slot, by its thunk': (bits, data)=>{
        const argument = [bits === 32 ? 0x68 : 0xb9, ...le(data + TEXT)];
        return [...argument, 0xe8, ...le(THUNK - (CODE + argument.length + 5)),
            ...bits === 32 ? [0x83, 0xc4, 4] : [], 0x01, 0xc3];
    },
    // mov eax, edi; and eax, 3; jmp [TABLE + eax*4], and four of add ebx, n; jmp past them
    'a switch': (bits, data)=>[0x89, 0xf8, 0x83, 0xe0, 3, 0xff, 0x24, 0x85, ...le(data + TABLE),
        ...CASES],
    // and eax, 7; cmp eax, 3; ja past them; the same
    'a switch with its bound': (bits, data)=>[0x89, 0xf8, 0x83, 0xe0, 7, 0x83, 0xf8, 3, 0x77,
        7 + CASES.length, 0xff, 0x24, 0x85, ...le(data + TABLE), ...CASES],
};
const CASE = 8;
const CASES = [1, 20, 300, 4000].flatMap((by, k)=>
    [0x81, 0xc3, ...le(by), 0xeb, (3 - k) * CASE]);

/** Whether a translator has or is to be given anything. @param {any} told */
const asked = ({ waiting, batchesOut, publishing })=>waiting + batchesOut + publishing > 0;

/**
 * @param {string} name @param {32 | 64} bits @param {number} data
 * @param {import('../engine.js').EngineConfig} cork
 */
async function run(name, bits, data, cork){
    const memory = await createMemory({ memory: { hot: 2 ** 25, window: 2 ** 27 } });
    /** @type {string[]} */
    const losses = [];
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 25, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: PORT, entryVector: 0x7000, initialStack: STACK[1] - 0x100,
        stack: /** @type {any} */ (STACK), closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, missThreshold: 64,
            worker: false, clock: 'virtual', helpers: /** @type {any} */ ([strlen(bits)]),
            onLoss: (/** @type {string} */ said)=>losses.push(said), ...cork } });
    try
    {
        for (const [from, to] of [[CODE, CODE + FRAME], STACK, [data, data + FRAME]])
        {
            assert.ok(h.back(from, to));
        }
        const wide = bits === 64;
        /** @param {number} at @param {number} value */
        const word = (at, value)=>h.writePhysical(data + at, Uint8Array.from(
            [...le(value), ...wide && at === SLOT ? le(0) : []]));
        const body = BODIES[name](bits, data);
        // test edi, EVERY - 1; jnz past; out dx, al; dec edi; jnz the body; hlt
        const code = [...body, 0xf7, 0xc7, ...le(EVERY - 1), 0x75, 1, 0xee, 0xff, 0xcf, 0x0f, 0x85];
        code.push(...le(-(code.length + 4)), 0xf4);
        h.writePhysical(CODE, Uint8Array.from(code));
        h.writePhysical(ROUTINE, Uint8Array.from(STRLEN[bits]));
        h.writePhysical(OTHER, Uint8Array.of(0xb8, 7, 0, 0, 0, 0xc3)); // mov eax, 7; ret
        h.writePhysical(THUNK, Uint8Array.from([0xff, 0x25,
            ...le(data + SLOT - (wide ? THUNK + 6 : 0))]));
        word(SLOT, ROUTINE);
        const cases = CODE + body.length - CASES.length;
        [0, 1, 2, 3].forEach(k=>word(TABLE + 4 * k, cases + k * CASE));
        h.writePhysical(data + TEXT, Uint8Array.from([...'the text'].map(one=>one.charCodeAt(0))));
        let traps = 0;
        h.onTrap(()=>{
            // The frame put out; another function, another case; back as they were.
            const turn = traps++ % 8;
            turn === 2 && h.frames().evictNow(data, FRAME);
            turn === 4 && (word(SLOT, OTHER), word(TABLE + 4, cases + 3 * CASE));
            turn === 6 && (word(SLOT, ROUTINE), word(TABLE + 4, cases + CASE));
        });
        for (const [register, value] of Object.entries({ eax: 0, ebx: 0, edx: PORT, edi: TURNS,
            esp: STACK[1] - 0x100, eip: CODE }))
        {
            h.writeReg32(/** @type {'eax'} */ (register), value);
        }
        // A translator of the Rust's forms from the first turn on.
        while (cork.emitRust !== undefined && h.corkDiagnostics().translatorsReady === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        for (let slices = 0; slices < 4000 && !h.halted(); slices++)
        {
            h.runSlice(500);
            h.cork().noteHot(CODE, 0);
            await h.cork().translatePending();
            // A worker's answers are waited for: what runs translated is then not the load's.
            while (cork.worker && asked(h.corkDiagnostics()))
            {
                await new Promise(resolve=>setTimeout(resolve, 1));
                await h.cork().translatePending();
            }
        }
        assert.ok(h.halted(), 'ended');
        const left = { ebx: h.readReg32('ebx') >>> 0, traps };
        const { oneRun, runMisses, tabled, translatedShare, crtFormed,
            emitters } = h.corkDiagnostics();
        return { left, losses, oneRun, runMisses, tabled, translatedShare, crtFormed, emitters };
    }
    finally
    {
        // A translator left would keep the test's process.
        await h.cork().flush();
        memory.close();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const name of Object.keys(BODIES).filter(one=>bits === 32 || !one.includes('switch')))
    {
        for (const [where, data] of /** @type {const} */ ([['in the run', IN_RUN],
            ['past what it is made of', PAST_TOP], ['past it', PAST_RUN]]))
        {
            test(`${name} ${where}, ${bits} bits: read as interpreted`, {
                timeout: 120_000 }, async()=>{
                const wanted = await run(name, bits, data, { translate: false });
                for (const how of /** @type {const} */ ([{}, { checkReads: true },
                    // On a worker, which a clock that stands gets none of.
                    { worker: true, emitRust: 'alone', clock: 'host' }]))
                {
                    const got = await run(name, bits, data, how);
                    assert.deepEqual(got.left, wanted.left);
                    assert.deepEqual(got.losses, []);
                    assert.equal((got.emitters?.taken?.regions ?? 0) > 0, 'emitRust' in how);
                    assert.equal((got.crtFormed.strlen ?? 0) > 0,
                        bits === 32 && name.includes('slot'), 'formed as the routine');
                    assert.ok(got.translatedShare > 0.8, `${got.translatedShare} translated`);
                    assert.ok(/** @type {number} */ (got.runMisses) < 60, `${got.runMisses} misses`);
                }
            });
        }
    }
}
