/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Events waited on, set and reset in the guest (`sync-guest.js`, the kernel's
 * `sync-words.js`) against the host's own, in 32-bit programs: seeded calls
 * over events and a mutex, a token passed round threads on several executors,
 * and an event waited on with another. `sync-guest.itest.js` has both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/**
 * Seeded random programs over four event slots, polling and waiting through
 * WaitForSingleObject or WaitForSingleObjectEx(..., FALSE). Every answer and the
 * last error after it fold into the exit code, so a run with the guest's own
 * answers and one with every call in the host must end alike.
 */

/** @param {number} seed */
const random = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state % n;
    };
};

const OPS = ['create', 'set', 'reset', 'pulse', 'poll', 'poll', 'poll', 'wait', 'close', 'dup'];
/** With a mutex beside the events: taken and given back, by its owner or past its count. */
const MUTEX_OPS = [...OPS, 'take', 'take', 'give', 'give', 'give'];
/** The slot of the events' array the mutex is kept in, past the events'. */
const MUTEX_SLOT = 15;

/**
 * @param {number} seed @param {number} count @param {boolean} guest
 * @param {typeof import('../../../../../../tools/fixtures/make-pe.mjs').buildExe} buildExe
 * @param {boolean} [mutex]  a mutex taken and given back among the events' calls
 * @param {number} [rounds]  how many times the calls are made, one after the other
 */
function eventProgram(seed, count, guest, buildExe, mutex = false, rounds = 1){
    const pick = random(seed);
    const kinds = mutex ? MUTEX_OPS : OPS;
    /** @type {{ op: string, slot: number, other: number, manual: number, initial: number }[]} */
    const ops = [{ op: 'create', slot: 0, other: 0, manual: 0, initial: 0 }];
    if (mutex)
    {
        ops.push({ op: 'mutex', slot: MUTEX_SLOT, other: 0, manual: 0, initial: 0 });
    }
    for (let i = 0; i < count; i++)
    {
        ops.push({ op: kinds[pick(kinds.length)], slot: pick(4), other: pick(4), manual: pick(2),
            initial: pick(2) });
    }
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'ResetEvent', 'PulseEvent',
            'WaitForSingleObject', 'WaitForSingleObjectEx', 'CloseHandle', 'DuplicateHandle',
            'CreateMutexA', 'ReleaseMutex', 'GetLastError', 'ExitProcess'] },
        codeSize: 0x10000,
        data: { events: new Array(16).fill(0) },
        code: ({ iat, at })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** @param {number} slot */
            const handle = slot=>[0xff, 0x35, ...u32(at('events') + slot * 4)];
            /** @param {number} slot @param {number} timeout */
            const wait = (slot, timeout)=>(guest
                ? [0x68, ...u32(timeout), ...handle(slot), ...call('WaitForSingleObject')]
                : [0x6a, 0x00, 0x68, ...u32(timeout), ...handle(slot),
                    ...call('WaitForSingleObjectEx')]);
            // imul edi, edi, 31; add edi, eax
            const fold = [0x6b, 0xff, 0x1f, 0x01, 0xc7];
            /** @type {number[]} */
            const code = [0x31, 0xff]; // xor edi, edi
            code.push(0xbe, ...u32(rounds)); // mov esi, rounds
            const top = code.length;
            for (const { op, slot, other, manual, initial } of ops)
            {
                if (op === 'create')
                {
                    code.push(0x6a, 0x00, 0x6a, initial, 0x6a, manual, 0x6a, 0x00,
                        ...call('CreateEventA'), 0xa3, ...u32(at('events') + slot * 4));
                    continue;
                }
                if (op === 'mutex')
                {
                    code.push(0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, ...call('CreateMutexA'),
                        0xa3, ...u32(at('events') + slot * 4));
                    continue;
                }
                if (op === 'take' || op === 'give')
                {
                    code.push(...op === 'take' ? wait(MUTEX_SLOT, 0)
                        : [...handle(MUTEX_SLOT), ...call('ReleaseMutex')],
                    ...fold, ...call('GetLastError'), ...fold);
                    continue;
                }
                code.push(...op === 'set' ? [...handle(slot), ...call('SetEvent')]
                    : op === 'reset' ? [...handle(slot), ...call('ResetEvent')]
                        : op === 'pulse' ? [...handle(slot), ...call('PulseEvent')]
                            : op === 'poll' ? wait(slot, 0)
                                : op === 'wait' ? wait(slot, 1)
                                    : op === 'close' ? [...handle(slot), ...call('CloseHandle')]
                                    // DuplicateHandle(-1, events[slot], -1, &events[other],
                                    // 0, FALSE, DUPLICATE_SAME_ACCESS)
                                        : [0x6a, 0x02, 0x6a, 0x00, 0x6a, 0x00,
                                            0x68, ...u32(at('events') + other * 4),
                                            0x6a, 0xff, ...handle(slot), 0x6a, 0xff,
                                            ...call('DuplicateHandle')],
                ...fold, ...call('GetLastError'), ...fold);
            }
            // dec esi; jnz top
            code.push(0x4e, 0x0f, 0x85, ...u32(top - (code.length + 7)));
            code.push(0x57, ...call('ExitProcess')); // push edi
            return code;
        },
    });
}

/**
 * The exit code of a run, and how many of its calls to functions `crossed`
 * names reached the host.
 *
 * @param {Uint8Array} executable @param {RegExp} crossed @param {Record<string, any>} [options]
 * @param {((app: any, running: Promise<number>) => Promise<void>) | null} [during]
 *     what is done to the machine while the program runs
 */
const runEvents = async(executable, crossed, options = {}, during = null)=>{
    const { createApp } = await import('../../../app.js');
    const app = await createApp({ executable, ...options });
    try
    {
        const running = app.run({ timeoutMs: 150_000 });
        await during?.(app, running);
        const code = (await running) >>> 0;
        const tables = await app.debug.tables();
        const bridge = (Array.isArray(tables) ? tables : [])
            .find(table=>table.name === 'bridge');
        const calls = (bridge?.metrics?.byFunction ?? [])
            .map((/** @type {string} */ line)=>line.split(' '))
            .filter((/** @type {string[]} */ parts)=>crossed.test(parts[0]))
            .reduce((/** @type {number} */ sum, /** @type {string[]} */ parts)=>
                sum + Number(parts[1]), 0);
        return { code, calls };
    }
    finally
    {
        await app.dispose();
    }
};

const SET_OR_RESET = /!(Set|Reset)Event$/;

test('seeded event programs answer alike with sets and resets in the guest and with every call'
    + ' in the host', async()=>{
    const { buildExe } = await import('../../../../../../tools/fixtures/make-pe.mjs');
    for (const seed of [11, 12, 13, 14, 15, 16])
    {
        const executable = eventProgram(seed, 300, true, buildExe);
        const inGuest = await runEvents(executable, SET_OR_RESET);
        const inHost = await runEvents(executable, SET_OR_RESET,
            { win32: { handleWords: false } });
        assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
        assert.ok(inGuest.calls < inHost.calls, `seed ${seed}: ${inGuest.calls} sets and resets`
            + ` crossed with the guest's answers, ${inHost.calls} without`);
    }
});

test('seeded event programs answer alike with polls in the guest and with every wait in the'
    + ' host', async()=>{
    const { buildExe } = await import('../../../../../../tools/fixtures/make-pe.mjs');
    /** @param {Uint8Array} executable @param {Record<string, any>} [options] */
    const run = (executable, options = {})=>runEvents(executable, /WaitForSingleObject/, options);
    for (const seed of [1, 2, 3, 4, 5, 6])
    {
        const executable = eventProgram(seed, 300, seed % 2 === 0, buildExe);
        const inGuest = await run(executable);
        const inHost = await run(executable, { win32: { handleWords: false } });
        assert.equal(inGuest.code, inHost.code, `seed ${seed}: the answers differ`);
        assert.ok(inGuest.calls < inHost.calls, `seed ${seed}: ${inGuest.calls} waits crossed`
            + ` with polls in the guest, ${inHost.calls} without`);
    }
});

test('seeded event and mutex programs answer alike with the guest\'s answers switched off and on as'
    + ' they run and with every call in the host', async()=>{
    // `app.debug.handleWords`, switched while a program runs to see whether a
    // fault goes with the guest's own answers: a mutex the guest holds at the
    // switch keeps its owner and count in the host's hands, and back.
    const { buildExe } = await import('../../../../../../tools/fixtures/make-pe.mjs');
    for (const seed of [21, 22, 23, 24])
    {
        const executable = eventProgram(seed, 600, true, buildExe, true, 40);
        const inHost = await runEvents(executable, /./, { win32: { handleWords: false } });
        let switches = 0;
        const switched = await runEvents(executable, /./, {}, async(app, running)=>{
            const ran = { done: false };
            running.finally(()=>{
                ran.done = true;
            });
            while (!ran.done)
            {
                const on = await app.debug.handleWords(switches % 2 === 1);
                assert.equal(on, switches % 2 === 1, 'the switch answers where it stands');
                switches++;
                await new Promise(resolve=>setImmediate(resolve));
            }
        });
        assert.equal(switched.code, inHost.code, `seed ${seed}: the answers differ`);
        assert.ok(switches >= 4, `seed ${seed}: switched ${switches} times while it ran`);
    }
});

/**
 * Code with labels: `jump` leaves room for a jump to a label placed later.
 */
function assembler(){
    /** @type {number[]} */
    const bytes = [];
    /** @type {Record<string, number>} */
    const labels = {};
    /** @type {{ at: number, label: string, size: number }[]} */
    const jumps = [];
    return {
        /** @param {...number} values */
        emit: (...values)=>void bytes.push(...values),
        /** @param {string} name */
        label: name=>void (labels[name] = bytes.length),
        /**
         * A short jcc (one opcode byte), a long one (two), or `jmp rel32` (0xe9).
         *
         * @param {number[]} opcode @param {string} label
         */
        jump: (opcode, label)=>{
            const size = opcode.length === 1 && opcode[0] !== 0xe9 ? 1 : 4;
            bytes.push(...opcode, ...new Array(size).fill(0));
            jumps.push({ at: bytes.length - size, label, size });
        },
        done: ()=>{
            for (const { at, label, size } of jumps)
            {
                const distance = labels[label] - (at + size);
                if (size === 1 && (distance < -128 || distance > 127))
                {
                    throw new Error(`${label} is ${distance} bytes away`);
                }
                bytes.splice(at, size, ...(size === 1 ? [distance & 0xff] : u32(distance | 0)));
            }
            return bytes;
        },
    };
}

/**
 * A ring of `count` threads passing one token through auto-reset events, a
 * thread's own each, `rounds` times round: the holder reads a counter, works
 * a while, and writes it back one more, so a token two threads held at once
 * (an event taken twice) loses a count on executors running at once, and a
 * set that woke nobody it should have (a waiter left queued) never ends.
 * Odd threads poll for the token, even ones wait; between, each sets, resets
 * or polls an event all of them share, whose answers go nowhere.
 *
 * @param {typeof import('../../../../../../tools/fixtures/make-pe.mjs').buildExe} buildExe
 * @param {number} count @param {number} rounds
 */
function tokenRing(buildExe, count, rounds){
    const WORKER = 0x400;
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'ResetEvent', 'CreateThread',
            'WaitForSingleObject', 'ExitProcess'] },
        codeSize: WORKER + 0x200,
        data: { events: new Array(count * 4).fill(0), threads: new Array(count * 4).fill(0),
            side: [0, 0, 0, 0], counter: [0, 0, 0, 0] },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** @type {number[]} */
            const main = [];
            /** CreateEventA(NULL, manual, FALSE, NULL), the handle to `slot`. */
            const event = (/** @type {number} */ slot, /** @type {number} */ manual)=>main.push(
                0x6a, 0x00, 0x6a, 0x00, 0x6a, manual, 0x6a, 0x00, ...call('CreateEventA'),
                0xa3, ...u32(slot));
            for (let index = 0; index < count; index++)
            {
                event(at('events') + index * 4, 0);
            }
            event(at('side'), 1);
            for (let index = 0; index < count; index++)
            {
                // CreateThread(NULL, 0, worker, index, 0, NULL)
                main.push(0x6a, 0x00, 0x6a, 0x00, 0x6a, index, 0x68, ...u32(code(WORKER)),
                    0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'),
                    0xa3, ...u32(at('threads') + index * 4));
            }
            main.push(0xff, 0x35, ...u32(at('events')), ...call('SetEvent'));
            for (let index = 0; index < count; index++)
            {
                main.push(0x6a, 0xff, 0xff, 0x35, ...u32(at('threads') + index * 4),
                    ...call('WaitForSingleObject'));
            }
            main.push(0xff, 0x35, ...u32(at('counter')), ...call('ExitProcess'));

            const w = assembler();
            /** push dword [events + register*4], ebx's (0x9d) or eax's (0x85) */
            const ownEvent = (/** @type {number} */ sib)=>[0xff, 0x34, sib, ...u32(at('events'))];
            w.emit(0x8b, 0x5c, 0x24, 0x04); //             mov ebx, [esp+4]
            w.emit(0xbe, ...u32(rounds)); //               mov esi, rounds
            w.label('top');
            w.emit(0xf6, 0xc3, 0x01); //                   test bl, 1
            w.jump([0x75], 'polling');
            w.emit(0x6a, 0xff, ...ownEvent(0x9d), ...call('WaitForSingleObject'));
            w.jump([0xeb], 'got');
            w.label('polling');
            w.emit(0x6a, 0x00, ...ownEvent(0x9d), ...call('WaitForSingleObject'));
            w.emit(0x85, 0xc0); //                         test eax, eax
            w.jump([0x75], 'polling');
            w.label('got');
            w.emit(0xa1, ...u32(at('counter'))); //        mov eax, [counter]
            w.emit(0x6b, 0xcb, 0x61, 0x83, 0xc1, 0x32); // imul ecx, ebx, 97; add ecx, 50
            w.label('work');
            w.emit(0x49); //                               dec ecx
            w.jump([0x75], 'work');
            w.emit(0x40, 0xa3, ...u32(at('counter'))); //  inc eax; mov [counter], eax
            w.emit(0x89, 0xf0, 0x83, 0xe0, 0x03); //       mov eax, esi; and eax, 3
            w.jump([0x74], 'set');
            w.emit(0x48); //                               dec eax
            w.jump([0x74], 'reset');
            w.emit(0x48);
            w.jump([0x74], 'poll');
            w.jump([0xeb], 'next');
            w.label('set');
            w.emit(0xff, 0x35, ...u32(at('side')), ...call('SetEvent'));
            w.jump([0xeb], 'next');
            w.label('reset');
            w.emit(0xff, 0x35, ...u32(at('side')), ...call('ResetEvent'));
            w.jump([0xeb], 'next');
            w.label('poll');
            w.emit(0x6a, 0x00, 0xff, 0x35, ...u32(at('side')), ...call('WaitForSingleObject'));
            w.label('next');
            w.emit(0x8d, 0x43, 0x01, 0x83, 0xf8, count); // lea eax, [ebx+1]; cmp eax, count
            w.jump([0x72], 'wrap');
            w.emit(0x31, 0xc0); //                         xor eax, eax
            w.label('wrap');
            w.emit(...ownEvent(0x85), ...call('SetEvent'));
            w.emit(0x4e); //                               dec esi
            w.jump([0x0f, 0x85], 'top');
            w.emit(0x31, 0xc0, 0xc2, 0x04, 0x00); //       xor eax, eax; ret 4
            return [...main, ...new Array(WORKER - main.length).fill(0x90), ...w.done()];
        },
    });
}

test('a token passed round a ring of threads on several executors through auto-reset events is'
    + ' held by one thread at a time, and every set wakes its waiter, with the guest\'s answers'
    + ' and with every call in the host', async()=>{
    const { buildExe } = await import('../../../../../../tools/fixtures/make-pe.mjs');
    const COUNT = 4;
    const ROUNDS = 150;
    const executable = tokenRing(buildExe, COUNT, ROUNDS);
    const cpu = { cores: 3 };
    const inGuest = await runEvents(executable, /!(SetEvent|ResetEvent|WaitForSingleObject)$/,
        { cpu });
    const inHost = await runEvents(executable, /!(SetEvent|ResetEvent|WaitForSingleObject)$/,
        { cpu, win32: { handleWords: false } });
    assert.equal(inHost.code, COUNT * ROUNDS, 'every round counted once, every call in the host');
    assert.equal(inGuest.code, COUNT * ROUNDS,
        'every round counted once with the guest\'s answers');
    assert.ok(inGuest.calls < inHost.calls, `${inGuest.calls} calls crossed with the guest's`
        + ` answers, ${inHost.calls} without`);
});

test('an event a thread waits on together with another is set and not taken: the guest reads it'
    + ' signalled while the host keeps it', async()=>{
    // The worker waits for both A and B; A set, it cannot go, and A stays
    // signalled with a thread queued on it, its word the host's. The main
    // thread's poll takes A, a second times out, a reset of A set again
    // clears it: each read from the word the host writes the state into.
    const { buildExe } = await import('../../../../../../tools/fixtures/make-pe.mjs');
    const WORKER = 0x300;
    const executable = buildExe({
        imports: { 'KERNEL32.dll': ['CreateEventA', 'SetEvent', 'ResetEvent', 'CreateThread',
            'WaitForSingleObject', 'WaitForMultipleObjects', 'Sleep', 'ExitProcess'] },
        codeSize: WORKER + 0x40,
        data: { both: [0, 0, 0, 0, 0, 0, 0, 0], thread: [0, 0, 0, 0] },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const a = at('both');
            const b = at('both') + 4;
            // imul edi, edi, 31; add edi, eax
            const fold = [0x6b, 0xff, 0x1f, 0x01, 0xc7];
            /** @param {number} slot */
            const push = slot=>[0xff, 0x35, ...u32(slot)];
            /** @param {number} slot */
            const poll = slot=>[0x6a, 0x00, ...push(slot), ...call('WaitForSingleObject'), ...fold];
            /** CreateEventA(NULL, FALSE, FALSE, NULL), the handle to `slot`. @param {number} slot */
            const event = slot=>[0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
                ...call('CreateEventA'), 0xa3, ...u32(slot)];
            const main = [
                0x31, 0xff, //                                     xor edi, edi
                ...event(a), ...event(b),
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(code(WORKER)), 0x6a, 0x00,
                0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at('thread')),
                0x6a, 0x64, ...call('Sleep'), //                  the worker queued on both
                ...push(a), ...call('SetEvent'), ...fold,
                ...poll(a), //                                     WAIT_OBJECT_0: taken here
                ...poll(a), //                                     WAIT_TIMEOUT
                ...push(a), ...call('SetEvent'), ...fold,
                ...push(a), ...call('ResetEvent'), ...fold,
                ...poll(a), //                                     WAIT_TIMEOUT
                ...push(a), ...call('SetEvent'), ...fold,
                ...push(b), ...call('SetEvent'), ...fold, //       the worker goes
                0x6a, 0xff, ...push(at('thread')), ...call('WaitForSingleObject'), ...fold,
                ...poll(a), //                                     taken by the worker
                0x57, ...call('ExitProcess'), //                   push edi
            ];
            // WaitForMultipleObjects(2, both, TRUE, INFINITE); ret 4
            const worker = [0x6a, 0xff, 0x6a, 0x01, 0x68, ...u32(at('both')), 0x6a, 0x02,
                ...call('WaitForMultipleObjects'), 0xc2, 0x04, 0x00];
            return [...main, ...new Array(WORKER - main.length).fill(0x90), ...worker];
        },
    });
    const expected = [1, 0, 0x102, 1, 1, 0x102, 1, 1, 0, 0x102]
        .reduce((sum, answer)=>(Math.imul(sum, 31) + answer) >>> 0, 0);
    for (const cores of [1, 2])
    {
        const inGuest = await runEvents(executable, /!(SetEvent|ResetEvent|WaitForSingleObject)$/,
            { cpu: { cores } });
        const inHost = await runEvents(executable, /!(SetEvent|ResetEvent|WaitForSingleObject)$/,
            { cpu: { cores }, win32: { handleWords: false } });
        assert.equal(inHost.code, expected, `${cores} executors: every call in the host`);
        assert.equal(inGuest.code, expected, `${cores} executors: with the guest's answers`);
    }
});
