/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Devices, textures and buffers let go of while the graphics worker, a thread of its own, still
 * plays what it was sent: their memory goes back to the program's heap and the next lies in it
 * (`test/fixtures/src/devices.c`). Every round's vertices and texels reach the GPU as they were.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInGraphicsThread } from './host/graphics-thread.fixture.js';

const ROUNDS = 24;
/** `value` in the program. */
const value = (/** @type {number} */ version, /** @type {number} */ round,
    /** @type {number} */ at)=>version * 1000 + round * 16 + at;
/** Three vertices of Direct3D 8 or 9, and of 11. */
const VERTICES = {
    8: (/** @type {number} */ version, /** @type {number} */ round, first = 0, more = 0)=>{
        const words = new DataView(new ArrayBuffer(60));
        for (let at = 0; at < 3; at++)
        {
            [value(version, round, first + at * 2) + more,
                value(version, round, first + at * 2 + 1) + more, 0.5, 1].forEach(
                (one, i)=>words.setFloat32(at * 20 + i * 4, one, true));
            words.setUint32(at * 20 + 16, 0xffffffff, true);
        }
        return new Uint8Array(words.buffer);
    },
    11: (/** @type {number} */ round)=>new Uint8Array(Float32Array.from({ length: 12 },
        (_, at)=>value(11, round, at)).buffer),
};
/** A row of a round's texture. */
const texels = (/** @type {number} */ version, /** @type {number} */ round,
    /** @type {number} */ row)=>new Uint8Array(Uint32Array.from({ length: 256 }, (_, at)=>
    (version * 1000 + round) * 0x10000 + row * 256 + at).buffer);

for (const { name, versions } of [{ name: 'devices', versions: [8, 9] },
    { name: 'devices64', versions: [9] }])
{
    test(`${name}: a device let go of is drawn whole, the next in its memory`,
        { timeout: 120_000 }, async()=>{
            /** @type {{ what: string, bytes: Uint8Array }[]} */
            const sent = [];
            for (let round = 0; round < ROUNDS; round++)
            {
                for (const version of versions)
                {
                    sent.push({ what: `${version} vertices ${round}`,
                        bytes: VERTICES[8](version, round) },
                    { what: `${version} buffer ${round}`,
                        bytes: VERTICES[8](version, round, 6, 0.25) },
                    { what: `${version} buffer's end ${round}`,
                        bytes: VERTICES[8](version, round, 10, 0.25) },
                    ...[0, 255].map(row=>({ what: `${version} texels ${round}, row ${row}`,
                        bytes: texels(version, round, row) })));
                }
                sent.push({ what: `11 vertices ${round}`, bytes: VERTICES[11](round) },
                    ...[0, 255].map(row=>({ what: `11 texels ${round}, row ${row}`,
                        bytes: texels(11, round, row) })));
            }
            const { code, text, divergences, seen } = await runInGraphicsThread(
                new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
                    import.meta.url))), sent.map(({ bytes })=>bytes),
                (versions.length + 1) * ROUNDS / 2);
            assert.equal(code, 0, text);
            assert.deepEqual(divergences, []);
            // Some lay where one before them had, or nothing here was at stake. How many is not
            // the engine's to promise: a device's memory goes back once what was sent of it is
            // played, so a worker behind leaves more of them places of their own.
            assert.ok(Number(/places (\d+)/.exec(text)?.[1]) < (versions.length + 1) * ROUNDS,
                text);
            assert.deepEqual(sent.filter((_, at)=>!seen[at]).map(({ what })=>what), []);
        });
}
