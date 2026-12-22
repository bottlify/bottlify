/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the calls of ntdll and their like write through a pointer, seen by a program of each
 * width: a handle, an address or a size is as wide as its pointers. Each place is filled
 * first, so a high half left alone in a 64-bit process shows, and so does one written over
 * its neighbour in a 32-bit one.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { JOURNAL, programOf, wordsOf } from '../../../../../../tools/fixtures/file-programs.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */
/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Operand} Operand */

const LEFT = 0xcccccccc;
const ALL = 0x1fffff;
const SELF = 0xffffffff;
const MEM_COMMIT_RESERVE = 0x3000;
const PAGE_READWRITE = 4;
const HKEY_LOCAL_MACHINE = 0x80000002;
/** Room for a call's scratch: a name, a structure, a second out. */
const SCRATCH = 0x800;

/**
 * Each call with its arguments by the place it writes to and one after it; what its place
 * holds in its high half where that is no zero.
 *
 * @type {[string, string, (out: Operand, scratch: Operand) => Operand[], number?][]}
 */
const WRITES = [
    ['ntdll.dll', 'NtCreateEvent', out=>[out, ALL, 0, 0, 0]],
    ['ntdll.dll', 'NtCreateMutant', out=>[out, ALL, 0, 0]],
    ['ntdll.dll', 'NtCreateSemaphore', out=>[out, ALL, 0, 0, 1]],
    ['ntdll.dll', 'NtCreateTimer', out=>[out, ALL, 0, 0]],
    ['ntdll.dll', 'NtCreateSection', (out, size)=>[out, ALL, 0, size, PAGE_READWRITE, 0x8000000,
        0]],
    ['ntdll.dll', 'NtCreateIoCompletion', out=>[out, ALL, 0, 0]],
    ['ntdll.dll', 'NtCreateJobObject', out=>[out, ALL, 0]],
    ['ntdll.dll', 'NtCreateDebugObject', out=>[out, ALL, 0, 0]],
    ['ntdll.dll', 'NtDuplicateObject', out=>[SELF, { of: 'event' }, SELF, out, 0, 0, 2]],
    ['ntdll.dll', 'NtGetNextProcess', out=>[0, ALL, 0, 0, out]],
    ['ntdll.dll', 'NtGetNextThread', out=>[SELF, 0, ALL, 0, 0, out]],
    ['ntdll.dll', 'RtlCreateAtomTable', out=>[7, out]],
    ['ntdll.dll', 'RtlCreateEnvironment', out=>[0, out]],
    ['ntdll.dll', 'RtlCreateTimerQueue', out=>[out]],
    ['ntdll.dll', 'TpAllocPool', out=>[out, 0]],
    ['ntdll.dll', 'TpAllocCleanupGroup', out=>[out]],
    ['ADVAPI32.dll', 'RegOpenKeyExA', out=>[HKEY_LOCAL_MACHINE, { text: 'SOFTWARE' }, 0, 0x20019,
        out]],
    // HKEY_CURRENT_USER itself, a LONG widened with its sign.
    ['ADVAPI32.dll', 'RegOpenCurrentUser', out=>[0x20019, out], 0xffffffff],
    ['KERNEL32.dll', 'GetProcessWorkingSetSize', (out, other)=>[SELF, out, other]],
];

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a handle, an address or a size written out is as wide as a ${bits}-bit program's`
        + ' pointers', { timeout: 60000 }, async t=>{
        /** @type {Step[]} */
        const steps = [
            { call: 'VirtualAlloc', into: 'm', with: [0, 0x1000, MEM_COMMIT_RESERVE,
                PAGE_READWRITE] },
            { poke: 'm', at: SCRATCH, value: 0x1000 },
            { call: 'CreateEventA', into: 'event', with: [0, 0, 0, 0] },
            ...WRITES.flatMap(([dll, call, args], index)=>{
                const at = 0x100 + index * 0x10;
                return /** @type {Step[]} */ ([
                    { poke: 'm', at, value: LEFT }, { poke: 'm', at: at + 4, value: LEFT },
                    { poke: 'm', at: at + 8, value: LEFT },
                    { call, dll, into: 'status', with: args({ of: 'm', plus: at },
                        { of: 'm', plus: SCRATCH }) },
                    { note: 'status' }, { peek: 'm', at }, { peek: 'm', at: at + 4 },
                    { peek: 'm', at: at + 8 }]);
            }),
        ];
        const app = await createApp({ ...bits === 64 ? { machine: 'amd64' } : {},
            executable: programOf(bits, steps) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 40000 }), 0);
        const words = wordsOf(await app.files.read(JOURNAL)) ?? [];
        const seen = WRITES.map(([, call, , high = 0], index)=>{
            const [status, low, next, after] = words.slice(index * 4, index * 4 + 4);
            return [call, low !== LEFT ? 'written'
                : `not written, answered 0x${status.toString(16)}`,
            next === (bits === 64 ? high : LEFT) ? 'whole' : `beside it 0x${next.toString(16)}`,
            after === LEFT ? 'and no more' : 'past its end'].join(': ');
        });
        assert.deepEqual(seen, WRITES.map(([, call])=>`${call}: written: whole: and no more`));
    });
    const wide = bits === 64;
    /** What the narrow layout has, or the wide one. @param {any} a @param {any} b */
    const at = (a, b)=>(wide ? b : a);
    test(`a structure answered lies where a ${bits}-bit program's compiler looks for it`,
        { timeout: 60000 }, async t=>{
            const [BUFFER, RETURNED] = [0x1000, 0x800];
            /** @type {(plus: number) => Operand} */
            const m = plus=>({ of: 'm', plus });
            /**
             * A query of `length` bytes, its answer and the length it told noted, then words.
             *
             * @param {string} call @param {Operand[]} before @param {number} length
             * @param {number[]} words @returns {Step[]}
             */
            const query = (call, before, length, words)=>[
                { call, dll: 'ntdll.dll', into: 'status',
                    with: [...before, m(BUFFER), length, m(RETURNED)] },
                { note: 'status' }, { peek: 'm', at: RETURNED },
                ...words.map(word=>({ peek: 'm', at: BUFFER + word }))];
            /** @type {[string, Step[], (ids: { process: number, thread: number }) => any[]][]} */
            const cases = [
                ['THREAD_BASIC_INFORMATION', query('NtQueryInformationThread', [0xfffffffe, 0],
                    at(28, 48), [0, at(8, 16), at(12, 24), at(16, 32), at(20, 40)]),
                ({ process, thread })=>[0, at(28, 48), 0x103, process, thread, 'any', 8]],
                ['SYSTEM_BASIC_INFORMATION', query('NtQuerySystemInformation', [0], at(44, 64),
                    [0x18, at(0x1c, 0x20), at(0x20, 0x28)]),
                ()=>[0, at(44, 64), 0x10000, 0x10000, 0x7ffeffff]],
                ['ProcessDebugPort', query('NtQueryInformationProcess', [SELF, 7], at(4, 8), [0]),
                    ()=>[0, at(4, 8), 0]],
                ['a debug port of the other width', [{ call: 'NtQueryInformationProcess',
                    dll: 'ntdll.dll', into: 'status', with: [SELF, 7, m(BUFFER), at(8, 4), 0] },
                { note: 'status' }], ()=>[0xc0000004]],
                ['SYSTEM_PROCESS_INFORMATION, past the idle process',
                    query('NtQuerySystemInformation', [5], 0x8000,
                        [0, at(0x100, 0x158) + at(0x44, 0x50)]),
                    ({ process })=>[0, 'any', at(0x100, 0x158), process]],
                ['SYSTEM_HANDLE_INFORMATION', query('NtQuerySystemInformation', [16], 0x8000,
                    [at(4, 8), at(4, 8) + at(16, 24)]),
                ({ process })=>[0, 'any', process, process]],
                ['SYSTEM_HANDLE_INFORMATION_EX', query('NtQuerySystemInformation', [64], 0x8000,
                    [at(8, 16) + at(4, 8), at(8, 16) + at(28, 40) + at(4, 8)]),
                ({ process })=>[0, 'any', process, process]],
                ['RTL_USER_PROCESS_PARAMETERS', [
                    { call: 'RtlCreateUnicodeStringFromAsciiz', dll: 'ntdll.dll',
                        with: [m(BUFFER), { text: 'C:\\it.exe' }] },
                    { call: 'RtlCreateProcessParametersEx', dll: 'ntdll.dll', into: 'status',
                        with: [{ to: 'v:made' }, m(BUFFER), 0, 0, 0, 0, 0, 0, 0, 0, 1] },
                    { note: 'status' }, { peek: 'made', at: 8 },
                    { peek: 'made', at: at(0x38, 0x60) }, { peek: 'made', at: at(0x40, 0x70) }],
                ()=>[0, 1, 0x140012, 0x140012]],
                ['ANSI_STRING made, widened to a UNICODE_STRING and read', [
                    { call: 'RtlInitAnsiString', dll: 'ntdll.dll',
                        with: [m(BUFFER), { text: '1234' }] },
                    { call: 'RtlAnsiStringToUnicodeString', dll: 'ntdll.dll', into: 'status',
                        with: [m(BUFFER + 0x20), m(BUFFER), 1] },
                    { note: 'status' }, { peek: 'm', at: BUFFER + 0x20 },
                    // Padding in the wide one, then its buffer.
                    { peek: 'm', at: BUFFER + 0x24 },
                    { peek: 'm', at: BUFFER + 0x20 + at(4, 8) },
                    { call: 'RtlUnicodeStringToInteger', dll: 'ntdll.dll', into: 'status',
                        with: [m(BUFFER + 0x20), 10, m(RETURNED)] },
                    { note: 'status' }, { peek: 'm', at: RETURNED }],
                ()=>[0, 0xa0008, at('any', 0), 'any', 0, 1234]],
                ['POLICY_ACCOUNT_DOMAIN_INFO', [
                    { call: 'LsaOpenPolicy', dll: 'ADVAPI32.dll', into: 'status',
                        with: [0, m(0x7000), 0, { to: 'v:policy' }] },
                    { note: 'status' },
                    { call: 'LsaQueryInformationPolicy', dll: 'ADVAPI32.dll', into: 'status',
                        with: [{ of: 'policy' }, 5, { to: 'v:made' }] },
                    { note: 'status' }, { peek: 'made', at: 0 }, { peek: 'made', at: 4 },
                    { peek: 'made', at: at(4, 8) },
                    { peek: 'made', at: at(8, 16) }],
                ()=>[0, 0, 'any', at('any', 0), 'any', 'any']],
                ['RTL_HANDLE_TABLE', [
                    { call: 'RtlInitializeHandleTable', dll: 'ntdll.dll',
                        with: [4, 16, m(BUFFER)] },
                    { call: 'RtlAllocateHandle', dll: 'ntdll.dll', into: 'status',
                        with: [m(BUFFER), m(RETURNED)] },
                    { note: 'status' }, { peek: 'm', at: BUFFER + 8 },
                    { peek: 'm', at: BUFFER + at(28, 40) }], ()=>['any', 1, 'any']],
                ['RtlFormatCurrentUserKeyPath', [
                    { poke: 'm', at: BUFFER + 4, value: 0 },
                    { poke: 'm', at: BUFFER + 8, value: 0 },
                    { call: 'RtlFormatCurrentUserKeyPath', dll: 'ntdll.dll', into: 'status',
                        with: [m(BUFFER)] },
                    { note: 'status' }, { peek: 'm', at: BUFFER + at(8, 4) },
                    { peek: 'm', at: BUFFER + at(4, 8) }], ()=>[0, 0, 'any']],
            ];
            const app = await createApp({ ...wide ? { machine: 'amd64' } : {},
                executable: programOf(bits, [
                    { call: 'VirtualAlloc', into: 'm', with: [0, 0x10000, MEM_COMMIT_RESERVE,
                        PAGE_READWRITE] },
                    { call: 'CreateEventA', into: 'made', with: [0, 0, 0, 0] },
                    { call: 'CreateEventA', into: 'policy', with: [0, 0, 0, 0] },
                    { call: 'CreateEventA', into: 'event', with: [0, 0, 0, 0] },
                    { call: 'GetCurrentProcessId', into: 'process', with: [] },
                    { call: 'GetCurrentThreadId', into: 'thread', with: [] },
                    { note: 'process' }, { note: 'thread' },
                    ...cases.flatMap(([, steps])=>steps)]) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40000 }), 0);
            const [process, thread, ...words] = wordsOf(await app.files.read(JOURNAL)) ?? [];
            const seen = cases.map(([name, , expected])=>[name, ...expected({ process, thread })
                .map(one=>[one, words.shift()]).map(([one, word])=>(one === 'any' && word !== 0
                    ? 'any' : word))]);
            assert.deepEqual(seen, cases.map(([name, , expected])=>
                [name, ...expected({ process, thread })]));
        });
}
