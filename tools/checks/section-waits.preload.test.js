/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

const PRELOAD = new URL('./section-waits.preload.mjs', import.meta.url).href;
const SECTIONS = new URL('../../modules/core/src/system/sections.js', import.meta.url).href;

/** What a process with the guard says of `body`, run with this thread in `sections` sections.
 * @param {number} sections @param {string} body */
const guarded = (sections, body)=>spawnSync(process.execPath, ['--import', PRELOAD,
    '--input-type=module', '-e', `
        import { standing } from '${SECTIONS}';
        const word = new Int32Array(new SharedArrayBuffer(4));
        const waits = ()=>Atomics.wait(word, 0, 0, 1);
        function lockOwned(){ return waits(); }
        standing.sections = ${sections};
        ${body}`], { encoding: 'utf8' });

test('a wait inside a section is thrown at and said, though a catch hides it', ()=>{
    const { status, stdout, stderr } = guarded(1,
        'try { waits(); } catch { console.log("caught"); }');
    assert.equal(stdout, 'caught\n');
    assert.equal(status, 1);
    assert.match(stderr, /a wait for another thread inside a section/);
});

test('a wait outside every section, and one of a lock\'s, are left alone', ()=>{
    for (const [sections, body] of /** @type {[number, string][]} */ ([
        [0, 'console.log(waits())'], [1, 'console.log(lockOwned())']]))
    {
        const { status, stdout } = guarded(sections, body);
        assert.deepEqual([status, stdout], [0, 'timed-out\n'], body);
    }
});
