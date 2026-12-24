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
    // A predefined key itself, a LONG widened with its sign.
    ['ADVAPI32.dll', 'RegOpenKeyExW', out=>[HKEY_LOCAL_MACHINE, 0, 0, 0x20019, out], 0xffffffff],
    ['ADVAPI32.dll', 'RegOpenKeyA', out=>[HKEY_LOCAL_MACHINE, 0, out], 0xffffffff],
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

// Where the file program keeps what it hands over: at a known address, so that a structure of
// its own can point at another.
const AT = 0x20000000;
const [ATTRIBUTES, BLOCK, NAME, OTHER, MASK, DATA, INTO] = [0x40, 0x80, 0x100, 0x120, 0x140,
    0x200, 0x400];
const SYNCHRONOUS = 0x20;

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    const wide = bits === 64;
    /** @param {number} a @param {number} b */
    const at = (a, b)=>(wide ? b : a);
    test(`the native file calls read and answer a ${bits}-bit program's structures`,
        { timeout: 60000 }, async t=>{
            /** @type {[string, any[]][]} */
            const expected = [];
            /** @type {Step[]} */
            const steps = [];
            /**
             * A call whose IO_STATUS_BLOCK is filled before it: its status, then the block's
             * own and Information whole, then the words asked for.
             *
             * @param {string} call @param {Operand[]} args
             * @param {[number, number | null, ...number[]]} answers  the status, Information or
             *     null where no block is, the words
             * @param {number[]} [words]
             */
            const file = (call, args, [status, information, ...found], words = [])=>{
                for (let offset = 0; offset < 0x18; offset += 4)
                {
                    steps.push({ poke: 'm', at: BLOCK + offset, value: LEFT });
                }
                steps.push({ call, dll: 'ntdll.dll', into: 'status', with: args },
                    { note: 'status' });
                if (information !== null)
                {
                    steps.push({ peek: 'm', at: BLOCK }, { peek: 'm', at: BLOCK + at(4, 8) },
                        { peek: 'm', at: BLOCK + at(8, 12) });
                }
                steps.push(...words.map(word=>({ peek: 'm', at: word })));
                expected.push([call, [status, ...information === null ? []
                    : [status, information, at(LEFT, 0)], ...found]]);
            };
            /** @param {number} name  a UNICODE_STRING's place @returns {Step[]} */
            const naming = name=>[
                { poke: 'm', at: ATTRIBUTES, value: at(24, 48) },
                { poke: 'm', at: ATTRIBUTES + at(8, 16), value: AT + name },
                { poke: 'm', at: ATTRIBUTES + at(12, 24), value: 0x40 }];
            /** @param {number} place @param {string} text @returns {Step} */
            const named = (place, text)=>({ call: 'RtlCreateUnicodeStringFromAsciiz',
                dll: 'ntdll.dll', with: [AT + place, { text }] });
            const [OA, IO] = [AT + ATTRIBUTES, AT + BLOCK];
            const h = { of: 'h' };
            steps.push({ call: 'VirtualAlloc', into: 'm', with: [AT, 0x4000, MEM_COMMIT_RESERVE,
                PAGE_READWRITE] },
            ...['h', 'd', 'p', 's'].map(into=>/** @type {Step} */ ({ call: 'CreateEventA', into,
                with: [0, 0, 0, 0] })),
            { call: 'CreateDirectoryA', with: [{ text: 'C:\\it' }, 0] },
            named(NAME, '\\??\\C:\\it\\a.bin'), named(OTHER, '\\??\\C:\\it'), named(MASK, '*.bin'),
            ...naming(NAME));
            // GENERIC_READ | GENERIC_WRITE | DELETE | SYNCHRONIZE, FILE_CREATE: FILE_CREATED.
            file('NtCreateFile', [{ to: 'v:h' }, 0xc0110000, OA, IO, 0, 0x80, 7, 2,
                SYNCHRONOUS | 0x40, 0, 0], [0, 2]);
            steps.push({ poke: 'm', at: DATA, value: 0x11223344 },
                { poke: 'm', at: DATA + 4, value: 0x55667788 });
            file('NtWriteFile', [h, 0, 0, 0, IO, AT + DATA, 8, 0, 0], [0, 8]);
            // FileStandardInformation: AllocationSize, EndOfFile, one link.
            file('NtQueryInformationFile', [h, IO, AT + INTO, 24, 5], [0, 24, 8, 1],
                [INTO + 8, INTO + 16]);
            steps.push({ poke: 'm', at: DATA + 0x20, value: 4 });
            file('NtSetInformationFile', [h, IO, AT + DATA + 0x20, 8, 14], [0, 0]);
            file('NtReadFile', [h, 0, 0, 0, IO, AT + INTO, 8, 0, 0], [0, 4, 0x55667788], [INTO]);
            file('NtFlushBuffersFile', [h, IO], [0, 0]);
            file('NtLockFile', [h, 0, 0, 0, IO, AT + DATA + 0x20, AT + DATA + 0x20, 0, 1, 1],
                [0, 0]);
            file('NtUnlockFile', [h, IO, AT + DATA + 0x20, AT + DATA + 0x20, 0], [0, 0]);
            file('NtCancelIoFile', [h, IO], [0, 0]);
            // FILE_BASIC_INFORMATION's attributes; FILE_NETWORK_OPEN_INFORMATION's size.
            file('NtQueryAttributesFile', [OA, AT + INTO], [0, null, 0x20], [INTO + 32]);
            file('NtQueryFullAttributesFile', [OA, AT + INTO], [0, null, 8], [INTO + 40]);
            // FILE_RENAME_INFORMATION: replace, a root a handle wide, the name's bytes, the name.
            steps.push({ poke: 'm', at: DATA + 0x40 + at(8, 16), value: 10 },
                { poke: 'm', at: DATA + 0x40 + at(12, 20), value: 0x002e0062 },
                { poke: 'm', at: DATA + 0x40 + at(16, 24), value: 0x00690062 },
                { poke: 'm', at: DATA + 0x40 + at(20, 28), value: 0x0000006e });
            file('NtSetInformationFile', [h, IO, AT + DATA + 0x40, 0x40, 10], [0, 0]);
            steps.push({ call: 'GetFileAttributesA', into: 'status',
                with: [{ text: 'C:\\it\\b.bin' }] }, { note: 'status' }, ...naming(OTHER));
            expected.push(['the renamed file is there', [0x20]]);
            // The folder opened, FILE_LIST_DIRECTORY | SYNCHRONIZE: FILE_OPENED.
            file('NtOpenFile', [{ to: 'v:d' }, 0x100001, OA, IO, 7, SYNCHRONOUS | 1], [0, 1]);
            // FileDirectoryInformation of one entry under a mask: its name's length and start.
            file('NtQueryDirectoryFile', [{ of: 'd' }, 0, 0, 0, IO, AT + INTO, 0x200, 1, 1,
                AT + MASK, 1], [0, 74, 10, 0x002e0062], [INTO + 60, INTO + 64]);
            steps.push(named(OTHER, '\\??\\pipe\\it'));
            file('NtCreateNamedPipeFile', [{ to: 'v:p' }, 0xc0100000, OA, IO, 3, 2, SYNCHRONOUS, 0,
                0, 0, 1, 4096, 4096, AT + DATA + 0x80], [0, 2]);
            steps.push(named(OTHER, '\\??\\mailslot\\it'));
            file('NtCreateMailslotFile', [{ to: 'v:s' }, 0x80100000, OA, IO, SYNCHRONOUS, 0, 0, 0],
                [0, 2]);
            file('NtClose', [h], [0, null]);
            const app = await createApp({ ...wide ? { machine: 'amd64' } : {},
                executable: programOf(bits, steps) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40000 }), 0);
            const words = wordsOf(await app.files.read(JOURNAL)) ?? [];
            assert.deepEqual(expected.map(([call, answers])=>
                [call, words.splice(0, answers.length)]), expected);
        });
}
