/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { createLazyLibraries } from './lazy-libraries.js';

test('a library is made when first read, once, and its names are known before', ()=>{
    const lazy = createLazyLibraries();
    let makes = 0;
    lazy.define('A.dll', ()=>{
        makes++;
        return { one: { argBytes: 0 } };
    });
    lazy.define('B.dll', ()=>({ two: {} }));
    assert.deepEqual(Object.keys(lazy.table), ['A.dll', 'B.dll']);
    assert.ok('A.dll' in lazy.table);
    assert.equal(makes, 0, 'names read nothing');
    assert.equal(lazy.table['A.dll'], lazy.table['A.dll']);
    assert.equal(makes, 1);
    assert.equal(lazy.made('B.dll'), false);
});

test('reading an existing entry does not capture the factory again', async()=>{
    const lazy = createLazyLibraries();
    lazy.define('A.dll', ()=>({ version: 3 }));
    let seen = 0;
    const made = await bytesPerCall(()=>{
        seen = lazy.table['A.dll'].version;
    });
    assert.equal(seen, 3);
    assert.ok(made < 8, `${made} bytes a lookup`);
});

test('a failed factory can retry and a made library can still be replaced', ()=>{
    const lazy = createLazyLibraries();
    let attempts = 0;
    lazy.define('A.dll', ()=>{
        if (++attempts === 1)
        {
            throw new Error('not ready');
        }
        return { version: 1 };
    });
    assert.throws(()=>lazy.table['A.dll'], /not ready/);
    assert.equal(lazy.table['A.dll'].version, 1);
    lazy.define('A.dll', ()=>({ version: 2 }));
    assert.equal(lazy.table['A.dll'].version, 2);
    lazy.table['A.dll'] = { version: 3 };
    assert.equal(lazy.table['A.dll'].version, 3);
});

test('patches apply in order when the library is made, or at once when it was', ()=>{
    const lazy = createLazyLibraries();
    lazy.define('A.dll', ()=>({ shared: 1 }));
    lazy.define('B.dll', ()=>({}));
    /** @type {string[]} */
    const order = [];
    lazy.patch('B.dll', library=>{
        order.push('first');
        library.shared = lazy.table['A.dll'].shared;
    });
    lazy.patch('B.dll', ()=>order.push('second'));
    lazy.each((library, name)=>{
        library.seen = name;
    });
    assert.deepEqual(order, []);
    assert.equal(lazy.table['B.dll'].shared, 1);
    assert.deepEqual(order, ['first', 'second']);
    assert.equal(lazy.table['B.dll'].seen, 'B.dll');
    lazy.patch('B.dll', library=>{
        library.late = true;
    });
    assert.equal(lazy.table['B.dll'].late, true, 'a made library is patched at once');
});

test('a library that reads itself back while patched finds itself, not a second one', ()=>{
    const lazy = createLazyLibraries();
    lazy.define('A.dll', ()=>({ n: 1 }));
    lazy.patch('A.dll', library=>{
        library.self = lazy.table['A.dll'];
    });
    const a = lazy.table['A.dll'];
    assert.equal(a.self, a);
});

test('a server of COM classes alone is made by a caller that waits for it, once', async()=>{
    // MCI plays a film through quartz.dll, which may be the first to ask for it.
    for (const code of [undefined, { 'Classes.dll': { code: async()=>({ n: 1 }) } }])
    {
        const lazy = createLazyLibraries({ code });
        let served = 0;
        lazy.serve('Classes.dll', ()=>{
            served++;
        });
        assert.equal(await lazy.arrived('Classes.dll', ()=>served), 1);
        assert.equal(await lazy.arrived('Classes.dll', ()=>served), 1);
        assert.equal(lazy.table['Classes.dll'], undefined, 'and is no library to load');
    }
});

test('a table merged by its descriptors makes nothing, and forgets a library taken out', ()=>{
    const lazy = createLazyLibraries();
    let makes = 0;
    lazy.define('A.dll', ()=>{
        makes++;
        return {};
    });
    lazy.define('B.dll', ()=>({}));
    /** @type {Record<string, any>} */
    const all = {};
    Object.defineProperties(all, Object.getOwnPropertyDescriptors(lazy.table));
    Object.defineProperties(all, Object.getOwnPropertyDescriptors({ 'C.dll': { plain: true } }));
    assert.deepEqual(Object.keys(all), ['A.dll', 'B.dll', 'C.dll']);
    assert.equal(makes, 0);
    assert.equal(all['A.dll'], lazy.table['A.dll']);
    assert.equal(makes, 1);
    delete lazy.table['B.dll'];
    assert.equal(all['B.dll'], undefined);
    lazy.table['D.dll'] = { set: true };
    assert.deepEqual(lazy.table['D.dll'], { set: true });
});

test('a library is made of its code, brought with what it needs, or an error names it', async()=>{
    /** @type {string[]} */
    const imported = [];
    /** @param {string} name */
    const code = name=>async()=>{
        imported.push(name);
        return { name, NUMBERS: { 1: `${name} one` } };
    };
    const lazy = createLazyLibraries({ code: {
        'A.dll': { code: code('a'), needs: ['B.dll', 'Plain.dll'],
            ordinals: (/** @type {any} */ each)=>each.NUMBERS },
        'B.dll': { code: code('b'), needs: ['A.dll', 'C.dll'] },
        'C.dll': { code: code('c') },
        'Far.dll': { code: code('far') },
    } });
    for (const name of ['A.dll', 'B.dll', 'C.dll', 'Far.dll'])
    {
        lazy.define(name, made=>({ from: made.name }));
    }
    lazy.define('Plain.dll', ()=>({ plain: true }));
    assert.throws(()=>lazy.table['A.dll'], /A\.dll is not loaded/);
    assert.throws(()=>lazy.ordinals('A.dll'), /A\.dll is not loaded/);
    assert.equal(lazy.bring('Plain.dll'), null, 'nothing to wait for');
    const both = [lazy.bring('A.dll'), lazy.bring('A.dll')];
    await Promise.all(both);
    assert.deepEqual(imported.sort(), ['a', 'b', 'c'], 'its needs and theirs, each once');
    assert.equal(lazy.bring('A.dll'), null, 'here: answered at once');
    assert.equal(lazy.table['A.dll'].from, 'a');
    assert.deepEqual(lazy.ordinals('A.dll'), { 1: 'a one' });
    assert.equal(lazy.ordinals('B.dll'), undefined);
    assert.throws(()=>lazy.table['Far.dll'], /Far\.dll is not loaded/);
});

test('code that does not come can be asked for again', async()=>{
    let tries = 0;
    const lazy = createLazyLibraries({ code: { 'A.dll': { code: async()=>{
        if (++tries === 1)
        {
            throw new Error('offline');
        }
        return {};
    } } } });
    lazy.define('A.dll', ()=>({ here: true }));
    await assert.rejects(/** @type {Promise<void>} */ (lazy.bring('A.dll')), /offline/);
    await lazy.bring('A.dll');
    assert.equal(lazy.table['A.dll'].here, true);
});

test('a library\'s other version is made with it, and is its error while its code is not here',
    async()=>{
        /** @type {string[]} */
        const order = [];
        const libraries = createLazyLibraries({
            code: { 'A.dll': { code: async()=>({ six: 6 }) } } });
        let six = {};
        libraries.define('A.dll', (/** @type {any} */ code)=>{
            order.push('made');
            six = { version: code.six };
            return { version: 5 };
        });
        const face = libraries.face('A.dll', ()=>six);
        assert.throws(face, /A\.dll/);
        await libraries.bring('A.dll');
        assert.deepEqual(face(), { version: 6 });
        assert.deepEqual([face(), libraries.table['A.dll'], order],
            [{ version: 6 }, { version: 5 }, ['made']]);
    });
