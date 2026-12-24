/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { NEEDED, cellarStanding, refuseWrongCellar } from './cellar-commit.mjs';

/**
 * A Cellar of three commits and a tree that needs the second, in a folder of their own.
 *
 * @param {import('node:test').TestContext} t
 */
function trees(t){
    const folder = mkdtempSync(join(tmpdir(), 'cellar-commit-'));
    t.after(()=>rmSync(folder, { recursive: true, force: true }));
    const cellar = join(folder, 'cellar');
    const root = join(folder, 'tree');
    mkdirSync(cellar);
    mkdirSync(join(root, 'node_modules/@bottlify'), { recursive: true });
    mkdirSync(join(root, 'tools/checks'), { recursive: true });
    const env = Object.fromEntries(Object.entries(process.env)
        .filter(([name])=>!name.startsWith('GIT_')));
    /** @param {string[]} args */
    const git = (...args)=>execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t',
        '-c', 'commit.gpgsign=false', ...args], { cwd: cellar, env, encoding: 'utf8' }).trim();
    git('init', '-q');
    const commits = ['one', 'two', 'three'].map(word=>{
        writeFileSync(join(cellar, 'package.json'), `{ "version": "2.0.0", "at": "${word}" }`);
        git('add', '.');
        git('commit', '-q', '-m', word);
        return git('rev-parse', '--short', 'HEAD');
    });
    const installed = join(root, 'node_modules/@bottlify/cellar');
    /** @param {Record<string, string>} needed */
    const need = needed=>writeFileSync(join(root, NEEDED), JSON.stringify(needed));
    need({ commit: commits[1], needs: 'the second word' });
    return { cellar, root, git, commits, installed, need,
        link: (to = cellar)=>symlinkSync(to, installed, 'junction') };
}

test('a linked Cellar is right at the commit needed, and past it, and says which', t=>{
    const { root, git, commits, link } = trees(t);
    link();
    assert.deepEqual(cellarStanding({ root }), { state: 'right',
        line: `Cellar: ${commits[2]}, a descendant of ${commits[1]}, which is needed` });
    git('checkout', '-q', commits[1]);
    assert.deepEqual(cellarStanding({ root }), { state: 'right',
        line: `Cellar: ${commits[1]}, as needed` });
});

test('one before it, beside it, or that never saw it is wrong, both named', t=>{
    const { root, git, commits, link, need } = trees(t);
    link();
    git('checkout', '-q', commits[0]);
    let { state, line } = cellarStanding({ root });
    assert.equal(state, 'wrong');
    assert.match(line, new RegExp(`${commits[0]} is linked, ${commits[1]} is needed .the second`));
    git('commit', '-q', '--allow-empty', '-m', 'beside');
    assert.equal(cellarStanding({ root }).state, 'wrong');
    git('checkout', '-q', commits[2]);
    need({ commit: 'abcdef1', needs: 'a word not fetched' });
    ({ state, line } = cellarStanding({ root }));
    assert.equal(state, 'wrong');
    assert.match(line, new RegExp(`${commits[2]} is linked, abcdef1 is needed`));
});

test('a linked tree with a file changed or new is wrong, though its commit is right', t=>{
    const { cellar, root, commits, link } = trees(t);
    link();
    writeFileSync(join(cellar, 'new.js'), '');
    const { state, line } = cellarStanding({ root });
    assert.equal(state, 'wrong');
    assert.match(line, new RegExp(`${commits[2]} is linked with 1 changed or new files`));
});

test('npm\'s is right by the version alone, once the file names it', t=>{
    const { root, commits, installed, need } = trees(t);
    mkdirSync(installed);
    writeFileSync(join(installed, 'package.json'), '{ "version": "2.0.0" }');
    const { state, line } = cellarStanding({ root });
    assert.equal(state, 'wrong');
    assert.match(line, new RegExp(`commit ${commits[1]} is needed, npm's 2.0.0 has it not`));
    need({ commit: commits[1], needs: 'the second word', version: '2.0.1' });
    assert.equal(cellarStanding({ root }).state, 'wrong');
    need({ commit: commits[1], needs: 'the second word', version: '2.0.0' });
    assert.deepEqual(cellarStanding({ root }), { state: 'right',
        line: 'Cellar: npm\'s 2.0.0, as needed' });
});

test('no Cellar is wrong; no git, or a linked folder that is no repository, is not measured', t=>{
    const { cellar, root, link } = trees(t);
    assert.equal(cellarStanding({ root }).state, 'wrong');
    link();
    assert.equal(cellarStanding({ root, git: join(root, 'no-git-here') }).state, 'not measured');
    rmSync(join(cellar, '.git'), { recursive: true, force: true });
    const { state, line } = cellarStanding({ root });
    assert.equal(state, 'not measured');
    assert.match(line, /no git tree of its own/);
});

test('a build over another Cellar is refused by its line, and one that cannot tell says so', ()=>{
    const line = 'Cellar: aaaaaaa is linked, bbbbbbb is needed';
    assert.throws(()=>refuseWrongCellar({ state: 'wrong', line }, assert.fail),
        /not built: Cellar: aaaaaaa is linked, bbbbbbb is needed/);
    /** @type {string[]} */
    const said = [];
    refuseWrongCellar({ state: 'right', line }, text=>said.push(text));
    assert.deepEqual(said, []);
    refuseWrongCellar({ state: 'not measured', line }, text=>said.push(text));
    assert.match(said.join(), /^!!! .*aaaaaaa is linked/);
});
