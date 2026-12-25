/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library that is not there is said once, however often a program asks for it, and looked
 * for at every ask: put in place it loads, gone again it is said again.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { JOURNAL, countedBundle, programOf, wordsOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @typedef {import('../../../tools/fixtures/file-programs.mjs').Step} Step */

const ERROR_MOD_NOT_FOUND = 126;
const ERROR_BAD_EXE_FORMAT = 193;
const AS_DATAFILE = 2;

/** Asks, and what each answers: found or not. @param {string} name @param {number} [times] */
const asks = (name, times = 1)=>Array.from({ length: times }, ()=>(
    { call: 'LoadLibraryA', with: [{ text: name }], into: 'lib' }));
/** @type {Step[]} */
const noteError = [{ call: 'GetLastError', with: [], into: 'why' }, { note: 'why' }];
/** @param {string} from @returns {Step[]} */
const put = from=>[{ call: 'CopyFileA', with: [{ text: from }, { text: 'C:\\probe.dll' }, 0] }];
/** @type {Step[]} */
const take = [{ call: 'DeleteFileA', with: [{ text: 'C:\\probe.dll' }], into: 'gone' },
    { note: 'gone' }];

for (const [bits, options] of /** @type {[32 | 64, Record<string, any>][]} */ ([
    [32, {}], [64, {}], [32, { concurrency: 2 }]]))
{
    test(`a library asked for in vain is said once, until the answer is another: ${bits}-bit,`
        + ` ${options.concurrency ?? 1} at once`, { timeout: 120000 }, async t=>{
        const library = buildExe({ bits, dll: true, data: { word: [1, 0, 0, 0] },
            imports: { 'KERNEL32.dll': ['ExitProcess'] }, code: ()=>(bits === 64
                ? [0xb8, 1, 0, 0, 0, 0xc3] : [0xb8, 1, 0, 0, 0, 0xc2, 12, 0]) });
        const files = await countedBundle({ 'spare.bin': library,
            'text.bin': new Uint8Array(4096).fill(0x41) });
        t.after(()=>files.cleanup());
        const app = await createApp({ ...options, bundle: files.bundle,
            executable: programOf(bits, [
                // Under each spelling of one name, and as data.
                ...asks('probe.dll', 200), ...noteError, ...asks('PROBE', 200),
                { call: 'LoadLibraryExA', with: [{ text: 'probe' }, 0, AS_DATAFILE] },
                // Another name is another line.
                ...asks('other.dll', 3),
                // There, but no library: another reason.
                ...put('C:\\text.bin'), ...asks('probe.dll', 3), ...noteError, ...take,
                ...put('C:\\spare.bin'), ...asks('probe.dll'), { peek: 'lib', at: 0 },
                { call: 'FreeLibrary', with: [{ of: 'lib' }], into: 'freed' }, { note: 'freed' },
                ...take, ...asks('probe.dll', 200), ...noteError]) });
        t.after(()=>app.dispose());
        /** @type {string[]} */
        const said = [];
        app.on('library-missing', (/** @type {any} */ { name, reason })=>void said.push(
            `${name} ${reason === undefined ? 'nowhere' : 'no library'}`));
        assert.equal(await app.run({ timeoutMs: 100000 }), 0);
        const [first, unfit, gone, head, freed, goneToo, last] = /** @type {number[]} */ (
            wordsOf(await app.files.read(JOURNAL)));
        assert.deepEqual([first, unfit, gone, head & 0xffff, freed, goneToo, last],
            [ERROR_MOD_NOT_FOUND, ERROR_BAD_EXE_FORMAT, 1, 0x5a4d, 1, 1, ERROR_MOD_NOT_FOUND],
            'every ask looks: the library put there loads');
        assert.deepEqual(said, ['probe.dll nowhere', 'other.dll nowhere', 'probe.dll no library',
            'probe.dll nowhere']);
    });
}
