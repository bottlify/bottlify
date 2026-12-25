/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A window's timer comes due while its one thread waits for a block of a bundle: nobody can take
 * it before the block is there, so it is no reason for the engine to turn. The loop asked to wait
 * and was sent straight back, 50 000 times in Doom 3's load, for as long as its files came.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countedBundle, patterned, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { createApp, pagePacing } from './app.js';

const READS = 4;
const SLOW_MS = 150;
const PIECE = 1 << 20;

for (const [bits, clock] of /** @type {[32 | 64, 'host' | 'virtual'][]} */ ([[32, 'host'], [64, 'host'],
    [32, 'virtual']]))
{
    test(`a timer nobody can take leaves the engine asleep while a file comes: ${bits} bits, the ${
        clock} clock`,
    { timeout: 60_000 }, async()=>{
        const { bundle, cleanup } = await countedBundle(
            { 'level.bin': patterned(READS * PIECE) }, { local: false, store: false });
        const paced = pagePacing({ hidden: ()=>false,
            macrotask: ()=>new Promise(resolve=>void setImmediate(resolve)) });
            /** How long each wait asked to stand at most. @type {(number | null)[]} */
        const waits = [];
        const pacing = { ...paced, wait: (/** @type {any} */ until)=>{
            waits.push(until.deadlineMs);
            return paced.wait(until);
        } };
        const app = await createApp({ pacing, cork: { config: { clock } },
            cpu: { cores: 1 }, imagePath: 'C:\\step.exe', executable: programOf(bits, [
                { call: 'SetTimer', dll: 'USER32.dll', with: [0, 0, 10, 0] },
                { call: 'CreateFileA', into: 'file',
                    with: [{ text: 'C:\\level.bin' }, 0x80000000, 1, 0, 3, 0, 0] },
                ...Array.from({ length: READS }, (_, i)=>[
                    { call: 'SetFilePointer', with: [{ of: 'file' }, i * PIECE, 0, 0] },
                    { call: 'ReadFile', note: true, with: [{ of: 'file' }, { to: 'v:read' }, 16,
                        { to: 'v:count' }, 0] }]).flat(),
            ]), bundle: { ...bundle, prefetch: false, fetch: async(/** @type {any[]} */ ...range)=>{
                await new Promise(resolve=>setTimeout(resolve, SLOW_MS));
                return /** @type {any} */ (bundle.fetch)(...range);
            } } });
        try
        {
            const from = performance.now();
            assert.equal(await app.run(), 0);
            const took = performance.now() - from;
            assert.ok(took >= SLOW_MS, `${took} ms: a read waited`);
            // On the virtual clock its own pacing waits, and one that stood for the timer
            // would pass no time: the block would never come.
            const none = waits.filter(ms=>ms === 0).length;
            assert.ok(clock === 'virtual' || (waits.length > READS && none <= 2 * READS),
                `${none} waits of ${waits.length} were for no time`);
        }
        finally
        {
            await app.dispose();
            await cleanup();
        }
    });
}
