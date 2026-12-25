/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A graphics worker that takes the canvas and draws nothing. But where it `leaves` it does not come
 * out of its run: it keeps the end of a lending open. One told to `die` is gone by then, and one
 * that `refuses` has no GPU to open; its card is the `vendor`'s.
 */

import { workerData } from 'node:worker_threads';
import {
    createLendingMemory, joined, lendingBytes, openLender,
} from '@bottlify/cellar';
import { whenLeaving } from '../system/leaving.js';

const here = await joined({
    left: ()=>void (workerData.leaves && lender.close()),
    handlers: { graphics: {
        open(){
            if (workerData.refuses)
            {
                throw new Error('no GPU adapter answered requestAdapter in the graphics worker');
            }
            return { vendor: workerData.vendor ?? 'worker\'s', architecture: '', description: '',
                features: [] };
        },
        takesCanvas: ()=>true,
        canvas(){},
        // Hears that the page goes as the real one does: its end stands for its device's.
        leaving: (/** @type {number} */ at)=>void whenLeaving(here.memory, at, ()=>process.exit(0)),
        die: ()=>void setImmediate(()=>process.exit(0)),
    } },
});
const shape = { slots: 8, stash: 65536 };
export const lender = openLender(createLendingMemory({ ...shape, memory: here.memory,
    at: here.place(lendingBytes(shape)) }), { base: 0 }, { identity: here.identity });
// As a browser's worker, it lives with nothing to do.
setInterval(()=>{}, 1000);
await here.parent?.serve();
