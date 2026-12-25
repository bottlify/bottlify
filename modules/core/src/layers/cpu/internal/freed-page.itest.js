/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Code whose page is freed by a call it makes: the return into it faults, as on a processor and
 * under the interpreter. A library that unloads itself on a thread still inside it is such code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { le } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testAccountCalls } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';

const FRAME = 0x10000;
const PORT = 0x1234;
const MAIN = 0x30000, AWAY = 0x20000, FREED = 0x200000;
const STACK = /** @type {[number, number]} */ ([0x700000, 0x710000]);
/** How the page goes: its memory given back, closed to every access, or one after the other. */
const WAYS = /** @type {Record<string, (h: any, at: number) => void>} */ ({
    freed: (h, at)=>h.unback(at, at + FRAME, 'the test'),
    closed: (h, at)=>assert.equal(h.pageAccess(at, FRAME, false), true),
    both: (h, at)=>{
        WAYS.closed(h, at);
        WAYS.freed(h, at);
    },
});

for (const [name, cork, translated] of /** @type {[string, object, boolean][]} */ ([
    ['interpreted', { translate: false }, false],
    ['hot, over the run', { hotThreshold: 1 }, true],
    ['hot, by the frame table', { hotThreshold: 1, flatSpace: false }, true],
    ['translated from its first block', { translateFirst: true }, true]]))
{
    for (const [where, bits, base] of /** @type {[string, 32 | 64, number][]} */ ([
        ['32 bits', 32, 0], ['64 bits', 64, 0], ['64 bits, past 4 GiB', 64, 0x140000000]]))
    {
        test(`a return into a page freed or closed by the call faults there: ${name}, ${where}`,
            async()=>{
                for (const goes of Object.values(WAYS))
                {
                    await returnsInto(goes, cork, translated, bits, base);
                }
            });
    }
}

/**
 * @param {(h: any, at: number) => void} goes @param {object} cork @param {boolean} translated
 * @param {32 | 64} bits @param {number} base  what the code lies past
 */
async function returnsInto(goes, cork, translated, bits, base){
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, trapPort: PORT, entryVector: 0x7000, initialStack: STACK[1],
        ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        ...base > 0 ? { codeBase: 2 ** 32 } : {}, stack: STACK, closedBelow: FRAME,
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, worker: false, clock: 'virtual',
            ...cork } });
    for (const at of [base + MAIN, base + AWAY, base + FREED, STACK[0]])
    {
        assert.ok(h.back(at, at + FRAME));
    }
    /** mov eax or rax, at: the call after it goes there. @param {number} at */
    const movTo = at=>(bits === 64 ? [0x48, 0xb8, ...le(at % 2 ** 32), ...le(base / 2 ** 32)]
        : [0xb8, ...le(at)]);
    // L: mov eax, FREED; call eax; dec ecx; jnz L; hlt
    const main = [...movTo(base + FREED), 0xff, 0xd0, 0xff, 0xc9];
    h.writePhysical(base + MAIN, Uint8Array.from([...main, 0x75, -(main.length + 2) & 0xff,
        0xf4]));
    // mov eax, AWAY; call eax; mov eax, 0x1234; ret
    const before = [...movTo(base + AWAY), 0xff, 0xd0];
    h.writePhysical(base + FREED, Uint8Array.from([...before, 0xb8, ...le(0x1234), 0xc3]));
    // cmp ecx, 1; jne past; mov edx, PORT; out dx, al; past: ret
    h.writePhysical(base + AWAY, Uint8Array.from([0x83, 0xf9, 1, 0x75, 6, 0xba, ...le(PORT),
        0xee, 0xc3]));
    h.onTrap(()=>goes(h, base + FREED));
    h.writeReg32('esp', STACK[1] - 0x100);
    h.writeReg32('ecx', 2000);
    bits === 64 ? h.writeReg64('rip', BigInt(base + MAIN)) : h.writeReg32('eip', MAIN);
    for (let slices = 0; slices < 200 && !h.halted(); slices++)
    {
        h.runSlice(1000);
        await h.cork().translatePending();
    }
    assert.ok(h.halted());
    const { retired, allRetired, belowBlock } = h.corkFigures();
    assert.equal((retired + (belowBlock?.retired ?? 0)) / allRetired > 0.9, translated);
    const fault = h.fault();
    assert.deepEqual([fault?.vector, fault?.eip], [14, base + FREED + before.length]);
    memory.close();
}

/**
 * The same on another executor of the process, whose translations are its own: the page goes by
 * the host, asked by that thread's call or by another's while it runs elsewhere.
 */
for (const [way, goes] of Object.entries(WAYS))
{
    for (const [when, asks] of /** @type {const} */ ([['by the call it returns from', true],
        ['before it is called again', false]]))
    {
        test(`a page ${way} runs no more on another executor: ${when}`, async()=>{
            const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 },
                threads: 8 });
            const config = { memoryBudget: testAccount(), memorySize: 2 ** 30, space: 2 ** 31,
                run: memory, trapPort: PORT, entryVector: 0x7000, initialStack: STACK[1],
                stack: STACK, closedBelow: FRAME, executors: 2, cork: { sliceMs: Infinity,
                    hashSlots: 1 << 16, hotThreshold: 1, worker: false } };
            const h = createCorkHost({ ...config, engine });
            const remote = await createRemoteExecutor({ host: h, config, run: memory, index: 1,
                bell: createBell(memory), engineUrl: new URL('../../../../../cork/src/index.js',
                    import.meta.url).href, account: testAccountCalls, storeFailed: assert.fail });
            try
            {
                for (const at of [MAIN, AWAY, FREED, STACK[0]])
                {
                    assert.ok(h.back(at, at + FRAME));
                }
                // L: mov eax, FREED; call eax; dec ecx; jnz L; hlt
                h.writePhysical(MAIN, Uint8Array.from([0xb8, ...le(FREED), 0xff, 0xd0, 0x49, 0x75,
                    0xf6, 0xf4]));
                // mov eax, AWAY; call eax; mov eax, 0x1234; ret
                h.writePhysical(FREED, Uint8Array.from([0xb8, ...le(AWAY), 0xff, 0xd0, 0xb8,
                    ...le(0x1234), 0xc3]));
                // cmp ecx, 1; jne past; mov edx, PORT; out dx, al; past: ret
                h.writePhysical(AWAY, Uint8Array.from([0x83, 0xf9, 1, 0x75, 6, 0xba, ...le(PORT),
                    0xee, 0xc3]));
                let laps = 0;
                h.onTrap(()=>{
                    laps++;
                    if (asks && laps === 2)
                    {
                        goes(h, FREED);
                    }
                });
                /** The loop from its start, `times` round. @param {number} times */
                const run = async times=>{
                    h.wake();
                    remote.onBlock(()=>{
                        for (const [register, value] of Object.entries({ eip: MAIN,
                            esp: STACK[1] - 0x100, ecx: times }))
                        {
                            h.writeReg32(/** @type {'eax'} */ (register), value);
                        }
                    });
                    remote.start(1000);
                    for (let turns = 0; turns < 100_000; turns++)
                    {
                        const ended = remote.step();
                        if (ended !== null && (ended.halted || ended.fault))
                        {
                            return ended.fault;
                        }
                        ended !== null && remote.start(1000);
                        await new Promise(resolve=>setTimeout(resolve, 0));
                    }
                    throw new Error('no end');
                };
                assert.equal(await run(100_000), null);
                assert.ok((await remote.diagnostics())?.translatedShare > 0.9);
                !asks && goes(h, FREED);
                const fault = await run(3);
                assert.deepEqual([fault?.vector, fault?.eip], [14, FREED + (asks ? 7 : 0)]);
            }
            finally
            {
                await remote.close();
                memory.close();
            }
        });
    }
}
