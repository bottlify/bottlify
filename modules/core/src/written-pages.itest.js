/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetWriteWatch names every page written since it was last asked: a collector that works in steps
 * looks at those alone, and frees what a page it was not told of still uses. Two threads write a
 * watched region in every form a store takes, the host among them, while a third keeps a copy of
 * it by what it is told: once they end the copy is the region.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, random, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { createApp } from './app.js';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const INFINITE = 0xffffffff;
const PAGE = 0x1000;
/** The pages a turn of a thread's loop writes in, and how many such turns are made at most. */
const WINDOW = 5;
const TURNS = 400;
const PAGES = WINDOW + TURNS + 1;
const [AREA, COPY] = [0x20000000, 0x30000000];
const [RIGHT, REFUSED, LOST] = [0x77, 0x100, 0x200];
/** MEM_RESERVE | MEM_WRITE_WATCH, MEM_COMMIT and both with no watch; PAGE_READWRITE. */
const [RESERVED, COMMITTED, PLAIN, READWRITE] = [0x202000, 0x1000, 0x3000, 4];

/**
 * A store of each form at a place of the region, RBX its start and RSI what is stored: the bytes
 * it may reach, and its code.
 * @type {Record<string, [number, (w: Writer, to: number[], from: number[], n: number) => void]>}
 */
const STORES = {
    quad: [8, (w, to)=>w.put(0x48, 0x89, 0xb3, ...to)],
    byte: [1, (w, to)=>w.put(0x40, 0x88, 0xb3, ...to)],
    'off R12': [8, (w, to)=>w.put(0x49, 0x89, 0xdc, 0x49, 0x89, 0xb4, 0x24, ...to)],
    'in a loop': [8 * 300, (w, to, _, n)=>w.put(0xb9, ...u32(n), // mov ecx, n
        0x48, 0x89, 0xb4, 0xcb, ...to, 0xff, 0xc9, 0x75, 0xf4)], // mov [rbx+rcx*8+to], rsi; dec
    'rep stos': [8 * 300, (w, to, _, n)=>w.put(0x48, 0x8d, 0xbb, ...to, 0xb9, ...u32(n),
        0x48, 0x89, 0xf0, 0xf3, 0x48, 0xab)],
    'rep movs': [8 * 300, (w, to, from, n)=>w.put(0x56, 0x48, 0x8d, 0xb3, ...from,
        0x48, 0x8d, 0xbb, ...to, 0xb9, ...u32(n * 7), 0xf3, 0xa4, 0x5e)],
    movups: [16, (w, to)=>w.put(0x66, 0x48, 0x0f, 0x6e, 0xc6, 0x0f, 0x11, 0x83, ...to)],
    movsd: [8, (w, to)=>w.put(0x66, 0x48, 0x0f, 0x6e, 0xc6, 0xf2, 0x0f, 0x11, 0x83, ...to)],
    movnti: [8, (w, to)=>w.put(0x48, 0x0f, 0xc3, 0xb3, ...to)],
    fistp: [8, (w, to, from)=>w.put(0xdf, 0xab, ...from, 0xdf, 0xbb, ...to)],
    'lock add': [8, (w, to)=>w.put(0xf0, 0x48, 0x01, 0xb3, ...to)],
    xchg: [8, (w, to)=>w.put(0x48, 0x89, 0xf0, 0x48, 0x87, 0x83, ...to)],
    cmpxchg: [8, (w, to)=>w.put(0x48, 0x8b, 0x83, ...to, 0xf0, 0x48, 0x0f, 0xb1, 0xb3, ...to)],
    // mov rbp, rsp; lea rsp, [to]; push rsi; mov rsp, rbp: a stack of the program's own there.
    push: [16, (w, to)=>w.put(0x48, 0x89, 0xe5, 0x48, 0x8d, 0xa3, ...to, 0x56, 0x48, 0x89, 0xec)],
};
/** What the host writes there, and how much. @type {Record<string, number>} */
const HOST = { QueryPerformanceCounter: 8, GetSystemTimeAsFileTime: 8, GetLocalTime: 16,
    GetStartupInfoW: 104 };

/** @param {number} seed @param {number} rounds @param {string[]} forms
 * @param {number} [passes]  how often a thread goes over the region: what it runs is translated
 *     by the last */
function program(seed, rounds, forms, passes = 1){
    const next = random(seed);
    /** A place `size` bytes fit at, every other over a page's end. @param {number} size */
    const place = size=>{
        const most = WINDOW * PAGE - size - 16;
        const over = (1 + next(WINDOW - 1)) * PAGE - 1 - next(Math.max(1, Math.min(size, 64)));
        return 16 + (next(2) === 0 ? Math.min(most, over) : next(most));
    };
    const writer = (/** @type {string} */ left, from = 0)=>(/** @type {Writer} */ w)=>{
        w.put(0x48, 0xbe, ...u32(0x01010101 * (1 + next(9))), ...u32(next(1 << 20))); // mov rsi
        w.label('pass');
        w.store(left, 0, rounds);
        w.put(0x48, 0xbb, ...u32(AREA + from * PAGE), ...u32(0)); // mov rbx, where it starts
        w.label('again');
        for (let step = 0; step < 24; step++)
        {
            const form = forms[next(forms.length)];
            if (form in HOST)
            {
                // lea rcx, [rbx + there]: its one argument
                w.put(0x48, 0x8d, 0x8b, ...u32(place(HOST[form])));
                w.call(form);
            }
            else
            {
                const [size, code] = STORES[form];
                code(w, u32(place(size)), u32(place(size)), 1 + next(299));
            }
            w.put(0x48, 0xff, 0xc6); // inc rsi
        }
        w.put(0x48, 0x81, 0xc3, ...u32(PAGE)); // add rbx, PAGE: what is behind stays so
        w.add(left, INFINITE);
        w.compare(left, 0, 0);
        w.jump('jnz', 'again');
        w.add(`${left} passes`, INFINITE);
        w.compare(`${left} passes`, 0, 0);
        w.jump('jnz', 'pass');
        w.address('ended');
        w.put(0xf0, 0xff, 0x00); // lock inc dword [rax]
    };
    /** The copy brought to what is told. @param {Writer} w @param {string} name */
    const look = (w, name)=>{
        w.store('count', 0, PAGES);
        w.store('count', 4, 0);
        w.call('GetWriteWatch', [1, AREA, PAGES * PAGE, at('told'), at('count'), at('page')]);
        w.put(0xbf, ...u32(REFUSED)); // mov edi, REFUSED
        w.test();
        w.jump('jnz', 'done');
        w.address('told');
        w.put(0x48, 0x89, 0xc3); // mov rbx, rax
        w.load('count');
        w.put(0x48, 0x89, 0xc2); // mov rdx, rax
        w.label(`${name} next`);
        w.put(0x48, 0x85, 0xd2); // test rdx, rdx
        w.jump('jz', `${name} over`);
        w.put(0x48, 0x8b, 0x33, 0x48, 0x8d, 0xbe, ...u32(COPY - AREA), // mov rsi, [rbx]; lea rdi
            0xb9, ...u32(PAGE / 8), 0xf3, 0x48, 0xa5, //                  rep movsq
            0x48, 0x83, 0xc3, 8, 0x48, 0xff, 0xca); //                    add rbx, 8; dec rdx
        w.jump('jmp', `${name} next`);
        w.label(`${name} over`);
    };
    return widthProgram(64, {
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'GetWriteWatch', 'CreateThread', 'Sleep',
            'ExitProcess', ...Object.keys(HOST)] },
        data: { told: PAGES * 8, count: 8, page: 8, ended: 8, one: 8, other: 8,
            'one passes': u32(passes), 'other passes': u32(passes) },
        routines: { first: { args: 1, body: writer('one') },
            second: { args: 1, body: writer('other', 1) } },
    }, w=>{
        // Reserved first and committed in two parts, as a heap that grows is.
        w.call('VirtualAlloc', [AREA, PAGES * PAGE, RESERVED, READWRITE]);
        w.call('VirtualAlloc', [AREA, 8 * PAGE, COMMITTED, READWRITE]);
        w.call('VirtualAlloc', [AREA + 8 * PAGE, (PAGES - 8) * PAGE, COMMITTED, READWRITE]);
        w.call('VirtualAlloc', [COPY, PAGES * PAGE, PLAIN, READWRITE]);
        for (const routine of ['first', 'second'])
        {
            w.call('CreateThread', [0, 0, at(routine), 0, 0, 0]);
        }
        w.label('looking');
        w.call('Sleep', [0]);
        look(w, 'while');
        w.compare('ended', 0, 2);
        w.jump('jnz', 'looking');
        look(w, 'last');
        w.put(0x48, 0xbe, ...u32(AREA), ...u32(0), 0x48, 0xbf, ...u32(COPY), ...u32(0),
            0xb9, ...u32(PAGES * PAGE / 8), 0xf3, 0x48, 0xa7); // repe cmpsq
        w.put(0x0f, 0x95, 0xc0, 0x0f, 0xb6, 0xc0); // setne al; movzx eax, al
        w.put(0xbf, ...u32(RIGHT));
        w.test();
        w.jump('jz', 'done');
        // The page it stopped at: lea edi, [rsi - AREA]; shr edi, 12; or edi, LOST
        w.put(0x8d, 0xbe, ...u32(0x100000000 - AREA), 0xc1, 0xef, 12, 0x81, 0xcf, ...u32(LOST));
        w.label('done');
        w.exit();
    });
}


const ALL = [...Object.keys(STORES), ...Object.keys(HOST)];
/** Executors, turns of a thread's loop, passes over the region, who translates it, a turn's
 * length; with enough passes the last is made in translated code.
 * @type {[number, number, number, 'alone' | false, number?][]} */
const RUNS = [[1, 4, 1, false], [1, TURNS, 1, false, 997], [3, TURNS, 1, false],
    ...(/** @type {const} */ (['alone', false])).flatMap(by=>
        /** @type {any[]} */ ([[1, TURNS, 20, by], [1, TURNS, 20, by, 997], [2, TURNS, 20, by]]))];
const SEEDS = 8;
for (const [cores, rounds, passes, emitRust, quantum] of RUNS)
{
    test(`every page written is told of: ${cores} executor(s), ${rounds} turns, ${passes} passes,`
        + ` translated by ${emitRust ? 'the Rust' : 'the JavaScript'}, a slice of`
        + ` ${quantum ?? 'the usual'}`, { timeout: 240_000 }, async()=>{
        let taken = 0;
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const app = await createApp({ executable: program(seed, rounds, ALL, passes),
                exitNotice: false, cpu: { cores, eager: true }, quantum,
                cork: { config: { emitRust, worker: true, hotThreshold: seed % 2 ? 2 : 50 } } });
            try
            {
                const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
                assert.equal(code, RIGHT, `seed ${seed}: 0x${code.toString(16)}`);
                const said = JSON.stringify(await app.diagnostics());
                taken += Number(said.match(/"emitters":\{"taken":\{"regions":(\d+)/)?.[1] ?? 0);
            }
            finally
            {
                await app.dispose();
            }
        }
        assert.ok(emitRust === false || taken > SEEDS, `${taken} regions of the Rust's`);
    });
}
