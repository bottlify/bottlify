/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gunzipSync } from 'node:zlib';
import { REPO_ROOT } from '../lib/common.mjs';
import { report, series } from './gl-core-stand.mjs';
import { countRing } from './gl-core-play.mjs';
import { GL_COMMANDS, RING_KEPT } from '../../modules/core/src/layers/graphics/opengl/commands.js';

test('a kept draw ends at its cut even if its indices are absent', ()=>{
    const words = new Uint32Array([0, GL_COMMANDS.commandSlot('glDrawElements'), 36,
        4, 3, 5125, 0, GL_COMMANDS.commandSlot('glEnable'), 12, 0]);
    const pieces = { records: new Uint8Array(words.buffer), base: 4, cuts: [0, 24, 24, 36],
        cutsAt: 0, marks: [RING_KEPT, 0], marksAt: 0, count: 2 };
    const calls = /** @type {string[]} */ ([]);
    countRing(pieces, name=>calls.push(name));
    assert.deepEqual(calls, ['glDrawElements', 'glEnable']);
    words[8] = 0;
    assert.throws(()=>countRing(pieces, ()=>{}), /unrecognised/);
});

test('the denominator is a GL draw, and the digest and quiet counters are independent gates', ()=>{
    const check = { mode: 'verify', calls: { glDrawElements: 2, glDrawBuffer: 8 },
        digests: ['a'], uploads: ['b'], counts: [{ draws: 4, bindGroups: 3,
            writes: 1, written: 64, texels: 0 }] };
    const timed = { ...check, mode: 'time', ms: 1 };
    const result = report([check, check, timed]);
    assert.equal(result.usPerGLDraw?.median, 500);
    assert.equal(result.sampledGraphicsBytesPerFrame, null);
    assert.throws(()=>report([check, { ...check, digests: ['x'] }]), /command stream/);
    assert.throws(()=>report([check, check, { ...timed, counts: [] }]), /counters/);
    assert.deepEqual(series([4, 1, 2, 9]), { values: [4, 1, 2, 9], median: 3, min: 1, max: 9 });
});

test('seeded GL errors and draws survive capture, including all guest reads', t=>{
    const dir = mkdtempSync(join(tmpdir(), 'gl-stand-'));
    t.after(()=>rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'small.gz');
    const bench = join(REPO_ROOT, 'tools/bench');
    const capture = (/** @type {string} */ seed)=>{
        execFileSync(process.execPath, [join(bench, 'gl-ring-draws.mjs'), '--scene', 'random',
            '--capture', file, '--seed', seed, '--warm', '1', '--frames', '5']);
        return gunzipSync(readFileSync(file));
    };
    const first = capture('4');
    assert.deepEqual(capture('4'), first);
    assert.notDeepEqual(capture('5'), first);
    const replay = ()=>JSON.parse(execFileSync(process.execPath,
        [join(bench, 'gl-core-node.mjs'), file, 'verify'], { encoding: 'utf8' }));
    const result = report([replay(), replay()]);
    assert.equal(result.frames, 4);
    assert.equal(result.callsPerFrame.glDrawArrays, 2);
    assert.equal(result.callsPerFrame.glGetError, 1);
    assert.ok(result.gpuPerFrame.draws > 0);
});
