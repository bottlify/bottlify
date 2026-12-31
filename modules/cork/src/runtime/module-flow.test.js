/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { random } from '../testing/seeded-pieces.js';
import { FLOW_MS, createModuleFlow } from './module-flow.js';

test('each half minute says what came and went in it, and what was held as it ended', ()=>{
    for (const seed of [1, 2, 3])
    {
        const next = random(seed);
        let now = 7;
        const flow = createModuleFlow(()=>now);
        /** @type {{ made: number, madeBytes: number, functions: number, gone: number,
         *     goneBytes: number, held: number, heldBytes: number }[]} */
        const want = [];
        /** @type {number[]} */
        const held = [];
        const windows = 300;
        for (let k = 0; k < windows; k++)
        {
            const one = { fromMs: k * FLOW_MS, made: 0, madeBytes: 0, functions: 0, gone: 0,
                goneBytes: 0, held: 0, heldBytes: 0 };
            // Some have nothing in them.
            for (let i = next() < 0.3 ? 0 : Math.floor(next() * 5); i > 0; i--)
            {
                now = 7 + (k + next() * 0.99) * FLOW_MS;
                if (held.length > 0 && next() < 0.45)
                {
                    const bytes = held.splice(Math.floor(next() * held.length), 1)[0];
                    flow.gone(bytes);
                    one.gone++;
                    one.goneBytes += bytes;
                }
                else
                {
                    const bytes = 1 + Math.floor(next() * 1e6);
                    held.push(bytes);
                    flow.made(bytes, 3);
                    one.made++;
                    one.madeBytes += bytes;
                    one.functions += 3;
                }
            }
            want.push(Object.assign(one, { held: held.length,
                heldBytes: held.reduce((sum, bytes)=>sum + bytes, 0) }));
            now = 7 + (k + 0.995) * FLOW_MS;
            const told = flow.report(one.held, one.heldBytes);
            // Two hours of them at the most.
            assert.deepEqual(told, want.slice(-240));
        }
    }
});
