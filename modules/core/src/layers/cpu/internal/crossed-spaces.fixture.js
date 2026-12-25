/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread of `crossed-spaces.itest.js`: the first executor of a process of its own and the
 * second of the other thread's, told what to do a word at a time.
 */

import { parentPort } from 'node:worker_threads';
import { joined } from '@bottlify/cellar';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const F = 0x10000;
/** Where a slice calls the host, where one reads `DATA`, and the frames that fill the RAM. */
const CALLS = 0x20000;
const READS = 0x50000;
const DATA = 0x40000000;
const port = /** @type {import('node:worker_threads').MessagePort} */ (parentPort);
const run = await joined();
const engine = await import(run.extra.engineUrl);
await engine.loadInterpreter();
const inside = new Int32Array(run.extra.inside);
/** @type {string[]} */
const lost = [];
/** @param {Record<string, any>} [more] @returns {any} */
const host = more=>createCorkHost({ engine, memoryBudget: testAccount(), run, space: 2 ** 31,
    memorySize: run.extra.ram, trapPort: 0x1234, entryVector: 0x7000, initialStack: 0x300000,
    executors: 2, onLoss: (/** @type {string} */ detail)=>lost.push(detail),
    // What the frames held is not looked at, only that they go and come.
    pageFile: { evict: ()=>true, restore: ()=>true, drop: ()=>true },
    cork: { hashSlots: 1 << 16, sliceMs: Infinity }, ...more });
const own = host();
/** @type {any} */
let other = null;

/** @type {Record<string, (...args: any[]) => any>} */
const does = {
    place: ()=>own.makeRoomFor(1),
    join(room){
        other = host({ executor: 1, ...room });
    },
    fill(frames){
        own.back(CALLS, CALLS + F);
        own.back(READS, READS + F);
        for (let k = 0; k < frames && own.back(DATA + k * F, DATA + (k + 1) * F); k++)
        {
            // As many as are given: past the RAM the first of them go out.
        }
        // mov dx, 0x1234; out dx, eax; hlt, and mov eax, [DATA]; hlt
        own.writePhysical(CALLS, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
        own.writePhysical(READS, Uint8Array.of(0xa1, 0, 0, 0, 0x40, 0xf4));
        // The code stays: this page file keeps no bytes.
        own.frames().pin(CALLS, F);
        own.frames().pin(READS, F);
        own.frames().evictNow(DATA, F);
    },
    // A slice of its own process calls the host, and in the call the other's thread runs
    // here, wanting a page: both threads at once, each inside its own process's section.
    cross(){
        own.onTrap(()=>{
            Atomics.add(inside, 0, 1);
            Atomics.notify(inside, 0);
            Atomics.wait(inside, 0, 1);
            other.writeReg32('eip', READS);
            other.wake?.();
            other.runSlice(100);
        });
        own.writeReg32('eip', CALLS);
        own.wake?.();
        own.runSlice(100);
        return { lost, fault: other.fault?.() ?? null, halted: [own.halted(), other.halted()] };
    },
};
port.on('message', ([what, ...args])=>port.postMessage(does[what](...args)));
port.postMessage('ready');
