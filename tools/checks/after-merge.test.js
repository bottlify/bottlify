/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BASELINES, DERIVED, JUDGED, afterMerge, changes, heldTo, mergeAllowed }
    from './after-merge.mjs';
import { REPO_ROOT } from '../lib/common.mjs';

test('two sides\' allowances are merged by what each changed', ()=>{
    const base = { a: 3, b: 2, gone: 1, both: 5, why: { count: 1, reason: 'x' }, list: ['p', 'q'] };
    assert.deepEqual(mergeAllowed(base,
        { a: 2, b: 2, both: 4, why: { count: 2, reason: 'x' }, list: ['q', 'r'], ours: 1 },
        { a: 3, b: 4, gone: 1, both: 6, why: { count: 2, reason: 'y' }, list: ['p', 'q', 's'] }),
    { a: 2, b: 4, both: 5, why: { count: 3, reason: 'y' }, list: ['q', 'r', 's'], ours: 1 });
    assert.equal(mergeAllowed(3, 2, 2), 1, 'each side took one out');
    assert.equal(mergeAllowed(1, 0, 0), undefined);
});

test('what is found is held to what is allowed, and the rest told', ()=>{
    /** @type {string[]} */
    const over = [];
    assert.deepEqual(heldTo({ about: 't', files: { a: 1, b: 3, c: { x: 1 } } },
        { about: 't', files: { a: 2, b: 2 } }, over), { about: 't', files: { a: 1, b: 2 } });
    assert.deepEqual(over, ['files b: 3, allowed 2', 'files c x: 1, allowed 0']);
    assert.deepEqual(heldTo(['a', 'n'], ['a', 'b'], over), ['a']);
    assert.equal(over.at(-1), 'n');
    assert.deepEqual(changes({ a: 1, f: { b: 2 } }, { a: 1, f: { c: 1 } }),
        ['f b: 2 -> none', 'f c: none -> 1']);
});

test('every generated file of the checks is known: made, lowered or a person\'s', ()=>{
    const files = execFileSync('git', ['ls-files', 'tools/checks/*.json'],
        { cwd: REPO_ROOT, encoding: 'utf8' }).split('\n').filter(Boolean);
    assert.deepEqual([...Object.keys(BASELINES), ...Object.keys(JUDGED)].sort(), files);
    for (const script of [...DERIVED.map(({ make })=>make.split(' ')[0]),
        ...Object.values(BASELINES)])
    {
        assert.ok(existsSync(join(REPO_ROOT, script)), script);
    }
});

/**
 * A repository whose two branches both changed `code.txt` (a letter a defect, `x`), its count
 * in `base.json` and a page made from it, merged up to the conflicts. An `r` in the code is what
 * its place is in renamed, which the check allows, as it goes by how many there are.
 *
 * @param {import('node:test').TestContext} t @param {string} merged  the code as resolved
 * @param {boolean} [beside]  merged in a second working tree of the repository
 * @param {string} [mine]  the code of this side
 */
function conflicted(t, merged, beside = false, mine = 'x-main'){
    const made = mkdtempSync(join(tmpdir(), 'after-merge-'));
    let root = made;
    t.after(()=>rmSync(made, { recursive: true, force: true }));
    const git = (/** @type {string[]} */ ...args)=>execFileSync('git', ['-c', 'user.name=t', '-c',
        'user.email=t@t', '-c', 'commit.gpgsign=false', ...args],
    { cwd: root, encoding: 'utf8', stdio: 'pipe' });
    const put = (/** @type {string} */ code, /** @type {number} */ count)=>{
        writeFileSync(join(root, 'code.txt'), code);
        writeFileSync(join(root, 'base.json'), `${JSON.stringify({ code: count }, null, 1)}\n`);
        writeFileSync(join(root, 'page.md'), `made of ${code}`);
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(root, 'count.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
        const text = readFileSync('code.txt', 'utf8');
        const count = [...text].filter(one=>one === 'x').length;
        const sum = Object.values(JSON.parse(readFileSync('base.json', 'utf8')))
            .reduce((all, one)=>all + one, 0);
        console.log(count);
        if (process.argv.includes('--write'))
        {
            writeFileSync('base.json', JSON.stringify(
                { [text.includes('r') ? 'renamed' : 'code']: count }, null, 1) + '\\n');
        }
        else
        {
            process.exitCode = count > sum ? 1 : 0;
        }`);
    writeFileSync(join(root, 'page.mjs'), `import { readFileSync, writeFileSync } from 'node:fs';
        writeFileSync('page.md', 'made of ' + readFileSync('code.txt', 'utf8'));
        console.log('page');`);
    put('xxx', 3);
    git('add', '.');
    git('commit', '-qm', 'base');
    git('checkout', '-qb', 'other');
    put('xx-other', 2);
    git('commit', '-qam', 'other');
    git('checkout', '-q', 'main');
    put(mine, [...mine].filter(one=>one === 'x').length);
    git('commit', '-qam', 'main');
    if (beside)
    {
        git('worktree', 'add', '-q', '-b', 'beside', 'beside');
        root = join(root, 'beside');
    }
    assert.throws(()=>git('merge', 'other'));
    writeFileSync(join(root, 'code.txt'), merged);
    /** @type {string[]} */
    const said = [];
    const run = ()=>afterMerge(line=>said.push(line), { root,
        derived: [{ files: /^page\.md$/, make: 'page.mjs' }],
        baselines: { 'base.json': 'count.mjs', 'retired.json': 'gone.mjs' }, judged: {} });
    return { root, git, run, said };
}

test('conflicts in generated files are gone once the sources\' are', async t=>{
    const { root, git, run, said } = conflicted(t, '--');
    assert.equal(await run(), false, 'the code is still in conflict');
    assert.match(said.join('\n'), /resolve these first.*\n {2}code\.txt$/);
    git('add', 'code.txt');
    assert.equal(await run(), true, said.join('\n'));
    assert.equal(readFileSync(join(root, 'page.md'), 'utf8'), 'made of --');
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'base.json'), 'utf8')), { code: 0 });
    assert.equal(git('diff', '--name-only', '--diff-filter=U'), '');
    assert.ok(said.some(line=>line.includes('code: 1 -> 0')), said.join('\n'));
});

test('a merge open in a second working tree is seen, whose git directory lies elsewhere', async t=>{
    const { git, run, said } = conflicted(t, '--', true);
    git('add', 'code.txt');
    assert.equal(await run(), true, said.join('\n'));
    assert.ok(said.some(line=>line.includes('against HEAD')
        && !line.includes('HEAD^1')), said.join('\n'));
});

test('a defect the merge brought back is not written into the baseline', async t=>{
    // Of three, one side took two out and the other one: none is allowed, and one is there.
    const { root, git, run, said } = conflicted(t, 'x');
    git('add', 'code.txt');
    assert.equal(await run(), false);
    assert.deepEqual(JSON.parse(readFileSync(join(root, 'base.json'), 'utf8')), {});
    assert.match(said.join('\n'), /MORE THAN BOTH SIDES ALLOW, left red:\n {2}code: 1, allowed 0/);
    assert.equal(git('diff', '--name-only', '--diff-filter=U').trim(), 'base.json');
});

test('a place in what a side renamed is kept, as the check has it, and one more is not', async t=>{
    // Both sides have two, by the old name.
    const one = conflicted(t, 'xxr', false, 'xx-main');
    one.git('add', 'code.txt');
    assert.equal(await one.run(), true, one.said.join('\n'));
    const kept = readFileSync(join(one.root, 'base.json'), 'utf8');
    assert.deepEqual(JSON.parse(kept), { renamed: 2 });
    const two = conflicted(t, 'xxxr', false, 'xx-main');
    two.git('add', 'code.txt');
    assert.equal(await two.run(), false);
    assert.match(two.said.join('\n'), /left red:\n {2}renamed: 3, allowed 0/);
});

test('after the merge is committed it still knows both sides; with no merge it says so',
    async t=>{
        const { git, run, said } = conflicted(t, '--');
        git('add', '.');
        git('commit', '-qm', 'merged');
        assert.equal(await run(), true, said.join('\n'));
        git('commit', '-qam', 'made');
        assert.equal(await run(), false);
        assert.match(String(said.at(-1)), /no merge is open/);
    });
