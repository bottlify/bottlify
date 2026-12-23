/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { allChecks, runChecks } from './run-checks.mjs';

test('a failed check stops none, and all that failed are listed in order', async()=>{
    const cwd = mkdtempSync(join(tmpdir(), 'run-checks-'));
    try
    {
        writeFileSync(join(cwd, 'slow-red.mjs'),
            "setTimeout(()=>{ console.log('first'); console.error('why'); process.exit(1); }, 200);");
        writeFileSync(join(cwd, 'red.mjs'), 'process.exit(Number(process.argv[2]));');
        writeFileSync(join(cwd, 'killed.mjs'), "process.kill(process.pid, 'SIGKILL');");
        writeFileSync(join(cwd, 'green.mjs'), "console.log('detail'); console.log('all well');");
        /** @type {string[]} */
        const said = [];
        const checks = ['slow-red.mjs', 'red.mjs 3', 'killed.mjs', 'gone.mjs', 'green.mjs']
            .map(command=>({ command, cwd }));
        assert.deepEqual(await runChecks(checks, line=>said.push(line), 2),
            ['slow-red.mjs', 'red.mjs 3', 'killed.mjs', 'gone.mjs']);
        assert.equal(said.length, checks.length);
        assert.ok(said.includes('all well'), 'a green one says its last line alone');
        assert.ok(said.some(line=>/^FAILED slow-red\.mjs\nfirst\nwhy$/.test(line)), said.join('|'));
    }
    finally
    {
        rmSync(cwd, { recursive: true, force: true });
    }
});

test('no more run at once than asked', async()=>{
    const cwd = mkdtempSync(join(tmpdir(), 'run-checks-'));
    try
    {
        // Fails if another one stands: the folder is each one's while it runs.
        writeFileSync(join(cwd, 'alone.mjs'), `import { mkdirSync, rmdirSync } from 'node:fs';
            mkdirSync('taken'); setTimeout(()=>rmdirSync('taken'), 50);`);
        const checks = Array.from({ length: 4 }, ()=>({ command: 'alone.mjs', cwd }));
        assert.deepEqual(await runChecks(checks, ()=>{}, 1), []);
        assert.notDeepEqual(await runChecks(checks, ()=>{}, 4), []);
    }
    finally
    {
        rmSync(cwd, { recursive: true, force: true });
    }
});

test('every check listed is a file, core\'s own among them, none twice', ()=>{
    const checks = allChecks();
    for (const { command, cwd } of checks)
    {
        assert.ok(existsSync(join(cwd, command.split(' ')[0])), command);
    }
    assert.ok(checks.some(check=>check.command === 'scripts/check-boundaries.mjs'));
    assert.equal(new Set(checks.map(check=>check.command)).size, checks.length);
});
