/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { scopeOf } from './scope.js';

/** A backend that keeps what it was asked. */
function recorder(){
    /** @type {string[]} */
    const log = [];
    /** Everything made, held as a device holds it. @type {any[]} */
    const made = [];
    const texture = ()=>{
        made.push({ number: made.length });
        return made[made.length - 1];
    };
    return {
        log,
        backend: {
            other: ()=>'kept',
            createTexture: texture,
            destroyTexture: (/** @type {any} */ one)=>log.push(`destroy ${one.number}`),
            createSurface: ()=>({ texture: texture() }),
            releaseSurface: (/** @type {any} */ one, /** @type {any} */ owner)=>
                log.push(`release ${one.texture.number} of ${owner.name}`),
            createDynamicBuffer: texture,
            releaseDynamicBuffer: (/** @type {any} */ one, /** @type {any} */ owner)=>
                log.push(`release ${one.number} of ${owner.name}`),
            ownerEnded: (/** @type {any} */ owner)=>log.push(`${owner.name} ended`),
        },
    };
}

test('a scope gives back what its owner made and did not give back itself, once', ()=>{
    const { backend, log } = recorder();
    const scope = scopeOf(backend);
    scope.name = 'device';
    scope.createSurface({});
    const gone = scope.createSurface({});
    scope.createTexture({});
    const released = scope.createSurface({});
    scope.createDynamicBuffer({});
    const freed = scope.createDynamicBuffer({});
    scope.destroySurface(gone);
    scope.releaseSurface(released);
    scope.releaseDynamicBuffer(freed);
    assert.equal(scope.other(), 'kept', 'every other call is the backend\'s');
    assert.deepEqual(scope.held(), { textures: 2, buffers: 1 });
    scope.giveBack();
    assert.deepEqual(log, ['destroy 1', 'release 3 of device', 'release 5 of device',
        'release 0 of device', 'release 2 of device', 'release 4 of device', 'device ended']);
    assert.deepEqual(scope.held(), { textures: 0, buffers: 0 });
    log.length = 0;
    scope.giveBack();
    assert.deepEqual(log, ['device ended'], 'nothing given back twice');
});

test('what a device made goes with its process, whichever of the two ends first', ()=>{
    const { backend, log } = recorder();
    const process = scopeOf(backend);
    process.name = 'process';
    const device = scopeOf(process);
    device.name = 'device';
    device.createSurface({});
    device.createDynamicBuffer({});
    device.releaseDynamicBuffer(device.createDynamicBuffer({}));
    assert.deepEqual(process.held(), { textures: 1, buffers: 1 }, 'let go of in both');
    process.giveBack();
    assert.deepEqual(log, ['release 2 of device', 'release 0 of process', 'release 1 of process',
        'process ended']);
    const other = scopeOf(process);
    other.name = 'other';
    other.createSurface({});
    other.giveBack();
    assert.deepEqual(process.held(), { textures: 0, buffers: 0 });
});

test('a scope of a view keeps the view\'s own calls', ()=>{
    const { backend } = recorder();
    const view = Object.create(backend, { other: { value: ()=>'the view\'s' } });
    assert.equal(scopeOf(view).other(), 'the view\'s');
});

test('a scope holds no texture its owner forgot: it is collected as without one', async()=>{
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    const { backend } = recorder();
    const scope = scopeOf({ ...backend, createSurface: ()=>({ texture: {} }) });
    scope.createSurface({});
    for (let turn = 0; turn < 50 && scope.held().textures > 0; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        collect();
    }
    assert.equal(scope.held().textures, 0);
});

test('a cut counts for its owner and every scope around it, submitted in any order', ()=>{
    const { backend } = recorder();
    const process = scopeOf({ ...backend, markPresent: (/** @type {any} */ owner)=>
        owner.frames.mark() });
    const [one, other] = [scopeOf(process), scopeOf(process)];
    const [first, second, others] = [one.markPresent(), one.markPresent(), other.markPresent()];
    const submits = ()=>[one, other, process].map(({ frames })=>frames.submits);
    assert.deepEqual([one, other, process].map(({ frames })=>frames.presents), [2, 1, 3]);
    other.frames.submitted(others, true);
    assert.deepEqual(submits(), [0, 1, 0]);
    one.frames.submitted(second, true);
    assert.deepEqual(submits(), [0, 1, 0], 'the first still waits');
    one.frames.submitted(first, true);
    one.frames.submitted(first, true);
    assert.deepEqual(submits(), [2, 1, 3]);
});
