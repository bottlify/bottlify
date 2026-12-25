/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a program's read of memory it does not have answers, by the frame table and flat over
 * one run (`flatSpace`), and where they part (`roadmap/decisions.md`, A79): a read already
 * translated, the first of the run to reach memory given back or never committed, finds
 * what lies there. Everything else faults alike: the null range, past the run, a page the
 * program closed itself, and any such read by code still interpreted, after which every
 * read is tested. A read off esp is compared with nothing, as a push or a store through it is
 * not: esp is held to the run where it is moved there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const CASE_MS = 30_000;
/** Reads before the one in question: enough for the translator, and too few for it. */
const [HOT, COLD] = [400_000, 1];
const RESERVE = 0x2000;
const RESERVE_COMMIT = 0x3000;
const [NOACCESS, READWRITE, GUARDED] = [1, 4, 0x104];
const FUNCTIONS = ['ExitProcess', 'VirtualAlloc', 'VirtualFree', 'VirtualProtect',
    'CreateFileMappingA', 'MapViewOfFile', 'UnmapViewOfFile', 'CreateThread', 'Sleep'];
/** The exit code of each end: an exception's code turned left by a byte, its low half. */
const ENDS = new Map([[0x05c0, 'access violation'], [0x0180, 'guard page'], [1, 'zero'],
    [2, 'old bytes']]);

/** @param {number} value */
const u32 = value=>[...new Uint8Array(Uint32Array.of(value).buffer)];
/** @param {number} value */
const push = value=>[0x68, ...u32(value)];
const MOV_EDI_EAX = [0x89, 0xc7];
const PUSH_EDI = [0x57];
const WRITE = [0xc7, 0x07, ...u32(0x55)];                       // mov dword [edi], 0x55

/** @typedef {{ call: (name: string) => number[], at: (name: string) => number }} Site */
/** @param {Site} site @param {number} type @param {number} protection */
const allocate = ({ call }, type, protection)=>[...push(protection), ...push(type),
    ...push(0x20000), ...push(0), ...call('VirtualAlloc'), ...MOV_EDI_EAX];
/** @param {Site} site */
const written = site=>[...allocate(site, RESERVE_COMMIT, READWRITE), ...WRITE];
/** @param {Site} site @param {number} protection */
const protect = ({ call, at }, protection)=>[...push(at('old')), ...push(protection),
    ...push(0x1000), ...PUSH_EDI, ...call('VirtualProtect')];

/**
 * By case: what leaves the address in edi, what a translated read there ends in by the
 * table, and flat where that differs.
 *
 * @type {Record<string, { made: (site: Site) => number[], ends: string, flat?: string }>}
 */
const CASES = {
    'the null range': { made: ()=>[0xbf, ...u32(0x28)], ends: 'access violation' },
    'past 2 GiB': { made: ()=>[0xbf, ...u32(0x90000000)], ends: 'access violation' },
    'a page the program closed': { ends: 'access violation',
        made: site=>[...written(site), ...protect(site, NOACCESS)] },
    'a page committed closed': { ends: 'access violation',
        made: site=>allocate(site, RESERVE_COMMIT, NOACCESS) },
    'a guard page': { ends: 'guard page',
        made: site=>[...written(site), ...protect(site, GUARDED)] },
    'memory given back after a page was closed': { ends: 'access violation',
        made: site=>[...allocate(site, RESERVE_COMMIT, NOACCESS), ...written(site),
            ...push(0x4000), ...push(0x20000), ...PUSH_EDI, ...site.call('VirtualFree')] },
    'an address nothing reserved': { ends: 'access violation', flat: 'zero',
        // Below the heap, which the run's memory reaches once something of it is written.
        made: site=>[...written(site), 0xbf, ...u32(0x07f00000)] },
    'an address past all the program was given': { ends: 'access violation',
        made: ()=>[0xbf, ...u32(0x0b000000)] },
    'memory reserved and not committed': { ends: 'access violation', flat: 'zero',
        made: site=>allocate(site, RESERVE, READWRITE) },
    'memory decommitted': { ends: 'access violation', flat: 'old bytes',
        made: site=>[...written(site), ...push(0x4000), ...push(0x20000), ...PUSH_EDI,
            ...site.call('VirtualFree')] },
    'memory released': { ends: 'access violation', flat: 'old bytes',
        made: site=>[...written(site), ...push(0x8000), ...push(0), ...PUSH_EDI,
            ...site.call('VirtualFree')] },
    'a view unmapped': { ends: 'access violation', flat: 'old bytes',
        made: site=>[...push(0), ...push(0x20000), ...push(0), ...push(READWRITE), ...push(0),
            ...push(0xffffffff), ...site.call('CreateFileMappingA'), ...push(0), ...push(0),
            ...push(0), ...push(6), 0x50, ...site.call('MapViewOfFile'), ...MOV_EDI_EAX,
            ...WRITE, ...PUSH_EDI, ...site.call('UnmapViewOfFile')] },
};

/** The function read through: mov eax, [ebx]; ret. */
const THROUGH_EBX = [0x8b, 0x03, 0xc3];
/** An access off esp moved down by ebx and back: sub esp, ebx; ...; add esp, ebx; ret.
 * @param {number[]} access */
const offEsp = (...access)=>[0x29, 0xdc, ...access, 0x01, 0xdc, 0xc3];
/** Each form off esp, the stores below it, where a call leaves nothing, and of a zero. */
const OFF_ESP = {
    'a read': offEsp(0x8b, 0x04, 0x24),                         // mov eax, [esp]
    // xor eax, eax; mov [esp-0x20], eax
    'a store': offEsp(0x31, 0xc0, 0x89, 0x44, 0x24, 0xe0),
    // xor eax, eax; push eax; lea esp, [esp+4]
    'a push': offEsp(0x31, 0xc0, 0x50, 0x8d, 0x64, 0x24, 0x04),
    // xor eax, eax; xorps xmm0, xmm0; movups [esp-0x20], xmm0
    'an SSE store': offEsp(0x31, 0xc0, 0x0f, 0x57, 0xc0, 0x0f, 0x11, 0x44, 0x24, 0xe0),
    // xor eax, eax; fldz; fstp qword [esp-0x20]
    'an x87 store': offEsp(0x31, 0xc0, 0xd9, 0xee, 0xdd, 0x5c, 0x24, 0xe0),
};

/** A frame's handler that exits with the exception. @param {(name: string) => number[]} call */
const handlerOf = call=>[0x8b, 0x44, 0x24, 0x04, 0x8b, 0x00,    // mov eax, [esp+4]; mov eax, [eax]
    0xc1, 0xc0, 8, 0x25, ...u32(0xffff),                        // rol eax, 8; and eax, 0xffff
    0x50, ...call('ExitProcess')];

/**
 * A program that reads a dword of its own `reads` times through one function, then the
 * address `made` leaves in edi through it. Its frame's handler exits with the exception.
 *
 * @param {(site: Site) => number[]} made @param {number} reads @param {number[]} reader
 */
const programOf = (made, reads, reader)=>buildExe({
    imports: { 'KERNEL32.dll': FUNCTIONS },
    data: { good: u32(7), old: u32(0) },
    codeSize: 0x240,
    code: ({ iat, at, code })=>{
        const [HANDLER, READER] = [0x200, 0x220];
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        /** @type {number[]} */
        const main = [];
        const read = ()=>main.push(0xe8, ...u32(READER - main.length - 5));
        main.push(...push(code(HANDLER)), 0x64, 0xff, 0x35, ...u32(0),  // push fs:[0]
            0x64, 0x89, 0x25, ...u32(0),                        // mov fs:[0], esp
            // mov ebx, good, or 0 below esp; mov esi, reads
            0xbb, ...u32(reader === THROUGH_EBX ? at('good') : 0), 0xbe, ...u32(reads));
        const loop = main.length;
        read();
        main.push(0x4e, 0x0f, 0x85, ...u32(loop - main.length - 7));    // dec esi; jnz loop
        main.push(...made({ call, at }), 0x89, 0xfb);           // mov ebx, edi
        read();
        main.push(0x85, 0xc0, 0xb8, ...u32(1), 0x74, 1, 0x40,   // exit 1 where it read 0, else 2
            0x50, ...call('ExitProcess'));
        assert.ok(main.length <= HANDLER);
        const bytes = new Array(0x240).fill(0xcc);
        bytes.splice(0, main.length, ...main);
        const handler = handlerOf(call);
        bytes.splice(HANDLER, handler.length, ...handler);
        bytes.splice(READER, reader.length, ...reader);
        return bytes;
    },
});

/** @param {(site: Site) => number[]} made @param {number} reads @param {boolean} flatSpace
 * @param {number[]} [reader] */
async function endOf(made, reads, flatSpace, reader = THROUGH_EBX){
    const app = await createApp({ executable: programOf(made, reads, reader), memorySize: 2 ** 30,
        exitNotice: false, cork: { config: { flatSpace, hotThreshold: 2, worker: false } } });
    try
    {
        const code = await app.run({ timeoutMs: CASE_MS });
        const { cork } = app.diagnostics().find((/** @type {{ name: string }} */ layer)=>
            layer.name === 'cpu').metrics;
        assert.equal(cork.oneRun, flatSpace, 'addressed as asked');
        assert.equal(cork.moduleBytes > 0, reads === HOT, 'the reads translated, or not');
        return ENDS.get(code >>> 0) ?? `exit ${(code >>> 0).toString(16)}`;
    }
    finally
    {
        app.dispose();
    }
}

for (const [name, { made, ends, flat = ends }] of Object.entries(CASES))
{
    test(`a read of ${name}, by the table, flat, and flat while interpreted`,
        { timeout: 4 * CASE_MS }, async()=>{
            assert.deepEqual({ table: await endOf(made, HOT, false),
                flat: await endOf(made, HOT, true), interpreted: await endOf(made, COLD, true) },
            { table: ends, flat, interpreted: ends });
        });
}

/**
 * A program whose second thread reads a page of the first's turn upon turn, until the first
 * closes it by VirtualProtect once it has read it `HOT` times: the reader's handler exits with
 * the exception, and with none come in five seconds the first exits with 3.
 */
const closedByAnother = ()=>buildExe({
    imports: { 'KERNEL32.dll': FUNCTIONS },
    data: { turns: u32(0), old: u32(0), page: u32(0) },
    codeSize: 0x240,
    code: ({ iat, at, code })=>{
        const [READER, HANDLER] = [0x180, 0x200];
        const call = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        const site = { call, at };
        // The page's address kept; CreateThread(0, 0, READER, 0, 0, 0)
        const main = [...written(site), 0x89, 0x3d, ...u32(at('page')), ...push(0), ...push(0),
            ...push(0), ...push(code(READER)), ...push(0), ...push(0), ...call('CreateThread')];
        // W: Sleep(1); cmp [turns], HOT; jb W
        const wait = [...push(1), ...call('Sleep'), 0x81, 0x3d, ...u32(at('turns')), ...u32(HOT)];
        main.push(...wait, 0x72, -(wait.length + 2) & 0xff, ...protect(site, NOACCESS),
            ...push(5000), ...call('Sleep'), ...push(3), ...call('ExitProcess'));
        assert.ok(main.length <= READER);
        // push HANDLER; push fs:[0]; mov fs:[0], esp; mov ebx, [page];
        // L: mov eax, [ebx]; add dword [turns], 1; jmp L
        const reader = [...push(code(HANDLER)), 0x64, 0xff, 0x35, ...u32(0), 0x64, 0x89, 0x25,
            ...u32(0), 0x8b, 0x1d, ...u32(at('page')), 0x8b, 0x03, 0x83, 0x05, ...u32(at('turns')),
            1, 0xeb, 0xf5];
        const bytes = new Array(0x240).fill(0xcc);
        bytes.splice(0, main.length, ...main);
        bytes.splice(READER, reader.length, ...reader);
        const handler = handlerOf(call);
        bytes.splice(HANDLER, handler.length, ...handler);
        return bytes;
    },
});

test('a page one thread closes by VirtualProtect faults the reads of a loop on another executor,'
    + ' by the table and flat', { timeout: 4 * CASE_MS }, async()=>{
    for (const flatSpace of [false, true])
    {
        const app = await createApp({ executable: closedByAnother(), memorySize: 2 ** 30,
            exitNotice: false, cpu: { cores: 2 },
            cork: { config: { flatSpace, hotThreshold: 2, worker: false } } });
        try
        {
            const code = await app.run({ timeoutMs: CASE_MS });
            const { cork, executors } = app.diagnostics().find(
                (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu').metrics;
            assert.equal(cork.oneRun, flatSpace, 'addressed as asked');
            assert.equal(ENDS.get(code >>> 0), 'access violation', `exit ${code}`);
            assert.ok(executors[0].instructions > HOT, 'read on another executor');
        }
        finally
        {
            app.dispose();
        }
    }
});

/**
 * Off esp, by how far below it: a stack's page is had wherever its reserve is, given yet or
 * not, and where esp itself lies in no stack the process stops, whatever reads there.
 *
 * @type {Record<string, { made: number[], ends: string }>}
 */
const STACK_CASES = {
    'a page of the stack not given yet': { made: [0xbf, ...u32(0x40000)], ends: 'zero' },
    // mov edi, esp; sub edi, 0x40
    'the null range': { made: [0x89, 0xe7, 0x83, 0xef, 0x40], ends: 'stops' },
    'past the run': { made: [0xbf, ...u32(0x90000000)], ends: 'stops' },
};

for (const [form, reader] of Object.entries(OFF_ESP))
{
    for (const [name, { made, ends }] of Object.entries(STACK_CASES))
    {
        test(`${form} off esp of ${name}, by the table, flat, and flat while interpreted`,
            { timeout: 4 * CASE_MS }, async()=>{
                const end = (/** @type {number} */ reads, /** @type {boolean} */ flatSpace)=>
                    endOf(()=>made, reads, flatSpace, reader).catch(()=>'stops');
                assert.deepEqual({ table: await end(HOT, false), flat: await end(HOT, true),
                    interpreted: await end(COLD, true) },
                { table: ends, flat: ends, interpreted: ends });
            });
    }
}
