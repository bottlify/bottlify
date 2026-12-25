/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * check-signatures.mjs's reading of a library's exports and how the counts are held to the
 * baseline. The sweep over the layers is the check itself (`npm run check:boundaries`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compare, exportsOf, routineCuts, untypedOf } from './check-signatures.mjs';
import { bareTrapsOf, elidedOf, sourceOf } from './handler-parameters.mjs';
import { WIDEST, layerAt } from './check-wide-addresses.mjs';
import { PCI_VENDOR_IDS, VIDEO_CARDS } from '../../modules/core/src/layers/win32/devices.js';
import { WINDOWS_VERSIONS } from '../../modules/core/src/layers/win32/kernel32/versions.js';

const handler = ()=>0;

test('an export without a signature is counted in each library that has it, data in none', ()=>{
    assert.deepEqual(exportsOf({
        'one.dll': { Named: { argBytes: 4, handler }, Signed: { sig: 'BOOL Signed(void)', handler },
            table: { data: new Uint8Array(4) } },
        'two.dll': { Named: { argBytes: 4, handler }, Signed: { argBytes: 0, handler } },
        'none.dll': undefined,
    }), { unsigned: { 'one.dll': ['Named'], 'two.dll': ['Named', 'Signed'] }, untyped: {},
        variadics: {} });
});

test('a variadic that reads the stack itself is counted, one told where they lie is not', ()=>{
    const sig = 'int printf(const char *format, ...)';
    assert.deepEqual(exportsOf({ 'c.dll': { made: { sig, handler },
        byHand: { sig, argBytes: 132, handler } } }).variadics, { 'c.dll': ['byHand'] });
    assert.deepEqual(compare({ variadics: { 'c.dll': 1 } }, {}),
        ['variadics c.dll: 1, 0 allowed']);
});

test('a type of no kind is told as it is written, a result\'s among them', ()=>{
    assert.deepEqual(untypedOf('BOOL Known(HWND hwnd, const RECT *rect)'), []);
    assert.deepEqual(untypedOf('Answered Made(Mystery one, DWORD two)'),
        ['Answered', 'Mystery one']);
});

test('a count that rose fails, and one that fell until it is written down', ()=>{
    const baseline = { unsigned: { a: 2, b: 1 }, patches: { '>>> 0': 3 } };
    /** @param {Record<string, number>} unsigned @param {number} sites */
    const told = (unsigned, sites)=>compare({ unsigned, patches: { '>>> 0': sites } }, baseline)
        .length;
    assert.equal(told({ a: 2, b: 1 }, 3), 0);
    assert.equal(told({ a: 3, b: 1 }, 3), 1);
    assert.equal(told({ a: 2, b: 1, c: 1 }, 3), 1);
    assert.equal(told({ a: 2 }, 2), 2);
});

test('a trap that hands on to an export\'s handler says its declaration', ()=>{
    /** @param {string} spec */
    const bare = spec=>bareTrapsOf(sourceOf('one.js',
        `const trap = builder.register(\`KERNEL32.dll!\${name}\`, ${spec});`)).length;
    const behind = 'handler: args=>table[name].handler(args)';
    assert.equal(bare(`{ argBytes: argBytesOf(table[name]), ${behind} }`), 1);
    assert.equal(bare(`{ argBytes: 4, ...sizesOf(name), ${behind} }`), 1);
    assert.equal(bare('{ argBytes: 4, handler: entry.handler }'), 1);
    assert.equal(bare('{ argBytes: 4, handler: args=>bridge.callExport(entry, args) }'), 1);
    assert.equal(bare(`{ ...table[name], ${behind} }`), 0);
    assert.equal(bare('{ sig: this.sig, handler: this.handler }'), 0);
    assert.equal(bare('{ argBytes: 4, handler: ([job])=>run(job) }'), 0, 'a trap of its own');
    assert.equal(bare('entry'), 0, 'the export itself');
    assert.equal(bare(`{ ...shapeOf(table[name]), ${behind} }`), 0);
    assert.equal(bare('{ argBytes: 0, handler: refusal.handler }'), 0, 'nothing to declare');
    // What it allows is nothing: a file with one is red whatever the baseline has not.
    assert.deepEqual(compare({ traps: { 'a.js': 1 } }, {}), ['traps a.js: 1, 0 allowed']);
});

test('a signature that leaves its parameters out is found; one that ends in ... is whole', ()=>{
    /** @param {string} code */
    const elided = code=>elidedOf(sourceOf('one.js', code)).length;
    assert.equal(elided("const a = { sig: 'INT F(..., LPCWSTR pString, ...)', invoke: f(1) };"), 1);
    assert.equal(elided("const a = { sig: 'INT F(HWND hwnd, ..., ' + 'int n)' };"), 1);
    assert.equal(elided("const a = cdecl('int f(int a, ..., int b)', ([a])=>a);"), 1);
    assert.equal(elided("const a = { sig: 'int f(const char *format, ...)' };"), 0);
    assert.equal(elided("say('one, ..., two');"), 0);
    assert.deepEqual(compare({ elided: { 'a.js': 1 } }, {}), ['elided a.js: 1, 0 allowed']);
});

test('no Windows and no card has a function the widest machine lacks', async()=>{
    /** @param {Record<string, any>} machine */
    const namesOf = async machine=>{
        const layer = await layerAt(0x100000, { machine });
        const names = Object.entries(layer.libraries).flatMap(([library, specs])=>
            Object.keys(specs ?? {}).map(name=>`${library}!${name}`));
        await layer.dispose();
        return names;
    };
    const widest = new Set(await namesOf(WIDEST));
    assert.ok(widest.has('nvapi64.dll!NvAPI_GetDisplayDriverVersion'), 'a card\'s own library');
    for (const machine of [{},
        ...Object.keys(WINDOWS_VERSIONS).map(windows=>({ windows })),
        ...Object.keys(VIDEO_CARDS).map(profile=>({ videoCard: { profile } })),
        ...Object.keys(PCI_VENDOR_IDS).map(vendor=>({ videoCard: { vendor } }))])
    {
        assert.deepEqual((await namesOf(machine)).filter(name=>!widest.has(name)), [],
            `${JSON.stringify(machine)} has what no check has read`);
    }
});

test('a routine of the program\'s called at its low dword is found, however it is called', ()=>{
    const calls = (/** @type {string} */ text)=>routineCuts(text).map(({ call })=>call);
    assert.deepEqual(calls('await call(proc >>> 0, [data], thread)'), ['call(proc >>> 0']);
    assert.deepEqual(calls('host.call(\n    job.entry | 0,\n    [])'), ['call( job.entry | 0']);
    assert.deepEqual(calls('h.callGuest({ args, entry: to >>> 0 })'),
        ['callGuest({ args, entry: to >>> 0']);
    assert.deepEqual(calls('call(wholeAddress(proc), [point.x >>> 0])'), []);
    assert.deepEqual(routineCuts('one();\ncall(p >>> 0)').map(({ line })=>line), [2]);
});
