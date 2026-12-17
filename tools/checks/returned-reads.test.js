/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileReadUses } from './returned-reads.mjs';

/** @param {string} source */
const uses = source=>[...fileReadUses(source)].map(([call, count])=>[call.getText(), count]);

test('both fallback branches are possible static reads at each caller', ()=>{
    assert.deepEqual(uses(`
        const get = () => (cache ?? guest.snapshot(a, n)) || readMemory(b, n);
        get(1);
        get(2);
    `), [['get(1)', 2], ['get(2)', 2]]);
});

test('local initialized bindings follow declarations and reject writes in nested scopes', ()=>{
    for (const kind of ['let', 'var'])
    {
        const get = `function get() { ${kind} x = readBytes(a, n); BODY return x; } get(); get();`;
        assert.deepEqual(uses(get.replace('BODY', 'x[0] = 4;')), [['get()', 1], ['get()', 1]]);
        for (const write of ['x = null;', 'x ??= y;', 'x++;', '({x} = y);', '[x] = y;',
            'for (x of items) {}', 'function reset(){ x = 0; }'])
        {
            assert.deepEqual(uses(get.replace('BODY', write)), [['readBytes(a, n)', 1]], write);
        }
    }
});

test('object and class property arrows return reads at their call sites', ()=>{
    assert.deepEqual(uses(`
        const obj = { get: () => guest.snapshot(1, n) };
        class Reader { get = () => { return readMemory(a, n); }; }
        obj.get();
        new Reader().get();
    `), [['obj.get()', 1], ['new Reader().get()', 1]]);
});

test('an absent destination differs from a supplied or unknown destination', ()=>{
    assert.deepEqual(uses(`
        guest.snapshot(a, n, undefined);
        guest.snapshot(b, n, void 0);
        guest.snapshot(c, n,);
        guest.snapshot(d, n, into);
        const none = undefined;
        guest.snapshot(f, n, none);
        guest.snapshot(e, n, flag ? into : undefined);
        function f(undefined) { return guest.snapshot(a, n, undefined); }
        f(into);
    `), [['guest.snapshot(a, n, undefined)', 1], ['guest.snapshot(b, n, void 0)', 1],
        ['guest.snapshot(c, n,)', 1], ['guest.snapshot(f, n, none)', 1],
        ['guest.snapshot(e, n, flag ? into : undefined)', 1]]);
});

test('a forwarded destination can be omitted at just one call site', ()=>{
    assert.deepEqual(uses(`
        const read = into => guest.snapshot(a, n, into);
        const pass = bytes => read(bytes);
        const supplied = (bytes = output) => pass(bytes);
        pass();
        pass(into);
        supplied();
    `), [['pass()', 1]]);
});

test('the per-file inventory cannot expand imported helper bodies', ()=>{
    assert.deepEqual(uses(`
        import { get } from './other.js';
        const saved = guest.snapshot(1, n);
        const cached = () => saved;
        get();
        cached();
        cached();
    `), [['guest.snapshot(1, n)', 1]]);
});
