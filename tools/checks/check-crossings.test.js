/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-crossings.mjs's reading of one file (what it counts as a JSON,
 * postMessage, structuredClone or codec site, and what it leaves) and how the
 * counts are held to the baseline. The sweep over modules/ is the check itself
 * (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blank, compare, shrink, sites } from './check-crossings.mjs';

test('every kind is counted by its line, whatever spacing it is written with', ()=>{
    const code = [
        'const key = JSON.stringify(state);',
        'port.postMessage({ type }, [buffer]);',
        'const copy = structuredClone(value), back = JSON .parse(text);',
        'const encoder = new TextEncoder();',
        'postMessage(reply);',
        'function f(){ return new  TextDecoder("utf-16le").decode(bytes); }',
    ].join('\n');
    assert.deepEqual(sites(code), {
        'JSON.stringify': [1], 'JSON.parse': [3], postMessage: [2, 5],
        structuredClone: [3], 'new TextEncoder': [4], 'new TextDecoder': [6],
    });
});

test('a name in a comment, a string or a regular expression is not a site', ()=>{
    const code = [
        '// JSON.stringify(state) was the key',
        '/* port.postMessage(x) */ const a = 1;',
        'throw new Error("structuredClone(value) refused");',
        "const b = 'new TextEncoder()';",
        'const c = /JSON.parse\\(/.test(text);',
        'const d = `JSON.stringify(x)`;',
        'if (x) return /postMessage\\(/;',
    ].join('\n');
    assert.deepEqual(sites(code), {});
    assert.equal(blank(code).split('\n').length, 7);
});

test("a site inside a template's hole is counted, nested or not", ()=>{
    // `<` stands for a hole's opening, kept out of this file's own strings.
    const code = [
        'const line = `state <JSON.stringify(state)} at <at}`;',
        'const deep = `a <`b <structuredClone({ c: `<JSON.parse(t)}` })}`} d`;',
    ].join('\n').replaceAll('<', String.fromCharCode(36, 123));
    assert.deepEqual(sites(code),
        { 'JSON.stringify': [1], 'JSON.parse': [2], structuredClone: [2] });
});

test('a method named postMessage being defined is not a call; one being called is', ()=>{
    const code = [
        'class Port { postMessage(message, transfer){ this.sent.push(message); } }',
        'const port = { postMessage(message){ return message; } };',
        'port.postMessage(1);',
    ].join('\n');
    assert.deepEqual(sites(code), { postMessage: [3] });
});

test('a site spread into an object is counted; a method of the same name is not', ()=>{
    const code = [
        'const copy = { ...structuredClone(pen) };',
        'const manifest = { ...JSON.parse(held), id };',
        'const own = cloner.structuredClone(pen);',
    ].join('\n');
    assert.deepEqual(sites(code), { structuredClone: [1], 'JSON.parse': [2] });
});

test('a site the baseline does not hold is new; fewer than it holds is stale', ()=>{
    const entry = (count, repeating = 0)=>({ count, repeating, reason: 'startup' });
    const now = {
        'a.js': { postMessage: [3, 9], 'JSON.parse': [1] },
        'b.js': { structuredClone: [4] },
    };
    const baseline = { 'a.js': { postMessage: entry(1), 'JSON.parse': entry(2) } };
    const { added, stale, invalid } = compare(now, baseline);
    assert.deepEqual(added, [
        'a.js: postMessage at line 3, 9 (2, the baseline 1)',
        'b.js: structuredClone at line 4 (1, the baseline 0)',
    ]);
    assert.deepEqual(stale, ['a.js: JSON.parse (1, the baseline 2)']);
    assert.deepEqual(invalid, []);
});

test('an entry needs a reason and repeating within its count', ()=>{
    const now = { 'a.js': { postMessage: [1] }, 'b.js': { 'JSON.parse': [1] } };
    const { invalid } = compare(now, {
        'a.js': { postMessage: { count: 1, repeating: 0, reason: ' ' } },
        'b.js': { 'JSON.parse': { count: 1, repeating: 2, reason: 'per call' } },
    });
    assert.equal(invalid.length, 2);
});

test('writing the baseline only lowers it, the repeating sites first, and adds nothing', ()=>{
    const reason = 'two at startup; three per frame';
    const baseline = {
        'a.js': { postMessage: { count: 5, repeating: 3, reason } },
        'b.js': { 'JSON.parse': { count: 1, repeating: 1, reason: 'per call' } },
    };
    const now = { 'a.js': { postMessage: [1, 2, 3] }, 'c.js': { structuredClone: [1] } };
    assert.deepEqual(shrink(now, baseline), {
        'a.js': { postMessage: { count: 3, repeating: 1, reason } },
    });
});

test("a bare call of the file's own function named postMessage is not a crossing", ()=>{
    const code = [
        'const postMessage = incoming=>queue.push(incoming);',
        'postMessage(message);',
        'worker.postMessage(message);',
    ].join('\n');
    assert.deepEqual(sites(code), { postMessage: [3] });
});
