/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A run of test files goes on past a failing test and past a file whose
 * process dies, and ends saying each failure with its place and cause.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fitting, runTests } from './test-run.mjs';

const ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));

test('a failure is said with its place, a dead file is said, and the run reaches its end', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        const write = (/** @type {string} */ name, /** @type {string[]} */ lines)=>{
            const file = join(dir, name);
            writeFileSync(file, [`import { test } from 'node:test';`, ...lines].join('\n'));
            return file;
        };
        const files = [
            write('a.test.js', [`test('passes', ()=>{});`]),
            write('b.test.js', [`test('fails here', ()=>{ throw new Error('the reason'); });`]),
            write('c.test.js', [`test('kills its process', ()=>{ process.exit(9); });`]),
            write('d.test.js', [`test('still runs', ()=>{});`,
                `test('left', { skip: 'why' }, ()=>{});`]),
        ];
        const statusFile = join(dir, 'status.txt');
        const state = runTests({ files, cwd: ROOT, statusFile, stage: 'sample' });
        assert.equal(state.done.length, 4, 'every file reached');
        assert.equal(state.pass, 2);
        assert.equal(state.skipped, 1, 'a test left out is not one that passed');
        assert.ok(state.failures.some(line=>/b\.test\.js:2 fails here - the reason/.test(line)),
            state.failures.join('\n'));
        assert.ok(state.failures.some(line=>/c\.test\.js:\? the file itself - .*\(exit 9\)/.test(line)),
            state.failures.join('\n'));
        assert.equal(state.failures.length, 2, 'each said once');
        assert.match(readFileSync(statusFile, 'utf8'), /4\/4 files/);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a failure is shown whole, with what its file printed; a passing file prints nothing', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        writeFileSync(join(dir, 'a.test.js'), `import { test } from 'node:test';
            import assert from 'node:assert/strict';
            test('compares', ()=>{ console.log('seen on the way');
                assert.deepEqual({ kept: 1, offset: 917512 }, { kept: 1, offset: 8 }); });`);
        writeFileSync(join(dir, 'b.test.js'), `import { test } from 'node:test';
            test('passes', ()=>{ console.log('of no use'); });`);
        const runner = pathToFileURL(join(ROOT, 'tools/lib/test-run.mjs')).href;
        const { stderr } = spawnSync(process.execPath, ['--input-type=module', '-e',
            `import { runTests } from ${JSON.stringify(runner)};
            runTests({ files: ['a.test.js', 'b.test.js'], cwd: ${JSON.stringify(dir)},
                statusFile: 'status.txt', stage: 'sample' });`], { cwd: dir, encoding: 'utf8' });
        assert.match(stderr, /FAIL a\.test\.js:3 compares/);
        assert.match(stderr, /\+ +offset: 917512[^]*- +offset: 8/, stderr);
        assert.match(stderr, /printed by a\.test\.js:\nseen on the way/);
        assert.doesNotMatch(stderr, /of no use/);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a runner is given the files its command line holds, one at least', ()=>{
    assert.deepEqual(fitting(['aaaa', 'bbbb', 'cccc'], 14), ['aaaa', 'bbbb']);
    assert.deepEqual(fitting(['aaaa', 'bbbb'], 100), ['aaaa', 'bbbb']);
    assert.deepEqual(fitting(['aaaaaaaa', 'b'], 3), ['aaaaaaaa']);
});

test('a test past its limit has its process ended, is said with its name, and the run goes on',
    ()=>{
        const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
        try
        {
            const write = (/** @type {string} */ name, /** @type {string[]} */ lines)=>{
                const file = join(dir, name);
                writeFileSync(file, [`import { test } from 'node:test';`, ...lines].join('\n'));
                return file;
            };
            // A wait nothing wakes holds the file's thread, so no timer inside it can end it.
            const files = [
                write('a.test.js', [`test('fails first', ()=>{ throw new Error('no'); });`,
                    `test('waits for ever', async()=>{`,
                    // What was reported before it is out by then.
                    `    await new Promise(done=>setTimeout(done, 200));`,
                    `    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0); });`]),
                write('b.test.js', [`test('still runs', ()=>{});`]),
            ];
            // A run that waited on the hung file would never return: that it does, and says
            // the file ran past its limit, is the proof.
            const state = runTests({ files, cwd: ROOT, statusFile: join(dir, 'status.txt'),
                stage: 'sample', limitMs: 3000 });
            assert.equal(state.done.length, 2, 'every file reached');
            assert.equal(state.pass, 1);
            assert.ok(state.failures.some(line=>/a\.test\.js:3 waits for ever - ran past 3 s/
                .test(line)), state.failures.join('\n'));
            assert.equal(state.failures.length, 2, 'the failure before it, and it, each said once');
        }
        finally
        {
            rmSync(dir, { recursive: true, force: true });
        }
    });

test('a file at work is not silent though a slow file before it holds its report back', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        const wait = (/** @type {number} */ ms)=>`()=>new Promise(done=>setTimeout(done, ${ms}))`;
        const tests = (/** @type {string} */ name, /** @type {number} */ count)=>writeFileSync(
            join(dir, name), [`import { test } from 'node:test';`, ...Array.from({ length: count },
                (_, k)=>`test('part ${k}', ${wait(700)});`)].join('\n'));
        // Both longer than the limit in all, no test of either anywhere near it.
        tests('a.test.js', 8);
        tests('b.test.js', 7);
        const state = runTests({ files: ['a.test.js', 'b.test.js'], cwd: dir, concurrency: 2,
            statusFile: join(dir, 'status.txt'), stage: 'sample', limitMs: 3000 });
        assert.deepEqual([state.pass, state.failures], [15, []]);
        assert.ok(state.done.every(([, ms])=>ms > 4000), 'each file\'s own time is known');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a file whose tests never let its loop turn is heard after each of them', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        // As the corpus runs: hundreds of seconds of work with nothing awaited.
        writeFileSync(join(dir, 'a.test.js'), `import { test } from 'node:test';
            const work = ()=>{ const end = Date.now() + 700; while (Date.now() < end); };
            for (let k = 0; k < 8; k++) test('part ' + k, work);`);
        const state = runTests({ files: ['a.test.js'], cwd: dir,
            statusFile: join(dir, 'status.txt'), stage: 'sample', limitMs: 3000 });
        assert.deepEqual([state.pass, state.failures], [8, []]);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('tests a helper declares are those of the file that runs them', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        writeFileSync(join(dir, 'helper.js'), `import { test } from 'node:test';
            export const parts = count=>{
                for (let k = 0; k < count; k++)
                    test('part ' + k, ()=>new Promise(done=>setTimeout(done, 700)));
                test('fails', ()=>{ throw new Error('the reason'); });
            };`);
        writeFileSync(join(dir, 'a.test.js'),
            `import { parts } from './helper.js'; parts(8);`);
        writeFileSync(join(dir, 'package.json'), '{ "type": "module" }');
        const state = runTests({ files: ['a.test.js'], cwd: dir,
            statusFile: join(dir, 'status.txt'), stage: 'sample', limitMs: 3000 });
        assert.deepEqual([state.pass, state.failures],
            [8, ['FAIL helper.js:5 fails (run by a.test.js) - the reason']]);
        assert.deepEqual(state.done.map(([file])=>file), [join(dir, 'a.test.js')]);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('what a test\'s after hook holds is let go once it has run', ()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        // One group, as a file's cases are, and hooks at both levels.
        writeFileSync(join(dir, 'a.test.js'), `import { test } from 'node:test';
            import assert from 'node:assert/strict';
            const made = [];
            let ran = 0;
            const one = t=>{
                const engine = { bytes: new Uint8Array(1000), dispose(){ ran++; } };
                made.push(new WeakRef(engine));
                t.after(()=>engine.dispose());
            };
            test('alone', one);
            test('group', async group=>{
                for (let k = 0; k < 5; k++) await group.test('case ' + k, one);
                // A reference taken this turn is held until the next.
                await new Promise(done=>setTimeout(done, 20));
                globalThis.gc();
                assert.equal(ran, 6);
                assert.equal(made.filter(ref=>ref.deref() !== undefined).length, 0);
            });`);
        const state = runTests({ files: ['a.test.js'], cwd: dir, nodeArgs: ['--expose-gc'],
            statusFile: join(dir, 'status.txt'), stage: 'sample' });
        assert.deepEqual([state.pass, state.failures], [7, []]);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('two runs at once over one status file each answer for their own tests', async()=>{
    const dir = mkdtempSync(join(tmpdir(), 'test-run-'));
    try
    {
        const runner = pathToFileURL(join(ROOT, 'tools/lib/test-run.mjs')).href;
        const answers = await Promise.all([1, 3].map(async count=>{
            writeFileSync(join(dir, `${count}.test.js`), `import { test } from 'node:test';
                for (let k = 0; k < ${count}; k++)
                    test('part ' + k, ()=>new Promise(done=>setTimeout(done, 300)));`);
            const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module',
                '-e', `import { runTests } from ${JSON.stringify(runner)};
                console.log(JSON.stringify(runTests({ files: ['${count}.test.js'], cwd: '.',
                    statusFile: 'status.txt', stage: 'sample' })));`], { cwd: dir });
            const state = JSON.parse(stdout);
            return [state.pass, state.done.length];
        }));
        assert.deepEqual(answers, [[1, 1], [3, 1]]);
        assert.deepEqual(readdirSync(dir).filter(name=>name.endsWith('.json')), [], 'none left');
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a failure whose cause has no prototype is said, and the run goes on', async()=>{
    const { default: progress } = await import('./test-progress.mjs');
    // As one arrives from a test's process that was handed a value no class of which it knows.
    const cause = Object.assign(Object.create(null), { code: 'ERR_ASSERTION', actual: 1 });
    const said = [];
    for await (const text of progress((async function* (){
        yield { type: 'test:complete', data: { name: 'one', file: '/a.test.js', line: 3, nesting: 0,
            details: { passed: false, error: { cause } } } };
    })()))
    {
        said.push(text);
    }
    assert.match(said.join(''), /FAIL .*a\.test\.js:3 one - .*(null prototype|ERR_ASSERTION)/);
});
