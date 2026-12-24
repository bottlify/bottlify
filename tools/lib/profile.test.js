/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileWorkers, workerSnapshots } from './profile.mjs';

/** A browser's connection that answers what the profiler asks and keeps what was sent. */
function fakeCdp(){
    /** @type {Map<string, Set<(params: any) => any>>} */
    const listeners = new Map();
    /** @type {string[]} */
    const sent = [];
    const emit = async(/** @type {string} */ event, /** @type {any} */ params)=>{
        await Promise.all([...listeners.get(event) ?? []].map(each=>each(params)));
    };
    const cdp = /** @type {any} */ ({
        on(/** @type {string} */ event, /** @type {(params: any) => any} */ listener){
            listeners.set(event, (listeners.get(event) ?? new Set()).add(listener));
            return ()=>listeners.get(event)?.delete(listener);
        },
        /** @param {string} method @param {any} _params @param {string} session */
        async send(method, _params, session){
            sent.push(`${session} ${method}`);
            if (method === 'HeapProfiler.takeHeapSnapshot')
            {
                await emit('HeapProfiler.addHeapSnapshotChunk', { chunk: `heap of ${session}` });
            }
            return method === 'Profiler.stop' ? { profile: { nodes: [] } } : {};
        },
    });
    const worker = (/** @type {string} */ sessionId)=>emit('Target.attachedToTarget',
        { sessionId, targetInfo: { type: 'worker', url: `/${sessionId}.js`, title: '' } });
    return { cdp, sent, emit, worker };
}

test('snapshots are taken after the profile\'s window, of the workers alive then', async()=>{
    const dir = mkdtempSync(join(tmpdir(), 'profile-'));
    try
    {
        const { cdp, sent, emit, worker } = fakeCdp();
        const profiler = await profileWorkers(cdp, 'page');
        await worker('first');
        await worker('gone');
        assert.deepEqual((await profiler.stop()).map(one=>one.url), ['/first.js', '/gone.js']);
        await emit('Target.detachedFromTarget', { sessionId: 'gone' });
        await worker('late');
        const taken = await workerSnapshots(profiler, index=>join(dir, String(index)));
        assert.deepEqual(taken, [{ url: 'the page', path: join(dir, '0') },
            { url: '/first.js', path: join(dir, '1') }, { url: '/late.js', path: join(dir, '2') }]);
        assert.equal(readFileSync(join(dir, '0'), 'utf8'), 'heap of page');
        assert.equal(readFileSync(join(dir, '2'), 'utf8'), 'heap of late');
        // Nothing reads a profile past the window: none is started, by a late restart either.
        await profiler.restart();
        assert.ok(sent.includes('late Runtime.runIfWaitingForDebugger'));
        assert.ok(!sent.includes('late Profiler.start'));
        assert.equal(sent.filter(one=>one === 'first Profiler.start').length, 1);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('without --cpu-profile a snapshot says what to pass', async()=>{
    assert.match(String(await workerSnapshots(null, String)), /--worker --cpu-profile SECONDS/);
});
