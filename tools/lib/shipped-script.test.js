/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { shippedScript } from './shipped-script.mjs';

const build = readFileSync(new URL('../../modules/core/scripts/build.mjs', import.meta.url), 'utf8');

test('a script as shipped keeps none of the instruments a bundle leaves out', ()=>{
    // By the name the build folds away: another there, and this one would leave them all in.
    const [, name] = /** @type {RegExpExecArray} */ (/DIAGNOSTICS_OFF = .*\{ '([^']+)': 'false' \}/
        .exec(build));
    const guarded = `if (${name} !== false && ready) { note(); }`;
    assert.equal(shippedScript('/src/a.js', guarded), 'if (false !== false && ready) { note(); }');
});

test('and takes no handler\'s arguments apart, as the build does', ()=>{
    assert.match(build, /handlersOfBundle\(\)/, 'the build has this step');
    const written = shippedScript('/src/a.js', '({ handler: ([a, b])=>a - b })');
    assert.ok(!written.includes('(['), written);
    assert.equal(new Function(`return ${written}`)().handler([5, 3]), 2);
});
