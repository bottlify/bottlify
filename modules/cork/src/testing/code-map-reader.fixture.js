/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that reads images' maps while another writes them (`code-maps.test.js`): each read
 * is of a whole map of that image, or of none.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { createReader } from '@bottlify/cellar';
import { codeMapName, withCodeMap } from '../runtime/code-maps.js';
import { functionAt } from '../runtime/code-map.js';

const { shared, places, expected, stop } = workerData;
const reader = createReader({ shared, keeper: { ownThread: false, reserve: ()=>false,
    raise: ()=>false, raiseLater(){}, drop(){} } });
const names = places.map(codeMapName);
const flag = new Int32Array(stop);
const seen = { read: [0, 0], none: 0, wrong: 0 };
parentPort?.postMessage('ready');
while (Atomics.load(flag, 0) === 0)
{
    for (const [i, name] of names.entries())
    {
        const same = withCodeMap(reader, name, map=>map.length === expected[i].length
            && map.every((byte, k)=>byte === expected[i][k])
            && functionAt(map, 0x1000) === 0x1000);
        seen.none += same === undefined ? 1 : 0;
        seen.wrong += same === false ? 1 : 0;
        seen.read[i] += same === true ? 1 : 0;
    }
}
parentPort?.postMessage(seen);
