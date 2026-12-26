/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ahead.worker - compiles functions of modules ahead of their first call (`compileFunctions`) and
 * does nothing else. Its life is short on purpose (`ahead-compiler.js`): a thread holds each
 * module it was handed until it collects, and this one ends.
 */

import './last-words.js';
import { answerBell } from './answer-bell.js';
import { compileFunctions } from './compiled-ahead.js';

/** @param {(message: any) => void} post */
const handler = post=>{
    /** @type {{ memory: WebAssembly.Memory, layout: any } | null} */
    let setup = null;
    let ring = ()=>{};
    return (/** @type {any} */ data)=>{
        if (data.memory !== undefined)
        {
            setup = data;
            ring = answerBell(data.doorbell);
            return;
        }
        const { memory, layout } = /** @type {NonNullable<typeof setup>} */ (setup);
        const answer = { compile: data.compile, compiledAhead: 0, aheadError: '' };
        try
        {
            answer.compiledAhead = compileFunctions(data.module, memory, layout, data.ahead);
        }
        catch (e){
            answer.aheadError = String(e).slice(0, 160);
        }
        post(answer);
        ring();
    };
};

if (typeof self !== 'undefined' && typeof (/** @type {any} */ (self)).postMessage === 'function')
{
    const scope = /** @type {any} */ (self);
    const handle = handler(message=>scope.postMessage(message));
    scope.onmessage = (/** @type {{ data: any }} */ event)=>handle(event.data);
}
else
{
    const { parentPort } = await import('node:worker_threads');
    parentPort?.on('message', handler(message=>parentPort.postMessage(message)));
}
