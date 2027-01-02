/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What NtQueryObject names, asked by a program of either width: an object made by a name has
 * it, a second of the name collides with it or, as OBJ_OPENIF asks, opens it, and one made
 * with none has an empty name.
 * Its exit code says the check that failed; 0, none.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { at, held, run, widthProgram } from '../../../../../../tools/fixtures/width-program.mjs';

const ALL = 0x1f000f;
const KEY = '\\Registry\\Machine\\Software\\kept';
const KEY_NAME_INFORMATION = 3;
const STATUS_KEY_DELETED = 0xc000017c;
const OBJECT_NAME_INFORMATION = 1;
const OBJ_OPENIF = 0x80;
const STATUS_OBJECT_NAME_EXISTS = 0x40000000;
const STATUS_NOT_IMPLEMENTED = 0xc0000002;
const STATUS_OBJECT_NAME_COLLISION = 0xc0000035;

/**
 * Each create, by its arguments after the attributes.
 *
 * @type {[string, import('../../../../../../tools/fixtures/width-program.mjs').Argument[]][]}
 */
const CREATES = [['NtCreateDebugObject', [0]], ['NtCreateEvent', [0, 0]], ['NtCreateMutant', [0]],
    ['NtCreateJobObject', []], ['NtCreateIoCompletion', [0]],
    ['NtCreateSection', [at('size'), 4, 0x8000000, 0]]];

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`an object is named as it was made, ${bits}-bit`, async()=>{
        const name = '\\Sessions\\1\\BaseNamedObjects\\kept';
        const pointer = bits / 8;
        const head = 2 * pointer;
        const executable = widthProgram(bits, {
            imports: { 'ntdll.dll': [...CREATES.map(([create])=>create), 'NtQueryObject',
                'RtlInitUnicodeString', 'NtSetLdtEntries', 'NtClose', 'NtCreateKey', 'NtQueryKey',
                'NtDeleteKey'], 'KERNEL32.dll': ['lstrcmpW', 'lstrcmpiW',
                'ExitProcess'] },
            data: { key: [...Buffer.from(`${KEY}\0`, 'utf16le')],
                name: [...Buffer.from(`${name}\0`, 'utf16le')], string: 16,
                attributes: [6 * pointer, ...new Array(47).fill(0)], place: 8, object: 8,
                other: 8, told: 256, length: 4,
                size: [0, 0x10, 0, 0, 0, 0, 0, 0] },
        }, w=>{
            let checks = 0;
            /** EAX is `value`, or the program ends with the check's number. @param {number} value */
            const expect = value=>{
                const next = `next ${++checks}`;
                w.put(0x3d, value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24);
                w.jump('jz', next);
                w.call('ExitProcess', [checks]);
                w.label(next);
            };
            /** @param {string} object @param {number} length */
            const nameLength = (object, length)=>{
                w.call('NtQueryObject', [held(object), OBJECT_NAME_INFORMATION, at('told'), 256,
                    at('length')]);
                expect(0);
                w.load('length');
                expect(length);
            };
            w.call('RtlInitUnicodeString', [at('string'), at('name')]);
            w.address('string');
            w.keep('attributes', 2 * pointer);
            for (const [create, rest] of CREATES)
            {
                w.store('attributes', 3 * pointer, 0);
                w.call(create, [at('object'), ALL, at('attributes'), ...rest]);
                expect(0);
                nameLength('object', head + (name.length + 1) * 2);
                w.copy('told', pointer, 'place');
                w.call('lstrcmpW', [held('place'), at('name')]);
                expect(0);
                w.call(create, [at('other'), ALL, at('attributes'), ...rest]);
                expect(STATUS_OBJECT_NAME_COLLISION);
                w.store('attributes', 3 * pointer, OBJ_OPENIF);
                w.call(create, [at('other'), ALL, at('attributes'), ...rest]);
                expect(STATUS_OBJECT_NAME_EXISTS);
                nameLength('other', head + (name.length + 1) * 2);
                // The name goes with the last handle: the next kind takes it.
                w.call('NtClose', [held('object')]);
                w.call('NtClose', [held('other')]);
                w.call(create, [at('other'), ALL, 0, ...rest]);
                expect(0);
                nameLength('other', head);
                w.copy('told', pointer, 'place');
                w.load('place');
                expect(0);
            }
            w.call('RtlInitUnicodeString', [at('string'), at('key')]);
            w.call('NtCreateKey', [at('object'), 0xf003f, at('attributes'), 0, 0, 0, 0]);
            expect(0);
            nameLength('object', head + (KEY.length + 1) * 2);
            w.copy('told', pointer, 'place');
            w.call('lstrcmpiW', [held('place'), at('key')]);
            expect(0);
            w.call('NtQueryKey', [held('object'), KEY_NAME_INFORMATION, at('told'), 256,
                at('length')]);
            expect(0);
            w.load('length');
            expect(4 + KEY.length * 2);
            w.call('NtDeleteKey', [held('object')]);
            expect(0);
            w.call('NtQueryObject', [held('object'), OBJECT_NAME_INFORMATION, at('told'), 256,
                at('length')]);
            expect(STATUS_KEY_DELETED);
            // Each entry is eight bytes by value: two dwords of an i386 stack, one register.
            w.call('NtSetLdtEntries', bits === 64 ? [0, 0, 0, 0] : [0, 0, 0, 0, 0, 0]);
            expect(STATUS_NOT_IMPLEMENTED);
            w.call('ExitProcess', [0]);
        });
        assert.equal((await run(executable, /^$/)).code, 0);
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a window station and a desktop have names, ${bits}-bit`, async()=>{
        const pointer = bits / 8;
        const names = { station: '\\Sessions\\1\\Windows\\WindowStations\\WinSta0',
            desktop: '\\Default' };
        const executable = widthProgram(bits, {
            imports: { 'ntdll.dll': ['NtQueryObject'], 'KERNEL32.dll': ['lstrcmpW',
                'GetCurrentThreadId', 'ExitProcess'], 'USER32.dll': ['GetProcessWindowStation',
                'GetThreadDesktop'] },
            data: { ...Object.fromEntries(Object.entries(names).map(([name, text])=>
                [name, [...Buffer.from(`${text}\0`, 'utf16le')]])), object: 8, place: 8,
            told: 256 },
        }, w=>{
            for (const name of Object.keys(names))
            {
                if (name === 'station')
                {
                    w.call('GetProcessWindowStation', []);
                }
                else
                {
                    w.call('GetCurrentThreadId', []);
                    w.keep('place');
                    w.call('GetThreadDesktop', [held('place')]);
                }
                w.keep('object');
                w.call('NtQueryObject', [held('object'), OBJECT_NAME_INFORMATION, at('told'), 256,
                    0]);
                w.fold();
                w.copy('told', pointer, 'place');
                w.call('lstrcmpW', [held('place'), at(name)]);
                w.fold();
            }
            w.exit();
        });
        assert.equal((await run(executable, /^$/)).code, 0);
    });
}
