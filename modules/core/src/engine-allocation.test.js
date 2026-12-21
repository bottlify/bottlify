/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createDoorbell, createMemory, openDoorbell } from '@bottlify/cellar';
import { allocationPerAwait, heapPerCall } from '../../../tools/fixtures/allocation.mjs';
import { createCodeWrites } from '../../cork/src/runtime/code-writes.js';
import { CODE_WRITE_SLOTS, SHARED_CODE_BYTES, createSharedCode }
    from '../../cork/src/runtime/shared-code.js';
import { openTsc, placeTsc } from './layers/cpu/internal/tsc.js';
import { createApp } from './app.js';
import { processController } from './process/controller.js';
import { pointersOf, shapeOf } from './system/signature.js';

const run = await createMemory({ memory: { hot: 32 << 20 } });
const nothing = ()=>{};
after(()=>run.close());

test('engine allocation per event loop turn beyond the doorbell itself', async t=>{
    const bell = openDoorbell(createDoorbell());
    let turn = bell.turn;
    const stop = new Error('before loading');
    await assert.rejects(createApp({ executable: new Uint8Array(0), run,
        onRunMemory(memory, next){
            turn = next;
            throw stop;
        } }), stop);
    const { heap } = await allocationPerAwait(turn, { empty: bell.turn });
    t.diagnostic(String(heap));
    assert.ok(heap < 64);
});

test('engine allocation per publication of the shared guest clock', async t=>{
    const place = placeTsc(run);
    const clock = openTsc(place, run.identity);
    let us = 0;
    const publish = ()=>clock.publish(++us);
    const bytes = await heapPerCall(publish);
    assert.equal(clock.guestUs(), us);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 8);
    run.give(place.line.at);
});

test('engine allocation per slice taking shared code writes', async t=>{
    const at = run.place(SHARED_CODE_BYTES);
    const own = createSharedCode(run.memory, at, 0, run.identity);
    const peer = createSharedCode(run.memory, at, 1, run.identities.join());
    let seen = 0;
    const apply = ()=>{
        seen++;
    };
    const bytes = await heapPerCall(()=>{
        peer.publish(0x401000, 4);
        own.take(apply);
    });
    assert.ok(seen > 0);
    t.diagnostic(String(bytes));
    assert.ok(bytes < 8);
    run.give(at);
});

test('engine allocation taking a lap of local writes', async t=>{
    const at = run.place(SHARED_CODE_BYTES);
    const own = createSharedCode(run.memory, at, 0, run.identity);
    const summaryText = JSON.stringify({ plan: { spans: [[0, 4]], named: [], tables: [],
        helpers: [] } });
    const regions = new Set(Array.from({ length: 64 }, ()=>({ summaryText })));
    const writes = createCodeWrites({ codeShared: own, regions, read: ()=>0, byPage: new Map() });
    let taken = 0;
    const bytes = await heapPerCall(()=>{
        for (let i = 0; i <= CODE_WRITE_SLOTS; i++)
        {
            own.publish(i * 4, 4);
        }
        taken += writes.takeCodeWrites();
    }, { calls: 32 });
    t.diagnostic(String(bytes));
    assert.ok(bytes < 512);
    assert.equal(taken, 0);
    run.give(at);
});

test('advancing over local writes never steps past an unseen peer', ()=>{
    const at = run.place(SHARED_CODE_BYTES);
    const own = createSharedCode(run.memory, at, 0, run.identity);
    const peer = createSharedCode(run.memory, at, 1, run.identities.join());
    /** @type {number[]} */
    const expected = [];
    /** @type {number[]} */
    const seen = [];
    let seed = 41;
    for (let i = 0; i < CODE_WRITE_SLOTS * 2; i++)
    {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        if (seed & 64)
        {
            peer.publish(i, 1);
            expected.push(i);
        }
        else
        {
            own.publish(i, 1);
        }
        if (seed % 7 === 0)
        {
            own.take(address=>seen.push(address));
        }
    }
    own.take(address=>seen.push(address));
    assert.deepEqual(seen, expected);
    peer.publish(0, 1);
    for (let i = 0; i < CODE_WRITE_SLOTS; i++)
    {
        own.publish(i, 1);
    }
    assert.equal(own.take((address, size)=>assert.equal(size, -1)), 1);
    run.give(at);
});

test('engine allocation per scheduler turn over its microtask', async t=>{
    const zero = ()=>0;
    const none = ()=>null;
    const step = { ran: true, instructions: 17 };
    let left = 0;
    let retired = 0;
    const controller = processController({
        core: { modules: [] }, options: {}, wasDisposed: zero, paused: none,
        kernel: { runOnce: ()=>step }, cpu: { compiledModules: zero, fault: none },
        win32: { exitCode: ()=>left-- ? null : 0 }, events: { emit: nothing },
        journal: { begin: nothing, PhaseKind: {}, compiled: nothing,
            end(/** @type {string} */ name, /** @type {any} */ data){
                if (name === 'guest')
                {
                    retired += data.instructions;
                }
            } },
        bridge: { waitingOnHost: zero, failure: none }, idlers: { value: [] },
        clockSource: zero, creditClock: nothing, fetching: zero, soundOutput: none,
        pacing: { yield: none, now: zero }, showVideoFrame: nothing,
    });
    const turns = 128;
    const settled = Promise.resolve();
    const { heap } = await allocationPerAwait(()=>{
        left = turns;
        return controller.run();
    }, { calls: 64, empty: async()=>{
        for (let i = 0; i <= turns; i++)
        {
            await settled;
        }
    } });
    assert.ok(retired > 0);
    t.diagnostic(String(heap / turns));
    assert.ok(heap / turns < 36);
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
