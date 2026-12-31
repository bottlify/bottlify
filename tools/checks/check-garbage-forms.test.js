/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { FORMS, garbageForms, past } from './check-garbage-forms.mjs';

/** The forms of a source. @param {string} text */
function formsOf(text){
    const options = { target: ts.ScriptTarget.ES2022, allowJs: true, checkJs: true,
        lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'] };
    const host = ts.createCompilerHost(options);
    const own = host.getSourceFile;
    host.getSourceFile = (name, ...rest)=>(name === 'a.js'
        ? ts.createSourceFile(name, text, ts.ScriptTarget.ES2022, true) : own(name, ...rest));
    const program = ts.createProgram(['a.js'], options, host);
    return garbageForms(/** @type {ts.SourceFile} */ (program.getSourceFile('a.js')),
        program.getTypeChecker()).map(({ line, what })=>`${line} ${what}`);
}

/** Each form as it is met, one a line, in a function called `at`. @type {Record<string, string>} */
const MET = {
    spread: 'const b = [...list];',
    'empty default': 'function inner(one = {}){ one.a = 1; }',
    'list answered': 'if (n) return [n, 1];',
    'object answered': 'if (n) return n > 2 ? { n } : null;',
    'taken apart': 'const [x, y] = pair(n);',
    'arrow handed over': 'list.some(one=>one > n);',
    'entries walked': 'for (const [k, v] of map) sum += v;',
    'set or map walked': 'for (const k of set) sum += k;',
    'key taken off': 'map.delete(n);',
    cleared: 'set.clear();',
    'view made': 'bytes.subarray(n);',
    awaited: 'await ready;',
    'shared length': 'sum += shared.byteLength;',
};
const AROUND = `const map = new Map([[1, 2]]); const set = new Set([1]); const list = [1];
const bytes = new Uint8Array(8); const shared = new SharedArrayBuffer(8); let sum = 0;
const ready = Promise.resolve(); const kept = [0, 0]; const pair = n=>{ kept[0] = n; return kept; };
`;

test('each form is found, and by its own name', ()=>{
    assert.deepEqual(Object.keys(MET), Object.keys(FORMS));
    for (const [form, line] of Object.entries(MET))
    {
        const owner = form === 'empty default' ? 'inner' : 'at';
        assert.deepEqual(formsOf(`${AROUND}export async function at(n){\n${line}\n}`),
            [`5 ${owner}: ${form}`], line);
    }
});

test('what makes nothing in its place is let be', ()=>{
    assert.deepEqual(formsOf(`${AROUND}const each = v=>{ sum += v; };
export function at(n){
    map.forEach(each); map.set(n, map.get(n) + 1); set.has(n); list.push(n); list.length = 0;
    for (const one of list) sum += one;
    for (let i = 0; i < list.length; i++) sum += bytes[i] + bytes.byteLength;
    each(...list);
    return sum;
}`), []);
});

test('what runs once, tells or throws is let be, and a line that says why', ()=>{
    assert.deepEqual(formsOf(`${AROUND}export function createThing(options = {}){
    list.forEach(one=>set.add(one));
    return { ...options, later(n){ return { n }; } };
}
export const diagnostics = ()=>({ sum });
export function at(n){
    if (n) throw new Error([...list].join());
    // cold: a file is opened, not read
    map.delete(n);
    set.clear(); // cold: at a reset
}`), ['6 later: object answered']);
});

test('what `once` runs is let be with what it hands over, a function kept from it is not', ()=>{
    assert.deepEqual(formsOf(`${AROUND}export const table = once(()=>{
    const all = [...list].map(one=>({ one }));
    return { all, later: n=>({ n }) };
});
export const other = twice(()=>({ sum }));`), ['6 later: object answered',
        '8 (anonymous): object answered']);
});

test('a module that says it is cold as it opens is let be, one that says it later not', ()=>{
    const made = 'export const later = n=>({ n });';
    assert.deepEqual(formsOf(`/**\n * A report.\n * cold: when asked\n */\n\nimport 'x';\n${made}`),
        []);
    assert.deepEqual(formsOf(`import 'x';\n/**\n * cold: made when asked\n */\n\n${made}`),
        ['6 later: object answered']);
});

test('one more of a form fails, a function renamed does not', ()=>{
    const at = (/** @type {number} */ line, /** @type {string} */ owner)=>
        ({ line, what: `${owner}: spread`, form: /** @type {const} */ ('spread') });
    const listed = { 'read: spread': 1, 'open: awaited': 1 };
    assert.deepEqual(past([at(3, 'read')], listed), []);
    assert.deepEqual(past([at(3, 'readAt')], listed), []);
    assert.deepEqual(past([at(3, 'read'), at(9, 'write')], listed), [at(9, 'write')]);
    assert.deepEqual(past([at(3, 'read'), at(4, 'read')], listed), [at(3, 'read'), at(4, 'read')]);
    assert.deepEqual(past([at(3, 'read')], {}), [at(3, 'read')]);
});
