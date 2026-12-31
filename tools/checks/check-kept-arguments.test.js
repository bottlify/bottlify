/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { keptArguments } from './check-kept-arguments.mjs';

const FORMS = {
    plain: '(a, b) => { a = a.length; await pause(b); }',
    default: '(a, b = null) => { a = a.length; await pause(b); }',
    rest: '(a, ...b) => { a = a.length; await pause(b); }',
    pattern: '(a, { b }) => { a = a.length; await pause(b); }',
    asks: 'function(a){ a = a.length; await pause(arguments[1]); }',
};

test('a parameter let go of in vain is told, and one that goes is not', ()=>{
    const told = (/** @type {string} */ form)=>keptArguments(`const f = async ${form};`).length;
    assert.deepEqual(Object.values(FORMS).map(told), [0, 1, 1, 1, 1]);
    assert.equal(told('(a, b = null) => { await b; a = null; }'), 0, 'no wait comes after');
    assert.equal(told('(a, b = null) => { const c = a; await c; }'), 0);
    assert.equal(keptArguments('const f = (a, b = null) => { a = b; };').length, 0,
        'waits for none');
});

test('V8 keeps what the check says it keeps, and lets the plain one go', ()=>{
    const script = `const pause = () => new Promise(done => setTimeout(done, 50));
        const said = [];
        for (const form of ${JSON.stringify(Object.values(FORMS))})
        {
            const run = eval('(async ' + form + ')');
            let held;
            const big = () => {
                const made = { length: 1, room: new Uint8Array(1e6) };
                held = new WeakRef(made);
                return made;
            };
            const done = run(big(), {});
            await new Promise(done => setTimeout(done, 1));
            gc();
            said.push(held.deref() === undefined ? 0 : 1);
            await done;
        }
        console.log(JSON.stringify(said));`;
    const { stdout, stderr } = spawnSync(process.execPath, ['--expose-gc', '--input-type=module',
        '-e', script], { encoding: 'utf8' });
    assert.equal(stdout.trim(), '[0,1,1,1,1]', stderr);
});
