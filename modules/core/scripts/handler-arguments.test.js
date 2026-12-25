/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { handlersByNumber } from './handler-arguments.mjs';

/** The handlers of a table written out. @param {string} code */
const made = code=>new Function(`return ${code}`)();

/** Each form a handler has in the tree, with an expression for its body and with a block. */
const FORMS = [
    'handler: ([a, , c])=>[a, c]',
    'handler: ([a, b = a + 1, c = 7])=>({ a, b, c })',
    'handler: ([a, ...rest], frame)=>[a, rest, frame]',
    'handler: ([])=>4',
    'handler: ([a], [b])=>a + b',
    'handler: async([a])=>{\n    a += 1;\n    return (n=>n + a)(2);\n}',
    'handler([a, b]){ return this.name + a + b; }',
    'handler: function([a]){ return [this.name, a]; }',
    'handler: ([a])=>({ handler: ([b])=>a - b }).handler([1])',
    'handler: args=>args.length',
    'handler: ([a, b] = [1, 2])=>[a, b]',
];
const LISTS = [[], [5], [5, undefined, 0x90000000], [1, 2, 3, 4]];

test('a handler answers the same with its arguments read by number', async()=>{
    for (const form of FORMS)
    {
        const code = `({ name: 'n', ${form} })`;
        const written = handlersByNumber(code);
        assert.equal(written.split('\n').length, code.split('\n').length, 'its lines stay');
        const [before, after] = [made(code), made(written)];
        for (const list of LISTS)
        {
            assert.deepEqual(await after.handler(list, [9]), await before.handler(list, [9]), form);
        }
    }
});

test('a handler written apart and named in its table is read by number too', ()=>{
    for (const apart of ['const one = ([a, b])=>a - b;', 'function one([a, b]){ return a - b; }'])
    {
        const code = `(()=>{ ${apart} return { handler: one }; })()`;
        const written = handlersByNumber(code);
        assert.ok(!written.includes('(['), written);
        assert.equal(made(written).handler([5, 3]), 2);
    }
});

test('a form that is not known is refused by its line, and what is no handler is left', ()=>{
    assert.throws(()=>handlersByNumber('({\n    handler: ([{ a }])=>a })', 'b.js'), /b\.js:2: /);
    const own = '({ handler: ([a] = [1])=>a })';
    assert.equal(made(handlersByNumber(own)).handler(), 1, 'called with no list');
    const other = '({ other: ([a])=>a, map: list.map(([k, v])=>k + v) }) // handler: x';
    assert.equal(handlersByNumber(other), other);
});

test('no handler of the tree takes its list apart by an iterator in a bundle', ()=>{
    const root = fileURLToPath(new URL('../src/', import.meta.url));
    let handlers = 0;
    for (const file of globSync('**/*.js', { cwd: root }).filter(name=>!/test|fixture/.test(name)))
    {
        const code = readFileSync(root + file, 'utf8');
        const written = handlersByNumber(code, file);
        handlers += written.split('$arguments').length - 1;
        assert.ok(!/\bhandler: *(async *)?(function *)?\(\[/.test(written), file);
        if (written !== code)
        {
            const { diagnostics } = ts.transpileModule(written, { reportDiagnostics: true,
                compilerOptions: { target: ts.ScriptTarget.Latest, allowJs: true } });
            assert.deepEqual(diagnostics?.map(one=>one.messageText), [], file);
        }
    }
    assert.ok(handlers > 3000, `${handlers} read`);
});
