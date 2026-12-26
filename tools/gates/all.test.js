/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GATES, NOT_GATES, listProblems, runGate, tableOf } from './all.mjs';

const { scripts } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

test('every cdp script is a gate of the list or named as none, and none is listed that is not',
    ()=>{
        assert.deepEqual(listProblems(scripts), []);
        assert.match(listProblems({ ...scripts, 'cdp:new': 'node x.mjs' }).join('\n'),
            /^cdp:new is in no list/);
        assert.match(listProblems(Object.fromEntries(Object.entries(scripts)
            .filter(([name])=>name !== 'cdp:sound'))).join('\n'), /^tools\/gates\/all.mjs lists cdp:sound, which/);
        assert.ok(Object.values(NOT_GATES).every(why=>why.length > 0));
    });

test('the gates CI runs are of the list, with what it gives them', ()=>{
    const ci = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const run = [...ci.matchAll(/npm run cdp:([\w-]+)(?: -- (.*))?$/gm)];
    assert.ok(run.length > 0);
    for (const [, name, args = ''] of run)
    {
        const gate = GATES.find(one=>one.name === name);
        assert.equal((gate?.args ?? []).join(' '), args.trim(), name);
        assert.ok(gate, `cdp:${name}`);
    }
});

test('a gate passes, fails, or is ended past its time with what it opened', async()=>{
    const node = process.execPath;
    assert.equal((await runGate('a', [node, '-e', ''], 60)).end, 'passed');
    const failed = await runGate('b', [node, '-e', 'console.error("why"); process.exit(3)'], 60);
    assert.deepEqual([failed.end, failed.last], ['FAILED', ['why']]);
    assert.equal((await runGate('c', ['/no/such/program'], 60)).end, 'FAILED');
    // It opens a process that would hold the pipe open for a minute more.
    const hung = await runGate('d', [node, '-e', `const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 60000)'], { stdio: 'inherit' });
        setInterval(()=>{}, 1000);`], 1);
    assert.equal(hung.end, 'TIMED OUT');
    assert.ok(hung.seconds < 30, `${hung.seconds} s`);
    assert.match(tableOf([failed, hung]).at(-1) ?? '', /^2 run, 2 not passed/);
});
