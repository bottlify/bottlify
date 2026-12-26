/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Loaded into every test file by the runner (`node --import`, test-run.mjs), and into its
 * threads: no message carries shared memory past a thread's set-up (`shared-messages.mjs`), and
 * what is given back to be used again throws when it is named still. And for two things of
 * node's own runner.
 *
 * A turn of the event loop after each test: a file's report leaves its process at such a turn,
 * and tests that await nothing were not heard of until the last was over.
 *
 * What `t.after` was given is dropped once it has run: node keeps a test and its hooks until the
 * file ends, and by `t.after(()=>app.dispose())` every engine a file ever made with them.
 *
 * What the translator uses again throws while it is given back (`used-again.js`): a region that
 * names another's object would else be a wrong answer now and then.
 */

import { isMainThread } from 'node:worker_threads';
import { watchGivenBack } from '../../modules/cork/src/runtime/used-again.js';
import { watchSharedMessages } from './shared-messages.mjs';

watchGivenBack();
watchSharedMessages();

// A worker a test makes is given the same `--import`: it runs no tests.
if (isMainThread)
{
    const { afterEach, beforeEach } = await import('node:test');
    // Taken now: a test may put a clock of its own in its place.
    const turn = setImmediate;
    afterEach(()=>new Promise(done=>{
        turn(done);
    }));

    let dropping = false;
    beforeEach((/** @type {any} */ t)=>{
        if (dropping)
        {
            return;
        }
        dropping = true;
        const contexts = Object.getPrototypeOf(t);
        const { after } = contexts;
        /** @param {((...given: any[]) => any) | null} hook @param {any} [options] */
        contexts.after = function(hook, options){
            return after.call(this, (/** @type {any[]} */ ...given)=>{
                const run = hook;
                hook = null;
                return run?.(...given);
            }, options);
        };
    });
}
