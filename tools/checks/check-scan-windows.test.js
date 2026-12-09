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
