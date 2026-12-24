/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { afterWait } from './after-wait.js';

/** A host whose caller is `running` unless a call is being answered for a named thread. */
function fakeHost(){
    /** @type {{ running: string, named: string | null }} */
    const state = { running: 'main', named: null };
    return {
        state,
        callerThread: ()=>state.named ?? state.running,
        /** @template T @param {any} thread @param {() => T} fn */
        answering: (thread, fn)=>{
            const before = state.named;
            state.named = thread;
            try
            {
                return fn();
            }
            finally
            {
                state.named = before;
            }
        },
    };
}

test('with no wait the step runs at once, with the answer', ()=>{
    const host = fakeHost();
    assert.equal(afterWait(host)(5, answer=>answer + 1), 6);
});

test('after a wait the step runs as the call of the thread it began for', async()=>{
    const host = fakeHost();
    const andThen = afterWait(host);
    /** @type {(value: number) => void} */
    let settle = ()=>{};
    const waited = new Promise(resolve=>{
        settle = resolve;
    });
    // A step that waits again inside: its own continuation names the thread too.
    const answer = andThen(waited, first=>andThen(Promise.resolve(first + 1),
        second=>`${host.callerThread()}:${second}`));
    // Another thread has the processor by the time the wait ends.
    host.state.running = 'worker';
    settle(1);
    assert.equal(await answer, 'main:2');
    assert.equal(host.callerThread(), 'worker', 'and the name is given back after');
});

test('a host with no way to name a thread runs the step as it stands', async()=>{
    assert.equal(await afterWait({})(Promise.resolve(2), answer=>answer * 2), 4);
});

test('a step with no wait makes nothing', async()=>{
    const andThen = afterWait(fakeHost());
    let steps = 0;
    const step = ()=>void steps++;
    // `idle`: the measure tells what ran by a function's name, and this one has none.
    const made = await bytesMadeIn('user32/after-wait.js', ()=>{
        for (let i = 0; i < 10_000; i++)
        {
            andThen(0, step);
        }
    }, { idle: ['user32/after-wait.js'], windows: 4 }) / 10_000;
    assert.ok(steps >= 10_000, 'the steps ran');
    assert.ok(made < 8, `${made} bytes a step`);
});
