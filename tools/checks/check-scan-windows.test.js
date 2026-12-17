/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scanTree } from './check-scan-windows.mjs';

/**
 * The scan over a tree of the files given, by path under it.
 *
 * @param {Record<string, string>} files
 */
function scanned(files){
    const src = mkdtempSync(join(tmpdir(), 'scan-windows-'));
    try
    {
        for (const [path, code] of Object.entries(files))
        {
            mkdirSync(join(src, path, '..'), { recursive: true });
            writeFileSync(join(src, path), code);
        }
        return scanTree(src);
    }
    finally
    {
        rmSync(src, { recursive: true, force: true });
    }
}

test('a port window read from where a string starts and searched for its end fails', ()=>{
    const { problems, windows } = scanned({
        'layers/a.js': [
            'export const name = (guest, address)=>{',
            '    const bytes = guest.view(address, 256);',
            '    return bytes.subarray(0, bytes.indexOf(0));',
            '};',
            'export function tokens(host, at){',
            '    const STEP = 64;',
            '    const words = host.guest.snapshot(at, STEP);',
            '    for (let i = 0; i < words.length; i++)',
            '    {',
            '        if (words[i] === 0)',
            '        {',
            '            return i;',
            '        }',
            '    }',
            '    return -1;',
            '}',
        ].join('\n'),
    });
    assert.equal(windows, 2);
    assert.equal(problems.length, 2, problems.join('\n'));
    assert.match(problems[0], /a\.js:2: view\(address, 256\) reads a window of 256 bytes/);
    assert.match(problems[1], /a\.js:7: snapshot\(at, STEP\) reads a window of 64 bytes/);
});

test('a scan that stops where it should, a record read whole, a field and memory itself pass',
    ()=>{
        const { problems, windows, sanctioned } = scanned({
            'layers/b.js': [
                "import { readToTerminator } from './scan-windows.js';",
                'export const name = (guest, at)=>readToTerminator(guest, at, 1, 256).bytes;',
                'export const path = (guest, address)=>guest.cstr(address);',
                'export const header = (guest, at)=>{',
                '    const bytes = guest.view(at, 64);',
                '    return bytes[0] | bytes[1] << 8;',
                '};',
                'export const field = (guest, at)=>{',
                '    const face = guest.view(at + LOGFONT.faceName, 32);',
                '    return face.indexOf(0);',
                '};',
            ].join('\n'),
            // The memory layer makes the scans that stop at a region's end.
            'layers/memory/c.js': [
                'export const scan = (view, address)=>view(address, 256).indexOf(0);',
            ].join('\n'),
        });
        assert.deepEqual(problems, []);
        assert.equal(windows, 2, 'the record and the field are windows, neither a scan');
        assert.equal(sanctioned, 2);
    });

test('port fields and spans are bounded reads even when they take the port first', ()=>{
    const { windows, problems } = scanned({
        'layers/a.js': [
            'function text(guest, address){',
            '    const field = guestFields(guest, address, 128);',
            '    const whole = guest.contiguous(address, 80);',
            '    const block = checkedSpan(guest, address, 128);',
            '    const raw = new GuestSpan(guest, address, 32);',
            '    return whole.indexOf(0);',
            '}',
        ].join('\n'),
    });
    assert.equal(windows, 4);
    assert.ok(problems.length > 0);
});

test('a structure-sized scan of a whole field fails even with an imported size', ()=>{
    const { windows, problems } = scanned({
        'layers/names.js': [
            'function text(guest, address){',
            '    const field = guestFields(guest, address, NAME.SIZE);',
            '    for (let i = 0; i < field.byteLength; i++)',
            '    {',
            '        if (field.getUint8(i) === 0) return i;',
            '    }',
            '}',
        ].join('\n'),
    });
    assert.equal(windows, 1);
    assert.equal(problems.length, 1);
});

test('fixed source spans and out arrays searched after a read are covered', ()=>{
    const { windows, problems } = scanned({
        'layers/names.js': [
            'function text(guest, address, words, bytes, floats){',
            '    const field = sourceAt(guest, address, 64);',
            '    guest.readU32sInto(address, 8, words, 0);',
            '    guest.readF32sInto(address, 1, floats);',
            '    guest.snapshot(address, 16, bytes);',
            '    return words.indexOf(0) + bytes.indexOf(0);',
            '}',
        ].join('\n'),
    });
    assert.equal(windows, 3);
    assert.equal(problems.length, 2);
});

test('a guest vector checked for a terminator covers the out array and the returned value', ()=>{
    const { windows, problems } = scanned({
        'layers/vectors.js': [
            'function values(guest, kit, at, into){',
            '    guest.f32s(at, 8, into);',
            '    const ints = kit.i32s(at, 4);',
            '    const floats = kit.f32s(at, 6);',
            '    guest.f32s(at, 1, into);',
            '    return into.indexOf(0) + ints.indexOf(0) + floats.indexOf(0);',
            '}',
        ].join('\n'),
    });
    assert.equal(windows, 3);
    assert.equal(problems.length, 3);
    assert.match(problems[0], /32 bytes/);
    assert.match(problems[1], /16 bytes/);
    assert.match(problems[2], /24 bytes/);
});
