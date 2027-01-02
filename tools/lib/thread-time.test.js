/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REPO_ROOT } from './common.mjs';
import {
    SLEEPS, SPINS, describeThreadTime, describeWork, threadTime, workOf,
} from './thread-time.mjs';

const BELL = 'http://127.0.0.1:1/packages/@bottlify/cellar/src/bell.js';
/** A profile of functions one under another, `ms` in the last of each. @param {[any[], number][]} of */
function profileOf(of){
    const nodes = [{ id: 1, callFrame: { functionName: '(root)', url: '', lineNumber: -1 },
        children: /** @type {number[]} */ ([]) }];
    const samples = [];
    const timeDeltas = [];
    for (const [stack, ms] of of)
    {
        let above = nodes[0];
        for (const [functionName, url, line = 0] of stack)
        {
            const node = { id: nodes.length + 1, callFrame: { functionName, url, lineNumber: line },
                children: [] };
            above.children.push(node.id);
            nodes.push(node);
            above = node;
        }
        samples.push(above.id);
        timeDeltas.push(ms * 1000);
    }
    return { nodes, samples, timeDeltas };
}

test('a thread\'s time is told apart: work, a spin, a sleep, nothing to do', ()=>{
    const time = threadTime(profileOf([
        [[['(idle)', '']], 500], [[['(garbage collector)', '']], 20],
        [[['frame', 'http://x/src/turn.js', 9], ['waitFor', BELL]], 200],
        [[['frame', 'http://x/src/turn.js', 9], ['waitFor', BELL], ['sleepFor', BELL],
            ['sleepIn', BELL]], 180],
        [[['r00401000', 'wasm://wasm/1']], 90], [[['waitFor', 'http://x/src/other.js']], 10]]));
    assert.deepEqual(time.kinds, { work: 100, spin: 200, asleep: 180, idle: 500, gc: 20 });
    assert.equal(describeThreadTime(time), 'WORK 10.0 %, garbage collector 2.0 %, waiting in a spin'
        + ' 20.0 % (frame turn.js:10 20.0 %), asleep in a wait 18.0 % (frame turn.js:10 18.0 %),'
        + ' idle 50.0 %');
});

test('a profile that cannot tell a wait says so, and none is no work', ()=>{
    assert.match(describeThreadTime(threadTime(profileOf([[[['a', 'http://x/core.js']], 5]]))),
        /^WORK 100\.0 %.*the page is built and its spins and sleeps are under WORK$/);
    assert.equal(describeThreadTime(threadTime(profileOf([]))), 'not measured: no samples');
});

/** Every function of the sources that sleeps on a word, `name file`. @param {string} folder */
function sleepersIn(folder){
    const found = [];
    for (const file of readdirSync(folder, { recursive: true, encoding: 'utf8' }))
    {
        if (!file.endsWith('.js') || /\.(test|itest|fixture|x86)\.js$/.test(file))
        {
            continue;
        }
        let name = '';
        for (const line of readFileSync(join(folder, file), 'utf8').split('\n'))
        {
            name = /^\s*(?:export )?(?:async )?(?:function (\w+)|const (\w+) = (?:async )?[\w(].*=>|(\w+)\(.*\)\{$)/
                .exec(line)?.slice(1).find(Boolean) ?? name;
            if (/^\s*[^*/]*Atomics\.wait\(/.test(line))
            {
                found.push(`${name} ${basename(file)}`);
            }
        }
    }
    return found;
}

test('every function that sleeps on a word is known by its name', ()=>{
    const cellar = dirname(fileURLToPath(import.meta.resolve('@bottlify/cellar')));
    const sources = [join(cellar, '../src'), join(REPO_ROOT, 'modules/core/src'),
        join(REPO_ROOT, 'modules/cork/src')];
    assert.deepEqual(new Set(sources.flatMap(sleepersIn)), SLEEPS);
    const bell = readFileSync(join(cellar, '../src/bell.js'), 'utf8');
    for (const spin of SPINS)
    {
        assert.ok(bell.includes(`function ${spin.split(' ')[0]}(`), `${spin} is there`);
    }
});

test('work is told apart: ours with the language\'s it called, wasm, the browser\'s', ()=>{
    const ours = ['walk', 'http://x/modules/core/src/layers/graphics/walk.js?v=1', 9];
    const profile = profileOf([
        [[['(idle)', '']], 100], [[['(garbage collector)', '']], 10], [[['(program)', '']], 20],
        [[ours], 30], [[ours, ['set', '']], 5], [[ours, ['get', ''], ['next', '']], 5],
        [[ours, ['load', '']], 7], [[ours, ['writeBuffer', '']], 13],
        [[ours, ['wasm-to-js', '']], 3], [[['r00401000', 'wasm://wasm/1']], 150],
        [[['wasm-function[12]', 'http://x/modules/core/src/renderer.wasm']], 50],
        [[ours, ['writeBuffer', 'http://x/modules/core/src/fake-device.fixture.js']], 2],
        [[['small', 'http://x/cellar/src/bell.js', 4]], 1], [[ours, ['somethingNew', '']], 4]]);
    const { parts, apis, ours: listed, unknown, built } = workOf(profile);
    assert.deepEqual(parts, { wasm: 200, ours: 41, crossing: 3, api: 20, standIn: 2, unknown: 4,
        native: 20 });
    assert.deepEqual(apis, { Atomics: 7, WebGPU: 13 });
    assert.deepEqual(listed, [{ site: 'walk modules/core/src/layers/graphics/walk.js:10', ms: 40 },
        { site: 'small cellar/src/bell.js:5', ms: 1 }]);
    assert.deepEqual(unknown, [{ site: 'somethingNew', ms: 4 }]);
    assert.equal(built, false);
    const [head, ...lines] = describeWork(profile);
    assert.match(head, /^OUR JAVASCRIPT 10\.3 %, wasm 50\.0 %, .*WebGPU 3\.3 %, Atomics 1\.8 %/);
    // All the parts and the waits are the whole of its time.
    const all = [...head.replace(/\(.*?\)/, '').matchAll(/([\d.]+) %/g)].reduce((sum, [, one])=>
        sum + Number(one), 0);
    assert.ok(Math.abs(all - 100) < 0.6, `${all}`);
    assert.deepEqual(lines, ['  not told apart: somethingNew 1.0 %',
        '   10.0 % walk modules/core/src/layers/graphics/walk.js:10']);
});

test('a built page\'s work says that its names are the build\'s, and no samples are not measured',
    ()=>{
        assert.match(describeWork(profileOf([[[['a', 'http://x/core.js']], 5]])).join(' '),
            /built files/);
        assert.deepEqual(describeWork(profileOf([])), ['not measured: no samples']);
    });
