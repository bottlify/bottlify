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
import { openTsc, placeTsc } from './layers/cpu/internal/tsc.js';
import { createApp, pacedYield } from './app.js';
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
    // The difference of two sides of some 630 bytes, and a full suite read one promise too many
    // now and then. What a turn really makes is in every measurement, each against a new bell.
    /** @type {number[]} */
    const read = [];
    for (let i = 0; i < 3 && !read.some(heap=>heap < 64); i++)
    {
        const { heap } = await allocationPerAwait(turn,
            { empty: openDoorbell(createDoorbell()).turn });
        read.push(heap);
    }
    t.diagnostic(read.join(' '));
    assert.ok(read.some(heap=>heap < 64), `${read.join(', ')} bytes a turn`);
});

test('engine allocation per publication of the shared guest clock', async t=>{
    const place = placeTsc(run);
    const clock = openTsc(place, run.identity);
    const moved = new Float64Array(2);
    const publish = ()=>{
        moved[0]++;
        moved[1] += 2;
        clock.publish(moved);
    };
    const bytes = await heapPerCall(publish);
    const seen = new Float64Array(2);
    assert.equal(clock.read(seen), true);
    assert.deepEqual(seen, moved);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 8);
    run.give(place.line.at);
});

test('engine allocation per slice taking shared code writes', async t=>{
    const at = run.place(sharedCodeBytes(2));
    const own = createSharedCode(run.memory, at, 0);
    const peer = createSharedCode(run.memory, at, 1);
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
function idleController({ runOnce, suspended = ()=>0, waitingOnHost = ()=>0, yieldTurn = ()=>null,
    wait = ()=>{}, microtasksPending = suspended, yieldsOnWait = false, wake, ringOnAnswer,
    deadline = ()=>null, threads = 2 })
{
    const zero = ()=>0;
    const none = ()=>null;
    const loop = { left: 0, retired: 0 };
    const controller = processController({
        core: { modules: [] }, options: {}, wasDisposed: zero, paused: none,
        kernel: { runOnce, nextDeadline: deadline, threadCount: ()=>threads },
        cpu: { compiledModules: zero, fault: none },
        win32: { exitCode: ()=>loop.left-- ? null : 0 }, events: { emit: nothing },
        journal: { begin: nothing, PhaseKind: {}, compiled: nothing, measured: zero,
            note: nothing,
            end(/** @type {string} */ name, /** @type {any} */ data){
                if (name === 'guest')
                {
                    loop.retired += data.instructions;
                }
            } },
        bridge: { waitingOnHost, suspended, microtasksPending, failure: none, ringOnAnswer,
            lastSuspended: ()=>'' },
        idlers: { value: [] },
        clockSource: zero, creditClock: nothing, fetching: zero, soundOutput: none,
        pacing: { yield: yieldTurn, wait, now: zero, yieldsOnWait, wake }, nextDeadlineMs: deadline,
        fetched: none,
        showVideoFrame: nothing,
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

test('an answer delivered in the yield needs no second trip to the event loop', async()=>{
    let waiting = 1;
    let turns = 0;
    const { drive } = idleController({ suspended: ()=>waiting, waitingOnHost: ()=>waiting,
        microtasksPending: ()=>false, yieldTurn: ()=>waiting ? Promise.resolve().then(()=>{
            waiting = 0;
        }) : null,
        wait: ()=>assert.fail('the yield delivered the answer'),
        runOnce: ()=>{
            assert.equal(waiting, 0);
            turns++;
            return { ran: true, instructions: 1 };
        } });
    await drive(1);
    assert.equal(turns, 1);
});

test('when every thread waits on a device the first wait sleeps on its answer', async()=>{
    let waiting = 2;
    let armed = false;
    let woke = 0;
    const wake = ()=>{ woke++; };
    const { drive } = idleController({ threads: 2, suspended: ()=>waiting,
        waitingOnHost: ()=>waiting, microtasksPending: ()=>false, yieldsOnWait: true, wake,
        ringOnAnswer: (/** @type {typeof wake | null} */ on)=>{ armed = on === wake; },
        wait: async(/** @type {any} */ until)=>{
            assert.ok(until.timer && until.sleep && armed);
            waiting = 0;
            wake();
        },
        runOnce: ()=>{
            assert.ok(!armed && !waiting);
            return { ran: true, instructions: 1 };
        } });
    await drive(1);
    assert.equal(woke, 1);
});

test('an idle yield gives the event loop one turn, a timed wait still sleeps', async()=>{
    /** @type {string[]} */
    const order = [];
    /** @type {(() => void) | null} */
    let ring = null;
    const wake = ()=>order.push('wake');
    const { drive } = idleController({ suspended: ()=>1, waitingOnHost: ()=>1,
        microtasksPending: ()=>false, yieldsOnWait: true, wake,
        ringOnAnswer: (/** @type {typeof wake | null} */ on)=>{ ring = on; },
        yieldTurn: async()=>{ order.push('yield'); },
        wait: async(/** @type {any} */ until)=>{
            assert.ok(until.timer);
            assert.equal(until.wakes.length, 0);
            assert.equal(ring, wake);
            order.push('wait');
        },
        runOnce: ()=>({ ran: null, instructions: 0 }) });
    await drive(5);
    assert.deepEqual(order, ['yield', 'yield', 'yield', 'yield', 'yield', 'wait', 'yield', 'wait']);
    assert.equal(ring, null);
});

test('a turn that ran nothing waits for its deadline, and the next does not go to the event loop'
    + ' again', async()=>{
    let trips = 0;
    let waits = 0;
    const paced = pacedYield({ macrotask: async()=>{ trips++; }, now: ()=>0, intervalMs: 4 });
    const { drive } = idleController({ deadline: ()=>1, yieldsOnWait: true, yieldTurn: paced.yield,
        wait: async()=>{
            paced.waited();
            waits++;
        }, runOnce: ()=>({ ran: null, instructions: 0 }) });
    await drive(1);
    assert.equal(waits, 1);
    assert.equal(trips, 0, 'the wait was on the event loop already');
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
