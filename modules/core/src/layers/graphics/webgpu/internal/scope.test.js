/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { Cuts, scopeOf } from './scope.js';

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
            // Its own frames are what it waits for, whoever lets go of it.
            releaseDynamicBuffer: (/** @type {any} */ one)=>log.push(`release ${one.number}`),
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
    assert.deepEqual(log, ['destroy 1', 'release 3 of device', 'release 5',
        'release 0 of device', 'release 2 of device', 'release 4', 'device ended']);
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
    assert.deepEqual(log, ['release 2', 'release 0 of process', 'release 1', 'process ended']);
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

test('what is let go of beside open recordings waits for every one of them, whichever is cut'
    + ' first', ()=>{
    const cuts = new Cuts(null);
    const first = cuts.open();
    const second = cuts.open();
    assert.notEqual(first, second);
    const at = cuts.presents;
    assert.equal(cuts.mark(second), second);
    cuts.submitted(second, true);
    const later = cuts.mark();
    cuts.submitted(later, true);
    assert.ok(at >= cuts.submits, 'the first is open still');
    cuts.mark(first);
    assert.ok(at >= cuts.submits, 'cut, and not submitted');
    cuts.submitted(first, true);
    assert.ok(at < cuts.submits);
    assert.deepEqual(cuts.cuts, []);
});

test('what an ended owner left to do runs once, when the last frame it cut is submitted or given'
    + ' up', ()=>{
    let done = 0;
    const cuts = new Cuts(null);
    cuts.whenSubmitted(()=>done++);
    assert.equal(done, 1, 'at once where none waits');
    const [first, second] = [cuts.mark(), cuts.mark()];
    cuts.open();
    cuts.whenSubmitted(()=>done++);
    cuts.submitted(second, true);
    cuts.abandon();
    assert.equal(done, 1, 'the first still waits');
    cuts.submitted(first, true);
    assert.equal(done, 2);
    cuts.submitted(cuts.mark(), true);
    assert.equal(done, 2);
});

test('one recording at a time waits as long opened as only marked', ()=>{
    const [opened, marked] = [new Cuts(null), new Cuts(null)];
    for (let frame = 0; frame < 4; frame++)
    {
        const cut = opened.open();
        assert.equal(opened.presents, marked.presents);
        opened.mark(cut);
        assert.equal(marked.mark(), cut);
        opened.submitted(cut, true);
        marked.submitted(cut, true);
        assert.deepEqual([opened.presents, opened.submits, opened.before, opened.last],
            [marked.presents, marked.submits, marked.before, marked.last]);
    }
});

test('a recording open when its owner ends holds nothing', ()=>{
    const cuts = new Cuts(null);
    const at = cuts.mark();
    cuts.open();
    const open = cuts.presents;
    cuts.open();
    cuts.submitted(at, true);
    assert.ok(open >= cuts.submits);
    cuts.abandon();
    assert.ok(open < cuts.submits);
});
