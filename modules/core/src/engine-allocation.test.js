/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoorbell, createMemory, openDoorbell } from '@bottlify/cellar';
import { allocationPerAwait, heapPerCall } from '../../../tools/fixtures/allocation.mjs';
import { createSharedCode, sharedCodeBytes }
    from '../../cork/src/runtime/shared-code.js';
import { MACHINE, TSC_CELLS_BYTES, UPTIME, openTsc, placeTsc } from './layers/cpu/internal/tsc.js';
import { oneExecutorCpu, scheduled } from './layers/kernel/internal/cpu.fixture.js';
import { createSwitcher } from './layers/kernel/internal/switch.js';
import { createClock } from './layers/kernel/internal/time.js';
import { createApp } from './app.js';
import { parkedCallers } from './process/run-waits.js';
import { processController } from './process/controller.js';
import { pointersOf, shapeOf } from './system/signature.js';

const run = await createMemory({ memory: { hot: 32 << 20 } });
const nothing = ()=>{};
after(()=>run.close());

test('engine allocation per event loop turn beyond the doorbell itself', async t=>{
    /** @type {() => Promise<unknown>} */
    let turn = ()=>Promise.reject(new Error('no turn was handed over'));
    const stop = new Error('before loading');
    await assert.rejects(createApp({ executable: new Uint8Array(0), run,
        onRunMemory(memory, next){
            turn = next;
            throw stop;
        } }), stop);
    // The sampler drops the optimised code at each reading, and what is made compiling it again
    // is read as the turn's: over 2,000 calls it came to 65 bytes a turn now and then.
    const { heap } = await allocationPerAwait(turn, { calls: 10000,
        empty: openDoorbell(createDoorbell()).turn });
    t.diagnostic(String(heap));
    assert.ok(heap < 64, `${heap} bytes a turn`);
});

test('engine allocation per publication of the shared guest clock', async t=>{
    const place = placeTsc(run);
    const at = run.place(TSC_CELLS_BYTES);
    const clock = openTsc({ memory: run.memory, at, place, originMs: 0, baseMs: 0,
        ticksPerMs: 1000 });
    clock.cells[UPTIME] = 2 ** 31;
    const publish = ()=>{
        clock.cells[UPTIME]++;
        clock.cells[MACHINE]++;
        clock.moved();
        clock.count();
    };
    const bytes = await heapPerCall(publish);
    assert.equal(clock.last(), clock.cells[UPTIME] * 1000);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 8);
    run.give(at);
    run.give(place.at);
});

test('engine allocation per slice taking shared code writes', async t=>{
    const at = run.place(sharedCodeBytes(2));
    const own = createSharedCode(run.memory, at, 0);
    const peer = createSharedCode(run.memory, at, 1);
    // Who has no code on a page is not told of a store into it.
    own.hold(0x401);
    let seen = 0;
    const apply = ()=>{
        seen++;
    };
    const bytes = await heapPerCall(()=>{
        peer.mark(0x401, 0x401);
        own.take(apply);
    });
    assert.ok(seen > 0);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 8);
    run.give(at);
});

test('engine allocation of an executor\'s own stores into code, none of which it is told of',
    async t=>{
        const at = run.place(sharedCodeBytes(2));
        const own = createSharedCode(run.memory, at, 0);
        createSharedCode(run.memory, at, 1);
        let taken = 0;
        const apply = ()=>{};
        const bytes = await heapPerCall(()=>{
            own.mark(0x401, 0x402);
            taken += own.take(apply);
        });
        t.diagnostic(String(bytes));
        assert.ok(bytes < 8);
        assert.equal(taken, 0);
        run.give(at);
    });

/** A run loop over layers that answer nothing, for so many turns a run. @param {any} parts */
function idleController({ runOnce, suspended = ()=>0, idlers = parkedCallers(),
    kernel = { runOnce, threadReady: ()=>false }, clock = null, wait = nothing })
{
    const zero = ()=>0;
    const none = ()=>null;
    const loop = { left: 0, retired: 0 };
    const controller = processController({
        core: { modules: [] }, options: {}, wasDisposed: zero, paused: none,
        kernel, cpu: { compiledModules: zero, fault: none },
        win32: { exitCode: ()=>loop.left-- ? null : 0 }, events: { emit: nothing },
        journal: { begin: nothing, PhaseKind: {}, compiled: nothing, note: nothing,
            measured: zero,
            end(/** @type {string} */ name, /** @type {any} */ data){
                if (name === 'guest')
                {
                    loop.retired += data.instructions;
                }
            } },
        bridge: { waitingOnHost: zero, suspended, failure: none }, idlers,
        clock: clock ?? { virtualTime: zero, guestRan: nothing, hostAnswered: nothing,
            heldBack: ()=>false }, nextTimerDue: none, nextDeadlineMs: none,
        clockSource: zero, creditClock: nothing, fetching: zero, soundOutput: none,
        pacing: { yield: none, now: zero, wait }, showVideoFrame: nothing,
    });
    return { loop, drive: (/** @type {number} */ turns)=>{
        loop.left = turns;
        return controller.run();
    } };
}

test('a scheduler turn with no host call suspended allocates nothing', async t=>{
    const step = { ran: true, instructions: 17 };
    const { loop, drive } = idleController({ runOnce: ()=>step });
    const turns = 1024;
    const { heap } = await allocationPerAwait(()=>drive(turns), { calls: 64 });
    assert.ok(loop.retired > 0);
    t.diagnostic(String(heap / turns));
    assert.ok(heap / turns < 8, `${heap / turns} bytes a turn`);
});

test('callers parked on an empty queue share what a turn makes to let them look', async t=>{
    const idlers = parkedCallers();
    const { drive } = idleController({ idlers, runOnce: ()=>({ ran: true, instructions: 1 }) });
    let looks = 0;
    const caller = async()=>{
        while (looks >= 0)
        {
            await idlers.park();
            looks++;
        }
    };
    const callers = [caller(), caller(), caller()];
    await drive(4);
    assert.equal(looks, 15, 'each looked once a turn, the one that ends the run too');
    const { heap } = await allocationPerAwait(()=>drive(256), { calls: 32 });
    t.diagnostic(String(heap / 256));
    assert.ok(heap / 256 < 1500, `${heap / 256} bytes a turn of three`);
    looks = -Infinity;
    idlers.look();
    await Promise.all(callers);
});

test('a suspended host call goes on between two turns', async()=>{
    // Its promise is settled in a turn: what waits on it runs before the next one.
    /** @type {string[]} */
    const order = [];
    const { drive } = idleController({ suspended: ()=>1, runOnce: ()=>{
        order.push('turn');
        Promise.resolve().then(()=>order.push('call'));
        return { ran: true, instructions: 1 };
    } });
    await drive(2);
    assert.deepEqual(order.slice(0, 3), ['turn', 'call', 'turn']);
});

test('a worker that just parked can be woken before another thread times out', async()=>{
    let wall = 0;
    const clock = createClock({ run, now: ()=>wall });
    const cpu = { ...oneExecutorCpu, captureContext: ()=>({}), restoreContext: nothing,
        newContext: ()=>({}), runSlice: ()=>1 };
    const scheduler = scheduled({ cpu, switcher: createSwitcher({ cpu }),
        now: clock.virtualTime, skipTo: clock.skipTo });
    const worker = scheduler.create({ entry: 1, stackTop: 2, tebAddress: 0, name: 'producer' });
    const waiter = scheduler.create({ entry: 3, stackTop: 4, tebAddress: 0, name: 'consumer' });
    scheduler.block(waiter, 'end of stream', { deadline: 1000 });
    wall = 1500;
    let first = true;
    cpu.runSlice = ()=>{
        if (first)
        {
            first = false;
            // A callback resolves the producer's promise: the worker asks for more work before the
            // producer can queue its next call.
            Promise.resolve().then(()=>0).then(()=>scheduler.wake(worker));
            scheduler.block(worker, 'next call');
        }
        return 1;
    };
    await idleController({ kernel: scheduler, clock,
        wait: openDoorbell(createDoorbell()).turn }).drive(3);
    assert.equal(scheduler.current()?.name, 'producer');
    assert.ok(clock.virtualTime() < 1000, `the clock went on to ${clock.virtualTime()}`);
    assert.equal(waiter.state, 'blocked');
});

test('engine allocation parsing the pointer arguments of an export', async t=>{
    const list = 'HWND hWnd, UINT msg, WPARAM wParam, LPARAM lParam, LPCSTR text';
    const options = { addresses: true };
    const bytes = await heapPerCall(()=>{ pointersOf(list, options); }, { calls: 512 });
    t.diagnostic(String(bytes));
    assert.ok(bytes < 9000);
});

test('engine allocation applying a registered export signature', async t=>{
    const spec = { sig: 'BOOL SetWindowTextA(HWND hWnd, LPCSTR text)' };
    let last;
    const bytes = await heapPerCall(()=>{ last = shapeOf(spec); });
    assert.ok(last);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 380);
});

test('engine allocation parsing the components of a file lookup', async t=>{
    const { parsePath } = await import('./layers/filesystem/internal/paths.js');
    const path = 'C:/Program Files/Game/base/textures/wall.tga';
    const bytes = await heapPerCall(()=>{ parsePath(path); }, { calls: 1500 });
    t.diagnostic(String(bytes));
    assert.ok(bytes < 640);
});
