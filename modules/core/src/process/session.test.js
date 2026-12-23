/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFilesystemModule } from '../layers/filesystem/module.js';
import { logHost } from '../layers/log/testing.fixture.js';
import { testPageFile } from './page-file.fixture.js';
import { openSession } from './session.js';

test('what a program wrote while a save was under way is saved as its machine goes', async()=>{
    const module = createFilesystemModule();
    const filesystem = /** @type {any} */ (await module.create({ pageFile: await testPageFile() },
        await logHost()));
    /** @type {{ paths: string[], changes: any[], settle: () => void }[]} */
    const saves = [];
    const options = /** @type {any} */ ({ storage: {
        load: async()=>null,
        save: (/** @type {any} */ session, /** @type {any[]} */ changes)=>new Promise(resolve=>{
            saves.push({ paths: session.files.map((/** @type {any} */ file)=>file.path), changes,
                settle: ()=>resolve(undefined) });
        }),
    } });
    const { stopSaving } = await openSession({ options, events: { emit(){} }, filesystem,
        registry: { toJSON: ()=>({}), onChanged: ()=>()=>{} }, inherited: false });
    /** @param {string} path */
    const write = async path=>{
        const handle = filesystem.open(path,
            { write: true, disposition: filesystem.Disposition.CREATE_NEW });
        filesystem.write(handle, Uint8Array.of(1));
        filesystem.close(handle);
        // Announced at the end of the turn it was written in.
        await new Promise(resolve=>setTimeout(resolve));
    };

    await write('C:\\first.sav');
    // The burst settles and its save begins.
    while (saves.length === 0)
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    await write('C:\\last.sav');
    const saved = stopSaving();
    await module.dispose();
    let ended = false;
    saved.then(()=>{ ended = true; });
    saves[0].settle();
    while (saves.length < 2)
    {
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
    assert.deepEqual(saves[1].paths, ['C:\\first.sav', 'C:\\last.sav'],
        'the volume as the program left it, not as it is once gone');
    assert.deepEqual(saves[1].changes.map(change=>change.path), ['C:\\last.sav']);
    assert.equal(ended, false, 'and it is waited for');
    saves[1].settle();
    await saved;
});
