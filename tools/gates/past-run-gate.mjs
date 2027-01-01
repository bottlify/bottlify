/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A core's run is let go of once it is over, in a real Chrome: a function every run shares, hot
 * enough that V8 compiles the core's export into it, goes on living, and with it the instance.
 * Played through `relayed` the run's memory is collected; with the run's functions given to the
 * instance themselves it is not, and if that one is collected too the gate could not see a leak
 * and fails.
 *
 *   node tools/gates/past-run-gate.mjs
 *
 * Only in Chrome: node's V8 lets go of both.
 */

import { onGatePage } from './gate-page.mjs';
import { isMain } from '../lib/common.mjs';

/** What runs in the page. */
function pageRunner(){
    const page = /** @type {any} */ (globalThis);
    // (import "gpu" "ask" (func (param i32) (result i32))) (memory (export "memory") 1)
    // (func (export "play") (param i32) (result i32) local.get 0 call 0)
    const CORE = Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 6, 1, 96, 1, 127, 1, 127, 2, 11, 1,
        3, 103, 112, 117, 3, 97, 115, 107, 0, 0, 3, 2, 1, 0, 5, 3, 1, 0, 1, 7, 17, 2, 6, 109, 101,
        109, 111, 114, 121, 2, 0, 4, 112, 108, 97, 121, 0, 1, 10, 8, 1, 6, 0, 32, 0, 16, 0, 11);
    /** What every run shares. @param {any} core @param {number} value */
    const shared = (core, value)=>core.play(value) + 1;
    /** It is called among others of other code, so that it is compiled by itself.
     * @type {((core: any, value: number) => number)[]} */
    const others = [(_, v)=>v + 2, (_, v)=>v ^ 3, (_, v)=>v * 5 | 0, (_, v)=>v >> 1];
    /** @type {WeakRef<object>[]} */
    const runs = [];
    /** @param {boolean} relay */
    page.playRun = async relay=>{
        const { relayed } = await import(
            /** @type {any} */ ('/src/layers/graphics/internal/relayed.js'));
        const module = await WebAssembly.compile(CORE);
        (()=>{
            const memory = new WebAssembly.Memory({ initial: 16, maximum: 16, shared: true });
            const words = new Int32Array(memory.buffer);
            const ask = (/** @type {number} */ value)=>words[value & 1023] + memory.buffer.byteLength;
            const { core, letGo } = relay ? relayed(module, { gpu: { ask } })
                : { core: new WebAssembly.Instance(module, { gpu: { ask } }).exports, letGo(){} };
            const list = [shared, ...others];
            let sum = 0;
            for (let call = 0; call < 3_000_000; call++)
            {
                sum = (sum + list[call % list.length](core, call)) | 0;
            }
            letGo();
            page.sum = sum;
            runs.push(new WeakRef(memory));
        })();
    };
    page.runHeld = async()=>runs.at(-1)?.deref() !== undefined;
}

async function main(){
    const held = await onGatePage([pageRunner], async(call, collect)=>{
        /** @type {boolean[]} */
        const ways = [];
        for (const relay of [false, true])
        {
            await call('playRun', relay);
            await collect();
            ways.push(await call('runHeld'));
        }
        return ways;
    });
    console.log(`given to the core themselves: ${held[0] ? 'held, as is known' : 'let go of'};`
        + ` relayed: ${held[1] ? 'HELD' : 'let go of'}`);
    process.exitCode = held[0] && !held[1] ? 0 : 1;
}

if (isMain(import.meta.url))
{
    await main();
}
