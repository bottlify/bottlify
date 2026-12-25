/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { tellLastWords } from './last-words.js';

/** A worker's scope: what it throws from a task, and whether the browser's own telling stood. */
function scoped(){
    const scope = new EventTarget();
    /** @type {any[]} */
    const thrown = [];
    /** @param {(text: string) => void} task @param {number} _ @param {string} text */
    const setTimeout = (task, _, text)=>{
        try
        {
            task(text);
        }
        catch (e){
            thrown.push(e);
        }
    };
    tellLastWords(Object.assign(scope, { setTimeout }));
    /** @param {string} type @param {object} fields */
    const say = (type, fields)=>scope.dispatchEvent(Object.assign(
        new Event(type, { cancelable: true }), fields));
    return { thrown, say };
}

test('an uncaught error is thrown again with its stack in its message, and once', ()=>{
    const { thrown, say } = scoped();
    const error = new RangeError('Maximum call stack size exceeded');
    assert.equal(say('error', { error }), false, 'the bare message is not told');
    assert.equal(thrown.length, 1);
    assert.equal(`${thrown[0].name}: ${thrown[0].message}`, `in a worker: ${error.stack}`);
    assert.equal(say('error', { error: thrown[0] }), true, 'the second goes as it is');
    assert.equal(thrown.length, 1);
});

test('a stack without the message, as JavaScriptCore has it, is told with it; and what is no'
    + ' error as itself', ()=>{
    const { thrown, say } = scoped();
    say('error', { error: Object.assign(new TypeError('x is null'), { stack: 'f@a.js:1:2' }) });
    say('error', { error: 'gone' });
    assert.deepEqual(thrown.map(one=>one.message), ['TypeError: x is null\nf@a.js:1:2', 'gone']);
});

test('a stack of a hundred frames is told by its first', ()=>{
    const { thrown, say } = scoped();
    const stack = Array.from({ length: 100 }, (_, k)=>`f${k}@a.js:${k}:1`).join('\n');
    say('error', { error: Object.assign(new RangeError('spent'), { stack }) });
    const lines = thrown[0].message.split('\n');
    assert.deepEqual([lines[0], lines[1], lines.length], ['RangeError: spent', 'f0@a.js:0:1', 25]);
});

test('a refusal nobody waited for ends nothing, and is told with the error after it', ()=>{
    const { thrown, say } = scoped();
    say('unhandledrejection', { reason: Object.assign(new Error('no file'), { stack: '' }) });
    assert.equal(thrown.length, 0);
    say('error', { error: Object.assign(new Error('no name'), { stack: '' }) });
    assert.equal(thrown[0].message,
        'Error: no name\n\nand refused before it, unheard: Error: no file\n');
});

test('a script that did not load has no error to tell, and goes as it is', ()=>{
    const { thrown, say } = scoped();
    assert.equal(say('error', {}), true);
    assert.equal(thrown.length, 0);
});

test('every worker\'s entry begins with it, and cork\'s is the same file', async()=>{
    const modules = new URL('../../../', import.meta.url);
    const text = (/** @type {string} */ path)=>readFile(new URL(path, modules), 'utf8');
    assert.equal(await text('cork/src/runtime/last-words.js'),
        await text('core/src/system/last-words.js'));
    const entries = (await Promise.all(['core/src', 'cork/src'].map(async folder=>
        (await readdir(new URL(folder, modules), { recursive: true }))
            .filter(name=>/(?<!fixture)\.worker\.js$/.test(name))
            .map(name=>`${folder}/${name.replaceAll('\\', '/')}`)))).flat();
    assert.ok(entries.length >= 8, entries.join());
    for (const entry of entries)
    {
        const [first] = (await text(entry)).match(/^import .*$/m) ?? ['no import'];
        assert.match(first, /^import '[./a-z]*\/last-words\.js';$/, entry);
    }
});
