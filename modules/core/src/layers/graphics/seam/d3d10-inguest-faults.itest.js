/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10's and 11's ring routines, as compiled for each width and run by the real processor,
 * with the arrays a program hands them not all there: the fault is the program's, met before
 * anything of the ring or the device's lock was taken, as `ring-contract.itest.js` has it for
 * the versions before.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import * as cork from '../../../../../cork/src/index.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { loadGuestCode } from '../../../system/guest-code.js';
import { SHADOW } from './block.js';
import { BOUND10 } from './d3d10-bound.js';
import { BUFFER10 } from './d3d10-ring.js';
import { COMPILED } from './d3d10-inguest.calls.js';
import { callOf } from './routine-call.fixture.js';

const PROGRAM = 0x8000, HOST = 0x8e00, ROUTINE = 0x9000, SELF = 0xc000, RESOURCE = 0xc040;
const BLOCK = 0x10000, BUFFER = 0x18000, RING = 0x20000, RING_BYTES = 0x4000;
const THERE = 0x30000, CLOSED = 0x41000, STACK = 0x300000, RAM = 64 << 20, PAGE = 0x1000;
const UPDATED = 1024;

/**
 * What each routine reads through its pointers: its arguments, `at` where an array lies, and the
 * bytes of each array, a pointer's `word` bytes. A routine that takes a pointer and is not here
 * fails the test, unless it only writes through it.
 *
 * @type {Record<string, (at: (index: number) => number, word: number) =>
 *     { args: number[], arrays: number[] }>}
 */
const READS = {
    ...Object.fromEntries(['VS', 'PS', 'GS'].flatMap(stage=>['ConstantBuffers', 'ShaderResources',
        'Samplers'].map(what=>[`${stage}Set${what}`, (/** @type {any} */ at,
        /** @type {number} */ word)=>({ args: [0, 3, at(0)], arrays: [3 * word] })]))),
    IASetVertexBuffers: (at, word)=>({ args: [0, 2, at(0), at(1), at(2)],
        arrays: [2 * word, 8, 8] }),
    OMSetRenderTargets: (at, word)=>({ args: [2, at(0), 0], arrays: [2 * word] }),
    OMSetBlendState: at=>({ args: [0, at(0), 0xffffffff], arrays: [16] }),
    RSSetViewports: at=>({ args: [2, at(0)], arrays: [40] }),
    ContextRSSetViewports: at=>({ args: [2, at(0)], arrays: [48] }),
    RSSetScissorRects: at=>({ args: [2, at(0)], arrays: [32] }),
    ClearRenderTargetView: at=>({ args: [1, at(0)], arrays: [16] }),
    UpdateSubresource: at=>({ args: [RESOURCE, 0, 0, at(0), 0, 0], arrays: [UPDATED] }),
    CopySubresourceRegion: at=>({ args: [1, 0, 0, 0, 0, 2, 0, at(0)], arrays: [24] }),
};
/** What each getter writes through its pointers, as `READS`: it leaves the block as it was. */
const GETS = /** @type {typeof READS} */ ({
    ...Object.fromEntries(['VS', 'PS', 'GS'].flatMap(stage=>[
        ...['ConstantBuffers', 'ShaderResources', 'Samplers'].map(what=>[`${stage}Get${what}`,
            (/** @type {any} */ at, /** @type {number} */ word)=>({ args: [0, 3, at(0)],
                arrays: [3 * word] })]),
        [`${stage}GetShader`, (/** @type {any} */ at, /** @type {number} */ word)=>({
            args: [at(0)], arrays: [word] })],
        [`Context${stage}GetShader`, (/** @type {any} */ at, /** @type {number} */ word)=>({
            args: [at(0), 0, at(1)], arrays: [word, 4] })]])),
    IAGetVertexBuffers: (at, word)=>({ args: [0, 2, at(0), at(1), at(2)],
        arrays: [2 * word, 8, 8] }),
    IAGetInputLayout: (at, word)=>({ args: [at(0)], arrays: [word] }),
    IAGetPrimitiveTopology: at=>({ args: [at(0)], arrays: [4] }),
    IAGetIndexBuffer: (at, word)=>({ args: [at(0), at(1), at(2)], arrays: [word, 4, 4] }),
    OMGetRenderTargets: (at, word)=>({ args: [2, at(0), at(1)], arrays: [2 * word, word] }),
    OMGetBlendState: (at, word)=>({ args: [at(0), at(1), at(2)], arrays: [word, 16, 4] }),
    OMGetDepthStencilState: (at, word)=>({ args: [at(0), at(1)], arrays: [word, 4] }),
    RSGetState: (at, word)=>({ args: [at(0)], arrays: [word] }),
    // How many there is room for, which is read first, is two (`THERE`'s words).
    RSGetViewports: at=>({ args: [at(0), at(1)], arrays: [4, 48] }),
    ContextRSGetViewports: at=>({ args: [at(0), at(1)], arrays: [4, 48] }),
    RSGetScissorRects: at=>({ args: [at(0), at(1)], arrays: [4, 32] }),
});
/** Those whose pointers are the program's to be written through, or an interface of ours. */
const WRITES = ['BufferMap', 'ContextMap', 'ContextUnmap', 'ContextVSSetShader',
    'ContextPSSetShader', 'ContextGSSetShader'];

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a Direct3D 10 or 11 routine that faults through a pointer has taken nothing, ${bits}-bit`,
        async()=>{
            await loadGuestCode(bits);
            const word = bits / 8;
            const host = createCorkHost({ memoryBudget: testAccount(), memorySize: RAM,
                trapPort: 0xb077, entryVector: 0x7000, initialStack: STACK, engine: cork,
                cork: { sliceMs: Infinity }, ...bits === 64 ? { bits } : {} });
            /** @param {number} at @param {number[]} words */
            const write = (at, ...words)=>host.writePhysical(at,
                new Uint8Array(new Uint32Array(words).buffer));
            write(0x7000, PROGRAM);
            host.writePhysical(HOST, Uint8Array.of(0xf4));
            write(SELF + word, BLOCK);
            write(RESOURCE + word, BUFFER);
            host.pageAccess(CLOSED, PAGE, false);
            const ip = ()=>(bits === 64 ? Number(host.readReg64('rip')) : host.readReg32('eip'));
            /** Whether a call faulted, and what it left moved. @param {string} name @param {number[]} args */
            const call = (name, args)=>{
                const { code, host: jump } = /** @type {any} */ (COMPILED)[name].at(bits);
                const placed = code.slice();
                if (jump !== undefined)
                {
                    new DataView(placed.buffer).setUint32(jump, HOST - (ROUTINE + jump + 4) >>> 0,
                        true);
                }
                host.writePhysical(ROUTINE, placed);
                host.writePhysical(BLOCK, new Uint8Array(BOUND10.END));
                write(BLOCK + SHADOW.COMMANDS, RING, RING_BYTES);
                host.writePhysical(BUFFER, new Uint8Array(BUFFER10.SIZE));
                write(BUFFER + BUFFER10.DEVICE, BLOCK);
                write(BUFFER + BUFFER10.LENGTH, UPDATED);
                write(BLOCK + BOUND10.ENTRIES + BOUND10.VIEWPORTS * 8,
                    name.startsWith('Context') ? 0x202 : 0x102);
                write(THERE, 2);
                const before = host.readPhysical(BLOCK, BOUND10.END).slice();
                const program = callOf(bits, PROGRAM, ROUTINE, [SELF, ...args]);
                host.writePhysical(PROGRAM, new Uint8Array(program));
                host.writePhysical(STACK - 0x200, new Uint8Array(0x200));
                if (bits === 64)
                {
                    host.writeReg64('rip', BigInt(PROGRAM));
                    host.writeReg64('rsp', BigInt(STACK));
                }
                else
                {
                    host.writeReg32('eip', PROGRAM);
                    host.writeReg32('esp', STACK);
                }
                for (let n = 0; n === 0 || !host.halted() && host.fault() === null; n++)
                {
                    assert.ok(n < 1000, `${name} ends or faults`);
                    host.runSlice(10_000);
                }
                const faulted = host.fault() !== null;
                host.clearFault();
                const after = host.readPhysical(BLOCK, BOUND10.END);
                return { faulted, returned: ip() === PROGRAM + program.length,
                    moved: before.some((/** @type {number} */ byte, /** @type {number} */ at)=>
                        byte !== after[at]) };
            };
            const pointed = Object.entries(COMPILED).filter(([name, { params }])=>
                /^[A-Z]/.test(name) && params.slice(1).some(type=>type === 'ptr'))
                .map(([name])=>name);
            assert.deepEqual(pointed.filter(name=>!(name in READS) && !(name in GETS)
                && !WRITES.includes(name)), [],
            'every routine that takes a pointer has its reads told');
            /** @type {string[]} */
            const wrong = [];
            for (const [name, of] of Object.entries({ ...READS, ...GETS }))
            {
                const there = of(index=>THERE + index * 0x800, word);
                const good = call(name, there.args);
                assert.deepEqual(good, { faulted: false, returned: true, moved: name in READS },
                    `${name} is taken in the guest with its arrays there`);
                there.arrays.forEach((length, missing)=>{
                    for (const [lies, at] of /** @type {[string, number][]} */ ([
                        ['closed', CLOSED + 16], ['its end closed', CLOSED + 4 - length],
                        ['its end past the RAM', RAM + 4 - length]]))
                    {
                        const { args } = of(index=>(index === missing ? at
                            : THERE + index * 0x800), word);
                        const { faulted, moved } = call(name, args);
                        if (!faulted || moved)
                        {
                            wrong.push(`${name}, array ${missing} ${lies}: ${faulted
                                ? 'the block changed' : 'no fault'}`);
                        }
                    }
                });
            }
            assert.deepEqual(wrong, []);
        });
}
