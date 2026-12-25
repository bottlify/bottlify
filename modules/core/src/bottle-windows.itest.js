/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A bottle's Windows is the bottle's: kept with what it saved, raised by a program that does not
 * start on it, never lowered; and what a user saved is there by either Windows' path.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const OLD = 'C:\\Documents and Settings\\User\\Application Data';
const NEW = 'C:\\Users\\User\\AppData\\Roaming';
const [NO_FILE, DIRECTORY, REPARSE] = [0xffffffff, 0x10, 0x400];
const [GENERIC_WRITE, CREATE_ALWAYS] = [0x40000000, 2];

/** A program that makes a file, and one that asks after files and folders. */
const writes = (/** @type {string} */ path)=>widthProgram(32, { imports: { 'KERNEL32.dll':
    ['CreateFileA', 'CloseHandle', 'ExitProcess'] }, text: { path }, data: { file: 4 } }, w=>{
    w.call('CreateFileA', [at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0]);
    w.fold();
    w.exit();
});
const asks = (/** @type {string} */ path, /** @type {string[]} */ later = [])=>widthProgram(32, {
    imports: { 'KERNEL32.dll': ['GetFileAttributesA', 'ExitProcess', ...later] },
    text: { path } }, w=>{
    w.call('GetFileAttributesA', [at('path')]);
    w.fold();
    w.exit();
});

/** A bottle: its store, and a run of a program in it. */
function bottle(){
    /** @type {any} */
    let kept = null;
    return {
        saved: ()=>kept,
        /** @param {Uint8Array} executable @param {any} [windows] */
        async run(executable, windows){
            const app = await createApp({ executable, imagePath: 'C:\\game.exe',
                exitNotice: false, ...windows ? { windows } : {},
                storage: { load: async()=>kept, save: async(/** @type {any} */ session)=>{
                    kept = { files: await Promise.all(session.files.map(
                        async(/** @type {any} */ file)=>({ path: file.path,
                            bytes: (await file.read?.() ?? file.bytes).slice() }))),
                    links: structuredClone(session.links),
                    registry: structuredClone(session.registry) };
                } } });
            /** @type {any[]} */
            const lost = [];
            app.on('divergence', (/** @type {any} */ { api, detail })=>api === 'profile'
                && lost.push(detail));
            try
            {
                const code = (await app.run({ timeoutMs: 30_000 })) >>> 0;
                const { windows: chosen } = await app.report();
                return { code, chosen, lost };
            }
            finally
            {
                await app.dispose();
            }
        },
    };
}

test('a file saved on XP is there by both paths once the bottle is raised to 7, and after',
    { timeout: 120_000 }, async()=>{
        const one = bottle();
        assert.equal((await one.run(writes(`${OLD}\\save.dat`))).chosen.windows, 'winxp');
        assert.equal(one.saved().registry.windows, 'winxp');

        // It imports what XP has not: the bottle is raised.
        const raised = await one.run(asks(`${NEW}\\save.dat`, ['GetTickCount64']));
        assert.deepEqual(raised.chosen, { windows: 'win7', raised: 'winxp',
            because: 'it imports KERNEL32.dll!GetTickCount64' });
        assert.notEqual(raised.code, NO_FILE, 'by the new path');
        assert.deepEqual(raised.lost, []);
        assert.equal(one.saved().registry.windows, 'win7');

        // It stays 7 for a program that asks for nothing, which finds both, and saves through
        // either to one place.
        const after = await one.run(asks(`${OLD}\\save.dat`));
        assert.deepEqual(after.chosen, { windows: 'win7', because: 'the bottle is' });
        assert.notEqual(after.code, NO_FILE, 'by the old path');
        await one.run(writes(`${NEW}\\second.dat`));
        assert.deepEqual(one.saved().files.map((/** @type {any} */ { path })=>path)
            .filter((/** @type {string} */ path)=>path.endsWith('.dat')).sort(),
        [`${OLD}\\save.dat`, `${OLD}\\second.dat`], 'each once, where the first was');
        assert.notEqual((await one.run(asks(`${NEW}\\save.dat`))).code & REPARSE, REPARSE);
        assert.equal((await one.run(asks(NEW))).code & (DIRECTORY | REPARSE), DIRECTORY | REPARSE);

        // XP named for a run is that run's alone, and its files are where they were.
        const back = await one.run(asks(`${OLD}\\second.dat`), 'winxp');
        assert.equal(back.chosen.windows, 'winxp');
        assert.notEqual(back.code, NO_FILE);
        assert.equal((await one.run(asks(OLD))).chosen.windows, 'win7', 'never lowered');
    });

test('a bottle is not raised by a program that starts on it, whatever its header names',
    { timeout: 60_000 }, async()=>{
        const one = bottle();
        await one.run(writes(`${OLD}\\save.dat`));
        const seven = asks(`${OLD}\\save.dat`);
        // Its header's operating system and subsystem, 6.1.
        const view = new DataView(seven.buffer, seven.byteOffset);
        const optional = view.getUint32(0x3c, true) + 24;
        view.setUint16(optional + 40, 6, true);
        view.setUint16(optional + 42, 1, true);
        const { chosen, code } = await one.run(seven);
        assert.deepEqual(chosen, { windows: 'winxp', because: 'the bottle is' });
        assert.notEqual(code, NO_FILE);
        assert.equal((await bottle().run(seven)).chosen.windows, 'win7', 'a new one is its own');
    });

test('a bottle saved before it kept its Windows is the one its registry was of',
    { timeout: 60_000 }, async()=>{
        for (const windows of ['winxp', 'win7', 'win10'])
        {
            const one = bottle();
            await one.run(writes('C:\\save.dat'), windows);
            delete one.saved().registry.windows;
            assert.equal((await one.run(asks('C:\\save.dat'))).chosen.windows, windows);
        }
    });
