/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** An arm of `tools/bench/memory-road.mjs` in a page's worker, its programs in base64. */

import { runArm } from './memory-road-arm.mjs';

const of = (/** @type {string} */ text)=>
    Uint8Array.from(atob(text), one=>one.charCodeAt(0));

/** @param {MessageEvent<{ core: string, short: string, long: string, options: any }>} event */
globalThis.onmessage = ({ data: { core, short, long, options } })=>{
    runArm({ core, short: of(short), long: of(long), options }).then(
        answer=>globalThis.postMessage({ answer }),
        error=>globalThis.postMessage({ error: String(error?.stack ?? error) }));
};
