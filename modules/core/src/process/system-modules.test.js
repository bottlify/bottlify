/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSystemModules } from './system-modules.js';
import { libraryPlaces } from './library-layout.js';

const ALIGN = 0x10000;

/**
 * System modules over a loader that lays every export out 16 bytes apart and
 * a bridge that numbers its traps, each library with the place `sizes` gives.
 *
 * @param {{ long?: boolean, sizes?: Record<string, number[]>,
 *     ordinalsOf?: Record<string, Record<number, string>>,
 *     listed?: (name: string) => string | null }} [given]
 */
function setup({ long = false, sizes = {}, ordinalsOf = {}, listed = undefined } = {}){
    /** @type {any[]} */
    const synthesised = [];
    /** @type {string[]} */
    const registered = [];
    /** What a first call of each listed export asks. @type {(() => any)[]} */
    const called = [];
    /** @type {[number, number][]} */
    const atomic = [];
    /** @type {[string, number, number][]} */
    const parts = [];
    const every = ['a.dll', 'big.dll', 'c.dll', 'oledlg.dll', 'msvcrt.dll', 'd3d9.dll'];
    const modules = createSystemModules({
        places: libraryPlaces(long ? 64 : 32, Object.fromEntries(every.map(name=>
            [name, [sizes[name] ?? [1, 0, 8], sizes[name] ?? [1, 0, 8]]]))),
        loader: {
            hold: (/** @type {any} */ { name, base, size, exportsAt })=>({
                place(){
                    const request = { name, base, size, ...exportsAt() };
                    synthesised.push(request);
                    const at = new Map(request.exports.map((/** @type {any} */ entry,
                        /** @type {number} */ index)=>[entry.name, base + 0x1000 + index * 16]));
                    const module = {
                        size: 0x1000 + request.exports.length * 16,
                        entryPoint: request.entryPoint ? base + 0x800 : 0,
                        addressOf: (/** @type {string} */ export_)=>at.get(export_) ?? null,
                        ownAddressOf: (/** @type {string} */ export_)=>at.get(export_) ?? null,
                        addressOfOrdinal: (/** @type {number} */ ordinal)=>{
                            const entry = request.exports.find((/** @type {any} */ one,
                                /** @type {number} */ index)=>
                                (one.ordinal ?? index + 1) === ordinal);
                            return entry ? at.get(entry.name) : null;
                        },
                        entries: ()=>[...at],
                    };
                    request.written?.(module);
                    return module;
                },
            }),
        },
        bridge: {
            register: (/** @type {string} */ label, /** @type {any} */ _, library = '')=>{
                registered.push(library ? `${library}!${label}` : label);
                return 0x100000 + registered.length * 16;
            },
            registerListed: (/** @type {string} */ name, /** @type {number} */ popBytes,
                /** @type {string} */ library, /** @type {(name: string) => any} */ specOf)=>
                registered.push(`${library}!${name} pops ${popBytes}`)
                    && called.push(()=>specOf(name)),
            labelSpan: ()=>{},
        },
        cpu: { stubAt: ()=>null },
        atomicCode: (address, length)=>void atomic.push([address, length]),
        long, ordinalsOf,
        start: 0x02000000,
        librarySpace: {},
        placeLibrary: ()=>({ error: 'unused' }),
        reportDivergence: ()=>{},
        release: ()=>0,
        listed,
        engine: { from: 0x1000000, within: (from, to, place, name)=>{
            parts.push([name, from, to]);
            return place(()=>0);
        } },
    });
    return { modules, synthesised, registered, atomic, parts, called };
}

const handler = { handler: ()=>0 };

test('each module has its own place, whatever is made before it, and is made when asked', ()=>{
    const { modules, synthesised, parts } = setup({ sizes: {
        'a.dll': [1, 2, 8], 'big.dll': [3, 0, 8], 'c.dll': [1, 1, 8] } });
    let makes = 0;
    const c = modules.build('c.dll', ()=>{
        makes++;
        return { Three: handler, DllMain: handler };
    });
    const a = modules.build('a.dll', ()=>({ One: handler }));
    assert.equal(a.base, 0x02000000);
    assert.equal(c.base, 0x02000000 + 4 * ALIGN, 'past a module larger than one granule');
    assert.equal(modules.end(), 0x02000000 + 8 * ALIGN, 'every library\'s place, made or not');
    assert.deepEqual([makes, synthesised.length, c.placed, c.entryPoint], [0, 0, false, 0]);
    assert.equal(c.size, ALIGN, 'the span held for it');
    assert.equal(c.addressOf('Three'), c.base + 0x1000);
    assert.equal(c.addressOf('Missing'), null);
    assert.deepEqual([makes, c.placed, c.entryPoint], [1, true, c.base + 0x800], 'made once');
    assert.equal(c.size, 0x1020, 'the image\'s own size');
    assert.equal(a.loaded, false, 'not loaded until something imports or loads it');
    assert.deepEqual(parts, [['c.dll', 0x1002000, 0x1003000]], 'its routines past a\'s two pages');
});

test('a listed library is placed with none of its functions made, until one is called', ()=>{
    const { modules, synthesised, registered, called } = setup({
        listed: (/** @type {string} */ name)=>(name === 'a.dll' ? 'One,2,7 Two,0' : null) });
    let makes = 0;
    const a = modules.build('a.dll', ()=>{
        makes++;
        return { One: handler };
    });
    a.place();
    assert.deepEqual(synthesised[0].exports.map((/** @type {any} */ { name, ordinal })=>
        [name, ordinal]), [['One', 7], ['Two', undefined]]);
    assert.deepEqual(registered, ['a.dll!One pops 8', 'a.dll!Two pops 0']);
    assert.equal(makes, 0);
    assert.equal(called[0](), handler);
    assert.equal(called[0](), handler);
    assert.equal(makes, 1, 'made once');
    assert.throws(called[1], /a\.dll!Two is listed and not made/);
});

test('a library with no place in the layout is refused by name', ()=>{
    assert.throws(()=>setup().modules.build('new.dll', ()=>({})), /new\.dll has no place/);
});

test('an export keeps the number its library is imported by, and a trap is named for it', ()=>{
    const { modules, synthesised, registered } = setup({
        ordinalsOf: { 'oledlg.dll': { 3: 'OleUIInsertObjectA', 40: 'NotImplemented' } } });
    const record = modules.build('oledlg.dll', ()=>({
        OleUIInsertObjectA: handler, DllMain: handler }));
    record.place();
    assert.equal(synthesised[0].exports.find((/** @type {any} */ entry)=>entry.name
        === 'OleUIInsertObjectA').ordinal, 3);
    assert.equal(record.addressOfOrdinal(3), record.addressOf('OleUIInsertObjectA'));
    assert.equal(record.addressOfOrdinal(40), null, 'a number whose function is not here');
    assert.deepEqual(registered, ['oledlg.dll!OleUIInsertObjectA', 'oledlg.dll!DllMain']);
    assert.equal(synthesised[0].entryPoint, 'DllMain', 'a table with DllMain has an entry point');
});

test('a 64-bit process leaves out what is i386 alone, and says which', ()=>{
    const i386 = { code: ()=>new Uint8Array([0xc3]) };
    const both = { code: ()=>new Uint8Array([0xc3]), long: ()=>new Uint8Array([0xc3]) };
    const narrow = setup();
    const table = { _chkesp: i386, memcpy: both, exit: handler };
    narrow.modules.build('msvcrt.dll', ()=>table).place();
    assert.equal(narrow.synthesised[0].exports.length, 3);
    assert.deepEqual(narrow.modules.leftOutAt64, []);
    const wide = setup({ long: true });
    wide.modules.build('msvcrt.dll', ()=>table).place();
    assert.deepEqual(wide.synthesised[0].exports.map((/** @type {any} */ entry)=>entry.name),
        ['memcpy', 'exit']);
    assert.deepEqual(wide.modules.leftOutAt64, ['msvcrt.dll!_chkesp']);
});

test('a 64-bit module says where its own code lies once it is placed, a 32-bit one that with'
    + ' faults of its own alone', ()=>{
    for (const long of [true, false])
    {
        const { modules } = setup({ long });
        const faults = [{ from: 0, to: 4, at: 8, args: 0, heard: 'handled' }];
        const guarded = ()=>Object.assign(new Uint8Array(16), { faults });
        const module = modules.build('a.dll', ()=>({
            Trap: handler,
            Own: { code: ()=>new Uint8Array(4), long: ()=>new Uint8Array(12) },
            Guarded: { code: guarded, long: guarded },
        }));
        assert.deepEqual(module.routines, [], 'not placed yet');
        const [own, at] = ['Own', 'Guarded'].map(name=>Number(module.addressOf(name)));
        assert.deepEqual(module.routines, [...long
            ? [{ from: own, to: own + 12, faults: undefined }] : [],
        { from: at, to: at + 16, faults }]);
    }
});

test('an export that runs unbroken is told to the kernel at its address and length', ()=>{
    const { modules, atomic } = setup();
    const record = modules.build('d3d9.dll', ()=>({
        Plain: { code: ()=>new Uint8Array(4) },
        Held: { code: ()=>new Uint8Array(12), unbroken: true },
    }));
    record.place();
    assert.deepEqual(atomic, [[record.addressOf('Held'), 12]]);
});
