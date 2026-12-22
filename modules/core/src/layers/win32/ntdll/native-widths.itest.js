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
}
