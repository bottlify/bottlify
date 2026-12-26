/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A thread that translates in a run with no page to give its tables: nothing is formed, nothing
 * fails, and what was asked for is translated once there is room.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { placeWorkspaceIn, releaseWorkspace } from '../emit/workspace.js';
import { machine } from '../testing/seeded-pieces.js';
import { placeTestWorkspace } from '../testing/workspace.fixture.js';

/** A run whose places are refused while `full`, this thread's tables beginning with `bytes`.
 * @param {number} bytes */
async function runOf(bytes){
    const run = await createMemory({ memory: { hot: 16 << 20 } });
    const given = { full: false, refused: 0 };
    releaseWorkspace();
    placeWorkspaceIn(/** @type {any} */ ({ memory: run.memory, pages: run.pages,
        give: (/** @type {number} */ at)=>run.give(at),
        place: (/** @type {number} */ wanted, /** @type {any} */ options)=>{
            if (given.full)
            {
                given.refused++;
                throw Object.assign(new RangeError(`no room for ${wanted} bytes`),
                    { name: 'RoomRefused' });
            }
            return run.place(wanted, options);
        } }), bytes);
    return given;
}

const later = ()=>new Promise(resolve=>setTimeout(resolve, 20));

for (const [what, bytes] of /** @type {[string, number][]} */ ([
    ['no tables at all', 128 << 10], ['no larger ones than a region needs', 256]]))
{
    test(`a region asked for where a run has room for ${what} is translated once it has`,
        { timeout: 20_000 }, async t=>{
            const given = await runOf(bytes);
            t.after(async()=>{
                releaseWorkspace();
                await placeTestWorkspace();
            });
            /** @type {string[]} */
            const losses = [];
            const m = machine({ onLoss: (/** @type {string} */ said)=>losses.push(said) });
            // mov ecx, 50; L: add eax, 3; dec ecx; jnz L; ret
            const code = [0xb9, 50, 0, 0, 0, 0x83, 0xc0, 3, 0x49, 0x75, 0xfa, 0xc3];
            m.write(0x2000, code);
            m.write(0x3000, code);
            given.full = true;
            m.runtime.noteHot(0x2000, 0, 64);
            m.runtime.noteHot(0x3000, 0, 64);
            for (let i = 0; i < 5; i++)
            {
                assert.equal(await m.runtime.translatePending(), 0);
                await later();
            }
            assert.ok(given.refused > 0, 'it was refused');
            assert.ok(/** @type {any} */ (m.runtime.diagnostics()).noTables > 0, 'and says so');
            given.full = false;
            for (let i = 0; i < 50 && [0x2000, 0x3000].some(at=>m.runtime.entryOf(at) < 0); i++)
            {
                await later();
            }
            assert.ok(m.runtime.entryOf(0x2000) >= 0 && m.runtime.entryOf(0x3000) >= 0,
                'translated, nobody asking again');
            assert.deepEqual(losses, []);
        });
}
