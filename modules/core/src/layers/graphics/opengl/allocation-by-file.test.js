/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { bytesMadeIn } from './allocation-by-file.fixture.js';
import { bytesAllocatedBy } from './allocation.fixture.js';
import { NumberList } from '../internal/number-list.js';

const LISTS = 2000;
/** @type {{ list: NumberList | null }} */
const held = { list: null };
/** A list a turn: its room is 24 numbers, made in number-list.js. */
const lists = ()=>{
    for (let n = 0; n < LISTS; n++)
    {
        held.list = new NumberList();
    }
};

test('garbage is counted for the file whose function made it, and not for its caller\'s', async()=>{
    for (let round = 0; round < 50; round++)
    {
        lists();
    }
    const made = await bytesMadeIn('internal/number-list.js', lists, { windows: 3 });
    assert.ok(made > LISTS * 32, `${made} bytes for ${LISTS} lists`);
    const { list } = held;
    assert.ok(list);
    const kept = ()=>{
        for (let n = 0; n < LISTS; n++)
        {
            list.clear();
            list.push(n);
        }
    };
    kept();
    const none = await bytesMadeIn('internal/number-list.js', kept, { windows: 12 });
    assert.ok(none < LISTS, `${none} bytes for ${LISTS} fillings`);
});

test('a file the work calls nothing of is an error, not nothing made', async()=>{
    await assert.rejects(bytesMadeIn('internal/no-such.js', lists), /nothing of .* ran/);
    await assert.rejects(bytesMadeIn(['number-list.js', 'opengl/matrix.js'], lists),
        /nothing of opengl\/matrix\.js ran/);
    await bytesMadeIn(['number-list.js', 'opengl/matrix.js'], lists,
        { idle: ['opengl/matrix.js'] });
    await assert.rejects(bytesAllocatedBy(lists, /** @type {any} */ ({ within: 'x.js' })),
        /bytesMadeIn/);
});

test('a function named to be counted that did not run is an error, and counts alone if it did',
    async()=>{
        await assert.rejects(bytesMadeIn('number-list.js', lists, { named: ['noSuch'] }),
            /noSuch did not run/);
        assert.ok(await bytesMadeIn('number-list.js', lists, { named: ['NumberList'] })
            > LISTS * 32);
    });

test('where functions are compiled into their callers the measure throws', ()=>{
    // The flags it sets kept from V8: what a run of ours would be were they renamed.
    const url = new URL('./allocation-by-file.fixture.js', import.meta.url).href;
    const list = new URL('../internal/number-list.js', import.meta.url).href;
    const said = execFileSync(process.execPath, ['--input-type=module', '--eval', `
        import v8 from 'node:v8';
        import { syncBuiltinESMExports } from 'node:module';
        v8.setFlagsFromString = ()=>{};
        syncBuiltinESMExports();
        const { bytesMadeIn } = await import('${url}');
        const { NumberList } = await import('${list}');
        await bytesMadeIn('number-list.js', ()=>new NumberList()).then(
            made=>console.log('answered ' + made), error=>console.log(error.message));`],
    { encoding: 'utf8' });
    assert.match(said, /cannot tell files apart/);
});
