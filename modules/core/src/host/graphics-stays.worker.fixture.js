/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A graphics worker that takes the canvas and draws nothing. But where it `leaves` it does not come
 * out of its run: it keeps the end of a lending open. One told to `die` is gone by then.
 */

import { workerData } from 'node:worker_threads';
import {
    createLendingMemory, joined, lendingBytes, openLender,
} from '@bottlify/cellar';

const here = await joined({
    left: ()=>void (workerData.leaves && lender.close()),
    handlers: { graphics: {
        open: ()=>({ vendor: 'fake', architecture: '', description: '' }),
        takesCanvas: ()=>true,
        canvas(){},
        die: ()=>void setImmediate(()=>process.exit(0)),
    } },
});
const shape = { slots: 8, stash: 65536 };
export const lender = openLender(createLendingMemory({ ...shape, memory: here.memory,
    at: here.place(lendingBytes(shape)) }), { base: 0 }, { identity: here.identity });
// As a browser's worker, it lives with nothing to do.
setInterval(()=>{}, 1000);
await here.parent?.serve();
