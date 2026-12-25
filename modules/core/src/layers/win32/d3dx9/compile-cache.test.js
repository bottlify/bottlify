/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** The compiles a run keeps for the next: over one store, opened again as a page's is. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openRunCache } from '../../../process/run-cache.js';
import { crc32 } from '../../../system/hash.js';
import { cacheSpace } from '../../cache/module.js';
import { fakeOpfs } from '../../filesystem/internal/opfs.fixture.js';
import { compileKey, compileName, createCompile } from './compile-cache.js';
import { compileSpace } from './compile-space.js';

const SOURCE = '#include "k.h"\nfloat4 main() : COLOR { return K; }';
/** @typedef {import('./hlsl-compile.js').CompileOptions} CompileOptions */

/**
 * A run over the store: its compiles, how many were made anew, and its end.
 *
 * @param {ReturnType<typeof fakeOpfs>} opfs
 */
const start = async opfs=>{
    const run = await openRunCache({ budget: 16 << 20, store: opfs.root });
    const space = compileSpace({ space: (name, options)=>
        cacheSpace(run.reader, name, options) });
    const made = { count: 0 };
    const compile = createCompile({ ...space, put: (...kept)=>{
        made.count++;
        return space.put(...kept);
    } });
    return { compile, space, made, end(){
        assert.ok(run.save());
        run.close();
    } };
};

/** @param {Record<string, string>} files @returns {CompileOptions} */
const withFiles = files=>({ profile: 'ps_2_0', include: name=>files[name] ?? null });

test('a second start compiles nothing the first one did, a refusal and its message neither',
    async()=>{
        const opfs = fakeOpfs();
        const options = withFiles({ 'k.h': '#define K 0.25' });
        const wrong = 'float4 main() : COLOR { return x; }';
        const first = await start(opfs);
        const answers = [await first.compile(SOURCE, options), await first.compile(wrong, options)];
        assert.equal(first.made.count, 2);
        assert.ok(answers[0].ok && answers[0].tokens && answers[0].constantTable);
        assert.match(answers[1].messages, /X3004/);
        first.end();

        const second = await start(opfs);
        assert.deepEqual([await second.compile(SOURCE, options),
            await second.compile(wrong, options)], answers);
        assert.equal(second.made.count, 0);
        second.end();
    });

test('a file changed, gone, or there where none was compiles again at the next start', async()=>{
    const opfs = fakeOpfs();
    const first = await start(opfs);
    const quarter = await first.compile(SOURCE, withFiles({ 'k.h': '#define K 0.25' }));
    first.end();

    const second = await start(opfs);
    const half = await second.compile(SOURCE, withFiles({ 'k.h': '#define K 0.5' }));
    assert.notDeepEqual(half.tokens, quarter.tokens);
    const gone = await second.compile(SOURCE, withFiles({}));
    assert.equal(gone.ok, false);
    assert.equal(second.made.count, 2);
    second.end();

    const third = await start(opfs);
    const back = await third.compile(SOURCE, withFiles({ 'k.h': '#define K 0.5' }));
    assert.deepEqual(back, half, 'the refusal is not the answer once the file is there');
    assert.equal(third.made.count, 1);
    third.end();
});

test('a compile that broke off is not the answer the next time, at this start or another',
    async()=>{
        const opfs = fakeOpfs();
        /** @type {CompileOptions} */
        const broken = { profile: 'ps_2_0', include: ()=>{
            throw new RangeError('Array buffer allocation failed');
        } };
        const working = withFiles({ 'k.h': '#define K 0.25' });
        const first = await start(opfs);
        assert.match((await first.compile(SOURCE, broken)).messages, /X0000/);
        assert.match((await first.compile(SOURCE, broken)).messages, /X0000/);
        assert.equal(first.made.count, 0);
        first.end();

        const second = await start(opfs);
        const answer = await second.compile(SOURCE, working);
        assert.equal(answer.ok, true);
        // The files of one kept are asked for again, which may break off too.
        assert.match((await second.compile(SOURCE, broken)).messages, /X0000/);
        assert.deepEqual(await second.compile(SOURCE, working), answer);
        assert.equal(second.made.count, 1);
        second.end();
    });

test('what another compiler made, or a body damaged, is compiled again and written over', async()=>{
    const opfs = fakeOpfs();
    const options = { profile: 'ps_2_0' };
    const plain = 'float4 main() : COLOR { return 0.5; }';
    const first = await start(opfs);
    const answer = await first.compile(plain, options);
    const name = compileName(compileKey(plain, options));
    const body = /** @type {Uint8Array} */ (first.space.with(name, bytes=>bytes.slice()));
    first.end();

    const header = new DataView(body.buffer).getUint32(4, true);
    /** @param {(copy: Uint8Array) => void} change @param {number} [length] */
    const changed = (change, length = body.length)=>{
        const copy = body.slice(0, length);
        change(copy);
        return copy;
    };
    const cases = {
        'another compiler\'s': changed(copy=>{
            // The key's first word, the version: past `{"key":"[\\"`.
            copy[8 + 11] ^= 1;
            new DataView(copy.buffer).setUint32(0, crc32(copy.subarray(4)), true);
        }),
        'cut short': changed(()=>{}, body.length - 5),
        'cut inside its header': changed(()=>{}, header >> 1),
        'empty': new Uint8Array(1),
        'a header that is no JSON': changed(copy=>copy.fill(0x7b, 8, 8 + header)),
        'a length past its end': changed(copy=>copy.fill(0xff, 4, 8)),
    };
    for (const [what, bytes] of Object.entries(cases))
    {
        const run = await start(opfs);
        assert.ok(run.space.put(name, bytes), what);
        run.end();
        const next = await start(opfs);
        assert.deepEqual(await next.compile(plain, options), answer, what);
        assert.equal(next.made.count, 1, `${what}: compiled again`);
        assert.deepEqual(await next.compile(plain, options), answer);
        assert.equal(next.made.count, 1, `${what}: and kept`);
        next.end();
    }
});

test('a body whose bytes went bad on the disk is compiled again', async()=>{
    const opfs = fakeOpfs();
    const options = { profile: 'ps_2_0' };
    const plain = 'float4 main() : COLOR { return 0.5; }';
    const first = await start(opfs);
    const answer = await first.compile(plain, options);
    const body = /** @type {Uint8Array} */ (first.space.with(
        compileName(compileKey(plain, options)), bytes=>bytes.slice()));
    first.end();
    // A token of it, wherever the store put the body.
    const at = 8 + new DataView(body.buffer).getUint32(4, true) + 9;
    let damaged = 0;
    for (const file of opfs.names('bottlify-cache.v1'))
    {
        const data = opfs.node(`bottlify-cache.v1/${file}`)?.data;
        const found = data ? Buffer.from(data.buffer, data.byteOffset, data.length)
            .indexOf(Buffer.from(body)) : -1;
        if (data && found >= 0)
        {
            data[found + at] ^= 0x10;
            damaged++;
        }
    }
    assert.equal(damaged, 1);
    const next = await start(opfs);
    assert.deepEqual(await next.compile(plain, options), answer);
    assert.equal(next.made.count, 1);
    next.end();
});

test('two compiles apart in anything that goes into one have two keys', ()=>{
    /** @type {[string, CompileOptions][]} */
    const compiles = [
        ['a', { profile: 'ps_2_0' }], ['b', { profile: 'ps_2_0' }], ['a', { profile: 'ps_3_0' }],
        ['a', { profile: 'ps_2_0', entry: 'other' }], ['a', { profile: 'ps_2_0', flags: 8 }],
        ['a', { profile: 'ps_2_0', defines: [['K', '1']] }],
        ['a', { profile: 'ps_2_0', include: ()=>null }],
        ...[0, -0, Infinity, -Infinity, NaN, null].map(value=>/** @type {[string, any]} */ (
            ['a', { profile: 'ps_2_0', arguments: [{ kind: 'number', value }] }])),
    ];
    assert.equal(new Set(compiles.map(([source, options])=>compileKey(source, options))).size,
        compiles.length);
});
