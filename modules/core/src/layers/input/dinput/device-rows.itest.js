/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A program's empty reads of its input devices answered in the guest, end to end. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { inputProgram } from '../../../../../../tools/fixtures/input-program.mjs';

const ROUNDS = 200;

/** @param {{ deviceRows?: boolean }} [input] */
async function run(input){
    const app = await createApp({ executable: inputProgram({ rounds: ROUNDS }), windows: 'win7',
        input });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const table = (/** @type {string} */ name)=>/** @type {any[]} */ (app.debug.tables())
            .find(layer=>layer.name === name).metrics;
        const crossed = (/** @type {string[]} */ (table('bridge').byFunction ?? []))
            .filter(line=>/::GetDeviceData /.test(line))
            .reduce((sum, line)=>sum + Number(line.split(' ')[1]), 0);
        return { code, crossed, inGuest: table('input').emptyInGuest };
    }
    finally
    {
        await app.dispose();
    }
}

test('a program that reads its keyboard and mouse each frame crosses once a device, and with'
    + ' the rows off at every read', { timeout: 90_000 }, async()=>{
    // Two reads a round, and one a device as each is set up, its count not on the stack.
    const inHost = await run({ deviceRows: false });
    assert.deepEqual(inHost, { code: 0, crossed: 2 * ROUNDS + 2, inGuest: 0 });
    const inGuest = await run();
    assert.equal(inGuest.code, 0);
    assert.equal(inGuest.crossed + inGuest.inGuest, 2 * ROUNDS + 2);
    assert.ok(inGuest.crossed <= 4, `${inGuest.crossed} calls crossed`);
});
