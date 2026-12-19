/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A texture level is one shape, kept in V8's fast mode through every change a level meets:
 * made by any image call, its bytes spilled and taken back, written in part. A level in
 * dictionary mode, with a getter closure of its own, cost three times the bytes (the Doom 3
 * demo keeps 12156). V8's own answer is asked in a child run with `--allow-natives-syntax`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

const here = (/** @type {string} */ path)=>new URL(path, import.meta.url).href;

const PROGRAM = `
import { GL } from '${here('./constants.js')}';
import { TEX } from '${here('./formats.js')}';
import { createGlContext } from '${here('./context.js')}';
import { createLevelSpill } from '${here('./level-spill.js')}';
import { glRun } from '${here('./run.fixture.js')}';

const holds = (name, length)=>({ bytes: new Uint8Array(length), release(){}, until(){} });
const gl = createGlContext({ run: glRun, holds });
gl.attach({ width: 8, height: 8, doubleBuffered: false, depthBits: 24 });
gl.glPixelStorei(GL.UNPACK_ALIGNMENT, 1);
const names = gl.glGenTextures(5);
const made = [
    ()=>gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE,
        new Uint8Array(64).fill(9)),
    ()=>gl.glTexImage2D(GL.TEXTURE_2D, 0, TEX.RG8, 4, 4, 0, TEX.RG, GL.UNSIGNED_BYTE,
        new Uint8Array(32).fill(5)),
    ()=>gl.glCompressedTexImage2DARB(GL.TEXTURE_2D, 0, GL.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0,
        8, new Uint8Array(8).fill(3)),
    ()=>gl.glCopyTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 0, 0, 4, 4, 0),
    ()=>gl.glTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, null),
];
const levels = names.map((name, at)=>{
    gl.glBindTexture(GL.TEXTURE_2D, name);
    made[at]();
    const level = gl.shareGroup.textures.objects.get(name).levels.get(0);
    if (!level)
    {
        throw new Error('no level made by call ' + at + ', error ' + gl.glGetError());
    }
    return level;
});
const answers = {};
const look = (what)=>{
    answers[what] = levels.map(level=>%HasFastProperties(level)
        && %HaveSameMap(level, levels[0]));
};
look('made');
levels.forEach(level=>void level.texels);
look('texels read');
const bodies = new Map();
const store = {
    offer: (key, bytes)=>(bodies.set(key, bytes.slice()), true),
    lengthOf: key=>bodies.get(key).length,
    with: (key, read)=>read(bodies.get(key)),
    drop: key=>void bodies.delete(key),
};
const spill = createLevelSpill({ store, kinds: ['texels', 'data', 'compressed'], holds });
levels.forEach(level=>spill.spill({}, level));
look('spilled');
levels.forEach(level=>void [level.texels, level.data, level.compressed]);
look('taken back');
gl.glBindTexture(GL.TEXTURE_2D, names[2]);
gl.glTexSubImage2D(GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
    new Uint8Array(16).fill(1));
look('written in part');
console.log(JSON.stringify(answers));
`;

test('every texture level is one fast shape, made, spilled, taken back and written', ()=>{
    const out = execFileSync(process.execPath, ['--allow-natives-syntax', '--input-type=module',
        '-e', PROGRAM], { encoding: 'utf8' });
    const answers = JSON.parse(out.trim().split('\n').at(-1) ?? '{}');
    const kinds = ['RGBA', 'RG8', 'DXT1', 'copied RGBA', 'RGBA without data'];
    for (const [when, fast] of Object.entries(answers))
    {
        assert.deepEqual(fast.map((/** @type {boolean} */ one, /** @type {number} */ at)=>
            (one ? '' : kinds[at])).filter(Boolean), [], `slow or of another shape, ${when}`);
    }
    assert.deepEqual(Object.keys(answers), ['made', 'texels read', 'spilled', 'taken back',
        'written in part']);
});

test('a texture holds only the parameters set: its kind\'s defaults are shared, read through it',
    async()=>{
        const { GL } = await import('./constants.js');
        const { createTextureObject } = await import('./objects.js');
        const one = createTextureObject(1, GL.TEXTURE_2D);
        const other = createTextureObject(2, GL.TEXTURE_2D);
        assert.equal(one.parameters.size, 0, 'nothing of its own yet');
        assert.equal(one.parameters.get(GL.TEXTURE_MIN_FILTER), GL.NEAREST_MIPMAP_LINEAR);
        assert.ok(one.parameters.has(GL.TEXTURE_WRAP_S));
        one.parameters.set(GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        assert.equal(one.parameters.get(GL.TEXTURE_MIN_FILTER), GL.LINEAR);
        assert.equal(other.parameters.get(GL.TEXTURE_MIN_FILTER), GL.NEAREST_MIPMAP_LINEAR,
            'a default set on one texture is not another\'s');
        assert.equal(createTextureObject(3, GL.TEXTURE_RECTANGLE).parameters
            .get(GL.TEXTURE_WRAP_S), GL.CLAMP_TO_EDGE, 'a rectangle\'s defaults are its kind\'s');
        assert.equal(one.parameters.has(0x1234), false);
    });
