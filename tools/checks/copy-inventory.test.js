/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * copy-inventory.mjs's reading of one file: each kind it names, by the types
 * the compiler gives, and what it leaves - a slice of a string, a set on a Map,
 * or methods of a map. Supplied and locally allocated destinations differ.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import ts from 'typescript';
import { fileReadUses } from './returned-reads.mjs';
import { countByFile, inventory } from './copy-inventory.mjs';

/** @param {string} code */
function kindsOf(code){
    const dir = mkdtempSync(join(tmpdir(), 'copy-inventory-'));
    try
    {
        const file = join(dir, 'sample.js');
        writeFileSync(file, code);
        const program = ts.createProgram([file], { allowJs: true, checkJs: true, noEmit: true,
            target: ts.ScriptTarget.ES2022 });
        return inventory(program, name=>name.replaceAll('\\', '/') === file.replaceAll('\\', '/'))
            .map(site=>`${site.fn}: ${site.kind}`);
    }
    finally
    {
        rmSync(dir, { recursive: true, force: true });
    }
}

test('each kind of copy is named, in the function it is in', ()=>{
    const code = [
        '/** @param {any} guest @param {Uint8Array} bytes @param {Uint8Array} other',
        ' * @param {WebAssembly.Memory} memory */',
        'export function sample(guest, bytes, other, memory){',
        '    guest.readMemory(16, 4);',
        '    guest.readBytes(16, 4).slice();',
        '    guest.writeMemory(16, bytes);',
        '    guest.wstr(16);',
        '    bytes.slice(0, 2);',
        '    bytes.set(other, 0);',
        '    Uint8Array.from(bytes);',
        '    Array.from(bytes);',
        '    new Uint32Array(bytes);',
        '    new Uint32Array(memory.buffer, 0, 4);',
        '    new Uint8Array(memory.buffer);',
        '    [...bytes];',
        '    structuredClone(bytes);',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'sample: guest read use',
        'sample: guest -> host (readMemory)',
        'sample: guest read use',
        'sample: guest -> host, then copied again',
        'sample: host -> guest (writeMemory)',
        'sample: guest -> host, string',
        'sample: block copied (.slice)',
        'sample: block into block (.set)',
        'sample: block copied (TypedArray.from)',
        'sample: block into a JS array (Array.from)',
        'sample: block copied (new TypedArray)',
        'sample: block into a JS array ([...])',
        'sample: cloned (structuredClone)',
    ]);
});

test('an opaque destination is counted separately from a new array', ()=>{
    const code = [
        '/** @param {any} guest @param {string} text @param {Map<number, number>} map',
        ' *  @param {Uint8Array} into */',
        'export const sample = (guest, text, map, into)=>{',
        '    text.slice(1);',
        '    map.set(1, 2);',
        '    new Uint8Array(16);',
        '    guest.snapshot(16, 4, into);',
        '};',
    ].join('\n');
    assert.deepEqual(kindsOf(code), ['sample: guest -> unverified destination']);
});

test('joined port windows include borrowed methods, aliases and old manual decoders', ()=>{
    const code = [
        '/** @param {{u8: Function, u32: Function, view: () => Uint8Array}} port */',
        'export function sample(port){',
        '    const borrow = port.view;',
        '    const {view: read} = port;',
        "    const again = port['view'];",
        '    const bytes = borrow();',
        '    const units = new DataView(bytes.buffer);',
        '    String.fromCharCode(units.getUint16(0, true));',
        '    const guarded = ()=>{ return port.view(); };',
        '    new TextDecoder().decode(guarded());',
        '    new TextDecoder().decode(read());',
        '    new TextDecoder().decode(again());',
        '    const texture = { view: ()=>new Uint8Array(4) };',
        '    new TextDecoder().decode(texture.view());',
        '}',
    ].join('\n');
    const window = 'guest window (may join frames)';
    const string = 'guest -> host, string';
    assert.deepEqual(kindsOf(code).map(entry=>entry.split(': ')[1]),
        [window, window, window, string, window, string, string, string]);
});

test('a caller-owned staging array and its later decode are both visible', ()=>{
    const code = [
        '/** @param {any} guest @param {number} size */',
        'export function read(guest, size){',
        '    const into = new Uint8Array(size);',
        '    guest.snapshot(0, size, into);',
        '    return new TextDecoder().decode(into);',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'read: guest -> new host destination',
        'read: guest -> host, string',
    ]);
});

test('typed folds, indirect snapshots and earlier closures keep the origin of the bytes', ()=>{
    const code = [
        '/** @param {any} guest @param {{allocate: (n: number) => Uint8Array}} work',
        ' *  @param {ArrayBuffer} buffer */',
        'export function read(guest, work, buffer){',
        '    const target = work.allocate(16);',
        '    const show = ()=>new TextDecoder().decode(target);',
        '    const {snapshot: take, foldBytes: fold} = guest;',
        '    take(0, 16, target);',
        "    guest['snapshot'](0, 16, new Uint8Array(16));",
        '    const alias = guest.snapshot;',
        '    alias(0, 16, new Uint8Array(buffer));',
        '    const host = new ArrayBuffer(16);',
        '    const view = new Uint8Array(host);',
        '    fold(0, 8, null, view.subarray(4));',
        '    guest.foldBytes(0, 1, null, 0);',
        '    guest.foldBytes(0, 2, null, target.subarray(1));',
        '    take(0, 8, target.slice(2));',
        '    take(0, 8);',
        '    show();',
        '}',
    ].join('\n');
    const owned = 'read: guest -> new host destination';
    const given = 'read: guest -> unverified destination';
    assert.deepEqual(kindsOf(code), [
        'show: guest -> host, string', given, owned, given, owned, given, owned,
        'read: block copied (.slice)', 'read: guest -> host (readMemory)',
    ]);
});

test('local factories and selected vector constructors still allocate a host destination', ()=>{
    const code = [
        '/** @param {any} guest @param {boolean} wide */',
        'export function read(guest, wide){',
        '    const scratch = n=>new Uint8Array(n);',
        '    function make(n){ return scratch(n); }',
        '    const Index = wide ? Uint32Array : Uint16Array;',
        '    const indices = new Index(4);',
        '    guest.snapshot(0, 4, new Uint8Array(indices.buffer));',
        '    guest.snapshot(0, 4, make(4));',
        '    guest.snapshot(0, 4, scratch(4));',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), Array(3).fill('read: guest -> new host destination'));
});

test('two guest reads remain visible through a shared conditional helper', ()=>{
    const shared = [
        'const input = (at, n, save)=>save ? guest.snapshot(at, n) : guest.view(at, n);',
        'const via = input;',
        'function pass(at, n){ const bytes = via(at, n, notify); return bytes; }',
        'function local(pass){ return pass(1, 2); }',
        'function loop(){ return loop(); }',
        'function apply(){',
        '    const one = pass(1, size);',
        '    const two = old ? input(2, size, notify) : null;',
        '    local(fn); loop(); guest.snapshot(0, 1, destination);',
        '}',
    ].join('\n');
    const direct = 'const a = guest.snapshot(1, size), b = old ? guest.snapshot(2, n) : null;';
    for (const text of [direct, shared])
    {
        assert.deepEqual([...fileReadUses(text).values()], [1, 1]);
    }
    assert.deepEqual(kindsOf(shared).filter(name=>name.endsWith('guest read use')),
        ['apply: guest read use', 'apply: guest read use']);
});

test('reading a captured value twice does not allocate twice', ()=>{
    const code = [
        'const saved = guest.snapshot(1, count);',
        'const get = ()=>saved;',
        'const first = get();',
        'const second = get();',
    ].join('\n');
    assert.deepEqual([...fileReadUses(code).values()], [1]);
});

test('a fallback destination still has a host allocation path', ()=>{
    const code = [
        '/** @param {any} guest @param {{saved?: Uint8Array}} images */',
        'function state(guest, images){',
        '    const one = images.saved ?? new Uint8Array(512);',
        '    guest.snapshot(0, 512, one);',
        '    guest.snapshot(0, 32, images.saved || new Uint8Array(32));',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code).filter(name=>name.includes('new host destination')),
        Array(2).fill('state: guest -> new host destination'));
});

test('explicit typed prototypes keep copies visible through call and apply', ()=>{
    const code = [
        '/** @param {any} raw @param {Uint8Array} view */',
        'export function relay(raw, view){',
        '    Uint8Array.prototype.slice.call(raw, 0, 4);',
        '    Uint32Array.prototype.set.apply(raw, [view, 0]);',
        '    ArrayBuffer.prototype.slice.call(raw, 3);',
        '    view.slice.call(view);',
        '    String.prototype.slice.call("abc", 1);',
        '    Map.prototype.set.call(new Map(), 1, view);',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'relay: block copied (.slice)',
        'relay: block into block (.set)',
        'relay: block copied (.slice)',
        'relay: block copied (.slice)',
    ]);
});

test('copy wrappers and a destination from the caller remain visible', ()=>{
    const code = [
        '/** @param {any} guest @param {Uint8Array} out */',
        'function send(guest, out){',
        '    ownedBytes(out);',
        '    takeBytes(out);',
        '    writeRange(out, 0, out);',
        '    putBytes(out, 0, source);',
        '    guest.setMade(0, 4, fill);',
        '    guest.foldBytes(0, 4, null, out);',
        '}',
        'send(port, new Uint8Array(4));',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'send: block copied (.slice)', 'send: block copied (.slice)',
        'send: block into block (.set)', 'send: block into block (.set)',
        'send: host -> guest (writeMemory)',
        'send: guest -> unverified destination',
    ]);
});

test('renamed imports still count the wrapper at the call', ()=>{
    const code = [
        "import { ownedBytes as own, writeRange as write } from './port.js';",
        'function copy(bytes){ write(bytes, 0, own(bytes)); }',
    ].join('\n');
    assert.deepEqual(kindsOf(code), [
        'copy: block into block (.set)', 'copy: block copied (.slice)',
    ]);
});

test('each staged call owns its copy, including a conditional writer and a renamed import', ()=>{
    const code = [
        'function stageRecords(guest, at, size, fill){',
        '    guest.setBytes(at, fill(size));',
        '}',
        'function a(){ stageRecords(g, 0, 4, make); }',
        'function b(){ stageRecords(g, 4, 4, make); }',
        'function c(){ const write = flag ? writeRecords : stageRecords;',
        '    write(g, 8, 4, make); }',
    ].join('\n');
    assert.deepEqual(kindsOf(code), ['a', 'b', 'c'].map(fn=>fn + ': host -> guest (writeMemory)'));
    assert.deepEqual(kindsOf([
        "import { stageRecords as band } from './records.js';",
        "import * as rec from './records.js';",
        'function d(){ const save = band; save(g, 0, 4, make); }',
        'function e(){ rec.stageRecords(g, 0, 4, make); }',
    ].join('\n')), ['d: host -> guest (writeMemory)', 'e: host -> guest (writeMemory)']);
});

test('forwarding wrappers count once at the outer call and preserve unrelated transfers', ()=>{
    const code = [
        'function transformGuestRecords(g, a, b){ g.setMade(a, b, fill); }',
        'function putRow(out, offset, row){ writeRange(out, offset, row); }',
        'function sample(){',
        '    transformGuestRecords(g, a, b); putRow(out, 0, source);',
        '    g.setBytes(0, extra); track.writeMade(4, make);',
        '}',
    ].join('\n');
    assert.deepEqual(kindsOf(code), ['sample: host -> guest (writeMemory)',
        'sample: block into block (.set)', 'sample: host -> guest (writeMemory)']);
});

test('direct output sites have no staged write and replacing each writer restores a copy', ()=>{
    // Only the call fragments go into the fixture program. No project inventory
    // or baseline is used. Packed moves and the two WIC layouts now share code.
    const sites = [
        ['dwrite/analyzer', 'guest.setF32(target +'],
        ['gdiplus/image', 'writePacked(guest, src'],
        ['common/packed', 'guest.set8(dest + i, value'],
        ['common/packed', 'writeRecords(guest, dest, size'],
        ['gdiplus/image', 'guest.set32(dest + x * 4, pixel'],
        ['gdiplus/image', 'stageRecords(guest, place, stride * width'],
        ['gdiplus/image', 'guest.set32(bottom + i, word'],
        ['gdiplus/image', 'guest.set32(at, and ?'],
        ['gdiplus/image', 'guest.set32(thumb.scan0'],
        ['gdiplus/image', 'editRecords(guest, first + line'],
        ['quartz/colorspace', 'guest.set32(dest, result'],
        ['quartz/colorspace', 'stageRecords(guest, buffer, size'],
        ['windowscodecs/functions', 'guest.set8(pixels + i + 3'],
        ['windowscodecs/sources', 'fill(output, 0)'],
        ['windowscodecs/sources', 'fill(output, y)'],
        ['windowscodecs/sources', 'writeRecords(out.guest'],
        ['windowscodecs/objects', 'writePacked(guest, bytes'],
        ['windowscodecs/objects', 'editRecords(guest, address, length'],
        ['windowscodecs/objects', 'guest.set32(address + i, premultiplyBgra'],
        ['shlwapi/url', 'guest.set32(target + at, word'],
        ['oleaut32/picture', 'writeRecords(guest, info + 40'],
        ['oleaut32/picture', 'guest.set32(info + 40 + i * 4'],
        ['msvfw32/codecs', 'memory.set32(dest, value'],
        ['gdi32/drawing', 'stageRecords(guest, destination, length, encode'],
    ];
    const root = new URL('../../modules/core/src/layers/win32/', import.meta.url);
    const samples = [];
    const expected = [];
    for (const name of new Set(sites.map(([file])=>file)))
    {
        const code = readFileSync(new URL(name + '.js', root), 'utf8');
        const source = ts.createSourceFile(name + '.js', code, ts.ScriptTarget.ESNext, true);
        /** @type {ts.CallExpression[]} */
        const calls = [];
        let staged = 0;
        /** @param {ts.Node} node */
        const visit = node=>{
            if (ts.isCallExpression(node))
            {
                calls.push(node);
            }
            if (ts.isIdentifier(node) && node.text === 'stageRecords'
                && !ts.isImportSpecifier(node.parent))
            {
                staged++;
            }
            ts.forEachChild(node, visit);
        };
        visit(source);
        // Keep measured bands visible at the call site.
        assert.equal(staged, Number(['gdiplus/image', 'quartz/colorspace',
            'gdi32/drawing'].includes(name)), name);
        for (const [file, start] of sites)
        {
            if (name !== file)
            {
                continue;
            }
            const matches = calls.filter(call=>code.startsWith(start, call.getStart(source)));
            assert.equal(matches.length, 1, file + ' ' + start);
            const call = matches[0];
            const index = expected.length;
            if (start.startsWith('stageRecords('))
            {
                samples.push('function band' + index + '(){ ' + call.getText(source) + '; }');
                expected.push('band' + index + ': host -> guest (writeMemory)');
                continue;
            }
            samples.push('function direct' + index + '(){ ' + call.getText(source) + '; }');
            const args = code.slice(call.expression.end, call.end);
            samples.push('function mutated' + index + '(){ stageRecords' + args + '; }');
            expected.push('mutated' + index + ': host -> guest (writeMemory)');
        }
    }
    const writes = kindsOf(samples.join('\n')).filter(kind=>kind.endsWith('(writeMemory)'));
    assert.deepEqual(writes, expected);
});

test('the counts are written in the order of the names, whatever order the sites come in', ()=>{
    const sites = [['b.js', 'y'], ['a.js', 'z'], ['b.js', 'x'], ['a.js', 'z']]
        .map(([file, kind])=>({ file, kind }));
    const written = '{"a.js":{"z":2},"b.js":{"x":1,"y":1}}';
    assert.equal(JSON.stringify(countByFile(sites)), written);
    assert.equal(JSON.stringify(countByFile(sites.reverse())), written);
});
