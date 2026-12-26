/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a wait of the run's loop on a link makes over the link's own promise, in bytes, printed as
 * JSON: `side`, by `linkSide`, and `wrapped`, by an async function around it, which it was once.
 * A process of its own, as node up to 24.22 hooks every promise under its test runner, and the
 * hook's objects lie on each promise: 230 to 340 bytes read there for 90 to 110.
 */

import { createLinkMemory, createMemory, linkBytes, openLink } from '@bottlify/cellar';
import { bytesPerAwait } from './allocation.mjs';
import { linkSide } from '../../modules/core/src/system/run-link.js';

const run = await createMemory({ memory: { hot: 64 << 20 } });
const shape = { capacity: 4096 };
const raw = openLink(createLinkMemory({ ...shape, memory: run.memory,
    at: run.place(linkBytes(shape)) }).a);
const ended = Promise.resolve('timed-out');
const link = linkSide({ handlers: {}, lost(detail){
    throw new Error(detail);
} }).open(Object.assign(Object.create(raw), { idleAsync: ()=>ended }));

// An await of a promise already settled is taken off by the measure.
const side = await bytesPerAwait(()=>link.idleAsync(1));
const wrapped = await bytesPerAwait(async()=>{
    try
    {
        return await ended;
    }
    catch (e){
        throw new Error('a wait refused', { cause: e });
    }
});
raw.close();
console.log(JSON.stringify({ side, wrapped }));
