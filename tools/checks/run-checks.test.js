/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CHECKS, ELSEWHERE, runChecks } from './run-checks.mjs';
import { REPO_ROOT } from '../lib/common.mjs';

test('every check in the tree is run, or is said to run elsewhere', ()=>{
    // With what is not added to git yet: a check just written is one too.
    const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', 'tools/checks',
        'modules/*/scripts/**'], { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n')
        .filter(file=>/\/check-[^/]*\.mjs$/.test(file));
    assert.ok(files.length > 40, `${files.length} checks found`);
    const run = new Set(CHECKS.map(check=>check.split(' ')[0]));
    assert.deepEqual(files.filter(file=>!run.has(file) && !(file in ELSEWHERE)), [],
        'in neither CHECKS nor ELSEWHERE');
    assert.deepEqual(Object.keys(ELSEWHERE).filter(file=>run.has(file) || !files.includes(file)),
        []);
    assert.equal(new Set(CHECKS).size, CHECKS.length);
});

test('every check runs whatever the others say, and each red is told', async t=>{
    const root = mkdtempSync(join(tmpdir(), 'run-checks-'));
    t.after(()=>rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'modules/one/scripts'), { recursive: true });
    /** @type {Record<string, string>} */
    const scripts = {
        'red.mjs': 'console.error("two offences"); process.exit(1);',
        'good.mjs': 'console.log("looked at", process.argv[2]);',
        'silent.mjs': '',
        'killed.mjs': 'console.log("half"); process.kill(process.pid, "SIGKILL");',
        'modules/one/scripts/where.mjs': 'console.log(process.cwd());',
    };
    for (const [name, text] of Object.entries(scripts))
    {
        writeFileSync(join(root, name), text);
    }
    const checks = ['red.mjs', 'gone.mjs', 'killed.mjs', 'silent.mjs', 'good.mjs --all',
        'modules/one/scripts/where.mjs'];
    /** @type {string[]} */
    const ended = [];
    for (const jobs of [1, 3])
    {
        ended.length = 0;
        const outcomes = await runChecks(checks, jobs, ({ check })=>void ended.push(check), root);
        assert.deepEqual([...ended].sort(), [...checks].sort());
        assert.deepEqual(outcomes.map(({ failed })=>failed), ['exit code 1', 'exit code 1',
            'ended by SIGKILL', 'said nothing of what it looked at', null, null]);
        assert.equal(outcomes[0].said, 'two offences');
        assert.equal(outcomes[4].said, 'looked at --all');
        assert.match(outcomes[5].said, /modules.one$/);
    }
});
