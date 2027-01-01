/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The remote executor's gate (a second path beside a slice on the process's
 * own host): seeded programs -- loops hot enough to be translated, traps whose
 * handler reads and writes registers and memory and sometimes ends the turn, faults
 * a handler claims and steps over -- run on another executor in a worker of its
 * own leave the registers, the flags and the memory they leave on the
 * process's own, and retire as many instructions.
 */

import { test } from 'node:test';
import { Worker, setEnvironmentData } from 'node:worker_threads';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import { TRANSLATION_WEIGHT } from './shared-charge.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { LAST_TURN_MS, openWorker } from '../../../system/open-worker.js';
import { UNBROKEN_WORDS, unbrokenTable } from './unbroken.js';
import { placeWords } from '../../../system/placed-words.js';
import * as engine from '../../../../../cork/src/index.js';
import { ThreadRunsOn, createMemory, frameName, openAccount, openWords } from '@bottlify/cellar';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';
import { accountLosses } from '../module.js';
import { testLog } from '../../log/testing.fixture.js';
import { openRunCache } from '../../../process/run-cache.js';

/** A record of the store an executor asked for not written or read: no test expects one. */
const failOnStore = (/** @type {string} */ detail)=>assert.fail(detail);

const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;
/** Entries of the list a game's diagnostics are widened by: some 500 KB of value. */
const WIDE_ENTRIES = 12_000;
/**
 * Cork as an executor loads it by URL, its runtime's diagnostics as wide as a game's: exits
 * by target and prediction lists run to hundreds of KB, where a test program's fit in a few.
 */
const WIDE_ENGINE_URL = `data:text/javascript,${encodeURIComponent(`
    import { createEngine as createCork } from '${ENGINE_URL}';
    export * from '${ENGINE_URL}';
    export function createEngine(env){
        const runtime = createCork(env);
        const own = runtime.diagnostics.bind(runtime);
        runtime.diagnostics = ()=>({ ...own(), exitsWide: Array.from({ length: ${WIDE_ENTRIES} },
            (_, i)=>({ target: '0x' + (0x401000 + i * 16).toString(16), count: i })) });
        return runtime;
    }`)}`;
/** Regions a game's translator holds: each a row of its block profile and its formed calls. */
const GAME_REGIONS = 40_000;
/**
 * Cork whose runtime holds as many regions as a game's: its lists by region and block
 * (`blockCounts`, `regionBytes`, `storeTrace`, `prediction`'s `formed` and `sites`) run to
 * megabytes, where its account stays a few KB.
 */
const REGIONS_ENGINE_URL = `data:text/javascript,${encodeURIComponent(`
    import { createEngine as createCork } from '${ENGINE_URL}';
    export * from '${ENGINE_URL}';
    export function createEngine(env){
        const runtime = createCork(env);
        const own = runtime.diagnostics.bind(runtime);
        const rows = Array.from({ length: ${GAME_REGIONS} }, (_, i)=>0x401000 + i * 16);
        runtime.diagnostics = ()=>{
            const figures = own();
            return { ...figures, blockCounts: rows.map(at=>[at, 7, 0, at]),
                regionBytes: rows.map(at=>[at, 16, [at, at + 16], false]),
                storeTrace: { put: rows.map(at=>at.toString(16)), missed: [], hit: [] },
                prediction: { ...figures.prediction,
                    formed: rows.map(at=>({ entry: at, site: at + 4, callees: [at + 8] })),
                    sites: rows.map(at=>({ site: at, samples: 3 })) } };
        };
        return runtime;
    }`)}`;
/** Cork's translators, in workers of their own. */
const TRANSLATOR = new URL('../../../../../cork/src/runtime/translator.worker.js',
    import.meta.url).href;
const MEMORY = 4 << 20;
const CODE = 0x20000;
const DATA = 0x30000;
const TRAP_PORT = 0xb077;
const CONFIG = {
    memoryBudget: testAccount(), run: testRun,
    memorySize: MEMORY, trapPort: TRAP_PORT, entryVector: 0x7000, initialStack: 0x300000,
    closedBelow: 0x10000, cork: { hotThreshold: 4, wasmInterpreter: true,
        // Slices end by their instruction count alone, not by the time a busy
        // machine let them take.
        sliceMs: Infinity },
};
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** A seeded generator. @param {number} seed */
function random(seed){
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
}

/**
 * A program: a loop of random work, traps and faults, then `hlt`.
 *
 * @param {(n: number) => number} next
 */
function program(next){
    const body = [];
    const length = 2 + next(10);
    for (let i = 0; i < length; i++)
    {
        switch (next(8))
        {
            case 0: body.push(0x01, 0xd8); break; // add eax, ebx
            case 1: body.push(0x31, 0xc3); break; // xor ebx, eax
            case 2: body.push(0x69, 0xc0, ...u32(next(1 << 20) | 1)); break; // imul eax, imm
            case 3: body.push(0xa3, ...u32(DATA + 4 * next(16))); break; // mov [d], eax
            case 4: body.push(0x03, 0x05, ...u32(DATA + 4 * next(16))); break; // add eax, [d]
            case 5: body.push(0xef); break; // out dx, eax: a trap
            // mov [low], esi: a fault in every tier. A read there faults only
            // where the interpreters run it, translated code wraps it into
            // RAM, so its outcome followed which ran first: on the other
            // executor, whose translations land later under load, the read
            // faulted where the process's own had translated it.
            case 6: body.push(0x89, 0x35, ...u32(next(0x10000) & ~3)); break;
            default: body.push(0xc1, 0xc0, next(32)); break; // rol eax, n
        }
    }
    // mov edx, TRAP_PORT; mov ecx, n; L: body; dec ecx; jnz L; hlt
    const loop = [...body, 0x49, 0x0f, 0x85, ...u32(-(body.length + 1 + 6))];
    return [0xba, ...u32(TRAP_PORT), 0xb9, ...u32(20 + next(40)), ...loop, 0xf4];
}

/**
 * The handlers both runs answer with, on the process's host: a trap folds its
 * value into ebx and a word of memory, and every fifth ends the turn; a fault
 * is claimed and stepped over, counted in edi.
 *
 * @param {any} host
 */
function handle(host){
    let traps = 0;
    host.onTrap((/** @type {number} */ value)=>{
        traps++;
        host.writeReg32('ebx', (host.readReg32('ebx') + value) | 0);
        const at = DATA + 0x80;
        host.writePhysical(at, new Uint8Array(u32((host.readU32(at) ^ value) >>> 0)));
        if (traps % 5 === 0)
        {
            host.stop();
        }
    });
    host.onFault((/** @type {any} */ fault)=>{
        host.writeReg32('eip', fault.eip + 6);
        host.writeReg32('edi', host.readReg32('edi') + 1);
        return true;
    });
}

/** A turn of the event loop. */
const settle = ()=>new Promise(resolve=>setTimeout(resolve, 0));

/** What a run leaves. @param {any} host @param {(name: string) => number} reg */
function outcome(host, reg){
    return {
        regs: REGISTERS.map(name=>reg(name) >>> 0),
        data: Array.from(host.readPhysical(DATA, 0x84)),
    };
}

/**
 * The state both runs begin from, in a block as the process's host sees one.
 * @param {any} host @param {number[]} code @param {(n: number) => number} next
 */
function begin(host, code, next){
    host.writePhysical(CODE, new Uint8Array(code));
    host.writePhysical(DATA, new Uint8Array(0x84).map(()=>next(256)));
    for (const name of ['eax', 'ebx', 'esi', 'edi', 'ebp'])
    {
        host.writeReg32(name, next(1 << 30));
    }
    host.writeReg32('esp', 0x300000);
    host.writeReg32('eip', CODE);
}

test('programs run on another executor in a worker leave what they leave on the process\'s own',
    async()=>{
        const local = createCorkHost({ ...CONFIG, engine });
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        handle(local);
        handle(process);
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 } });
        try
        {
            const next = random(0xe8ec);
            let remoteRetired = 0;
            for (let index = 0; index < 60; index++)
            {
                const code = program(next);
                const seed = next(1 << 30);
                begin(local, code, random(seed));
                let localRetired = 0;
                for (let turn = 0; turn < 10_000 && (turn === 0 || !local.halted()); turn++)
                {
                    localRetired += local.runSlice(1 + next(500));
                    await local.cork().translatePending();
                }
                const expected = { ...outcome(local, name=>local.readReg32(name)),
                    retired: localRetired };

                // The process's block set up, then carried to the executor's.
                begin(process, code, random(seed));
                remote.block().set(process.block());
                let slice = remote.runSlice(1 + next(500));
                let retired = slice.instructions;
                for (let turn = 1; turn < 10_000 && !slice.halted; turn++)
                {
                    // A turn of the event loop between slices, as a scheduler's, in
                    // which the executor's translations land.
                    await settle();
                    slice = remote.runSlice(1 + next(500));
                    retired += slice.instructions;
                }
                remoteRetired += retired;
                const view = new DataView(remote.block().buffer, remote.block().byteOffset);
                const layout = process.blockLayout();
                const actual = { ...outcome(process,
                    name=>view.getUint32(layout.regs + REGISTERS.indexOf(name) * 4, true)),
                retired };
                assert.equal(slice.fault, null);
                assert.deepEqual(actual, expected, `program ${index}: ${code.map(b=>b
                    .toString(16).padStart(2, '0')).join(' ')}`);
            }
            assert.equal(remote.retired(), remoteRetired, 'what its slices retired, together');
            assert.ok(local.cork().diagnostics().modules > 0, 'translated on the process\'s');
            const { modules } = /** @type {any} */ (await remote.diagnostics());
            assert.ok(modules > 0, 'and on the other');
        }
        finally
        {
            remote.close();
        }
    });

test('a reopened executor starts with no entries from the previous function table', async t=>{
    const hashSlots = 1 << 16;
    const config = { ...CONFIG, executors: 2, cork: { ...CONFIG.cork, hashSlots } };
    const host = createCorkHost({ ...config, engine });
    const open = ()=>createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host, index: 1, engineUrl: ENGINE_URL, config });
    const layout = engine.executorLayout(host.stateLayout(), host.executorBase(1));
    const hash = new Uint32Array(host.wasmMemory().buffer, layout.tables + engine.Tables.HASH,
        hashSlots * engine.Tables.HASH_SLOT / 4);
    // L: add eax, ecx; dec ecx; jnz L; hlt
    host.writePhysical(CODE, Uint8Array.of(0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4));
    let remote = await open();
    t.after(()=>remote.close());
    remote.onBlock(()=>{
        host.writeReg32('eip', CODE);
        host.writeReg32('ecx', 10000);
    });
    for (let turn = 0; turn < 100 && !hash.some(Boolean); turn++)
    {
        const slice = remote.runSlice(100);
        assert.equal(slice.fault, null);
        assert.equal(slice.halted, false);
        await settle();
    }
    assert.ok(hash.some(Boolean), 'the worker published entries for the loop');
    const saved = host.captureContext();
    remote.onBlock(()=>host.captureContext(saved));
    const finish = ()=>{
        const slice = remote.runSlice(40000);
        assert.equal(slice.fault, null);
        assert.equal(slice.halted, true);
        let result = 0;
        remote.onBlock(()=>{ result = host.readReg32('eax'); });
        return result;
    };
    const uninterrupted = finish();
    assert.equal(uninterrupted, 50005000);
    await remote.close();
    remote = await open();
    assert.equal(hash.some(Boolean), false, 'the reopened worker inherited entry hash slots');
    remote.onBlock(()=>host.restoreContext(saved));
    assert.equal(finish(), uninterrupted);
});

/**
 * An executor's worker opened as `openWorker` opens it, with every message the process
 * posts it (`posted`) and every one it posts back (`heard`) kept: what crosses beside
 * the link.
 */
function watchedWorkers(){
    /** @type {any[]} */
    const posted = [];
    /** @type {any[]} */
    const heard = [];
    /** @type {typeof openWorker} */
    const open = async(url, name)=>{
        const worker = await openWorker(url, name);
        /** @type {any} */ (worker.raw).on('message', (/** @type {any} */ data)=>heard.push(data));
        return { ...worker, post: (message, transfer)=>{
            posted.push(message);
            worker.post(message, transfer);
        } };
    };
    return { open, posted, heard };
}

/**
 * A worker that failed says why on its link and posts nothing of it: its last account alone may
 * come by a message, once, whenever its link has closed.
 * @param {any[]} heard
 */
function assertSaidOnLink(heard){
    assert.deepEqual(heard.filter(message=>message?.type !== 'report'), [],
        'no message of its own');
    assert.ok(heard.length <= 1, `${heard.length} last accounts`);
}

test('a slice waited for with the event loop held ends loudly where its worker died of a refused'
    + ' promise', { timeout: 60000 }, async()=>{
    // The word that the worker is gone comes by the loop this holds: it waited for good.
    const REFUSING = `data:text/javascript,${encodeURIComponent(`
        import { createEngine as createCork } from '${ENGINE_URL}';
        export * from '${ENGINE_URL}';
        export function createEngine(env){
            const runtime = createCork(env);
            const own = runtime.run.bind(runtime);
            runtime.run = (...given)=>{
                Promise.reject(new Error('refused'));
                return own(...given);
            };
            return runtime;
        }`)}`;
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: REFUSING,
        config: { ...CONFIG, executors: 2 } });
    try
    {
        // A loop that never ends: mov ecx, -1; L: add eax, ecx; dec ecx; jnz L; hlt
        begin(process, [0xb9, ...u32(0xffffffff), 0x01, 0xc8, 0x49, 0x0f, 0x85, ...u32(-9),
            0xf4], random(7));
        remote.block().set(process.block());
        assert.throws(()=>{
            for (;;)
            {
                remote.runSlice(1000, 2000);
            }
        }, /executor 1: no word of its slice for 2000 ms/);
    }
    finally
    {
        await remote.close();
    }
});

test('a memory-only pump answers a fault but leaves the trap and slice for step',
    { timeout: 10000 }, async()=>{
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        let traps = 0;
        let faults = 0;
        process.onTrap(()=>traps++);
        process.onFault((/** @type {any} */ fault)=>{
            process.writeReg32('eip', fault.eip + 6);
            faults++;
            return true;
        });
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 } });
        try
        {
            // The same fault and trap as program(), once each.
            begin(process, [0x89, 0x35, ...u32(0), 0xba, ...u32(TRAP_PORT), 0xef, 0xf4],
                random(0xd1a6));
            remote.block().set(process.block());
            let answers = 0;
            /** @param {() => void} reply */
            const answer = reply=>{
                answers++;
                reply();
            };
            assert.equal(remote.pumpMemory(answer), 0);
            remote.start(500);
            for (let attempt = 0; attempt < 1000; attempt++)
            {
                await settle();
                if (remote.pumpMemory(answer))
                {
                    break;
                }
            }
            assert.equal(faults, 1);
            await settle();
            assert.equal(remote.pumpMemory(answer), 0);
            assert.equal(answers, 1);
            assert.equal(traps, 0);
            let slice = null;
            while (!slice)
            {
                await settle();
                slice = remote.step();
            }
            assert.equal(slice.halted, true, 'the fault ends this slice');
            const firstSlice = slice;
            assert.equal(slice.fault, null, 'the fault was claimed');
            const before = remote.epoch();
            remote.start(500);
            for (let attempt = 0; attempt < 1000; attempt++)
            {
                if (remote.epoch() !== before)
                {
                    break;
                }
                await settle();
            }
            assert.notEqual(remote.epoch(), before, 'a trap waits for the process');
            assert.equal(remote.pumpMemory(answer), 0);
            assert.equal(traps, 0);
            assert.equal(remote.busy(), true);
            slice = null;
            while (!slice)
            {
                await settle();
                slice = remote.step();
            }
            assert.equal(traps, 1);
            assert.equal(slice, firstSlice);
            assert.equal(slice.halted, true);
        }
        finally
        {
            await remote.close();
        }
    });

test('an executor gets a native port and returns it on a Cellar recall',
    { timeout: 10000 }, async()=>{
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        handle(process);
        const { open, posted } = watchedWorkers();
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 }, open });
        const { port1, port2 } = new MessageChannel();
        try
        {
            const messages = posted.length;
            const initial = new Promise(resolve=>{
                port1.onmessage = event=>resolve(event.data);
            });
            remote.lendTranslator(port2, 15);
            assert.ok(await initial, 'the runtime initialized the translator');
            const returned = new Promise(resolve=>{
                port1.onmessage = event=>resolve(event.data);
            });
            remote.recallTranslator(15);
            assert.deepEqual(await returned, { done: true });
            assert.deepEqual(posted.slice(messages).map(m=>m.type), ['translator-port']);
        }
        finally
        {
            port1.close();
            await remote.close();
        }
    });

test('an executor closed has ended its translator before it says it left', { timeout: 20_000 },
    async()=>{
        // Its worker is not stopped at once: an answer that came after published into the pages
        // the next executor of its place was given, cleared.
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        handle(process);
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 } });
        const { port1, port2 } = new MessageChannel();
        /** @type {any[]} */
        const said = [];
        port1.onmessage = event=>said.push(event.data);
        try
        {
            remote.lendTranslator(port2, 16);
            while (said.length === 0)
            {
                await settle();
            }
            await remote.close();
            for (let turn = 0; turn < 50 && said.length < 2; turn++)
            {
                await settle();
            }
            assert.deepEqual(said.at(-1), { done: true }, 'the translator lent to it is let go of');
        }
        finally
        {
            port1.close();
            await remote.close();
        }
    });

test('an executor\'s diagnostics are asked and answered on its link, between slices and inside'
    + ' one, and no message crosses for them', async()=>{
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    handle(process);
    const { open, posted, heard } = watchedWorkers();
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 }, open });
    try
    {
        // Idle, no slice ever out: nothing but this asking pumps the process's side.
        const idle = await remote.diagnostics();
        assert.equal(idle?.spent.slices, 0, 'answered by the worker before any slice');
        const next = random(0xd1a6);
        begin(process, program(next), random(next(1 << 30)));
        remote.block().set(process.block());
        /** @type {Promise<any>[]} */
        const asked = [];
        let slices = 0;
        for (let slice = null; slice?.halted !== true; slices++)
        {
            remote.start(500);
            // Asked with the slice out: answered once its run of guest code is over.
            asked.push(remote.diagnostics());
            slice = null;
            while (slice === null)
            {
                await settle();
                slice = remote.step();
            }
        }
        const { spent } = /** @type {any} */ (await remote.diagnostics());
        assert.equal(spent.takenAfter.reduce((/** @type {number} */ sum,
            /** @type {number} */ one)=>sum + one, 0), spent.slices, 'each slice given is counted');
        assert.ok(spent.takenAfterMs >= 0 && spent.takenAfterMs < 60_000, `${spent.takenAfterMs}`);
        const answers = await Promise.all(asked);
        // Each asked as its slice was asked for: answered as it was taken or after it ran.
        answers.forEach((value, at)=>assert.ok(value?.spent.slices >= at, `answer ${at}`));
        assert.ok(slices > 1);
        assert.deepEqual([...posted, ...heard].filter(message=>message?.type === 'diagnostics'),
            [], 'none asked or answered by a message');
    }
    finally
    {
        await remote.close();
    }
});

test('an executor tells the region it was in most since it was last asked, and how fast', async()=>{
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    handle(process);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    try
    {
        assert.equal(await remote.paceOver(), null, 'nothing was timed before the first asking');
        // L: add eax, ecx; dec ecx; jnz L; hlt
        const at = 0x11000;
        process.writePhysical(at, Uint8Array.of(0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4));
        process.writeReg32('ecx', 4_000_000);
        process.writeReg32('eip', at);
        remote.block().set(process.block());
        for (let slice = null; slice?.halted !== true;)
        {
            remote.start(200_000);
            slice = null;
            while (slice === null)
            {
                await settle();
                slice = remote.step();
            }
        }
        const pace = /** @type {any} */ (await remote.paceOver());
        assert.equal(pace.entry, at);
        assert.ok(pace.own > 6e6 && pace.own <= pace.instructions, `${pace.own} instructions`);
        assert.ok(pace.ownMs > 0 && pace.ownMs <= pace.ms, `${pace.ownMs} ms of ${pace.ms}`);
    }
    finally
    {
        await remote.close();
    }
});

test('an executor\'s diagnostics as wide as a game\'s are answered whole, idle and inside a'
    + ' slice, and the run goes on', async()=>{
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    handle(process);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: WIDE_ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    try
    {
        const idle = await remote.diagnostics();
        assert.equal(idle?.exitsWide?.length, WIDE_ENTRIES, 'idle: answered whole');
        const next = random(0x51de);
        begin(process, program(next), random(next(1 << 30)));
        remote.block().set(process.block());
        /** @type {Promise<any>[]} */
        const asked = [];
        let slices = 0;
        for (let slice = null; slice?.halted !== true; slices++)
        {
            remote.start(500);
            asked.push(remote.diagnostics());
            slice = null;
            while (slice === null)
            {
                await settle();
                slice = remote.step();
            }
            assert.equal(slice.lost, undefined, `slice ${slices}: its executor stands`);
        }
        const answers = await Promise.all(asked);
        answers.forEach((value, at)=>assert.equal(value?.exitsWide?.length, WIDE_ENTRIES,
            `answer ${at} whole`));
        assert.equal(remote.lost(), null, 'the executor was never lost');
    }
    finally
    {
        await remote.close();
    }
});

test('an executor\'s report is its translator\'s account, not its lists by region: answered where'
    + ' a game\'s whole report has no room in the run\'s memory', async()=>{
    // The run's memory nearly full, as a game's bottle is: a record past the link's place
    // to gather it in finds no range there.
    const run = await createMemory({ memory: { hot: 2 << 20 } });
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    handle(process);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run,
        account: testAccountCalls, host: process, index: 1, engineUrl: REGIONS_ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    try
    {
        const next = random(0x4e60);
        begin(process, program(next), random(next(1 << 30)));
        remote.block().set(process.block());
        /** @type {Promise<any>[]} */
        const asked = [remote.diagnostics()];
        for (let slice = null; slice?.halted !== true;)
        {
            remote.start(500);
            asked.push(remote.diagnostics());
            slice = null;
            while (slice === null)
            {
                await settle();
                slice = remote.step();
            }
        }
        for (const [at, answer] of (await Promise.all(asked)).entries())
        {
            assert.equal(typeof answer?.regions, 'number', `answer ${at}: its account`);
            assert.equal(typeof answer?.spent?.slices, 'number', `answer ${at}: its time`);
            assert.equal(typeof answer?.prediction?.due, 'number', `answer ${at}: its prediction`);
            for (const list of ['blockCounts', 'regionBytes', 'storeTrace'])
            {
                assert.equal(answer[list], undefined, `answer ${at}: no ${list}`);
            }
            assert.equal(answer.prediction.formed, undefined, `answer ${at}: no formed calls`);
            assert.equal(answer.prediction.sites, undefined, `answer ${at}: no sites`);
            assert.ok(JSON.stringify(answer).length < 64 << 10, `answer ${at}: under 64 KB`);
        }
        assert.equal(remote.lost(), null, 'the executor was never lost');
    }
    finally
    {
        await remote.close();
    }
});

test('what a page\'s executor worker throws uncaught is the executor\'s loss, not handed on to'
    + ' the thread that made it', async()=>{
    const had = globalThis.Worker;
    /** @type {any} */
    let made = null;
    globalThis.Worker = /** @type {any} */ (class extends EventTarget {
        constructor(){
            super();
            made = this;
        }
    });
    try
    {
        const worker = await openWorker(new URL('data:text/javascript,'), 'executor e1');
        /** @type {string[]} */
        const lost = [];
        worker.onLost(reason=>lost.push(reason));
        const event = new Event('error', { cancelable: true });
        Object.assign(event, { message: 'Uncaught RangeError: link: a record of 148944 bytes' });
        made.dispatchEvent(event);
        assert.equal(event.defaultPrevented, true, 'not handed on');
        assert.deepEqual(lost, ['Uncaught RangeError: link: a record of 148944 bytes']);
    }
    finally
    {
        globalThis.Worker = had;
    }
});

test('an answer to another executor leaves the process\'s own count where it is', async()=>{
    // The retired-instruction word is each executor's own: a handler that reads
    // the process's count -- a frame presented inside another executor's call --
    // reads what the process's executor retired, not the other's.
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls,
        host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    try
    {
        // mov ecx, 5000; L: add eax, ecx; dec ecx; jnz L; hlt -- on the process's own.
        process.writePhysical(CODE, new Uint8Array([0xb9, ...u32(5000), 0x01, 0xc8, 0x49,
            0x75, 0xfb, 0xf4]));
        process.writeReg32('esp', 0x300000);
        process.writeReg32('eip', CODE);
        let own = 0;
        for (let turn = 0; turn < 100 && (turn === 0 || !process.halted()); turn++)
        {
            own += process.runSlice(1000);
        }
        assert.equal(process.instructionCount(), own);
        // mov edx, TRAP_PORT; mov ecx, 300; L: out dx, eax; dec ecx; jnz L; hlt -- on the other.
        const OTHER = CODE + 0x100;
        process.writePhysical(OTHER, new Uint8Array([0xba, ...u32(TRAP_PORT), 0xb9, ...u32(300),
            0xef, 0x49, 0x75, 0xfc, 0xf4]));
        /** @type {number[]} */
        const read = [];
        process.onTrap(()=>{
            read.push(process.instructionCount());
        });
        remote.onBlock(()=>{
            process.writeReg32('esp', 0x300000);
            process.writeReg32('eip', OTHER);
        });
        let retired = 0;
        let slice = remote.runSlice(10_000);
        retired += slice.instructions;
        for (let turn = 1; turn < 100 && !slice.halted; turn++)
        {
            await settle();
            slice = remote.runSlice(10_000);
            retired += slice.instructions;
        }
        assert.equal(read.length, 300, 'every trap answered on the process');
        assert.deepEqual([...new Set(read)], [own], 'read inside each answer');
        assert.equal(process.instructionCount(), own, 'and after them');
        assert.equal(retired, 2 + 300 * 3 + 1, 'the other retired its own');
        assert.equal(remote.retired(), retired);
    }
    finally
    {
        await remote.close();
    }
});

test('an answer to another executor moves its state between the two blocks, through no memory of '
    + 'our own', async()=>{
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls,
        host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    // Bytes moved between shared memory and memory of our own while the answers run.
    let crossed = 0;
    const typed = Object.getPrototypeOf(Uint8Array).prototype;
    const { set } = typed;
    try
    {
        // mov edx, TRAP_PORT; mov ecx, 50; L: out dx, eax; dec ecx; jnz L; hlt.
        process.writePhysical(CODE, new Uint8Array([0xba, ...u32(TRAP_PORT), 0xb9, ...u32(50),
            0xef, 0x49, 0x75, 0xfc, 0xf4]));
        let answers = 0;
        process.onTrap(()=>{
            answers++;
            process.writeReg32('ebx', answers);
        });
        remote.onBlock(()=>{
            process.writeReg32('esp', 0x300000);
            process.writeReg32('eip', CODE);
        });
        /** @param {any} source @param {number} [offset] */
        typed.set = function(source, offset){
            // A state block's length: the link's own words cross too, as they must.
            if ((source?.buffer instanceof SharedArrayBuffer)
                !== (this.buffer instanceof SharedArrayBuffer)
                && source?.byteLength === process.block().length)
            {
                crossed += source.byteLength;
            }
            return set.call(this, source, offset);
        };
        let slice = remote.runSlice(10_000);
        for (let turn = 1; turn < 100 && !slice.halted; turn++)
        {
            await settle();
            slice = remote.runSlice(10_000);
        }
        typed.set = set;
        assert.equal(answers, 50, 'every trap answered on the process');
        assert.equal(crossed, 0, 'bytes of a state block put aside in memory of our own');
    }
    finally
    {
        typed.set = set;
        await remote.close();
    }
});

test('another executor\'s translator keeps its regions in the run\'s store through the process, '
    + 'and the next run there takes them and translates nothing', { timeout: 30000 }, async()=>{
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    const asked = { gets: 0, puts: 0 };
    const store = {
        get: async(/** @type {string} */ key)=>{
            asked.gets++;
            return records.get(key) ?? null;
        },
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            asked.puts++;
            records.set(key, bytes);
        },
    };
    const config = { ...CONFIG, executors: 2, cork: { ...CONFIG.cork, bundleId: 'test' } };
    const next = random(0x5703);
    const code = program(next);
    const seed = next(1 << 30);
    const run = async()=>{
        const process = createCorkHost({ ...config, engine });
        handle(process);
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1, engineUrl: ENGINE_URL,
            config, store });
        try
        {
            begin(process, code, random(seed));
            remote.block().set(process.block());
            let slice = remote.runSlice(50);
            for (let turn = 1; turn < 10_000 && !slice.halted; turn++)
            {
                await settle();
                slice = remote.runSlice(50);
            }
            assert.equal(slice.fault, null);
            // Between slices only the link pump answers the worker. Wait
            // for the lookup and the first publication, not timer turns.
            let figures = await remote.diagnostics();
            while (figures && (!(figures.cacheHits + figures.cacheMisses) || !asked.puts))
            {
                figures = await remote.diagnostics();
            }
            const view = new DataView(remote.block().buffer, remote.block().byteOffset);
            const layout = process.blockLayout();
            return { figures, outcome: outcome(process,
                name=>view.getUint32(layout.regs + REGISTERS.indexOf(name) * 4, true)) };
        }
        finally
        {
            await remote.close();
        }
    };
    const cold = await run();
    assert.ok(cold.figures?.cacheMisses > 0 && cold.figures?.cacheHits === 0, 'nothing there yet');
    assert.ok(asked.puts > 0 && records.size > 0,
        'what it translated went to the process\'s store');
    const puts = asked.puts;
    const warm = await run();
    assert.ok(warm.figures?.cacheHits > 0, 'taken from the store');
    assert.equal(warm.figures?.cacheMisses, 0, 'nothing translated again');
    assert.equal(asked.puts, puts, 'nothing stored again');
    assert.deepEqual(warm.outcome, cold.outcome, 'and it ran the same');
});

test('an executor that took the code its thread ran lately interprets next to none of it, having'
    + ' asked the store for it in a few rounds', { timeout: 120_000 }, async t=>{
    const FUNCTIONS = 2000;
    const TABLE = 0x40000;
    const FIRST = 0x50000;
    /** @type {Map<string, Uint8Array>} */
    const records = new Map();
    /** Those out now, all, and how often one was asked for with none out. */
    const reads = { now: 0, all: 0, rounds: 0 };
    const store = {
        get: async(/** @type {string} */ key)=>{
            reads.all++;
            reads.rounds += reads.now++ === 0 ? 1 : 0;
            await settle();
            reads.now--;
            return records.get(key) ?? null;
        },
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes);
        },
    };
    // As a game runs: what the store had is compiled off the thread and published in a later turn.
    const config = { ...CONFIG, executors: 2, cork: { ...CONFIG.cork, bundleId: 'test',
        holdMs: 2, worker: true, workerUrl: TRANSLATOR } };
    const process = createCorkHost({ ...config, cork: { ...config.cork, store }, engine });
    handle(process);
    t.after(()=>process.release());
    // Each function: mov ecx, 20; L: add eax, ecx; dec ecx; jnz L; ret. Called by a table, over
    // and over: A: xor esi, esi; B: call [TABLE + esi*4]; inc esi; cmp esi, n; jb B; dec edi;
    // jnz A; hlt.
    const one = [0xb9, ...u32(20), 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xc3];
    const table = new Uint32Array(FUNCTIONS);
    for (let at = 0; at < FUNCTIONS; at++)
    {
        table[at] = FIRST + at * 32;
        process.writePhysical(table[at], Uint8Array.from(one));
    }
    process.writePhysical(TABLE, new Uint8Array(table.buffer));
    process.writePhysical(CODE, Uint8Array.from([0x31, 0xf6, 0xff, 0x14, 0xb5, ...u32(TABLE), 0x46,
        0x81, 0xfe, ...u32(FUNCTIONS), 0x72, 0xf0, 0x4f, 0x75, 0xeb, 0xf4]));
    process.writeReg32('esp', 0x300000);
    process.writeReg32('edi', 0x7fffffff);
    process.writeReg32('eip', CODE);
    const regionsOf = (/** @type {any} */ host)=>host.cork().figures().regions;
    // Code met on a stack: from then on code is made otherwise, which each executor learns as it
    // begins a slice.
    process.testStacks('the test');
    for (let turn = 0; turn < 4000 && regionsOf(process) < FUNCTIONS; turn++)
    {
        process.runSlice(200_000);
        await process.cork().translatePending();
        await settle();
    }
    // Once more through all of them, translated now: that is what marks them. Even so some of
    // it is interpreted, on any executor.
    const before = process.interpretedSteps();
    const own = process.runSlice(1_000_000);
    const usual = (process.interpretedSteps() - before) / own;
    const list = process.enteredLately();
    assert.ok(list.length / 2 >= FUNCTIONS * 0.98, `${list.length / 2} regions warm`);
    /** The part of the first million instructions interpreted there. @param {boolean} warmed */
    const firstMillion = async warmed=>{
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL, config,
            store });
        try
        {
            if (warmed)
            {
                Object.assign(reads, { all: 0, rounds: 0 });
                const told = await remote.warm(list, 60_000);
                assert.equal(told.listed, list.length / 2);
                assert.ok(told.taken >= told.listed * 0.95, JSON.stringify(told));
                // Two reads a region, its name's and its body's. By sixteens they were 250.
                assert.ok(reads.all > 0 && reads.rounds <= FUNCTIONS / 25, `${
                    reads.rounds} rounds of ${reads.all} reads`);
            }
            remote.block().set(process.block());
            let ran = 0;
            while (ran < 1_000_000)
            {
                ran += remote.runSlice(50_000).instructions;
                await settle();
            }
            const figures = /** @type {any} */ (await remote.diagnostics());
            return figures.interpreted / ran;
        }
        finally
        {
            await remote.close();
        }
    };
    const cold = await firstMillion(false);
    const warm = await firstMillion(true);
    assert.ok(cold > usual + 0.3, `a cold one interprets: ${cold}, one that ran it ${usual}`);
    assert.ok(warm < usual + 0.05, `a warm one: ${warm}, a cold one ${cold}, one that ran it ${
        usual}`);
});

test('a process whose executor\'s store answers fill the link while it sleeps between slices goes'
    + ' on: the executor reads what came before its sleep', { timeout: 60000 }, async()=>{
    // The process in a worker: blocked for good, it would hold this thread too.
    const worker = new Worker(new URL('./executor-idle.fixture.js', import.meta.url),
        { workerData: { engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href } });
    try
    {
        const said = await new Promise((resolve, reject)=>{
            worker.once('message', resolve);
            worker.once('error', reject);
        });
        assert.equal(/** @type {any} */ (said).error, undefined);
        assert.ok(/** @type {any} */ (said).asked > 0, 'its store was asked');
        assert.equal(/** @type {any} */ (said).done, true, 'the program halted');
    }
    finally
    {
        await worker.terminate();
    }
});

test('a store on one executor into code another translated reaches the other\'s next slice',
    async()=>{
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        handle(process);
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 } });
        const LOOP = 0x40000;
        const WRITER = 0x41000;
        // L: mov eax, imm; add ebx, eax; dec ecx; jnz L; hlt
        const loop = [0xb8, ...u32(0x11111111), 0x01, 0xc3, 0x49, 0x75, 0xf6, 0xf4];
        /** mov dword [L+1], value; hlt @param {number} value */
        const writer = value=>[0xc7, 0x05, ...u32(LOOP + 1), ...u32(value), 0xf4];
        const view = new DataView(remote.block().buffer, remote.block().byteOffset);
        const layout = process.blockLayout();
        /** @param {string} name */
        const remoteReg = name=>view.getUint32(layout.regs + REGISTERS.indexOf(name) * 4, true);
        /** @param {string} name @param {number} value */
        const setRemote = (name, value)=>(name === 'eip'
            ? view.setUint32(layout.eip, value, true)
            : view.setUint32(layout.regs + REGISTERS.indexOf(name) * 4, value >>> 0, true));
        /** Runs the loop to its `hlt` on the process's executor: ebx. */
        const localLoop = async()=>{
            process.writeReg32('ecx', 200);
            process.writeReg32('ebx', 0);
            process.writeReg32('eip', LOOP);
            for (let turn = 0; turn < 1000 && (turn === 0 || !process.halted()); turn++)
            {
                process.runSlice(50);
                await process.cork().translatePending();
            }
            return process.readReg32('ebx') >>> 0;
        };
        /** The same on the other executor. @param {number} at */
        const remoteRun = async(/** @type {number} */ at)=>{
            setRemote('ecx', 200);
            setRemote('ebx', 0);
            setRemote('esp', 0x300000);
            setRemote('eip', at);
            let slice = remote.runSlice(50);
            for (let turn = 1; turn < 1000 && !slice.halted; turn++)
            {
                await settle();
                slice = remote.runSlice(50);
            }
            return remoteReg('ebx');
        };
        /** @param {number} value */
        const times = value=>Math.imul(value, 200) >>> 0;
        try
        {
            process.writePhysical(LOOP, new Uint8Array(loop));
            process.writePhysical(WRITER, new Uint8Array(writer(0x22222222)));
            process.writeReg32('esp', 0x300000);
            assert.equal(await localLoop(), times(0x11111111));
            const published = process.cork().diagnostics().modules;
            assert.ok(published > 0, 'the loop was translated');
            // The other executor's store, into the code the first translated.
            await remoteRun(WRITER);
            assert.equal(await localLoop(), times(0x22222222), 'the first ran the stored code');
            assert.ok(process.cork().diagnostics().invalidations > 0, 'its translation went');

            // And the other way: the loop hot on the other executor, the store on the first.
            process.writePhysical(LOOP + 1, new Uint8Array(u32(0x33333333)));
            assert.equal(await remoteRun(LOOP), times(0x33333333), 'a host write reached it');
            assert.equal(await remoteRun(LOOP), times(0x33333333));
            assert.ok((await remote.diagnostics())?.modules > 0, 'translated there');
            process.writePhysical(WRITER, new Uint8Array(writer(0x44444444)));
            process.writeReg32('eip', WRITER);
            for (let turn = 0; turn < 10 && (turn === 0 || !process.halted()); turn++)
            {
                process.runSlice(50);
            }
            assert.equal(await remoteRun(LOOP), times(0x44444444), 'the other ran the stored code');
            assert.ok((await remote.diagnostics())?.invalidations > 0, 'its translation went');
        }
        finally
        {
            remote.close();
        }
    });

test('what one executor learns of the process reaches the others: the stacks the process\'s own'
    + ' was told of, code translated on one of them, a read that faulted', async()=>{
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    handle(process);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls,
        host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 } });
    // A thread's stack, told to the process's executor alone, as the kernel tells it.
    const STACK = 0x50000;
    process.noteStack(STACK, 0x10000);
    const LOOP = STACK + 0x8000;
    // L: add ebx, ecx; dec ecx; jnz L; hlt -- code on a stack page, as a program that
    // builds a thunk on its stack has.
    const loop = [0x01, 0xcb, 0x49, 0x75, 0xfb, 0xf4];
    const view = new DataView(remote.block().buffer, remote.block().byteOffset);
    const layout = process.blockLayout();
    /** @param {string} name @param {number} value */
    const setRemote = (name, value)=>(name === 'eip'
        ? view.setUint32(layout.eip, value, true)
        : view.setUint32(layout.regs + REGISTERS.indexOf(name) * 4, value >>> 0, true));
    try
    {
        process.writePhysical(LOOP, new Uint8Array(loop));
        setRemote('ecx', 100_000);
        setRemote('esp', 0x300000);
        setRemote('eip', LOOP);
        let slice = remote.runSlice(5000);
        for (let turn = 1; turn < 2000 && !slice.halted; turn++)
        {
            await settle();
            slice = remote.runSlice(5000);
        }
        await settle();
        const there = await remote.diagnostics();
        assert.ok(there?.modules > 0, 'the loop was translated on the other executor');
        assert.equal(there?.stackCode, 1, 'which knew the page for a stack page');
        // The process's executor stores through esp tested from its next slice on.
        process.writeReg32('eip', LOOP + loop.length - 1);
        process.runSlice(10);
        assert.equal(process.cork().diagnostics().stackCode, 1, 'and so does the process\'s');

        // A read that faulted on the process's executor: the other tests its reads too.
        process.cork().readsFaulted();
        setRemote('eip', LOOP + loop.length - 1);
        remote.runSlice(10);
        await settle();
        assert.equal((await remote.diagnostics())?.readSwitches, 1);
    }
    finally
    {
        remote.close();
    }
});

test('two executors at once: interlocked counters, a spin lock and a compare-and-swap loop '
    + 'lose no update', async()=>{
    const config = { ...CONFIG, executors: 3, cork: { ...CONFIG.cork, atomic: true } };
    const process = createCorkHost({ ...config, engine });
    process.onTrap(()=>{});
    /** @type {any[]} */
    const faults = [];
    process.onFault((/** @type {any} */ fault)=>{
        faults.push(fault);
        return false;
    });
    const bell = createBell(testRun);
    const remotes = await Promise.all([1, 2].map(index=>createRemoteExecutor({ run: testRun,
        storeFailed: failOnStore, account: testAccountCalls, host: process, index,
        engineUrl: ENGINE_URL, config, bell })));
    const COUNTER = DATA;
    const GUARDED = DATA + 8;
    const LOCK = DATA + 16;
    const SWAPPED = DATA + 24;
    const N = 30_000;
    const at = 0x50000;
    // L: lock inc [COUNTER]
    //    S: mov eax, 1; xchg [LOCK], eax; test eax, eax; jnz S
    //    inc dword [GUARDED]; mov dword [LOCK], 0
    //    mov eax, [SWAPPED]; C: lea edx, [eax+1]; lock cmpxchg [SWAPPED], edx; jnz C
    //    dec ecx; jnz L; hlt
    const body = [
        0xf0, 0xff, 0x05, ...u32(COUNTER),
        0xb8, ...u32(1), 0x87, 0x05, ...u32(LOCK), 0x85, 0xc0, 0x75, 0xf1,
        0xff, 0x05, ...u32(GUARDED), 0xc7, 0x05, ...u32(LOCK), ...u32(0),
        0xa1, ...u32(SWAPPED), 0x8d, 0x50, 0x01, 0xf0, 0x0f, 0xb1, 0x15, ...u32(SWAPPED),
        0x75, 0xf3,
    ];
    const code = [...body, 0x49, 0x0f, 0x85, ...u32(-(body.length + 1 + 6)), 0xf4];
    try
    {
        process.writePhysical(at, new Uint8Array(code));
        process.writePhysical(DATA, new Uint8Array(32));
        for (const remote of remotes)
        {
            remote.onBlock(()=>{
                process.writeReg32('ecx', N);
                process.writeReg32('esp', 0x300000 - remote.index * 0x10000);
                process.writeReg32('eip', at);
            });
        }
        /** @type {boolean[]} */
        const halted = [false, false];
        const started = Date.now();
        remotes.forEach(remote=>remote.start(1 + 5000));
        while (halted.includes(false) && Date.now() - started < 120_000)
        {
            const seen = bell.rung();
            let moved = false;
            remotes.forEach((remote, i)=>{
                const ended = remote.step();
                if (ended !== null)
                {
                    moved = true;
                    assert.equal(ended.fault, null);
                    if (ended.halted)
                    {
                        halted[i] = true;
                    }
                    else
                    {
                        remote.start(5000);
                    }
                }
            });
            if (!moved)
            {
                // A turn of the event loop now and then, as the process's own would take.
                if (bell.rung() === seen)
                {
                    await settle();
                }
            }
        }
        assert.deepEqual(faults, []);
        assert.deepEqual(halted, [true, true], 'both ran to the end');
        assert.equal(process.readU32(COUNTER), 2 * N, 'lock inc');
        assert.equal(process.readU32(GUARDED), 2 * N, 'a plain increment under an xchg lock');
        assert.equal(process.readU32(SWAPPED), 2 * N, 'a compare-and-swap loop');
        const translated = await Promise.all(remotes.map(remote=>remote.diagnostics()));
        assert.ok(translated.every(one=>one?.modules > 0), 'translated on both');
    }
    finally
    {
        remotes.forEach(remote=>remote.close());
    }
});

test('executors find nested and unordered routines across the unsigned address space', ()=>{
    const table = unbrokenTable(placeWords(testRun, UNBROKEN_WORDS));
    const other = unbrokenTable(table.placed);
    assert.equal(other.inside(0), false);
    const ranges = [[101, 2], [99, 50], [101, 1], [190, 30], [149, 10], [0xfffffff0, 16],
        [0x80000000, 3], [0, 1], [90, 0], [60, 7], [74, 8], [48, 28]];
    for (const [start, length] of ranges)
    {
        assert.equal(table.add(start, length), true);
    }
    for (const address of [...Array(225).keys(), 0x7fffffff, 0x80000000, 0x80000002,
        0x80000003, 0xffffffef, 0xfffffff0, 0xffffffff])
    {
        assert.equal(other.inside(address), ranges.some(([start, length])=>
            address >= start && address < start + length), address.toString(16));
    }
});

test('a reader can finish while the process is paused moving an unbroken range', ()=>{
    const table = unbrokenTable(placeWords(testRun, UNBROKEN_WORDS));
    table.add(10, 5);
    table.add(30, 2);
    const words = openWords(table.placed);
    // Pause with the tail duplicated and the next end moved before its start.
    words.store(5, 30);
    words.store(6, 31);
    words.store(0, ~2);
    words.store(4, 14);
    const other = unbrokenTable(table.placed);
    assert.equal(other.size(), 2);
    assert.equal(other.inside(14), true);
    assert.equal(other.inside(15), false);
    assert.equal(other.inside(30), true);
    assert.equal(other.inside(32), false);
});

for (const told of [true, false])
{
    test(`another executor ends a thread's run outside a routine no slice ends inside`
        + `${told ? '' : ' -- and inside one when not told of it'}`, async()=>{
        // A thread calls a routine over and over that spends most of its time
        // inside: told of the routine, the executor runs every slice that ends
        // in it on to its end, as the process's own does.
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        handle(process);
        const ROUTINE = 0x42000;
        // mov eax, 300; R: dec eax; jnz R; ret
        const routine = [0xb8, ...u32(300), 0x48, 0x75, 0xfd, 0xc3];
        // L: call ROUTINE; jmp L
        const caller = [0xe8, ...u32(ROUTINE - (CODE + 5)), 0xeb, 0xf9];
        const table = unbrokenTable(placeWords(testRun, UNBROKEN_WORDS));
        if (told)
        {
            table.add(ROUTINE, routine.length);
        }
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 }, unbroken: table.placed });
        try
        {
            process.writePhysical(CODE, new Uint8Array(caller));
            process.writePhysical(ROUTINE, new Uint8Array(routine));
            process.writeReg32('esp', 0x300000);
            process.writeReg32('eip', CODE);
            remote.block().set(process.block());
            const view = new DataView(remote.block().buffer, remote.block().byteOffset);
            const layout = process.blockLayout();
            const next = random(0x5eed);
            let inside = 0;
            for (let slice = 0; slice < 200; slice++)
            {
                const ended = remote.runSlice(1 + next(400));
                assert.equal(ended.fault, null);
                const eip = view.getUint32(layout.eip, true);
                inside += eip >= ROUTINE && eip < ROUTINE + routine.length ? 1 : 0;
                await settle();
            }
            if (told)
            {
                assert.equal(inside, 0, 'slices that ended inside the routine');
            }
            else
            {
                assert.ok(inside > 0, 'the routine is where most slices end, untold');
            }
        }
        finally
        {
            remote.close();
        }
    });
}

test('an executor whose worker is lost before it is ready fails its start, and does not wait for'
    + ' good', { timeout: 30000 }, async()=>{
    // A worker that fails to load says nothing of its own: the process's start
    // and its dispose waited on its `ready` for ever.
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    for (const body of ['throw new Error("broken at load")', 'process.exit(3)'])
    {
        await assert.rejects(createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1,
            engineUrl: ENGINE_URL, config: { ...CONFIG, executors: 2 },
            workerUrl: new URL(`data:text/javascript,${encodeURIComponent(body)}`) }),
        /executor 1: .*(broken at load|exit code 3)/);
    }
});

test('an executor whose worker fails to join the run fails its start at once with why, said by'
    + ' the worker\'s runtime', { timeout: 20000 }, async()=>{
    // It posted why and waited on: the start waited out the attach's 30 s, past this
    // test's timeout, which is the bound.
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    const { open, heard } = watchedWorkers();
    await assert.rejects(createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 }, open,
        workerUrl: new URL('./executor-unjoined.fixture.js', import.meta.url) }),
    /executor 1: .*no memory to join/);
    assertSaidOnLink(heard);
});

test('an executor whose worker fails between slices is lost with why, told on its link ahead of'
    + ' its close', { timeout: 30000 }, async()=>{
    // Why came by a message after the link was found closed: lost first as "it closed
    // its link", and why said again as a loss of its own.
    const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
    const bell = createBell(testRun);
    const { open, heard } = watchedWorkers();
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account: testAccountCalls, host: process, index: 1, engineUrl: ENGINE_URL,
        config: { ...CONFIG, executors: 2 }, open, bell,
        workerUrl: new URL('./executor-asleep.fixture.js', import.meta.url) });
    try
    {
        // It breaks as it first sleeps; this thread looks again only as its bell
        // rings, pumping nothing of the link but what `busy` reads.
        for (let looks = 0; looks < 6; looks++)
        {
            const seen = bell.rung();
            if (remote.busy())
            {
                break;
            }
            bell.wait(seen, 10_000);
        }
        assert.match(String(remote.lost()), /broken asleep/);
        await assert.rejects(remote.diagnostics(), /broken asleep/);
        assertSaidOnLink(heard);
    }
    finally
    {
        await remote.close();
    }
});

for (const [how, url, said] of /** @type {[string, string, RegExp][]} */ ([
    ['goes', './executor-lost.fixture.js', /exited \(7\)/],
    // Its side of the link closed: a pump of the process's side after it ended
    // threw Fenced into the process's run, which stopped the whole run.
    ['fails, closing its side of the link,', './executor-failed.fixture.js',
        /broken in its sleep/],
]))
{
    test(`an executor whose worker ${how} after it is ready ends the slice out on it, says so once,`
    + ' and takes no other', { timeout: 60000 }, async t=>{
    // A worker gone after its `ready` said nothing: the slice out on it never
    // ended, and the process waited on the bell for good with its thread.
        const process = createCorkHost({ ...CONFIG, engine, executors: 2 });
        const live = testRun.figures().identities.live;
        const { open, heard } = watchedWorkers();
        // A slice started during the synchronous spin need never wake the
        // async sleep this fixture exercises. Wait until it is registered.
        const sleep = placeWords(testRun, 1);
        const ready = openWords(sleep);
        const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
            account: testAccountCalls,
            host: process, index: 1, engineUrl: ENGINE_URL,
            config: { ...CONFIG, executors: 2 },
            workerUrl: new URL(url, import.meta.url),
            open: async(filename, name)=>{
                setEnvironmentData('executor-test-sleep', sleep);
                try
                {
                    return await open(filename, name);
                }
                finally
                {
                    setEnvironmentData('executor-test-sleep', undefined);
                }
            } });
        /** @type {string[]} */
        const told = [];
        remote.onGone(reason=>told.push(reason));
        try
        {
        // A loop that never ends: mov ecx, -1; L: add eax, ecx; dec ecx; jnz L; hlt
            begin(process, [0xb9, ...u32(0xffffffff), 0x01, 0xc8, 0x49, 0x0f, 0x85,
                ...u32(-9), 0xf4], random(7));
            await ready.waitAsync(0, 0, 10000);
            assert.equal(ready.load(0), 1);
            remote.block().set(process.block());
            /** @type {any} */
            let ended = null;
            let slices = 0;
            while (ended?.lost === undefined && !t.signal.aborted)
            {
                assert.equal(ended?.halted ?? false, false, 'the loop never halts');
                remote.start(100_000);
                slices++;
                ended = null;
                // The test's timeout is the bound: a slice that never ends fails it.
                while (ended === null && !t.signal.aborted)
                {
                    await new Promise(resolve=>setTimeout(resolve, 1));
                    ended = remote.step();
                }
                assert.ok(ended !== null, 'the slice ended');
            }
            assert.match(ended.lost, said, 'the slice ends with why');
            assert.equal(ended.fault, null);
            assert.ok(slices >= 1);
            assert.deepEqual(told, [ended.lost], 'told once, as its slice\'s end is taken');
            assert.equal(remote.lost(), ended.lost);
            assert.equal(remote.busy(), true, 'never free for another slice');
            assert.throws(()=>remote.start(1000), new RegExp(`executor 1: .*${said.source}`),
                'and no slice starts on it');
            // One told after it went is told at once.
            remote.onGone(reason=>told.push(reason));
            assert.equal(told.length, 2);
            // Ended in the middle of its call: said gone in the run's memory - by its
            // attach as it exited, by the process once it failed - fenced, its place and
            // its link's range given back.
            while (testRun.figures().workers > 0 && !t.signal.aborted)
            {
                await new Promise(resolve=>setTimeout(resolve, 1));
            }
            assert.equal(testRun.figures().identities.live, live, 'its identity parted');
            assert.ok(testRun.figures().identities.fencedEver > 0, 'fenced as it went');
            assert.equal(testRun.figures().workers, 0, 'no worker attached any more');
            // Why it failed came on its link, or from the worker's runtime as it went.
            assertSaidOnLink(heard);
        }
        finally
        {
            await remote.close();
            testRun.give(sleep.at);
        }
    });
}

/**
 * Programs run on another executor of a process whose account is full, until
 * its translator holds something of the tab's account: its takes ask the
 * process across the link (`account`), answered inside the process's slices,
 * so nothing here waits on the worker between them.
 *
 * @param {import('../../cache/account.js').RunAccounts} memoryBudget
 * @param {{ room: ((bytes: number) => boolean) | null, refused: (refusal: any) => void }} given
 * @param {() => void} fill  takes the rest of an account, once the executor is open
 */
async function runFull(memoryBudget, given, fill){
    const account = { ...given, lost: testAccountCalls.lost };
    const config = { ...CONFIG, memoryBudget, executors: 2 };
    const process = createCorkHost({ ...config, engine });
    handle(process);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
        account, host: process, index: 1,
        engineUrl: ENGINE_URL, config });
    fill();
    const translated = ()=>openAccount(memoryBudget.tab).figures().kinds.translation.bytes > 0;
    try
    {
        const next = random(0xacc0);
        for (let index = 0; index < 40 && !translated(); index++)
        {
            begin(process, program(next), random(next(1 << 30)));
            remote.block().set(process.block());
            let slice = remote.runSlice(500);
            for (let turn = 1; turn < 2000 && !slice.halted; turn++)
            {
                await settle();
                slice = remote.runSlice(500);
            }
        }
        assert.ok(translated(), 'the executor translated, its modules taken from the tab');
        const { translationMemory: local } = process.corkDiagnostics();
        const remoteReport = await remote.diagnostics();
        const there = remoteReport?.translationMemory;
        assert.equal(local.privateWasmBytes, 0, 'only the worker ran guest instructions');
        assert.equal(there.weight, TRANSLATION_WEIGHT);
        assert.ok(there.privateWasmBytes > 0);
        const unit = there.accountUnitBytes;
        assert.equal(there.privateChargedBytes,
            Math.ceil(there.privateWasmBytes * there.weight / unit) * unit);
        assert.equal(there.sharedWasmBytes, 0);
        assert.equal(there.sharedChargedBytes, 0);
        assert.equal(there.holderTranslationBytes, there.privateChargedBytes);
        assert.equal(openAccount(memoryBudget.tab).figures().kinds.translation.bytes,
            there.privateChargedBytes);
        assert.ok(there.nodeProcessResidentBytes > 0);
        assert.ok(local.nodeProcessResidentBytes !== null && local.nodeProcessResidentBytes > 0);
    }
    finally
    {
        remote.close();
    }
}

/** All `account` has left taken as `kind`. @param {import('@bottlify/cellar').Account} account @param {string} kind */
const fillAccount = (account, kind)=>{
    const { used, limit } = account.figures();
    assert.equal(account.take(/** @type {number} */ (limit) - used, kind), true);
};

test('an executor translates with the machine full: its modules are the tab\'s, and no room of '
    + 'the guest\'s is asked for them', async()=>{
    const memoryBudget = testAccount({ machineMemory: 1 << 30 });
    const run = await openRunCache({ account: memoryBudget.machine });
    try
    {
        assert.equal(run.reader.put('cold/1', new Uint8Array(1 << 20).fill(5)), true);
        const guest = openAccount(memoryBudget.machine);
        /** @type {number[]} */
        const asked = [];
        await runFull(memoryBudget, {
            room: bytes=>{
                asked.push(bytes);
                return run.room(bytes);
            },
            refused: refusal=>assert.fail(`refused: ${JSON.stringify(refusal)}`),
        }, ()=>fillAccount(guest, 'guest'));
        assert.deepEqual(asked, [], 'no room asked of the machine');
        assert.ok(run.reader.look('cold/1'), 'the cold body kept');
        assert.equal(guest.figures().overdrawn, 0, 'the machine within its limit');
    }
    finally
    {
        run.close();
    }
});

test('an executor\'s translation the tab has no room for is taken past it, and the loss lands '
    + 'in the process\'s journal', async()=>{
    const memoryBudget = testAccount({ tabMemory: 1 << 30 });
    const tab = openAccount(memoryBudget.tab);
    const log = await testLog();
    const { memoryRefused } = accountLosses({}, log);
    await runFull(memoryBudget, { room: null, refused: memoryRefused },
        ()=>fillAccount(tab, 'engine'));
    assert.ok(tab.figures().overdrawn >= 1, 'the code it runs taken past the tab, counted');
    const said = log.recent(64).filter((/** @type {any} */ record)=>
        /the translator holds \d+ bytes past the tab's memory/.test(JSON.stringify(record)));
    assert.ok(said.length >= 1, 'said in the process\'s journal');
});

test('a warm interpreter crosses on attach and refusal falls back to local compilation',
    async t=>{
        const config = { ...CONFIG, executors: 2,
            cork: { ...CONFIG.cork } };
        const host = createCorkHost({ ...config, engine });
        begin(host, [0xb8, ...u32(0x52), 0xf4], random(1));
        host.runSlice(8);
        assert.ok(host.compiledInterpreter()?.module instanceof WebAssembly.Module);
        for (const refuse of [false, true])
        {
            /** @type {typeof openWorker} */
            const open = async(url, name)=>{
                const worker = await openWorker(url, name);
                if (refuse)
                {
                    t.mock.method(worker.raw, 'postMessage', ()=>{
                        throw new DOMException('module cannot be cloned', 'DataCloneError');
                    }, { times: 1 });
                }
                return worker;
            };
            const remote = await createRemoteExecutor({ storeFailed: failOnStore, run: testRun,
                account: testAccountCalls, host, index: 1, engineUrl: ENGINE_URL, config, open });
            try
            {
                begin(host, [0xb8, ...u32(0xa6), 0xf4], random(2));
                remote.block().set(host.block());
                const slice = remote.runSlice(8);
                assert.equal(slice.fault, null);
                assert.ok(slice.halted);
                const view = new DataView(remote.block().buffer, remote.block().byteOffset);
                assert.equal(view.getUint32(host.blockLayout().regs, true), 0xa6);
                assert.equal((await remote.diagnostics())?.interpreterReused, !refuse);
            }
            finally
            {
                await remote.close();
            }
        }
        host.release();
    });

// A frame another executor is putting out waits for the process's page file across its
// link: a fault of the process's on that frame waits for it, so the process's wait answers
// the executor's page requests, or neither ever ends.
for (const numbers of [false, true])
{
    test('a frame another executor is putting out, touched on the process meanwhile, comes back'
        + ' at once: the process\'s wait answers the executor\'s page file, '
        + (numbers ? 'asked by numbers' : 'asked by name'), { timeout: 60_000 },
    ()=>touchedMeanwhile(numbers));
}

/** @param {boolean} numbers  whether the process's page file takes its frames by numbers */
async function touchedMeanwhile(numbers){
    const SPACE_RAM = 64 << 20;
    const run = await createMemory({ memory: { hot: SPACE_RAM } });
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    const pageFile = {
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            out.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            const kept = out.get(name);
            kept && view.set(kept);
            return kept !== undefined;
        },
        drop: (/** @type {string} */ name)=>out.delete(name),
    };
    /** What was asked by numbers. @type {string[]} */
    const asked = [];
    /** @type {import('@bottlify/cellar').PageFileByFrame} */
    const byFrame = {
        evict(prefix, frame, generation, at, length){
            asked.push('evict');
            return pageFile.evict(frameName(prefix, frame, generation),
                new Uint8Array(run.memory.buffer, at, length));
        },
        restore(prefix, frame, generation, at, length){
            asked.push('restore');
            return pageFile.restore(frameName(prefix, frame, generation),
                new Uint8Array(run.memory.buffer, at, length));
        },
        drop(prefix, frame, generation){
            asked.push('drop');
            return pageFile.drop(frameName(prefix, frame, generation));
        },
    };
    const config = { ...CONFIG, run, space: 2 ** 31, memorySize: SPACE_RAM, executors: 2,
        cork: { ...CONFIG.cork, hashSlots: 1 << 16 } };
    /** @type {string[]} */
    const lost = [];
    const process = createCorkHost({ ...config, engine, pageFile,
        onLoss: (/** @type {string} */ detail)=>lost.push(detail) });
    const bell = createBell(run);
    const remote = await createRemoteExecutor({ storeFailed: failOnStore, run, bell,
        account: { ...testAccountCalls, pageFile: numbers ? { ...pageFile, byFrame }
            : pageFile }, host: process, index: 1,
        engineUrl: ENGINE_URL, config });
    try
    {
        const frame = 0x40000000;
        assert.equal(process.back(CODE, CODE + 0x10000), true);
        // mov byte [inside], 1; mov ecx, 2^31 - 1; L: dec ecx; jnz L; hlt - a slice that says
        // it runs, then lasts its budget.
        const inside = frame + 0x10000;
        process.writePhysical(CODE, Uint8Array.of(0xc6, 0x05, ...u32(inside), 1,
            0xb9, ...u32(0x7fffffff), 0x49, 0x75, 0xfd, 0xf4));
        assert.equal(process.back(frame, frame + 0x20000), true);
        process.writePhysical(frame + 8, Uint8Array.of(0x5a));
        /** The executor's slice out to its end, answered. */
        const ended = async()=>{
            let slice = null;
            while (!slice)
            {
                await settle();
                slice = remote.step();
            }
            return slice;
        };
        // Any ring ends the wait, a late one of the slice before too: the frame, touched before
        // the executor came to it, is then back without having gone out, and is put out again.
        for (let turn = 0; turn < 5 && process.frames().figures().pagesOut === 0; turn++)
        {
            process.writePhysical(inside, Uint8Array.of(0));
            remote.onBlock(()=>{
                process.writeReg32('esp', 0x300000);
                process.writeReg32('eip', CODE);
            });
            // Evicted while the executor is in its slice: not quiet, so not written here; the
            // executor writes it out as its next slice begins, and waits for the process to
            // answer its page file.
            remote.start(50_000_000);
            // Not by its epoch: that turns odd before the executor enters its section of the
            // frames, and a frame evicted between the two is quiet, so written out here.
            while (process.readPhysical(inside, 1)[0] === 0)
            {
                await settle();
            }
            process.frames().evictNow(frame, 0x10000);
            assert.equal(remote.epoch() & 1, 1, 'evicted inside the executor\'s slice');
            await ended();
            assert.equal(out.size, 0, 'not put out yet');
            const seen = bell.rung();
            remote.start(1000);
            turn === 0 && bell.ring();
            bell.wait(seen, 10_000);
            assert.deepEqual([...process.readPhysical(frame + 8, 1)], [0x5a]);
            assert.deepEqual(lost, []);
            await ended();
        }
        assert.equal(process.frames().figures().pagesOut, 1, 'it went out on the executor');
        // The process read it back by the name the executor's numbers stand for.
        assert.deepEqual(asked, numbers ? ['evict'] : []);
        assert.equal(out.size, 0, 'its copy dropped');
    }
    finally
    {
        await remote.close();
        run.close();
    }
}

test('an executor closed on purpose leaves its process nothing to repair, one lost does',
    { timeout: 60_000 }, async()=>{
        const run = await createMemory({ memory: { hot: 64 << 20 } });
        const config = { ...CONFIG, run, space: 2 ** 31, memorySize: 64 << 20, executors: 3,
            cork: { ...CONFIG.cork, hashSlots: 1 << 16 } };
        const host = createCorkHost({ ...config, engine });
        /** @type {string[]} */
        const lost = [];
        const options = { storeFailed: failOnStore, run, host, engineUrl: ENGINE_URL, config,
            account: { ...testAccountCalls, lost: (/** @type {string} */ detail)=>{
                lost.push(detail);
            } } };
        let repairs = 0;
        const { identity } = run;
        identity.identities.onGone(identity.id, ()=>{
            repairs++;
        });
        try
        {
            const closed = await createRemoteExecutor({ ...options, index: 1 });
            await closed.close();
            assert.deepEqual([repairs, lost, run.figures().workers], [0, [], 0]);
            /** @type {any} */
            let worker = null;
            const dying = await createRemoteExecutor({ ...options, index: 2,
                open: async(url, name)=>(worker = await openWorker(url, name)) });
            await worker.terminate();
            await dying.close();
            assert.equal(repairs, 1, 'what a worker gone held is still repaired');
        }
        finally
        {
            run.close();
        }
    });

test('an executor ended by force keeps its place until its worker\'s last turn is over, one that'
    + ' left waits for nothing', { timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const config = { ...CONFIG, run, space: 2 ** 31, memorySize: 64 << 20, executors: 3,
        cork: { ...CONFIG.cork, hashSlots: 1 << 16 } };
    const host = createCorkHost({ ...config, engine });
    /** @type {string[]} */
    const lost = [];
    const turns = { asked: 0 };
    /** @type {() => void} */
    let turnOver = ()=>{};
    const options = { storeFailed: failOnStore, host, engineUrl: ENGINE_URL, config,
        account: { ...testAccountCalls, lost: (/** @type {string} */ detail)=>{
            lost.push(detail);
        } },
        open: async(/** @type {URL} */ url, /** @type {string} */ name)=>({
            ...await openWorker(url, name),
            // As a page's worker, whose end nothing tells.
            lastTurn: ()=>new Promise(resolve=>{
                turns.asked++;
                turnOver = ()=>resolve(undefined);
            }) }) };
    try
    {
        const left = await createRemoteExecutor({ ...options, run, index: 1 });
        await left.close();
        assert.deepEqual([turns.asked, lost], [0, []]);
        /** @type {number[]} */
        const given = [];
        const asleep = { __proto__: run, leave: async()=>'its thread is asleep in a wait',
            give(/** @type {number} */ at){
                given.push(at);
                run.give(at);
            } };
        const forced = await createRemoteExecutor({ ...options, index: 2,
            run: /** @type {any} */ (asleep) });
        given.length = 0;
        let closed = false;
        const closing = forced.close().then(()=>{
            closed = true;
        });
        while (turns.asked === 0)
        {
            await settle();
        }
        for (let turn = 0; turn < 20; turn++)
        {
            await settle();
        }
        assert.deepEqual([closed, given], [false, []], 'its place is its own still');
        assert.deepEqual(lost, ['executor 2 did not leave the run, and is ended: its thread is'
            + ' asleep in a wait']);
        turnOver();
        await closing;
        assert.equal(given.length, 1);
        assert.equal(lost.length, 1);
    }
    finally
    {
        run.close();
    }
});

test('an executor whose thread runs on after it was ended gives nothing back, closed on purpose or'
    + ' failed as it opened', { timeout: 60_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const config = { ...CONFIG, run, space: 2 ** 31, memorySize: 64 << 20, executors: 3,
        cork: { ...CONFIG.cork, hashSlots: 1 << 16 } };
    const host = createCorkHost({ ...config, engine });
    /** @type {number[]} */
    const given = [];
    /** @type {string[]} */
    const lost = [];
    const runsOn = { __proto__: run, leave: async()=>'its thread is busy',
        end: async(/** @type {any} */ worker)=>{
            await run.end(worker);
            throw new ThreadRunsOn(10_000);
        },
        give(/** @type {number} */ at){
            given.push(at);
            run.give(at);
        } };
    const rooms = { ...host, giveRoomOf: (/** @type {number} */ index)=>void given.push(index) };
    const options = { storeFailed: failOnStore, host: /** @type {any} */ (rooms),
        engineUrl: ENGINE_URL, config, run: /** @type {any} */ (runsOn),
        account: { ...testAccountCalls, lost: (/** @type {string} */ detail)=>{
            lost.push(detail);
        } } };
    try
    {
        const forced = await createRemoteExecutor({ ...options, index: 1 });
        given.length = 0;
        await assert.rejects(forced.close(), ThreadRunsOn);
        assert.deepEqual(given, []);
        lost.length = 0;
        await assert.rejects(createRemoteExecutor({ ...options, index: 2,
            engineUrl: new URL('./no-such-engine.js', import.meta.url).href }),
        (/** @type {any} */ e)=>/executor 2: /.test(e.message) && e.runsOn === true);
        assert.deepEqual(given, []);
        assert.match(lost.join(), /executor 2: memory: the worker's thread runs on/);
    }
    finally
    {
        run.close();
    }
});

test('a page\'s worker ended by force may write for its last turn, which a timer alone ends',
    async t=>{
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const had = globalThis.Worker;
        globalThis.Worker = /** @type {any} */ (class {
            addEventListener(){}
            terminate(){}
        });
        try
        {
            const worker = await openWorker(new URL('file:///none.js'), 'executor e1');
            let over = false;
            const turn = worker.lastTurn().then(()=>{
                over = true;
            });
            t.mock.timers.tick(LAST_TURN_MS - 1);
            await Promise.resolve();
            assert.equal(over, false);
            t.mock.timers.tick(1);
            await turn;
            assert.ok(LAST_TURN_MS > 2010, 'past the longest seen of a page');
        }
        finally
        {
            globalThis.Worker = had;
        }
    });

test('closing two executors while one holds the frames lock', { timeout: 30_000 }, async()=>{
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    const config = { ...CONFIG, run, space: 2 ** 31, memorySize: 64 << 20, executors: 3,
        cork: { ...CONFIG.cork, hashSlots: 1 << 16 } };
    const host = createCorkHost({ ...config, engine });
    const options = { storeFailed: failOnStore, run, account: testAccountCalls, host,
        engineUrl: ENGINE_URL, config };
    const peer = await createRemoteExecutor({ ...options, index: 1 });
    const holder = await createRemoteExecutor({ ...options, index: 2,
        workerUrl: new URL('./executor-locked.fixture.js', import.meta.url),
        open: async(url, name)=>{
            const worker = await openWorker(url, name);
            // Give Cellar the browser interface, without Node's exit event. End the
            // holder first but deliver the peer's exit before the holder's repair.
            return { ...worker, raw: /** @type {any} */ ({
                postMessage: worker.post,
                async terminate(){
                    await worker.terminate();
                    await peer.close();
                } }) };
        } });
    try
    {
        await holder.close();
        // A link still being read as it is closed is let go of, and its worker counted off, a
        // turn after the close: waited for, the test's own limit the bound.
        while (run.figures().workers > 0)
        {
            await settle();
        }
    }
    finally
    {
        run.close();
    }
});
