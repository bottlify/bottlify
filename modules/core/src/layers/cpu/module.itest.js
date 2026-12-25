/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Integration test: what the layer publishes about a real machine, on cork.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setEnvironmentData } from 'node:worker_threads';
import { STORE_SPACE } from './internal/store-relay.js';
import { roomy, testCache } from '../cache/testing.fixture.js';
import { memoryModule } from '../memory/module.js';
import { cpuModule } from './module.js';
import { testLog } from '../log/testing.fixture.js';
import { createMemory, openTable } from '@bottlify/cellar';
import { testAccount } from './testing.fixture.js';

const GUEST_CODE = 0x8000;
const CORK = new URL('../../../../cork/src/index.js', import.meta.url).href;

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/**
 * The layer over cork, with a guest that runs forever from `at`.
 *
 * @param {Uint8Array} code @param {number} at @param {any} [config]
 */
async function booted(code, at, config = {}){
    const log = await testLog();
    const metrics = log.metrics;
    const moduleHost = /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
        provide: ()=>{},
    });
    const api = await cpuModule.create({ engineUrl: CORK, memoryBudget: testAccount(), ...config },
        moduleHost);
    await api.boot();
    api.writePhysical(at, code);
    api.writePhysical(0x7000, new Uint8Array(u32(at)));
    const counters = ()=>openTable(metrics.describe().cpu.counters).row(0);
    return { api, metrics, counters };
}

for (const stop of ['boot', 'exit', 'failure', 'dispose', 'exit during dispose'])
{
    test(`an unfinished executor write releases its names and bytes on ${stop}`,
        { timeout: 30000 }, async t=>{
            const made = await testCache();
            const cache = { ...made.api, join: made.join };
            const log = await testLog();
            const run = await createMemory({ memory: { hot: 32 << 20 } });
            const space = cache.space(STORE_SPACE);
            const api = await cpuModule.create({ engineUrl: CORK, memoryBudget: testAccount(),
                run, memorySize: 16 << 20, executors: 2, eagerExecutors: true,
                executorWorker: new URL('./internal/executor-writing.fixture.js', import.meta.url),
                cork: { store: { roomFor: space.room, get: async()=>null, put: async()=>{},
                    layRecord: ()=>null } } }, /** @type {any} */ ({
                requireApi: (/** @type {string} */ name)=>name === 'cache' ? cache : log,
            }));
            t.after(async()=>{
                setEnvironmentData('executor-write', undefined);
                await cpuModule.dispose();
                run.close();
            });
            setEnvironmentData('executor-write', stop);
            await api.boot();
            assert.equal(made.keeper.figures().reserved, 1);
            if (stop !== 'boot')
            {
                const [remote] = api.executors();
                assert.ok(remote);
                assert.ok(made.keeper.figures().placedBytes >= 4096);
                assert.equal(space.put('same', Uint8Array.of(3)), false);
                if (stop === 'dispose' || stop === 'exit during dispose')
                {
                    await cpuModule.dispose();
                }
                else
                {
                    remote.start(1);
                    while (remote.step() === null && !t.signal.aborted)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 1));
                    }
                    assert.match(remote.lost(), stop === 'exit' ? /exited/ : /lost while writing/);
                    if (stop === 'failure')
                    {
                        // The worker has reported failure but its termination is still pending.
                        assert.equal(space.put('same', Uint8Array.of(3)), false);
                    }
                    while (run.figures().workers && !t.signal.aborted)
                    {
                        await new Promise(resolve=>setTimeout(resolve, 1));
                    }
                }
            }
            assert.deepEqual(api.executors(), []);
            made.keeper.sweep();
            assert.equal(made.keeper.figures().placedBytes, 0);
            // The process's own executor can now publish the record under the same key.
            assert.equal(space.put('same', Uint8Array.of(7)), true);
            assert.equal(space.with('same', body=>body[0]), 7);
        });
}

test('the frame counters carry what the host wrote into guest memory', async()=>{
    const log = await testLog();
    const metrics = log.metrics;
    const api = await cpuModule.create({ memoryBudget: testAccount(),
        engineUrl: CORK,
    }, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log), provide: ()=>{},
    }));
    await api.boot();
    api.writePhysical(GUEST_CODE, new Uint8Array([0xf4]));
    api.writePhysical(0x7000, new Uint8Array(u32(GUEST_CODE)));
    api.runSlice(100);
    metrics.sample();
    const row = openTable(metrics.describe().cpu.counters).row(0);
    assert.ok(row.hostWrittenBytes >= 5, `${row.hostWrittenBytes} bytes`);
    assert.ok(row.instructions > 0);
    await cpuModule.dispose();
});

test('a slice that ends before its budget credits no sample to where it stopped', async()=>{
    // mov ecx, 50000; L: dec ecx; jnz L; hlt -- the slice ends early at the hlt,
    // which is where the guest asked to stop, not where it ran.
    const { api } = await booted(new Uint8Array([0xb9, 0x50, 0xc3, 0, 0, 0x49, 0x75, 0xfd, 0xf4]),
        GUEST_CODE);
    // An interpreted slice also ends on time, so the loop may take more than one.
    let retired = 0;
    for (let slice = 0; slice < 1000 && api.eip() !== GUEST_CODE + 9; slice++)
    {
        retired += api.runSlice(10_000_000);
    }
    assert.ok(retired > 50_000 && retired < 10_000_000, `the loop ran and halted: ${retired}`);
    const metrics = /** @type {any} */ (cpuModule.diagnostics().whole?.() ?? {});
    const halt = metrics.samples.top.find((/** @type {any} */ bucket)=>
        bucket.address <= GUEST_CODE + 8 && GUEST_CODE + 8 < bucket.address + 0x40);
    // The boot's own first slice, which ran its budget, may sit in the bucket.
    assert.ok((halt?.instructions ?? 0) < retired,
        `the hlt is not charged with the loop: ${JSON.stringify(halt)}`);
    api.stop();
    await cpuModule.dispose();
});

test('a program that presents no frame has its translator fed as it runs: a call through a'
    + ' register is sampled and its callee formed into its region', async()=>{
    // L: mov eax, [TABLE]; call eax; jmp L, the callee `inc edx; ret`. No frame is ever
    // sampled here: fed only by frames, the translator's step ran while the interpreter
    // still met new code and never again, so the call's samples were never read.
    const table = GUEST_CODE + 0x100;
    const callee = GUEST_CODE + 0x40;
    const { api } = await booted(new Uint8Array([0xa1, ...u32(table), 0xff, 0xd0, 0xeb, 0xf7]),
        GUEST_CODE);
    api.writePhysical(callee, new Uint8Array([0x42, 0xc3]));
    api.writePhysical(table, new Uint8Array(u32(callee)));
    const prediction = ()=>/** @type {any} */ (cpuModule.diagnostics().whole?.() ?? {}).cork
        ?.prediction;
    for (let slice = 0; slice < 4000 && !(prediction()?.reforms > 0); slice++)
    {
        api.runSlice(1 << 20);
        // A translator on a worker answers between slices.
        await new Promise(resolve=>setTimeout(resolve, 0));
    }
    assert.ok(prediction()?.reforms > 0, `formed again: ${JSON.stringify(prediction())}`);
    api.stop();
    await cpuModule.dispose();
});

/** Loops a program enters once and never leaves. */
const LOOPS = [
    // mov ecx, 2^30; L: inc edx; dec ecx; jnz L; jmp $
    { name: 'of one block',
        code: [0xb9, ...u32(2 ** 30), 0xff, 0xc2, 0xff, 0xc9, 0x75, 0xfa, 0xeb, 0xfe] },
    // mov ecx, 2^30; L: test cl, 1; jz M; inc edx; M: dec ecx; jnz L; jmp $
    { name: 'of three blocks', code: [0xb9, ...u32(2 ** 30), 0xf6, 0xc1, 1, 0x74, 2,
        0xff, 0xc2, 0xff, 0xc9, 0x75, 0xf5, 0xeb, 0xfe] },
    // mov ecx, 2^30; L: inc edx; loop L; jmp $
    { name: 'closed by loop',
        code: [0xb9, ...u32(2 ** 30), 0xff, 0xc2, 0xe2, 0xfc, 0xeb, 0xfe] },
    // L: pause; jmp L
    { name: 'that waits', code: [0xf3, 0x90, 0xeb, 0xfc] },
];
for (const bits of [32, 64])
{
    for (const wasmInterpreter of [true, false])
    {
        test(`a loop entered once is translated by its turns alone, ${bits} bits, ${
            wasmInterpreter ? 'the wasm' : 'the JavaScript'} interpreter`, async()=>{
            for (const { name, code } of LOOPS)
            {
                const { api } = await booted(new Uint8Array(code), GUEST_CODE,
                    { bits, cork: { wasmInterpreter } });
                const cork = ()=>/** @type {any} */ (cpuModule.diagnostics().whole?.() ?? {}).cork;
                for (let slice = 0; slice < 400 && !(cork()?.regions > 0); slice++)
                {
                    api.runSlice(1 << 16);
                    await new Promise(resolve=>setTimeout(resolve, 0));
                }
                const before = cork().retired;
                const ran = api.runSlice(1 << 20);
                assert.ok(cork().retired - before > 0.9 * ran && ran > 0,
                    `${name}: ${cork().retired - before} of ${ran} translated`);
                api.stop();
                await cpuModule.dispose();
            }
        });
    }
}

test('slices credit the address the guest ran at', async()=>{
    const { api } = await booted(new Uint8Array([0x48, 0xeb, 0xfd]), GUEST_CODE);

    // Only a slice that runs its whole budget is a sample, and an interpreted
    // slice on a loaded machine is cut on time; the first that runs it is.
    let full = false;
    for (let slice = 0; slice < 100 && !full; slice++)
    {
        full = api.runSlice(4096) === 4096;
    }
    assert.ok(full, 'a slice ran its whole budget');
    // `diagnostics()` is the module's, not the instance's -- read through the
    // same door a real caller does.
    const status = cpuModule.diagnostics();
    assert.equal(status.status, 'ready');
    const metrics = /** @type {any} */ (status.whole?.() ?? {});
    assert.ok(metrics.samples.slices > 0, 'the slice that ran was credited');
    assert.ok(metrics.samples.top.length > 0);
    const [top] = metrics.samples.top;
    assert.ok(top.address >= GUEST_CODE - 0x40 && top.address < GUEST_CODE + 3,
        `the heaviest bucket is at 0x${top.address.toString(16)}, not the guest's loop`);
    assert.ok(top.instructions > 0);
    // No clock per slice: the sampler credits instructions only, and a reader
    // derives milliseconds from the guest phase.
    assert.equal(top.ms, undefined);

    api.stop();
    await cpuModule.dispose();
});

test('a second instance in one realm boots on its own, never seeing the first one\'s machine',
    async()=>{
        const { api: first } = await booted(new Uint8Array([0x48, 0xeb, 0xfd]), GUEST_CODE);

        const log = await testLog();
        const second = await cpuModule.create({ engineUrl: CORK, memoryBudget: testAccount() },
            /** @type {any} */ ({
                requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
                provide: ()=>{},
            }));
        // The check reads this instance's own host, not the module's, which
        // the first instance has already set.
        await second.boot();
        assert.equal(second.booted(), true);
        assert.equal(first.booted(), true, 'and the first instance is unaffected');

        second.stop();
        first.stop();
        await cpuModule.dispose();
    });

test('a disposed cpu answers as a never-booted one does, after a real boot', async()=>{
    const { api } = await booted(new Uint8Array([0x48, 0xeb, 0xfd]), GUEST_CODE);
    assert.equal(api.booted(), true);

    await cpuModule.dispose();

    assert.equal(api.booted(), false);
    assert.equal(api.fault(), null);
    assert.throws(()=>api.readPhysical(0, 4),
        /cpu: boot\(\) must be called before the guest can run/);
    assert.throws(()=>api.runSlice(1),
        /cpu: boot\(\) must be called before the guest can run/);
});


test('a thread\'s saved context lies in the run\'s memory, its record reused at every switch',
    async()=>{
        // A kernel keeps a thread's registers in a record of its own memory: a
        // record of ours made beside it was a second home for every thread.
        const { api } = await booted(new Uint8Array([0xf4]), GUEST_CODE);
        api.runSlice(100);
        const context = api.captureContext();
        assert.ok(context.block.buffer instanceof SharedArrayBuffer,
            'the block in memory of our own');
        const before = context.block;
        api.writeReg32?.('ebx', 0x1234);
        assert.equal(api.captureContext(context), context);
        assert.equal(context.block, before, 'the same record');
        await cpuModule.dispose();
    });

test('the CPU write watch distinguishes guest pages across 4 GiB and untested stacks',
    async t=>{
        const memorySize = 64 << 20;
        const run = await createMemory({ memory: { hot: memorySize } });
        const log = await testLog();
        const base = 2 ** 32;
        const api = await cpuModule.create({ engineUrl: CORK, memoryBudget: testAccount(),
            run, bits: 64, space: base * 2, codeBase: base, memorySize,
            cork: { hashSlots: 1 << 16, looseStacks: true } }, /** @type {any} */ ({
            requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api : log),
            provide: ()=>{},
        }));
        t.after(async()=>{
            await cpuModule.dispose();
            run.close();
        });
        const at = 0x200000;
        api.noteStack(base + at + 4096, 4096);
        await api.boot();
        assert.equal(api.back(at, at + 65536), true);
        assert.equal(api.back(base + at, base + at + 65536), true);
        const low = api.watchWrites(at, 4);
        const high = api.watchWrites(base + at, 4);
        assert.ok(low && high);
        api.markWritten(base + at, 4);
        assert.deepEqual(low.take(at, 4), []);
        assert.deepEqual(high.take(base + at, 4), [(base + at) / 4096]);
        api.markWritten(at, 4);
        assert.deepEqual(high.take(base + at, 4), []);
        assert.deepEqual(low.take(at, 4), [at / 4096]);
        assert.equal(api.storesTested(at + 4096, 4), true);
        assert.equal(api.storesTested(base + at + 4096, 4), true, 'rsp past 4 GiB is checked');
        api.noteStack(at, 4096);
        assert.equal(api.storesTested(at, 4), false);
        assert.deepEqual(low.take(at, 4), [at / 4096]);
        assert.deepEqual(low.take(at, 4), [at / 4096]);
        assert.deepEqual(high.take(base + at, 4), []);
        // One watch covers the final low page and the first high page.
        const both = api.watchWrites(base - 2, 4);
        assert.ok(both);
        api.markWritten(base - 2, 4);
        assert.deepEqual(both.take(base - 2, 4), [0xfffff, 0x100000]);
        assert.deepEqual(both.take(base - 2, 4), []);
        api.markWritten(-2, 2);
        assert.deepEqual(both.take(-2, 2), [0xfffff], 'a signed dword still names the low block');
        assert.deepEqual(both.take(base, 2), []);
    });

test('a memory port write names the active host call and keeps its whole byte range', async t=>{
    const address = 0x40200;
    const { api } = await booted(new Uint8Array([0xf4]), GUEST_CODE,
        { cork: { watchWrites: [{ address, length: 4 }] } });
    t.after(async()=>{
        await memoryModule.dispose();
        await cpuModule.dispose();
    });
    const log = await testLog();
    const memory = await memoryModule.create({}, /** @type {any} */ ({
        requireApi: (/** @type {string} */ name)=>name === 'log' ? log : api,
    }));
    memory.register({ name: 'data', base: 0x40000, size: 4096, kind: 'heap', access: 'rw' });
    const old = memory.charging(memory.writer('kernel32.dll!ReadFile'));
    memory.writeInto(address - 1, 6, (/** @type {Uint8Array} */ part)=>
        part.set([1, 2, 3, 4, 5, 6]));
    memory.charging(old);
    memory.writeU16(address + 4, 0);
    memory.writeU32(address, 1);
    assert.equal(memory.compareExchangeU32(address, 0, 9), 1);
    assert.equal(memory.compareExchangeU32(address, 1, 9), 1);
    assert.equal(memory.compareExchangeU64(address, 0n, 8n), 9n);
    assert.equal(memory.compareExchangeU64(address, 9n, 8n), 9n);
    assert.equal(memory.writable(address, 4), null, 'no loan before a watched write');
    assert.equal(memory.openWrite(address, 4, ()=>true), null);
    memory.writeU32(address + 16, 0x88776655);
    memory.charging(memory.writer('memcpy'));
    memory.copyBytes(address, address + 16, 4);
    memory.charging(old);
    const cork = /** @type {any} */ (cpuModule.diagnostics().whole?.() ?? {}).cork;
    const [range] = cork.writeWatch.ranges;
    assert.equal(range.count, 5);
    const [read, clear, swap, wide, copy] = range.first;
    assert.equal(read.writer, 'host');
    assert.equal(read.path, 'kernel32.dll!ReadFile');
    assert.equal(read.eip, null);
    assert.equal(read.address, address - 1);
    assert.equal(read.length, 6);
    assert.equal(read.before, '00000000');
    assert.equal(read.after, '02030405');
    assert.equal(clear.path, 'writeU32Data');
    assert.equal(swap.before, clear.after);
    assert.equal(swap.after, '09000000');
    assert.equal(wide.path, 'compareExchangeU64');
    assert.equal(wide.length, 8);
    assert.equal(wide.before, swap.after);
    assert.equal(wide.after, '08000000');
    assert.equal(copy.path, 'memcpy');
    assert.equal(copy.before, wide.after);
    assert.equal(copy.after, '55667788');
});

test('a native stack spent under a slice is told with who spent it', async t=>{
    const { api } = await booted(new Uint8Array(), GUEST_CODE);
    t.after(()=>cpuModule.dispose());
    const { address } = api.registerTrap('test!spends', 0);
    api.writePhysical(address & ~0xfff, api.thunkImage());
    // mov eax, address; call eax
    api.writePhysical(GUEST_CODE, new Uint8Array([0xb8, ...u32(address), 0xff, 0xd0]));
    /** @returns {number} */
    const callsItself = ()=>callsItself() + 1;
    api.onTrap(callsItself);
    api.runSlice(1000);
    assert.equal(api.fault()?.name, 'host stack exhausted');
    assert.match(api.fault().detail, /callsItself/);
});

test('a trap of the wasm under a slice is told with where the guest was', async t=>{
    const { api } = await booted(new Uint8Array(), GUEST_CODE);
    t.after(()=>cpuModule.dispose());
    const { address } = api.registerTrap('test!traps', 0);
    api.writePhysical(address & ~0xfff, api.thunkImage());
    // mov eax, address; call eax
    api.writePhysical(GUEST_CODE, new Uint8Array([0xb8, ...u32(address), 0xff, 0xd0]));
    api.onTrap(()=>{
        throw new WebAssembly.RuntimeError('unreachable');
    });
    assert.throws(()=>api.runSlice(1000), error=>error instanceof WebAssembly.RuntimeError
        && /unreachable, in translated code: the guest was last at 0x[1-9a-f]/.test(error.message)
        && /** @type {string} */ (error.stack).includes(error.message));
});
