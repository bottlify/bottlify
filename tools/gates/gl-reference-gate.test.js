/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The programs of `gl-reference-gate.mjs` where no other OpenGL is: the front end in Rust takes
 * each, and the gate says it measured nothing. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { rustLanguage } from
    '../../modules/core/src/layers/graphics/opengl-core/shader-language/gate.fixture.js';
import { assembled, embedded, functions, language, lookups } from './gl-language-programs.mjs';

const WASM = new URL('../../modules/core/src/layers/graphics/opengl-core/shader-language/gate.wasm',
    import.meta.url);
/** What is not done, which a link says. */
const REFUSED = /^(between stages: array of blocks|vertex: storage block) /;

test('each program is taken, and has a name of its own', async()=>{
    const rust = await rustLanguage(readFileSync(WASM));
    const all = [...language(), ...embedded(), ...functions(), ...lookups()];
    assert.ok(all.length > 6000, `${all.length} programs`);
    const names = all.map(one=>one.name);
    assert.deepEqual(names.filter((name, k)=>names.indexOf(name) !== k), []);
    const refused = all.flatMap(({ name, stages })=>{
        const shaders = Object.entries(stages).map(([stage, text])=>(
            { stage: /** @type {any} */ (stage), sources: [text] }));
        const wrong = shaders.map(one=>rust.compile(one)).find(one=>!one.ok);
        const linked = wrong ? null : rust.link(shaders);
        const why = wrong?.log ?? (linked?.ok ? /refused: (.*)/.exec(linked.text)?.[1] : linked?.text);
        return why && !REFUSED.test(name) ? [`${name}: ${why}`] : [];
    });
    assert.deepEqual(refused, []);
});

test('assembled ones are the same by the same seed, each another by another', ()=>{
    const once = assembled(50).map(one=>JSON.stringify(one.stages));
    assert.deepEqual(assembled(50).map(one=>JSON.stringify(one.stages)), once);
    assert.equal(new Set(once).size, 100);
});

test('with no other OpenGL nothing is measured, and the gate has not passed', ()=>{
    const gate = fileURLToPath(new URL('./gl-reference-gate.mjs', import.meta.url));
    const ended = spawnSync(process.execPath, [gate, 'functions'], { encoding: 'utf8',
        env: { ...process.env, PATH: '' } });
    assert.equal(ended.status, 2);
    assert.match(ended.stdout, /^not measured/);
});
