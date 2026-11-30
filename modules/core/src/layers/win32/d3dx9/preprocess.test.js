/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { freshSpace } from '../../cache/testing.fixture.js';
import { evaluate, preprocess } from './preprocess.js';
import { createD3dxFunctions } from './functions.js';
import { guestOver, recordingGuest } from '../common/guest.fixture.js';
import { argBytesOf } from '../../../system/signature.js';

test('macros expand, with and without parameters, and the program\'s own are defined', async()=>{
    const result = await preprocess([
        '#define SCALE 2.0',
        '#define MUL(a, b) ((a) * (b))',
        'float x = MUL(SCALE, y); // a comment',
        'float z = QUALITY;',
        '#undef SCALE',
        'float w = SCALE;',
    ].join('\n'), { defines: [['QUALITY', '3']] });
    assert.deepEqual(result, { text: ['', '', 'float x = ((2.0) * (y)); ', 'float z = 3;', '',
        'float w = SCALE;'].join('\n') });
});

test('conditions take their branch, and every source line keeps a line of the output', async()=>{
    const source = [
        '#if defined(SM3) && LEVEL > 1',
        'three',
        '#elif LEVEL == 1',
        'one',
        '#else',
        'other',
        '#endif',
        '#ifndef SM3',
        'no sm3',
        '#endif',
        '/* a block',
        '   comment */ after',
        'joined \\',
        'line',
    ].join('\n');
    const one = await preprocess(source, { defines: [['LEVEL', '1']] });
    assert.ok('text' in one);
    const lines = one.text.split('\n');
    assert.equal(lines.length, 14, 'line for line');
    assert.deepEqual(lines.map(line=>line.trim()).filter(Boolean),
        ['one', 'no sm3', 'after', 'joined line']);
    const three = await preprocess(source, { defines: [['LEVEL', '2'], ['SM3', '']] });
    assert.ok('text' in three);
    assert.deepEqual(three.text.split('\n').map(line=>line.trim()).filter(Boolean),
        ['three', 'after', 'joined line']);
});

test('an include is asked for and read in place; one that cannot be opened is an error', async()=>{
    /** @type {string[]} */
    const asked = [];
    const result = await preprocess('#include "common.fxh"\nfloat a = SHARED;', {
        include: name=>{
            asked.push(name);
            return Promise.resolve(name === 'common.fxh' ? '#define SHARED 4\n' : null);
        },
    });
    assert.deepEqual(asked, ['common.fxh']);
    assert.ok('text' in result && result.text.endsWith('float a = 4;'));
    assert.deepEqual(await preprocess('#include <missing.h>', { include: ()=>null }),
        { error: 'memory(1): cannot open include file \'missing.h\'' });
    assert.deepEqual(await preprocess('#error stop here'),
        { error: 'memory(1): #error stop here' });
});

test('#if expressions follow C', ()=>{
    const macros = new Map([['A', { params: null, body: '3' }]]);
    assert.equal(evaluate('A * 2 + 1 == 7 && !defined B', macros), 1);
    assert.equal(evaluate('(A << 2) | 1', macros), 13);
    assert.equal(evaluate('A > 5 ? 10 : 20', macros), 20);
    assert.equal(evaluate('UNDEFINED', macros), 0);
});

test('D3DXPreprocessShader answers the text in a buffer; D3DXCompileShader fails on an error',
    async()=>{
        const memory = new Uint8Array(0x8000);
        const view = new DataView(memory.buffer);
        let free = 0x4000;
        /** @type {any[]} */
        const published = [];
        /** @type {string[]} */
        const said = [];
        const fns = /** @type {any} */ (createD3dxFunctions({ compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images'),
            guest: guestOver(memory),
            heap: { allocate: bytes=>{
                const at = free;
                free += bytes + 15 & ~15;
                return at;
            }, free: ()=>{} },
            vtables: { publish: object=>{
                published.push(object);
                return 0x100 + published.length * 0x10;
            } },
            divergence: api=>said.push(api),
        }));
        const source = new TextEncoder().encode('#define K 2\nfloat x = K;');
        memory.set(source, 0x1000);
        memory.set(new TextEncoder().encode('LIGHTS\x004\0'), 0x1100);
        view.setUint32(0x1200, 0x1100, true);
        view.setUint32(0x1204, 0x1107, true);
        assert.equal(argBytesOf(fns.D3DXPreprocessShader), 24);
        assert.equal(await fns.D3DXPreprocessShader.handler([0x1000, source.length, 0x1200, 0,
            0x50, 0x54]), 0);
        assert.equal(view.getUint32(0x50, true), 0x110);
        const text = published[0].state;
        assert.equal(new TextDecoder().decode(memory.subarray(text.data, text.data + text.size)),
            '\nfloat x = 2;\0', 'the text, ended by a NUL');

        memory.set(new TextEncoder().encode('main\0ps_2_0\0'), 0x1300);
        assert.equal(argBytesOf(fns.D3DXCompileShader), 40);
        assert.equal(await fns.D3DXCompileShader.handler([0x1000, source.length, 0, 0, 0x1300,
            0x1305, 0, 0x60, 0x64, 0x68]) >>> 0, 0x80004005, 'E_FAIL');
        assert.deepEqual([0x60, 0x68].map(at=>view.getUint32(at, true)), [0, 0],
            'no shader, no table');
        const errors = published[1].state;
        const message = memory.subarray(errors.data, errors.data + errors.size);
        assert.match(new TextDecoder().decode(message),
            /error X3501: 'main': entrypoint not found/);
        assert.deepEqual(said, ['D3DXCompileShader']);
    });

test('an #include goes to the program\'s ID3DXInclude, Open then Close, on the caller\'s thread',
    async()=>{
        const memory = new Uint8Array(0x8000);
        const view = new DataView(memory.buffer);
        let free = 0x4000;
        /** @type {{ entry: number, thread: any }[]} */
        const calls = [];
        const fns = /** @type {any} */ (createD3dxFunctions({ compiles: freshSpace('d3dx-compiles'), images: freshSpace('d3dx-images'),
            guest: guestOver(memory),
            heap: { allocate: bytes=>{
                const at = free;
                free += bytes + 15 & ~15;
                return at;
            }, free: ()=>{} },
            vtables: { publish: ()=>0x700 },
            currentThread: ()=>'main',
            callGuest: ({ entry, args, thread })=>{
                calls.push({ entry, thread });
                if (entry === 0x900)
                {
                    // Open: the file's text at 0x3000, its length after.
                    memory.set(new TextEncoder().encode('#define N 5\n'), 0x3000);
                    view.setUint32(args[4], 0x3000, true);
                    view.setUint32(args[5], 12, true);
                }
                return Promise.resolve(0);
            },
        }));
        // An ID3DXInclude: its vtable's two slots, Open and Close.
        view.setUint32(0x2000, 0x2100, true);
        view.setUint32(0x2100, 0x900, true);
        view.setUint32(0x2104, 0x904, true);
        const source = new TextEncoder().encode('#include "n.fxh"\nfloat n = N;');
        memory.set(source, 0x1000);
        assert.equal(await fns.D3DXPreprocessShader.handler([0x1000, source.length, 0, 0x2000,
            0x50, 0]), 0);
        assert.deepEqual(calls,
            [{ entry: 0x900, thread: 'main' }, { entry: 0x904, thread: 'main' }]);
    });

test('an include is closed once it and what it includes are read, its own includes opened'
    + ' first, each told the file that includes it', async()=>{
    /** @type {string[]} */
    const events = [];
    const files = /** @type {Record<string, string>} */ ({
        'outer.h': '#include "inner.h"\n#define OUTER INNER',
        'inner.h': '#define INNER 7',
    });
    /** @param {string} name @param {boolean} _system @param {string} parent */
    const open = (name, _system, parent)=>{
        events.push(`open ${name} from ${parent}`);
        return files[name] ?? null;
    };
    const include = Object.assign(open, { close: (/** @type {string} */ name)=>{
        events.push(`close ${name}`);
    } });
    const result = await preprocess('#include "outer.h"\nint a = OUTER;', { include });
    assert.ok(!('error' in result) && /int a = 7;/.test(result.text ?? String(result)));
    assert.deepEqual(events, ['open outer.h from memory', 'open inner.h from outer.h',
        'close inner.h', 'close outer.h']);
});

test('in a 64-bit process D3DXMACRO\'s pointers and ID3DXInclude\'s methods and data are whole',
    async()=>{
        const HIGH = 0x2_0000_0000;
        const { guest, use } = recordingGuest({ pointerSize: 8 });
        const memory = new Uint8Array(0x8000);
        use(memory);
        let free = 0x4000;
        /** @type {number[]} */
        const calls = [];
        /** @type {any[]} */
        const published = [];
        const fns = /** @type {any} */ (createD3dxFunctions({ compiles: freshSpace('d3dx-compiles'),
            images: freshSpace('d3dx-images'),
            guest,
            heap: { allocate: bytes=>{
                const at = free;
                free += bytes + 15 & ~15;
                return at;
            }, free: ()=>{} },
            vtables: { publish: object=>{
                published.push(object);
                return 0x100 + published.length * 0x10;
            } },
            currentThread: ()=>'main',
            callGuest: ({ entry, args })=>{
                calls.push(entry);
                if (entry === HIGH + 0x900)
                {
                    guest.writeAnsi(HIGH + 0x3000, '#define N 5\n');
                    guest.setPtr(args[4], HIGH + 0x3000);
                    guest.set32(args[5], 12);
                }
                return Promise.resolve(0);
            },
        }));
        guest.writeAnsi(HIGH + 0x1100, 'LIGHTS');
        guest.writeAnsi(HIGH + 0x1107, '4');
        guest.setPtr(0x1200, HIGH + 0x1100);
        guest.setPtr(0x1208, HIGH + 0x1107);
        guest.setPtr(0x1210, 0);
        guest.setPtr(0x2000, 0x2100);
        guest.setPtr(0x2100, HIGH + 0x900);
        guest.setPtr(0x2108, HIGH + 0x904);
        const source = new TextEncoder().encode('#include "n.fxh"\nfloat n = N * LIGHTS;');
        memory.set(source, 0x1000);
        assert.equal(await fns.D3DXPreprocessShader.handler([0x1000, source.length, 0x1200,
            0x2000, 0x50, 0]), 0);
        assert.deepEqual(calls, [HIGH + 0x900, HIGH + 0x904], 'Open, then Close');
        const text = published[0].state;
        assert.match(new TextDecoder().decode(guest.view(text.data, text.size)),
            /float n = 5 \* 4;/);
    });
