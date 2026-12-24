/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A window thread waiting in GetMessage while another thread works does not
 * make every turn a trip round the event loop: the waiting thread looks at its
 * queue every turn without the host, and on a page a trip costs more than a
 * turn of the working thread's guest code. The program's main thread waits
 * in GetMessage while a thread it made counts down and then posts it WM_QUIT.
 * On several processors the counting thread runs on another executor and the
 * process's turns wait for it: those are the guest working too, not a machine
 * with nothing to do, and make no trip either.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp, pagePacing } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

const WM_QUIT = 0x12;
/**
 * Twice this many instructions: hundreds of turns of a hundred thousand on
 * one processor; on several, the process's turns wait a few milliseconds each
 * for the other executor, and the count is twenty times as long to make as many.
 */
const COUNT = 30_000_000;

/** @param {number} count */
function buildProgram(count){
    return buildExe({
        imports: {
            'KERNEL32.dll': ['GetCurrentThreadId', 'CreateThread', 'ExitProcess'],
            'USER32.dll': ['GetMessageA', 'PostThreadMessageA'],
        },
        data: { tid: [0, 0, 0, 0], msg: new Array(28).fill(0) },
        codeSize: 0x100,
        code: ({ iat, at, code })=>{
            /** @param {string} fn */
            const call = fn=>[0xff, 0x15, ...u32(iat(fn))];
            /** @param {number} start */
            const main = start=>[
                ...call('GetCurrentThreadId'),
                0xa3, ...u32(at('tid')), //                      mov [tid], eax
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, //           id, flags, parameter
                0x68, ...u32(start), 0x6a, 0x00, 0x6a, 0x00, //  start, stack, attributes
                ...call('CreateThread'),
                // L: GetMessageA(&msg, 0, 0, 0) until it answers WM_QUIT's 0
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(at('msg')),
                ...call('GetMessageA'),
                0x85, 0xc0, //                                   test eax, eax
                0x75, 0x100 - 21, //                             jnz L
                0x6a, 0x00, ...call('ExitProcess'),
            ];
            const worker = [
                0xb9, ...u32(count), //                          mov ecx, count
                0x49, //                                         W: dec ecx
                0x75, 0xfd, //                                   jnz W
                0x6a, 0x00, 0x6a, 0x00, 0x6a, WM_QUIT, //        lParam, wParam, Msg
                0xff, 0x35, ...u32(at('tid')), //                push [tid]
                ...call('PostThreadMessageA'),
                0x31, 0xc0, //                                   xor eax, eax
                0xc2, 0x04, 0x00, //                             ret 4
            ];
            return [...main(code(main(0).length)), ...worker];
        },
    });
}

for (const cores of [1, 2])
{
    test(`a thread waiting in GetMessage beside one that works costs no trip a turn (${cores})`,
        { timeout: 60000 }, async t=>{
            let turns = 0;
            let trips = 0;
            // The page's own pacing, with a clock that never moves, so a trip is
            // only ever one the loop asked for because something was pending.
            const paced = pagePacing({
                macrotask: ()=>{
                    trips++;
                    return new Promise(resolve=>{
                        setImmediate(resolve);
                    });
                },
                hidden: ()=>false,
                now: ()=>0,
            });
            const app = await createApp({
                executable: buildProgram(cores > 1 ? COUNT * 20 : COUNT),
                imagePath: 'C:\\App\\Pacing.exe',
                cpu: { cores },
                // Turns of a quantum, as counted: one among ready threads is
                // otherwise as long as a quarter of a millisecond takes.
                quantum: 100_000,
                pacing: {
                    yield: pending=>{
                        turns++;
                        return paced.yield(pending);
                    },
                    resumed: paced.resumed,
                    wait: paced.wait,
                },
            });
            t.after(()=>app.dispose());

            assert.equal(await app.run({ timeoutMs: 40000 }), 0);
            assert.ok(turns > 200, `the count ran across many turns, not ${turns}`);
            assert.ok(trips < turns / 20,
                `${trips} trips round the event loop in ${turns} turns`);
        });
}

/**
 * Whether one of a wait's `wakes` ends it at once, by what is there already.
 *
 * @param {Promise<unknown>[]} wakes
 */
const rings = wakes=>Promise.race([...wakes.map(one=>one.then(()=>true)),
    new Promise(resolve=>setImmediate(()=>resolve(false)))]);

/** @type {Record<string, { imports: Record<string, string[]>, code: (at: any) => number[] }>} */
const ASKS = {
    // One call that waits for a person, its answer the exit code.
    'one thread': { imports: { 'USER32.dll': ['MessageBoxA'] },
        code: ({ call, box })=>[...box, 0x50, ...call('ExitProcess')] },
    // Another thread asks too, and is not answered: whichever is answered ends the program.
    'one of two threads': { imports: { 'USER32.dll': ['MessageBoxA'] },
        code: ({ call, box, start })=>[
            0x6a, 0, 0x6a, 0, 0x6a, 0, 0x68, ...u32(start), 0x6a, 0, 0x6a, 0,
            ...call('CreateThread'), ...box, 0x50, ...call('ExitProcess')] },
};
for (const [who, { imports, code: written }] of Object.entries(ASKS))
{
    test(`a call the host answered as the turn yielded is gone on with, not slept over: ${who}`,
        { timeout: 60000 }, async t=>{
            const executable = buildExe({
                imports: { 'KERNEL32.dll': ['ExitProcess', 'CreateThread'], ...imports },
                data: { text: [0x68, 0x69, 0x00, 0x00] },
                codeSize: 0x80,
                code: ({ iat, at, code })=>{
                    const call = (/** @type {string} */ fn)=>[0xff, 0x15, ...u32(iat(fn))];
                    // MessageBoxA(0, text, text, MB_YESNO)
                    const box = [0x6a, 0x04, 0x68, ...u32(at('text')), 0x68, ...u32(at('text')),
                        0x6a, 0x00, ...call('MessageBoxA')];
                    const main = (/** @type {number} */ start)=>written({ call, box, start });
                    return [...main(code(main(0).length)), ...box, 0x50,
                        ...call('ExitProcess')];
                },
            });
            const asks = who === 'one thread' ? 1 : 2;
            /** @type {((button: number) => void)[]} */
            const answers = [];
            let answered = false;
            /** Sleeps begun with the answer there already, which only a look would end. */
            let late = 0;
            const app = await createApp({
                executable,
                imagePath: 'C:\\App\\Asks.exe',
                unattended: { answer: ()=>new Promise(resolve=>{
                    answers.push(resolve);
                }) },
                pacing: {
                    async yield({ spun }){
                        // Once the loop sleeps between its looks.
                        if (answers.length === asks && spun > 5 && !answered)
                        {
                            answered = true;
                            answers[0](7);
                        }
                        await new Promise(resolve=>setImmediate(resolve));
                    },
                    async wait({ timer, wakes }){
                        late += answered && timer && !await rings(wakes) ? 1 : 0;
                        await new Promise(resolve=>setImmediate(resolve));
                    },
                },
            });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 40000 }), 7);
            assert.equal(late, 0, 'the loop slept with the thread ready to run');
        });
}

test('a message that came as the turn yielded is gone on with, not slept over', { timeout: 60000 },
    async t=>{
        let given = false;
        let late = 0;
        const app = await createApp({
            executable: buildExe({
                imports: { 'KERNEL32.dll': ['ExitProcess'],
                    'USER32.dll': ['CreateWindowExA', 'GetMessageA'] },
                data: { msg: new Array(28).fill(0), kind: [...Buffer.from('STATIC'), 0, 0] },
                codeSize: 0x60,
                // A window, and a key waited for: GetMessageA(&msg, 0, WM_KEYDOWN, WM_KEYDOWN),
                // whose answer is the exit code.
                code: ({ iat, at })=>[
                    0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 64, 0x6a, 64, 0x6a, 0, 0x6a, 0,
                    0x68, ...u32(0x90000000), 0x6a, 0, 0x68, ...u32(at('kind')), 0x6a, 0,
                    0xff, 0x15, ...u32(iat('CreateWindowExA')),
                    0x68, ...u32(0x100), 0x68, ...u32(0x100), 0x6a, 0, 0x68, ...u32(at('msg')),
                    0xff, 0x15, ...u32(iat('GetMessageA')),
                    0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
                ],
            }),
            imagePath: 'C:\\App\\Waits.exe',
            pacing: {
                async yield(pending){
                    if (pending.idlers > 0 && pending.spun > 5 && !given)
                    {
                        given = true;
                        app.input.send({ kind: 'key', code: 'KeyA', down: true });
                    }
                    await new Promise(resolve=>setImmediate(resolve));
                },
                async wait({ timer, wakes }){
                    late += given && timer && !await rings(wakes) ? 1 : 0;
                    await new Promise(resolve=>setImmediate(resolve));
                },
            },
        });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 40000 }), 1);
        assert.equal(late, 0, 'the loop slept with the message in hand');
    });
