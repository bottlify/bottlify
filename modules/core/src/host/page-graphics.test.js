/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The page's graphics worker between the page, one engine after another and the worker's own code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openPageGraphics, servePorts, workerOver } from './page-graphics.js';
import { engineOver, holdEngineLife } from './engine-life.js';

const turn = ()=>new Promise(resolve=>setTimeout(resolve, 20));

/**
 * The worker as the page has it and its scope, in one thread.
 *
 * @param {() => Promise<boolean>} [alone]
 */
function opened(alone = async()=>true){
    const scope = new EventTarget();
    const page = new EventTarget();
    const ended = { count: 0 };
    const graphics = openPageGraphics(()=>Object.assign(page, {
        postMessage: (/** @type {any} */ data)=>
            void scope.dispatchEvent(new MessageEvent('message', { data })),
        terminate: ()=>ended.count++,
    }));
    return { graphics, page, ended, scope, served: servePorts(scope, alone) };
}

/** An engine's worker, which keeps what it was handed: its ports end with it.
 * @param {import('node:test').TestContext} t */
const engine = t=>{
    t.after(()=>{
        one.handed?.port.close();
        one.handed?.said.close();
    });
    const one = { handed: /** @type {any} */ (null), postMessage(/** @type {any} */ data){
        one.handed = data;
    } };
    return one;
};

test('an engine and the graphics worker talk past the page, and the next engine in the place of the'
    + ' one before', async t=>{
    const { graphics, served } = opened();
    t.after(graphics.end);
    /** @type {any[]} */
    const heard = [];
    served.addEventListener('message', ({ data })=>heard.push(data));
    for (const [name, canvas] of /** @type {const} */ ([['first', null],
        ['second', { width: 640, height: 480 }]]))
    {
        const one = engine(t);
        graphics.handTo(one, canvas);
        assert.deepEqual(one.handed.canvas, canvas);
        const worker = workerOver(one.handed);
        /** @type {any[]} */
        const answers = [];
        worker.addEventListener('message', ({ data })=>answers.push(data));
        worker.postMessage(`from the ${name}`);
        await turn();
        served.postMessage(`to the ${name}`);
        await turn();
        assert.deepEqual(answers, [`to the ${name}`]);
    }
    assert.deepEqual(heard, ['from the first', 'from the second']);
});

test('the worker\'s failure reaches the engine, and the engine\'s end of it the page', async t=>{
    const { graphics, page, ended } = opened();
    const one = engine(t);
    graphics.handTo(one, null);
    const worker = workerOver(one.handed);
    /** @type {string[]} */
    const failures = [];
    worker.addEventListener('error', ({ message })=>failures.push(message));
    page.dispatchEvent(Object.assign(new Event('error'), { message: 'no more memory' }));
    await turn();
    assert.deepEqual(failures, ['no more memory']);
    worker.terminate();
    await turn();
    assert.equal(ended.count, 1);
    assert.equal(graphics.over(), true);
    assert.equal(await graphics.comesOut(), false, 'one that is over comes out of nothing');
});

test('out of the run of an engine that failed it comes with the canvas, or is ended', async t=>{
    for (const has of [true, false])
    {
        const { graphics, ended } = opened(async()=>has);
        graphics.handTo(engine(t), null);
        assert.equal(await graphics.comesOut(), has);
        assert.equal(ended.count, has ? 0 : 1);
        has && graphics.end();
    }
});

test('an engine is over once its lock is free', async t=>{
    /** @type {((value?: any) => void)[]} */
    const waiting = [];
    let free = true;
    const before = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { locks: {
        request: async(/** @type {string} */ _name, /** @type {() => unknown} */ run)=>{
            free || await new Promise(resolve=>void waiting.push(resolve));
            free = false;
            await run();
            free = true;
        } } } });
    t.after(()=>before && Object.defineProperty(globalThis, 'navigator', before));
    holdEngineLife('an engine');
    let over = false;
    const ended = engineOver('an engine').then(()=>{
        over = true;
    });
    await turn();
    assert.equal(over, false, 'its thread is there still');
    waiting.forEach(go=>go());
    await ended;
});
