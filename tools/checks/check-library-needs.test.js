/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { references, undeclared, unlisted } from './check-library-needs.mjs';

/** A win32 module in small: `body` inside its `create`. @param {string} body */
const moduleOf = body=>`export function make(){ return { create(){\n${body}\n} }; }`;
const CODE = { 'A.dll': { needs: ['B.dll'] }, 'B.dll': { needs: ['C.dll'] }, 'C.dll': {},
    'D.dll': {} };
/** @param {string} body */
const faults = body=>undeclared(references(moduleOf(body)), CODE);

test('a library reached at once is one its needs bring, theirs among them', ()=>{
    const reaching = (/** @type {string} */ name)=>
        `defineAll({ 'A.dll': ()=>({ f: ()=>libraries['${name}'].g }) });`;
    assert.deepEqual(faults(reaching('B.dll')), []);
    assert.deepEqual(faults(reaching('C.dll')), [], 'a need of a need');
    assert.deepEqual(faults(reaching('KERNEL32.dll')), [], 'every process has it');
    assert.match(faults(reaching('D.dll')).join(), /A\.dll reaches D\.dll/);
});

test('it is followed through the module\'s variables, from the library that uses them', ()=>{
    const shared = 'const host = { call: ()=>libraries[\'D.dll\'].g };';
    assert.match(faults(`${shared} lazyLibraries.define('A.dll', ()=>make(host));`).join(),
        /A\.dll reaches D\.dll/);
    assert.deepEqual(faults(`${shared} lazyLibraries.define('D.dll', ()=>make(host));`), [],
        'its own');
    assert.match(faults(`${shared} lazyLibraries.serve('B.dll', ()=>make(host));`).join(),
        /B\.dll reaches D\.dll/, 'a server of COM classes');
    assert.match(faults(`${shared} lazyLibraries.patch('B.dll', it=>make(host));`).join(),
        /B\.dll reaches D\.dll/, 'a patch is part of the library it is on');
});

test('what every process has can count on no library that is brought', ()=>{
    assert.match(faults('api.tick = ()=>libraries[\'A.dll\'].tick();').join(),
        /what every process has reaches A\.dll/);
    assert.deepEqual(faults('delete libraries[\'A.dll\'];'), [], 'taking one out reads nothing');
});

test('a library named by a variable is refused, but where the names it may be are listed', ()=>{
    const by = (/** @type {string} */ how)=>
        `defineAll({ 'A.dll': ()=>({ f: (name, g)=>${how}[g] }) });`;
    assert.match(faults(by('libraries[name]')).join(), /A\.dll reaches a library by a name/);
    assert.deepEqual(faults(by('reached(\'B.dll\', \'USER32.dll\')(name)')), []);
    assert.match(faults(by('reached(\'B.dll\', \'D.dll\')(name)')).join(), /reaches D\.dll/);
});

test('a name a library\'s own files ask for is one its maker lists', ()=>{
    const all = references(moduleOf('defineAll({ \'A.dll\': ()=>make({ library:'
        + ' reached(\'B.dll\'), other: ()=>libraries[\'KERNEL32.dll\'] }) });'));
    /** @param {string} text */
    const asked = text=>unlisted(all, [{ library: 'A.dll', file: 'a/f.js', text }]);
    assert.deepEqual(asked('host.library?.(\'B.dll\')?.f'), []);
    assert.match(asked('host.library(\'C.dll\').f').join(), /a\/f\.js: A\.dll asks for C\.dll/);
    assert.match(asked('host.library(\'KERNEL32.dll\').f').join(), /asks for KERNEL32/,
        'reached elsewhere in the maker, not in the list the file is given');
    assert.deepEqual(asked('host.arrived(\'C.dll\', use)'), [], 'one waited for');
});
