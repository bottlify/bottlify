/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library whose code is brought when a program loads it, against the same
 * one already here: LoadLibrary may now answer after other threads ran, and a
 * program must not be able to tell. Seeded sequences of LoadLibrary,
 * GetModuleHandle, GetProcAddress and FreeLibrary:
 *
 * - one thread's answers over the engine's libraries and two of the program's
 *   own, each importing others of the engine's, and the order the program's
 *   DllMains are called in, are the same word for word;
 * - a load waits while a DllMain waits for it (the last test): Windows' own deadlock;
 * - of two threads at once, each finds what it holds loaded, at one base, and
 *   its exports at one address, whatever the other loads and frees meanwhile;
 *   a DllMain is told of an attach and of a detach by turns.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { libraryPlaces } from './process/library-layout.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** The libraries loaded, each with an export it has; the last three are the program's. */
const LIBRARIES = [
    ['gdiplus.dll', 'GdiplusStartup'], ['WININET.dll', 'InternetOpenA'],
    ['d3dx9_30.dll', 'D3DXMatrixMultiply'], ['SETUPAPI.dll', 'SetupOpenInfFileA'],
    ['MSVCR80.dll', 'strlen'], ['first.dll', 'Nothing'], ['second.dll', 'Nothing'],
    ['outer.dll', 'Nothing'],
];
/** The engine's come first. */
const ENGINE_LIBRARIES = 5;
/** What the program's own import, so a load of one brings code before it is bound. */
const OWN_IMPORTS = { 'first.dll': { 'WINTRUST.dll': ['WinVerifyTrust'] },
    'second.dll': { 'mspatcha.dll': ['ApplyPatchToFileA'], 'WININET.dll': ['InternetOpenA'] },
    // Its DllMain loads the next one as it is attached and frees it as it is detached.
    'outer.dll': { 'KERNEL32.dll': ['LoadLibraryA', 'FreeLibrary'] }, 'inner.dll': {} };
/** Loads that fail, each with the last error its thread then reads. */
const FAILING = { broken: { name: 'broken.dll', error: 193 },
    missing: { name: 'missing.dll', error: 126 } };
const OPERATIONS = 24;
const DLL_LOG = 128;
/** Where the program writes what it saw. */
const SEEN = 'C:\\seen.bin';
const GENERIC_WRITE = 0x40000000;
const CREATE_ALWAYS = 2;

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {number} value */
const u64 = value=>[...u32(value), ...u32(Math.floor(value / 2 ** 32))];
/** @param {string} text */
const cString = text=>[...text].map(c=>c.charCodeAt(0)).concat(0);

/** Marsaglia's xorshift32. @param {number} seed */
function random(seed){
    let state = seed;
    return (/** @type {number} */ below)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % below;
    };
}

/**
 * @typedef {{ kind: 'load' | 'handle' | 'address' | 'free' | 'broken' | 'missing',
 *     library: number }} Operation
 */

/**
 * One thread's sequence: it frees only what it holds, and all of it at the end.
 *
 * @param {(below: number) => number} next
 * @returns {Operation[]}
 */
function sequence(next){
    const held = LIBRARIES.map(()=>0);
    /** @type {Operation[]} */
    const all = [];
    for (let i = 0; i < OPERATIONS; i++)
    {
        const library = next(LIBRARIES.length);
        if (next(6) === 0)
        {
            all.push({ kind: next(2) === 0 ? 'broken' : 'missing', library });
            continue;
        }
        const kind = held[library] === 0 ? next(3) === 0 ? 'handle' : 'load'
            : /** @type {const} */ (['load', 'handle', 'address', 'free', 'free'])[next(5)];
        held[library] += kind === 'load' ? 1 : kind === 'free' ? -1 : 0;
        all.push({ kind, library });
    }
    held.forEach((count, library)=>{
        for (let i = 0; i < count; i++)
        {
            all.push({ kind: 'free', library });
        }
    });
    return all;
}

/**
 * outer.dll's own part of its DllMain, before the log: inner.dll loaded on
 * attach and freed on detach, the loader lock its thread's already.
 *
 * @param {32 | 64} bits
 * @param {{ iat: (name: string) => number, at: (name: string) => number,
 *     code: (offset: number) => number }} places
 */
function loadsInner(bits, { iat, at, code }){
    if (bits === 32)
    {
        const load = [0x68, ...u32(at('inner')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
            0xa3, ...u32(at('handle'))];
        const free = [0xff, 0x35, ...u32(at('handle')), 0xff, 0x15, ...u32(iat('FreeLibrary'))];
        return [0x83, 0x7c, 0x24, 0x08, 0x01, 0x75, load.length, ...load, // reason == 1
            0x83, 0x7c, 0x24, 0x08, 0x00, 0x75, free.length, ...free]; //    reason == 0
    }
    /** @type {number[]} */
    const bytes = [0x89, 0x54, 0x24, 0x10, 0x48, 0x83, 0xec, 0x28]; // keep edx; sub rsp, 40
    /** @param {number[]} op @param {number} to */
    const rip = (op, to)=>void bytes.push(...op, ...u32(to - (code(bytes.length) + op.length + 4)));
    /** @param {number} reason @param {() => void} body */
    const when = (reason, body)=>{
        bytes.push(0x83, 0x7c, 0x24, 0x38, reason, 0x75, 0); // cmp dword [rsp+56], reason; jnz
        const from = bytes.length;
        body();
        bytes[from - 1] = bytes.length - from;
    };
    when(1, ()=>{
        rip([0x48, 0x8d, 0x0d], at('inner'));
        rip([0xff, 0x15], iat('LoadLibraryA'));
        rip([0x48, 0x89, 0x05], at('handle'));
    });
    when(0, ()=>{
        rip([0x48, 0x8b, 0x0d], at('handle'));
        rip([0xff, 0x15], iat('FreeLibrary'));
    });
    bytes.push(0x48, 0x83, 0xc4, 0x28, 0x8b, 0x54, 0x24, 0x10);
    return bytes;
}

/**
 * A DllMain that logs what it is told: `id` and the reason, at the next slot.
 *
 * @param {32 | 64} bits @param {number} id @param {number} count @param {number} log
 */
const dllMain = (bits, id, count, log)=>(bits === 32 ? [
    0x8b, 0x44, 0x24, 0x08, //                        mov eax, [esp+8]
    0xb9, ...u32(1), 0xf0, 0x0f, 0xc1, 0x0d, ...u32(count), // lock xadd [count], ecx
    0xc7, 0x04, 0xcd, ...u32(log), ...u32(id), //     mov [log+ecx*8], id
    0x89, 0x04, 0xcd, ...u32(log + 4), //             mov [log+ecx*8+4], eax
    0xb8, ...u32(1), 0xc2, 0x0c, 0x00, //             return TRUE
] : [
    0xb8, ...u32(1), 0x49, 0xb8, ...u64(count), //    mov eax, 1; mov r8, count
    0xf0, 0x41, 0x0f, 0xc1, 0x00, //                  lock xadd [r8], eax
    0x49, 0xb8, ...u64(log), //                       mov r8, log
    0x41, 0xc7, 0x04, 0xc0, ...u32(id), //            mov dword [r8+rax*8], id
    0x41, 0x89, 0x54, 0xc0, 0x04, //                  mov [r8+rax*8+4], edx
    0xb8, ...u32(1), 0xc3, //                         return TRUE
]);

/**
 * Appends calls of imports to `bytes`, a 64-bit one's operands by their distance.
 *
 * @param {32 | 64} bits
 * @param {{ iat: (name: string) => number, code: (offset: number) => number }} places
 * @param {number[]} bytes
 */
function calls(bits, { iat, code }, bytes){
    /** @param {number[]} op @param {number} to  A 64-bit operand by its distance. */
    const rip = (op, to)=>void bytes.push(...op,
        ...u32(to - (code(bytes.length) + op.length + 4)));
    /**
     * A call, its answer kept.
     *
     * @param {string} name @param {(number | { at: number } | { to: number })[]} args
     *     `at` is the pointer kept there, `to` the address itself, wherever the image lies.
     * @param {number} [into]
     */
    const call = (name, args, into)=>{
        if (bits === 32)
        {
            [...args].reverse().forEach(arg=>bytes.push(...typeof arg === 'number'
                ? [0x68, ...u32(arg)] : 'to' in arg ? [0x68, ...u32(arg.to)]
                    : [0xff, 0x35, ...u32(arg.at)]));
            bytes.push(0xff, 0x15, ...u32(iat(name)));
            bytes.push(...into === undefined ? [] : [0xa3, ...u32(into)]);
            return;
        }
        args.forEach((arg, i)=>{
            const wide = i < 2 ? 0x48 : 0x49;
            const register = [1, 2, 0, 1][i];
            if (i > 3)
            {
                bytes.push(0x48, 0xc7, 0x44, 0x24, 0x20 + (i - 4) * 8,
                    ...u32(/** @type {number} */ (arg)));
            }
            else if (typeof arg === 'number')
            {
                bytes.push(wide, 0xb8 + register, ...u64(arg));
            }
            else
            {
                rip([i < 2 ? 0x48 : 0x4c, 'to' in arg ? 0x8d : 0x8b, 0x05 + register * 8],
                    'to' in arg ? arg.to : arg.at);
            }
        });
        rip([0xff, 0x15], iat(name));
        if (into !== undefined)
        {
            rip([0x48, 0x89, 0x05], into);
        }
    };
    return { rip, call };
}

/**
 * A program that runs each sequence on a thread of its own, every answer kept.
 *
 * @param {32 | 64} bits @param {Operation[][]} threads
 */
function program(bits, threads){
    const pointer = bits / 8;
    const codeSize = 0x140 + threads.flat().length * 48 + threads.length * 200;
    /** What it writes out, in order, each with its bytes. @type {[string, number][]} */
    const parts = [...threads.map((all, i)=>
        /** @type {[string, number]} */ ([`answers${i}`, all.length * pointer])),
    ['count', 4], ['log', DLL_LOG * 8]];
    /** @type {Record<string, number>} */
    const where = {};
    const executable = buildExe({
        bits, codeSize,
        imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetModuleHandleA', 'GetProcAddress',
            'FreeLibrary', 'GetLastError', 'CreateThread', 'WaitForSingleObject', 'CreateFileA',
            'WriteFile', 'ExitProcess'] },
        data: {
            ...Object.fromEntries(LIBRARIES.flatMap(([name, exported], i)=>[
                [`name${i}`, cString(name)], [`export${i}`, cString(exported)]])),
            broken: cString(FAILING.broken.name),
            missing: cString(FAILING.missing.name),
            ...Object.fromEntries(threads.flatMap((all, i)=>[
                [`answers${i}`, new Array(all.length * pointer).fill(0)],
                [`bases${i}`, new Array(LIBRARIES.length * pointer).fill(0)],
                [`thread${i}`, new Array(8).fill(0)]])),
            // Written out whole at the end: a process in a worker is gone by then.
            path: cString(SEEN), file: new Array(8).fill(0), written: new Array(8).fill(0),
            count: new Array(8).fill(0), log: new Array(DLL_LOG * 8).fill(0),
        },
        code: ({ iat, at, code })=>{
            where.count = at('count');
            where.log = at('log');
            /** @type {number[]} */
            const bytes = [];
            const { rip, call } = calls(bits, { iat, code }, bytes);
            const enter = bits === 32 ? [] : [0x48, 0x83, 0xec, 0x38];
            bytes.push(0xe9, 0, 0, 0, 0); //                       jmp main
            const starts = threads.map((all, thread)=>{
                const start = bytes.length;
                bytes.push(...enter);
                all.forEach(({ kind, library }, i)=>{
                    const answer = at(`answers${thread}`) + i * pointer;
                    const base = at(`bases${thread}`) + library * pointer;
                    if (kind === 'broken' || kind === 'missing')
                    {
                        call('LoadLibraryA', [at(kind)]);
                        call('GetLastError', [], answer);
                        return;
                    }
                    if (kind === 'load')
                    {
                        call('LoadLibraryA', [at(`name${library}`)], answer);
                        bytes.push(...bits === 32 ? [0xa3, ...u32(base)] : []);
                        if (bits === 64)
                        {
                            rip([0x48, 0x89, 0x05], base);
                        }
                        return;
                    }
                    const [name, args] = /** @type {Record<string, [string, any[]]>} */ ({
                        handle: ['GetModuleHandleA', [at(`name${library}`)]],
                        free: ['FreeLibrary', [{ at: base }]],
                        address: ['GetProcAddress', [{ at: base }, at(`export${library}`)]],
                    })[kind];
                    call(name, args, answer);
                });
                bytes.push(0x31, 0xc0, ...bits === 32 ? [0xc2, 4, 0]
                    : [0x48, 0x83, 0xc4, 0x38, 0xc3]);
                return start;
            });
            bytes.splice(1, 4, ...u32(bytes.length - 5));
            bytes.push(...enter);
            starts.forEach((start, i)=>
                call('CreateThread', [0, 0, code(start), 0, 0, 0], at(`thread${i}`)));
            starts.forEach((_, i)=>
                call('WaitForSingleObject', [{ at: at(`thread${i}`) }, 0xffffffff]));
            call('CreateFileA', [at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0], at('file'));
            for (const [name, size] of parts)
            {
                call('WriteFile', [{ at: at('file') }, at(name), size, at('written'), 0]);
            }
            call('ExitProcess', [0]);
            assert.ok(bytes.length <= codeSize, `${bytes.length} bytes of code`);
            return bytes;
        },
    });
    const files = [...Object.entries(OWN_IMPORTS).map(([name, imports], i)=>({
        path: `C:\\App\\${name}`, bytes: buildExe({ bits, dll: true, imports, codeSize: 0xc0,
            data: { inner: cString('inner.dll'), handle: new Array(8).fill(0) },
            imageBase: 0x20000000 + i * 0x1000000,
            code: places=>[...name === 'outer.dll' ? loadsInner(bits, places) : [],
                ...dllMain(bits, i + 1, where.count, where.log)] }) })),
    { path: `C:\\App\\${FAILING.broken.name}`, bytes: new Uint8Array(0x400).fill(0x5a) }];
    return { executable, files };
}

/**
 * What the program saw.
 *
 * @param {32 | 64} bits @param {Operation[][]} threads
 * @param {{ here: boolean, executors?: number }} how  `here`: every library's code brought
 *     before the program starts.
 */
async function run(bits, threads, { here, executors = 1 }){
    const { executable, files } = program(bits, threads);
    const app = await createApp(/** @type {any} */ ({
        executable, imagePath: 'C:\\App\\app.exe', concurrency: executors,
        storage: { load: async()=>({ files }) },
        ...here ? { libraryPlaces: { ...libraryPlaces(bits), measure: (/** @type {any[]} */
            records)=>Promise.all(records.map(record=>record.bring?.())) } } : {},
    }));
    try
    {
        // A process whose worker failed answers -1, and only the event says why.
        /** @type {string[]} */
        const failed = [];
        app.on('error', (/** @type {any} */ payload)=>
            failed.push(String(payload?.error?.stack ?? payload?.reason)));
        assert.equal(await app.run({ timeoutMs: 60000 }), 0, failed.join('\n') || undefined);
        const seen = await app.files.read(SEEN);
        const words = new Uint32Array(seen.slice().buffer);
        let at = 0;
        const answers = threads.map(all=>all.map(()=>{
            const low = words[at++];
            return low + (bits === 64 ? words[at++] * 2 ** 32 : 0);
        }));
        const count = words[at++];
        assert.ok(count < DLL_LOG, `${count} DllMain calls`);
        return {
            answers,
            // DLL_PROCESS_ATTACH and DETACH alone: which threads start and end
            // while a library is loaded is the scheduler's.
            told: Array.from({ length: count },
                (_, i)=>[words[at + i * 2], words[at + i * 2 + 1]])
                .filter(([, reason])=>reason === 0 || reason === 1),
        };
    }
    finally
    {
        await app.dispose();
    }
}

const INFINITE = 0xffffffff;
const WAIT_TIMEOUT = 258;
const EVENTS = { ready: cString('ready'), started: cString('started'), done: cString('done') };
/** What an answer holds until its call returns. */
const UNANSWERED = 0x5a5a5a5a;
/** What the program of `lockHeld` writes out. */
const HELD_PARTS = ['holderEnd', 'loaderEnd', 'holderAnswer', 'loaderAnswer'];

/**
 * A program whose holds.dll waits in its DllMain, the loader lock its thread's, for
 * another thread that loads waits.dll and only then sets the event it waits for.
 * The main thread writes how its waits for both ended and what both loads answered.
 *
 * @param {32 | 64} bits @param {number} wait  How long the DllMain waits, in ms.
 */
function lockHeld(bits, wait){
    const slot = ()=>new Array(8).fill(0);
    const event = (/** @type {any} */ call, /** @type {any} */ at,
        /** @type {string} */ name)=>call('CreateEventA', [0, 1, 0, { to: at(name) }],
        at(`${name}At`));
    const eventData = { ...EVENTS, readyAt: slot(), startedAt: slot(), doneAt: slot() };
    const library = buildExe({ bits, dll: true, codeSize: 0x140, imageBase: 0x23000000,
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject'] },
        data: eventData,
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = bits === 32 ? [0x83, 0x7c, 0x24, 0x08, 0x01] //  cmp dword [esp+8], 1
                : [0x48, 0x83, 0xec, 0x38, 0x83, 0xfa, 0x01]; // sub rsp, 56; cmp edx, 1
            bytes.push(0x0f, 0x85, 0, 0, 0, 0); //                         jne end
            const from = bytes.length;
            const { call } = calls(bits, { iat, code }, bytes);
            event(call, at, 'started');
            event(call, at, 'done');
            call('SetEvent', [{ at: at('startedAt') }]);
            call('WaitForSingleObject', [{ at: at('doneAt') }, wait]);
            bytes.splice(from - 4, 4, ...u32(bytes.length - from));
            return [...bytes, ...bits === 32 ? [] : [0x48, 0x83, 0xc4, 0x38],
                0xb8, ...u32(1), ...bits === 32 ? [0xc2, 0x0c, 0x00] : [0xc3]];
        } });
    const executable = buildExe({ bits, codeSize: 0x400,
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'WaitForSingleObject',
            'LoadLibraryA', 'CreateThread', 'CreateFileA', 'WriteFile', 'GetCurrentProcess',
            'TerminateProcess'] },
        data: { ...eventData, holds: cString('holds.dll'), waits: cString('waits.dll'),
            holder: slot(), loader: slot(), holderEnd: slot(), loaderEnd: slot(),
            holderAnswer: [...u32(UNANSWERED), 0, 0, 0, 0],
            loaderAnswer: [...u32(UNANSWERED), 0, 0, 0, 0],
            path: cString(SEEN), file: slot(), written: slot(), process: slot() },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = [0xe9, 0, 0, 0, 0]; //                           jmp main
            const { call } = calls(bits, { iat, code }, bytes);
            /** @param {() => void} body */
            const routine = body=>{
                const start = bytes.length;
                bytes.push(...bits === 32 ? [] : [0x48, 0x83, 0xec, 0x38]);
                body();
                bytes.push(...bits === 32 ? [0xc2, 0x04, 0x00] : [0x48, 0x83, 0xc4, 0x38, 0xc3]);
                return start;
            };
            const holder = routine(()=>call('LoadLibraryA', [at('holds')], at('holderAnswer')));
            const loader = routine(()=>{
                call('SetEvent', [{ at: at('readyAt') }]);
                call('WaitForSingleObject', [{ at: at('startedAt') }, INFINITE]);
                call('LoadLibraryA', [at('waits')], at('loaderAnswer'));
                call('SetEvent', [{ at: at('doneAt') }]);
            });
            bytes.splice(1, 4, ...u32(bytes.length - 5));
            bytes.push(...bits === 32 ? [] : [0x48, 0x83, 0xec, 0x38]);
            Object.keys(EVENTS).forEach(name=>event(call, at, name));
            // Past its own start before the lock is taken: a thread starting waits for it too.
            call('CreateThread', [0, 0, code(loader), 0, 0, 0], at('loader'));
            call('WaitForSingleObject', [{ at: at('readyAt') }, INFINITE]);
            call('CreateThread', [0, 0, code(holder), 0, 0, 0], at('holder'));
            call('WaitForSingleObject', [{ at: at('holder') }, 1500], at('holderEnd'));
            call('WaitForSingleObject', [{ at: at('loader') }, 500], at('loaderEnd'));
            call('CreateFileA', [at('path'), GENERIC_WRITE, 0, 0, CREATE_ALWAYS, 0, 0], at('file'));
            HELD_PARTS.forEach(part=>
                call('WriteFile', [{ at: at('file') }, at(part), 4, at('written'), 0]));
            // Not ExitProcess, which would wait for the lock as well.
            call('GetCurrentProcess', [], at('process'));
            call('TerminateProcess', [{ at: at('process') }, 7]);
            return bytes;
        } });
    return { executable, files: [{ path: 'C:\\App\\holds.dll', bytes: library },
        { path: 'C:\\App\\waits.dll', bytes: buildExe({ bits, dll: true, imports: {},
            imageBase: 0x24000000, code: ()=>[0xb8, ...u32(1),
                ...bits === 32 ? [0xc2, 0x0c, 0x00] : [0xc3]] }) }] };
}

/**
 * Each failing load left its own error, whatever another thread loads.
 *
 * @param {Operation[][]} threads @param {number[][]} answers @param {number} seed
 */
const checkErrors = (threads, answers, seed)=>threads.forEach((all, thread)=>
    all.forEach(({ kind }, i)=>{
        if (kind === 'broken' || kind === 'missing')
        {
            assert.equal(answers[thread][i], FAILING[kind].error,
                `seed ${seed}, thread ${thread}, the ${kind} library (${i})`);
        }
    }));

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits}-bit: one thread's answers are the same with a library's code here or brought`,
        { timeout: 240000 }, async()=>{
            for (let seed = 1; seed <= 4; seed++)
            {
                const threads = [sequence(random(0x9e3779b9 ^ seed * 0x1000193))];
                const brought = await run(bits, threads, { here: false });
                assert.deepEqual(brought, await run(bits, threads, { here: true }),
                    `seed ${seed}`);
                assert.ok(brought.answers[0].some(answer=>answer > 1), 'something was loaded');
                assert.ok(threads[0].every(({ kind }, i)=>
                    kind !== 'load' || brought.answers[0][i] !== 0), 'every load was answered');
                checkErrors(threads, brought.answers, seed);
            }
        });

    for (const executors of [1, 2])
    {
        test(`${bits}-bit: two threads at once each find what they hold, executors: ${executors}`,
            { timeout: 240000 }, async()=>{
                for (let seed = 1; seed <= 4; seed++)
                {
                    const next = random(0x510e527f ^ seed * 0x1000193);
                    const threads = [0, 1].map(()=>sequence(next));
                    const { answers, told } = await run(bits, threads, { here: false, executors });
                    checkErrors(threads, answers, seed);
                    /** @type {Map<string, number>} */
                    const known = new Map();
                    threads.forEach((all, thread)=>{
                        const held = LIBRARIES.map(()=>0);
                        all.forEach(({ kind, library }, i)=>{
                            if (kind === 'broken' || kind === 'missing'
                                || (kind === 'address' && library >= ENGINE_LIBRARIES))
                            {
                                return;
                            }
                            const answer = answers[thread][i];
                            const what = `seed ${seed}, thread ${thread}, ${kind} of `
                                + `${LIBRARIES[library][0]} (${i})`;
                            if (kind === 'free')
                            {
                                held[library]--;
                                assert.notEqual(answer, 0, what);
                                return;
                            }
                            held[library] += kind === 'load' ? 1 : 0;
                            // One nobody of this thread holds may be the other's, or gone.
                            if (kind === 'handle' && held[library] === 0 && answer === 0)
                            {
                                return;
                            }
                            const key = `${kind === 'address'} ${library}`;
                            assert.notEqual(answer, 0, what);
                            // The program's own may come back at another base once let go.
                            if (library < ENGINE_LIBRARIES)
                            {
                                assert.equal(answer, known.get(key) ?? answer, what);
                                known.set(key, answer);
                            }
                        });
                    });
                    for (const id of [1, 2, 3, 4])
                    {
                        const own = told.filter(([each])=>each === id).map(([, reason])=>reason);
                        assert.ok(own.length % 2 === 0 && own.every((reason, i)=>
                            reason === (i % 2 === 0 ? 1 : 0)),
                        `seed ${seed}: DllMain ${id} was told ${own}`);
                    }
                }
            });
    }

    for (const executors of [1, 2])
    {
        test(`${bits}-bit: a DllMain that waits for a thread's load holds it up, as on Windows, `
            + `executors: ${executors}`, { timeout: 60000 }, async()=>{
            const seen = async(/** @type {number} */ wait)=>{
                const { executable, files } = lockHeld(bits, wait);
                const app = await createApp(/** @type {any} */ ({
                    executable, imagePath: 'C:\\App\\app.exe', concurrency: executors,
                    storage: { load: async()=>({ files }) } }));
                try
                {
                    assert.equal(await app.run({ timeoutMs: 30000 }), 7);
                    return [...new Uint32Array((await app.files.read(SEEN)).slice().buffer)];
                }
                finally
                {
                    await app.dispose();
                }
            };
            assert.deepEqual(await seen(INFINITE),
                [WAIT_TIMEOUT, WAIT_TIMEOUT, UNANSWERED, UNANSWERED], 'both threads wait');
            // Given up by the DllMain, both loads go through.
            const [holderEnd, loaderEnd, ...bases] = await seen(100);
            assert.deepEqual([holderEnd, loaderEnd], [0, 0], 'both threads end');
            assert.ok(bases.every(base=>base !== 0 && base !== UNANSWERED), `loaded: ${bases}`);
        });
    }
}
