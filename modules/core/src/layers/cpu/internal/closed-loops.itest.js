/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a region formed taking its frames to have no closed page (`FrameFallback.CLOSED`):
 * a loop over four pages of a frame, one of them closed and opened while it runs - by the loop's
 * own call, as VirtualProtect is, and from outside between its slices, as another thread's is.
 * It ends as interpreted, no store lands in a page meanwhile it is closed, and the region is
 * formed again for it once.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { keptIn } from './kept-frame.fixture.js';
import { FrameFallback } from '../../../../../cork/src/emit/module-options.js';
import * as engine from '../../../../../cork/src/index.js';
import { random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount } from '../testing.fixture.js';

const RAM = 64 << 20;
const CODE = 0x20000;
const DATA = 0x1000000;
const PAGE = 0x1000;
/** The pages the loop goes over, and those a program closes: one of them, and the two about. */
const PAGES = 4;
const TURNS = 6000;
const PORT = 0x1234;

/**
 * mov esi, 0; L: mov edi, esi; add edi, 0x1000; and edi, 0x3ff0; add edi, DATA; mov eax, [edi];
 * add eax, [edi + 4]; mov ebx, esi; and ebx, 0x3ff0; add ebx, DATA; add eax, [ebx];
 * add eax, [ebx + 4]; add eax, esi; mov [ebx + 8], eax; mov dx, PORT; out dx, eax (or two nops);
 * add esi, 0x190; dec ecx; jnz L; hlt. Its registers' low halves are the same at both widths.
 * @param {boolean} calls
 */
function program(calls){
    // What is read alone asks its pages with its frame, what is written too by their flags.
    const top = [0x89, 0xf7, 0x81, 0xc7, 0, 0x10, 0, 0, 0x81, 0xe7, 0xf0, 0x3f, 0, 0,
        0x81, 0xc7, 0, 0, 0, 1, 0x8b, 0x07, 0x03, 0x47, 4,
        0x89, 0xf3, 0x81, 0xe3, 0xf0, 0x3f, 0, 0, 0x81, 0xc3, 0, 0, 0, 1,
        0x03, 0x03, 0x03, 0x43, 4, 0x01, 0xf0, 0x89, 0x43, 8,
        ...calls ? [0x66, 0xba, 0x34, 0x12, 0xef] : [0x90, 0x90],
        0x81, 0xc6, 0x90, 1, 0, 0, 0xff, 0xc9];
    return [0xbe, 0, 0, 0, 0, ...top, 0x75, -(top.length + 2) & 0xff, 0xf4];
}

/**
 * @param {object} how @param {32 | 64} how.bits @param {boolean} how.oneRun
 * @param {boolean} how.calls  closed by the loop's own call, else between its slices
 * @param {boolean} how.translate @param {number} how.seed
 */
async function played({ bits, oneRun, calls, translate, seed }){
    const run = await createMemory({ memory: { hot: RAM, ...oneRun ? { window: 2 ** 31 } : {} } });
    const host = createCorkHost({ memoryBudget: testAccount(), run, engine, bits, trapPort: PORT,
        memorySize: RAM, space: bits === 64 ? 8 * 2 ** 30 : 2 ** 31, entryVector: 0x7000,
        initialStack: 0x300000, cork: { sliceMs: Infinity, flatSpace: oneRun, clock: 'virtual',
            translate, hotThreshold: 2 } });
    for (const at of [CODE, DATA])
    {
        assert.ok(host.back(at, at + 0x10000));
    }
    const code = program(calls);
    host.writePhysical(CODE, Uint8Array.from(code));
    const pick = random(seed);
    /** The page closed now, and its bytes as it was closed. */
    let closed = -1;
    let bytes = new Uint8Array(0);
    /** @type {number[]} */
    const faults = [];
    const open = ()=>{
        if (closed >= 0)
        {
            assert.deepEqual(host.readPhysical(closed, PAGE), bytes, 'a store in a closed page');
            host.pageAccess(closed, PAGE, true);
            closed = -1;
        }
    };
    const change = ()=>{
        open();
        closed = DATA + PAGE * pick(PAGES + 1);
        bytes = Uint8Array.from(host.readPhysical(closed, PAGE));
        host.pageAccess(closed, PAGE, false);
        // As VirtualProtect tells it (`chosen` in kernel32's heap).
        host.readsDenied();
    };
    host.onFault((/** @type {{ address: number }} */ { address })=>{
        assert.equal(Math.floor(address / PAGE) * PAGE, closed, 'only the closed page faults');
        faults.push(address);
        open();
        return true;
    });
    let trips = 0;
    host.onTrap(()=>{
        if (++trips % 40 === 0)
        {
            change();
        }
    });
    for (const [name, value] of Object.entries({ ecx: TURNS, eip: CODE }))
    {
        host.writeReg32(/** @type {'ecx'} */ (name), value);
    }
    while (host.readReg32('ecx') !== 0)
    {
        host.runSlice(600);
        if (translate)
        {
            host.cork().noteHot(CODE + 5, 0);
            await host.cork().translatePending();
        }
        if (!calls && pick(3) === 0)
        {
            change();
        }
    }
    open();
    // The regions that ask, by the entries the program's code has.
    const { cork } = host;
    const asking = new Set(code.map((_, i)=>(translate ? cork().entryOf(CODE + i, 0) : -1))
        .filter(entry=>entry >= 0).map(entry=>cork().recordOf(entry))
        .filter(record=>(record.frameFallback & FrameFallback.CLOSED) !== 0)).size;
    const { framesClosed, untranslatedBy } = host.corkDiagnostics();
    return { left: { eax: host.readReg32('eax'), esi: host.readReg32('esi'),
        data: [...host.readPhysical(DATA, (PAGES + 1) * PAGE)],
        faults: calls ? faults : [] },
    faulted: faults.length, asking, formed: framesClosed,
    held: untranslatedBy.held };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const oneRun of [false, true])
    {
        for (const calls of [true, false])
        {
            const who = calls ? 'that closes a page itself' : 'whose page is closed from outside';
            test(`a loop ${who} ends as interpreted, ${oneRun ? 'in one run' : 'by the table'},`
                + ` ${bits} bits`,
            async()=>{
                for (let seed = 1; seed <= 3; seed++)
                {
                    const how = { bits, oneRun, calls, seed };
                    const made = await played({ ...how, translate: true });
                    const told = await played({ ...how, translate: false });
                    assert.deepEqual(made.left, told.left, `seed ${seed}`);
                    assert.ok(made.faulted > 20, `${made.faulted} faults`);
                    // Some 64 leaves to know it by, a region, then a few a fault: not one a turn.
                    const most = 70 * made.formed + 6 * made.faulted;
                    assert.ok(oneRun || made.asking > 0 && made.formed <= 12
                        && made.held < most, JSON.stringify({ ...made, left: 0, most }));
                    assert.equal(made.formed > 0, !oneRun);
                }
            });
        }
    }
}

/** @type {Record<string, number[]>} */
const FOREVER = {
    // xor esi, esi; mov edi, DATA; T: mov ecx, 2000; L: add dword [edi], 1; dec ecx; jnz L; jmp T
    'stores into': [0x31, 0xf6, 0xbf, 0, 0, 0, 1, 0xb9, 0xd0, 7, 0, 0, 0x83, 0x07, 1, 0xff, 0xc9,
        0x75, 0xf9, 0xeb, 0xf2],
    // the same with add eax, [edi]; add eax, [edi + 4]
    'reads of': [0x31, 0xf6, 0xbf, 0, 0, 0, 1, 0xb9, 0xd0, 7, 0, 0, 0x03, 0x07, 0x03, 0x47, 4,
        0xff, 0xc9, 0x75, 0xf7, 0xeb, 0xf0] };

for (const [name, code] of Object.entries(FOREVER))
{
    for (const oneRun of [false, true])
    {
        for (const before of [false, true])
        {
            test(`${name} a page another executor closes meanwhile end in its fault, none lands`
                + ` after, ${oneRun ? 'in one run' : 'by the table'}, a page of the frame`
                + ` ${before ? 'closed' : 'not closed'} before`, async()=>{
                await engine.loadInterpreter();
                const run = await createMemory({ memory: { hot: RAM,
                    ...oneRun ? { window: 2 ** 31 } : {} }, threads: 8 });
                const config = { space: 2 ** 31, memorySize: RAM, trapPort: PORT,
                    entryVector: 0x7000, initialStack: 0x300000, executors: 2,
                    cork: { hashSlots: 1 << 16, sliceMs: Infinity, flatSpace: oneRun } };
                const kept = new SharedArrayBuffer(0x10000);
                const host = createCorkHost({ ...config, engine, memoryBudget: testAccount(), run,
                    pageFile: keptIn(kept) });
                const worker = new Worker(new URL('./page-races.fixture.js', import.meta.url));
                /** @returns {Promise<any>} */
                const heard = ()=>new Promise((resolve, reject)=>{
                    worker.once('message', resolve);
                    worker.once('error', reject);
                });
                try
                {
                    host.back(CODE, CODE + 0x10000);
                    host.back(DATA, DATA + 0x10000);
                    if (before)
                    {
                        host.pageAccess(DATA + 0x8000, PAGE, false);
                    }
                    host.writePhysical(CODE, Uint8Array.from(code));
                    const stop = new SharedArrayBuffer(8);
                    const word = new Int32Array(stop);
                    const ready = heard();
                    await run.attach(worker, { extra: { stop, kept, tier: 'translated', code: CODE,
                        engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href,
                        config: { ...config, executor: 1, ...host.makeRoomFor(1) } } });
                    assert.equal(await ready, 'ready');
                    const end = heard();
                    const rest = (/** @type {number} */ ms)=>new Promise(done=>setTimeout(done, ms));
                    while (Atomics.load(word, 1) < 200)
                    {
                        await rest(1);
                    }
                    host.pageAccess(DATA, PAGE, false);
                    host.readsDenied();
                    // What it had begun when the page closed is done.
                    await rest(2);
                    const stored = host.readPhysical(DATA, 4);
                    const { fault } = await Promise.race([end, rest(5000).then(()=>{
                        Atomics.store(word, 0, 1);
                        return end;
                    })]);
                    assert.equal(fault?.address, DATA, 'the loop faults there');
                    assert.deepEqual(host.readPhysical(DATA, 4), stored, 'nothing stored after');
                }
                finally
                {
                    await worker.terminate();
                    run.close();
                }
            });
        }
    }
}
