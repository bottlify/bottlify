/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread on an executor of its own that waits for one object sleeps there with nobody asked
 * (`sched-rust/sleeps.rs`), and the program is none the wiser: who was set is taken once, a wait
 * that ran out says so and not too soon, and one that is stopped or ended while asleep is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const ROUNDS = 400;
const FOREVER = 0xffffffff;

/** Enough between two calls for its thread to live on an executor of its own.
 * @param {import('../../../tools/fixtures/width-program.mjs').Writer} w */
// mov ecx, 100000; L: sub ecx, 1; jnz L
const works = w=>w.put(0xb9, 0xa0, 0x86, 1, 0, 0x83, 0xe9, 1, 0x75, 0xfb);

/** The first thread and another hand a turn to and fro, by an event one way and a semaphore the
 * other, and now and then wait for what nobody sets. @param {32 | 64} bits */
const turns = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateEventA', 'CreateSemaphoreA', 'SetEvent', 'ReleaseSemaphore',
        'WaitForSingleObject', 'CreateThread', 'ExitProcess'] },
    data: { never: 8, go: 8, back: 8, n1: 8, n2: 8, t: 8, late: 8, got: 8 },
    routines: { other: { args: 1, body: w=>{
        w.store('n2', 0, ROUNDS);
        w.label('l2');
        works(w);
        w.call('WaitForSingleObject', [held('go'), FOREVER]);
        w.call('WaitForSingleObject', [held('never'), 2]);
        // WAIT_TIMEOUT, each time.
        w.keep('got');
        w.compare('got', 0, 0x102);
        w.jump('jz', 'ran');
        w.add('late', 1);
        w.label('ran');
        w.call('ReleaseSemaphore', [held('back'), 1, 0]);
        w.add('n2', -1);
        w.jump('jnz', 'l2');
    } } },
}, w=>{
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('never');
    w.call('CreateEventA', [0, 0, 0, 0]);
    w.keep('go');
    w.call('CreateSemaphoreA', [0, 0, 1, 0]);
    w.keep('back');
    w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
    w.keep('t');
    w.store('n1', 0, ROUNDS);
    w.label('l1');
    w.call('SetEvent', [held('go')]);
    w.call('WaitForSingleObject', [held('back'), FOREVER]);
    w.add('n1', -1);
    w.jump('jnz', 'l1');
    w.call('WaitForSingleObject', [held('t'), FOREVER]);
    w.call('ExitProcess', [held('late')]);
});

/** What the second executor says it did, once it answers. @param {any} app */
const spentOf = async app=>{
    for (const until = performance.now() + 10_000; performance.now() < until;)
    {
        const { metrics } = (await app.diagnostics())
            .find((/** @type {any} */ { name })=>name === 'cpu');
        const row = metrics.executors.find((/** @type {any} */ one)=>one.index === 1);
        if (row?.spent)
        {
            return row.spent;
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    return assert.fail('the executor told nothing');
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const posts of [true, false])
    {
        test(`a turn handed to and fro between two executors, ${bits} bits, ${posts
            ? 'each asleep by itself' : 'the process asked each time'}`, { timeout: 60_000 }, async t=>{
            const app = await createApp({ executable: turns(bits), exitNotice: false,
                cpu: { cores: 2, eager: true, posts } });
            try
            {
                assert.equal(await app.run({ timeoutMs: 50_000 }) >>> 0, 0, 'each wait ran out');
                const said = await spentOf(app);
                t.diagnostic(JSON.stringify(said));
                posts ? assert.ok(said.sleptThrough > ROUNDS, `${said.sleptThrough} slept through`)
                    : assert.equal(said.sleeps, 0);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
