/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placedHere } from './at-once.js';

/** More than a run has places for threads. */
const ROOTS = 80;

/** @param {Awaited<ReturnType<typeof createMemory>>} run */
const processOf = run=>/** @type {any} */ ({ run, pointerSize: 4,
    ram: new Uint8Array(run.memory.buffer, 0, 1 << 16),
    table: { frames: -1, frameCount: 0x10000, base: 0, entryBytes: 4 } });

test('a program that makes a root again and again takes one place of the run, and gives it back',
    async()=>{
        const run = await createMemory({ memory: { hot: 256 << 20, reserve: 64 << 20 } });
        const lost = ()=>assert.fail('nothing is lent here');
        for (let round = 0; round < 2; round++)
        {
            // All there at once, as a program that lets go of none of them has.
            const roots = Array.from({ length: ROOTS }, ()=>placedHere(processOf(run), lost,
                undefined));
            roots.forEach(root=>root.close());
        }
        for (let one = 0; one < ROOTS; one++)
        {
            placedHere(processOf(run), lost, undefined).close();
        }
    });
