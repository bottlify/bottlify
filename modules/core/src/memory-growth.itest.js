/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A process's memory holds what the program has been given, and grows as it is
 * given more (`engineAreaFor`, the cpu layer's `growTo`): a program that commits
 * half a gigabyte has a memory of that order, not the whole RAM it may reach.
 * A memory of 4 GiB is a 64-bit Windows's: it gives a program linked
 * /LARGEADDRESSAWARE addresses past 2 GiB under WOW64, and any other program none;
 * on a machine named 32-bit, a 32-bit Windows started with /3GB, such a program
 * gets them up to 3 GiB.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];
const MIB = 1 << 20;
const MEM_COMMIT_RESERVE = 0x3000;
const PAGE_READWRITE = 4;
const imports = { 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] };

/**
 * The memories the run makes that may hold its whole RAM: the processes'.
 *
 * @param {import('node:test').TestContext} t @param {number} ram
 * @returns {WebAssembly.Memory[]}
 */
function watchMemories(t, ram){
    const Made = WebAssembly.Memory;
    /** @type {WebAssembly.Memory[]} */
    const made = [];
    WebAssembly.Memory = /** @type {any} */ (function(/** @type {any} */ descriptor){
        const memory = new Made(descriptor);
        if (Number(descriptor.maximum ?? descriptor.initial) * 65536 >= ram)
        {
            made.push(memory);
        }
        return memory;
    });
    WebAssembly.Memory.prototype = Made.prototype;
    t.after(()=>{
        WebAssembly.Memory = Made;
    });
    return made;
}

/**
 * VirtualAlloc(address, size, MEM_COMMIT | MEM_RESERVE, PAGE_READWRITE) into eax,
 * to `fail` where it answers NULL.
 *
 * @param {(name: string) => number} iat @param {number} address @param {number} size
 */
const commit = (iat, address, size)=>[
    0x6a, PAGE_READWRITE, 0x68, ...u32(MEM_COMMIT_RESERVE), 0x68, ...u32(size),
    0x68, ...u32(address), 0xff, 0x15, ...u32(iat('VirtualAlloc')),
    0x85, 0xc0, { jump: /** @type {const} */ ('jz'), to: 'fail' },
];

/** @param {(name: string) => number} iat @returns {import('../../../tools/fixtures/make-pe.mjs').AsmPart[]} */
const failing = iat=>[{ label: 'fail' }, 0x6a, 7, 0xff, 0x15, ...u32(iat('ExitProcess'))];

test('a process\'s memory holds what the program commits, not its whole RAM',
    { timeout: 120_000 }, async t=>{
        const ram = 2 ** 31;
        const made = watchMemories(t, ram);
        // Eight commits of 64 MiB, the last byte of each written; exit 0.
        const executable = buildExe({ imports, codeSize: 0x100, code: ({ iat })=>assemble([
            0xbe, ...u32(8), //                                  mov esi, 8
            { label: 'next' },
            ...commit(iat, 0, 64 * MIB),
            0xc6, 0x80, ...u32(64 * MIB - 1), 1, //              mov byte [eax + 64 MiB - 1], 1
            0x4e, { jump: 'jnz', to: 'next' }, //               dec esi; jnz next
            0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ...failing(iat),
        ]) });
        // The growing memory's own (`cpu.space` false): a space's memory is its RAM.
        const app = await createApp({ executable, imagePath: 'C:\\App\\commit.exe',
            memorySize: ram, cpu: { space: false } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'every commit given and written');
        // The run's memory (its cache and links) first, then the process's own.
        assert.equal(made.length, 2);
        const held = made[1].buffer.byteLength;
        assert.ok(held >= 512 * MIB, `the memory grew to hold what was committed: ${held}`);
        assert.ok(held < ram, `and no further than that: ${held} of ${ram}`);
    });

/**
 * A program that commits a page at `address`, 0x90000000 unless said, writes a
 * dword there and exits with what it reads back; 7 where the commit is refused.
 *
 * @param {boolean} largeAddressAware @param {number} [address]
 */
const highCommit = (largeAddressAware, address = 0x90000000)=>buildExe({ imports,
    largeAddressAware, codeSize: 0x80, code: ({ iat })=>assemble([
        ...commit(iat, address, 0x10000),
        0xc7, 0x00, ...u32(0x12345678), //                       mov dword [eax], 0x12345678
        0x8b, 0x18, 0x53, //                                     mov ebx, [eax]; push ebx
        0xff, 0x15, ...u32(iat('ExitProcess')),
        ...failing(iat),
    ]) });

test('a memory of 4 GiB is a 64-bit Windows: a large-address-aware program past 2 GiB, only it',
    { timeout: 120_000 }, async t=>{
        const ram = 2 ** 32;
        watchMemories(t, ram);
        const aware = await createApp({ executable: highCommit(true),
            imagePath: 'C:\\App\\aware.exe', memorySize: ram });
        t.after(()=>aware.dispose());
        assert.equal(await aware.run({ timeoutMs: 60_000 }), 0x12345678,
            'the page at 0x90000000 committed, written and read');
        await aware.dispose();

        const plain = await createApp({ executable: highCommit(false),
            imagePath: 'C:\\App\\plain.exe', memorySize: ram });
        t.after(()=>plain.dispose());
        assert.equal(await plain.run({ timeoutMs: 60_000 }), 7,
            'a program not linked for it is refused the address');
        await plain.dispose();

        const narrow = await createApp({ executable: highCommit(true),
            imagePath: 'C:\\App\\aware.exe', memorySize: ram, machine: 'x86' });
        t.after(()=>narrow.dispose());
        assert.equal(await narrow.run({ timeoutMs: 60_000 }), 0x12345678,
            'a 32-bit Windows with more than 2 GiB is one started with /3GB');
        await narrow.dispose();

        const past = await createApp({ executable: highCommit(true, 0xc0000000),
            imagePath: 'C:\\App\\aware.exe', memorySize: ram, machine: 'x86' });
        t.after(()=>past.dispose());
        assert.equal(await past.run({ timeoutMs: 60_000 }), 7, 'and nothing past 3 GiB');
    });

// The graphics worker reads a program's memory where it lies in the run's memory, so a
// process whose RAM is a memory of its own draws nothing there (`remote/connect.js`).
for (const [name, options, top] of /** @type {[string, Record<string, any>, number][]} */ ([
    ['a 64-bit Windows', {}, 0xfffe0000],
    ['a 32-bit Windows started with /3GB', { machine: 'x86' }, 0xbfff0000],
]))
{
    test(`on ${name} a large-address-aware program in a bottle of 2 GiB or less runs in a`
        + ' space: its RAM pages of the run\'s memory, its addresses past 2 GiB as before',
    { timeout: 120_000 }, async t=>{
        for (const ram of [2 ** 30, 2 ** 31])
        {
            const app = await createApp({ executable: highCommit(true),
                imagePath: 'C:\\App\\aware.exe', memorySize: ram, ...options });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 60_000 }), 0x12345678,
                `the page at 0x90000000 committed, written and read (${ram / MIB} MiB)`);
            const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
            assert.equal(cpu?.metrics?.guestMemory?.growing, false,
                'a space, not a growing memory');
            await app.dispose();
        }
        const past = await createApp({ executable: highCommit(true, top),
            imagePath: 'C:\\App\\aware.exe', memorySize: 2 ** 30, ...options });
        t.after(()=>past.dispose());
        assert.equal(await past.run({ timeoutMs: 60_000 }), 7,
            `and nothing at 0x${top.toString(16)}, past the space Windows gives it`);
    });
}

/**
 * A program that commits `blocks` blocks of 64 MiB anywhere, writes the last byte
 * of each, and exits with the highest block's top in MiB; 7 where one is refused.
 *
 * @param {number} blocks
 */
const commitsAnywhere = blocks=>buildExe({ imports, largeAddressAware: true, codeSize: 0x100,
    code: ({ iat })=>assemble([
        0xbe, ...u32(blocks), //                              mov esi, blocks
        0x31, 0xff, //                                        xor edi, edi
        { label: 'next' },
        ...commit(iat, 0, 64 * MIB),
        0x05, ...u32(64 * MIB), //                            add eax, 64 MiB
        0xc6, 0x40, 0xff, 1, //                               mov byte [eax - 1], 1
        0x39, 0xc7, 0x73, 0x02, 0x89, 0xc7, //                cmp edi, eax; jae +2; mov edi, eax
        0x4e, { jump: 'jnz', to: 'next' }, //                dec esi; jnz next
        0xc1, 0xef, 20, 0x57, //                              shr edi, 20; push edi
        0xff, 0x15, ...u32(iat('ExitProcess')),
        ...failing(iat),
    ]) });

// Chrome counts each guest memory's length against its thread's V8 heap limit
// (about 8 GiB a thread): past it every allocation makes a full collection. A
// memory that held the whole 4 GiB from its first block made a game and its
// launcher on one thread cross it (`roadmap/decisions.md`).
for (const [name, options] of /** @type {[string, Record<string, any>][]} */ ([
    ['a 64-bit Windows', {}],
    ['a 32-bit Windows started with /3GB', { machine: 'x86' }],
    ['a 32-bit machine over a 64-bit layout', { machine: 'x86', layout: 'amd64' }],
]))
{
    test(`on ${name} of 4 GiB a large-address-aware program's memory holds what it`
        + ' commits, from the bottom up', { timeout: 300_000 }, async t=>{
        const ram = 2 ** 32;
        const made = watchMemories(t, ram);
        const few = await createApp({ executable: commitsAnywhere(8),
            imagePath: 'C:\\App\\few.exe', memorySize: ram, ...options });
        t.after(()=>few.dispose());
        const top = await few.run({ timeoutMs: 120_000 });
        assert.ok(top > 0 && top <= 2048,
            `512 MiB committed below 2 GiB: the highest ends at ${top} MiB`);
        // The memory is a power of two (a read left untested is wrapped into it
        // by a mask), and a few pages past it.
        const held = made.at(-1)?.buffer.byteLength ?? 0;
        assert.ok(held <= 2 ** 30 + MIB,
            `and the memory the power of two above that: ${held / MIB} MiB`);
        await few.dispose();

        // Past what lies below the shared page: on into the span above it.
        const many = await createApp({ executable: commitsAnywhere(34),
            imagePath: 'C:\\App\\many.exe', memorySize: ram, ...options });
        t.after(()=>many.dispose());
        const past = await many.run({ timeoutMs: 120_000 });
        assert.ok(past > 2048 && past <= 2048 + 1024,
            `2176 MiB committed: the highest block ends at ${past} MiB, past the shared page`);
    });
}

test('the memory asked for is the program\'s RAM, a limit on what it is given, not its space',
    { timeout: 300_000 }, async t=>{
        const ram = 2 ** 31;
        const made = watchMemories(t, ram);
        // Its address space is Windows's: past 2 GiB under WOW64, whatever the
        // RAM. 3 GiB, no power of two, was a window of 2 GiB, the commit refused.
        const high = await createApp({ executable: highCommit(true),
            imagePath: 'C:\\App\\aware.exe', memorySize: 3 * 2 ** 30, machine: 'amd64' });
        t.after(()=>high.dispose());
        assert.equal(await high.run({ timeoutMs: 60_000 }), 0x12345678,
            'a large-address-aware program commits at 0x90000000 on a machine of 3 GiB');
        await high.dispose();

        // And it is given no more than its RAM: blocks of 64 MiB up to about
        // 2 GiB, the next one refused.
        const many = await createApp({ executable: commitsAnywhere(34),
            imagePath: 'C:\\App\\many.exe', memorySize: ram, machine: 'amd64' });
        t.after(()=>many.dispose());
        assert.equal(await many.run({ timeoutMs: 120_000 }), 7,
            '2176 MiB asked of a machine of 2 GiB: a commit refused');
        await many.dispose();

        // A memory of its own, whose length is what is asked of it below.
        const fits = await createApp({ executable: commitsAnywhere(8),
            imagePath: 'C:\\App\\fits.exe', memorySize: 2 ** 30, machine: 'amd64',
            cpu: { space: false } });
        t.after(()=>fits.dispose());
        const top = await fits.run({ timeoutMs: 120_000 });
        assert.ok(top > 0 && top < 1024, `512 MiB of a machine of 1 GiB given: ends at ${top} MiB`);
        assert.ok((made.at(-1)?.buffer.byteLength ?? 0) <= 2 ** 30 + MIB,
            'and its memory no longer than what it was given, as a power of two');
    });

test('a memory grown whole keeps the shared page past the heap\'s end, where it is its own',
    { timeout: 120_000 }, async t=>{
        const ram = 2 ** 28;
        const made = watchMemories(t, ram);
        // 32 MiB committed, the last byte written: the memory grows to the whole
        // 256 MiB, and the shared page to 0x0FFE0000, past the heap's span.
        const executable = buildExe({ imports, codeSize: 0x80, code: ({ iat })=>assemble([
            ...commit(iat, 0, 32 * MIB),
            0xc6, 0x80, ...u32(32 * MIB - 1), 1, //              mov byte [eax + 32 MiB - 1], 1
            0xa1, ...u32(0x7ffe026c), //                         mov eax, [NtMajorVersion]
            0x50, 0xff, 0x15, ...u32(iat('ExitProcess')), //    push eax; ExitProcess
            ...failing(iat),
        ]) });
        // The growing memory's own (`cpu.space` false): a space's memory is its RAM.
        const app = await createApp({ executable, imagePath: 'C:\\App\\whole.exe',
            memorySize: ram, cpu: { space: false } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), 5,
            'committed, and the shared page read where it moved: Windows XP is NT 5');
        // The run's memory (its cache and links) first, then the process's own.
        assert.equal(made.length, 2);
        assert.equal(made[1].buffer.byteLength >= ram, true, 'grown to the whole RAM');
    });

for (const cores of [1, 8])
{
    test(`nothing the program commits holds the shared page, which moves up past it as the`
    + ` memory grows (${cores} executor${cores > 1 ? 's' : ''})`, { timeout: 300_000 }, async t=>{
        const ram = 2 ** 31;
        watchMemories(t, ram);
        const span = 640 * MIB;
        const piece = 0x10000;
        // A gigabyte reserved, which reaches over every place the page is kept at
        // as the memory grows (0x0FFE0000, 0x1FFE0000, 0x3FFE0000), committed 64 KiB
        // at a time, each piece's first and last dword its own address; then every
        // mark read back and NtMajorVersion read at 0x7FFE0000: the page's clocks
        // over a piece would have written its first dword, a piece over the page
        // its version. 9 where a mark is not the piece's, 7 where a commit fails.
        const executable = buildExe({ imports, codeSize: 0x100, code: ({ iat })=>assemble([
            0x6a, PAGE_READWRITE, 0x68, ...u32(0x2000), 0x68, ...u32(1024 * MIB), 0x6a, 0,
            0xff, 0x15, ...u32(iat('VirtualAlloc')), //              reserve 1 GiB anywhere
            0x85, 0xc0, { jump: 'jz', to: 'fail' },
            0x89, 0xc7, //                                           mov edi, eax
            0x31, 0xf6, //                                           xor esi, esi
            { label: 'commit' },
            0x8d, 0x1c, 0x37, //                                     lea ebx, [edi + esi]
            0x6a, PAGE_READWRITE, 0x68, ...u32(0x1000), 0x68, ...u32(piece), 0x53,
            0xff, 0x15, ...u32(iat('VirtualAlloc')), //              commit the piece at ebx
            0x85, 0xc0, { jump: 'jz', to: 'fail' },
            0x89, 0x1b, //                                           mov [ebx], ebx
            0x89, 0x9b, ...u32(piece - 4), //                        mov [ebx + piece - 4], ebx
            0x81, 0xc6, ...u32(piece), //                            add esi, piece
            0x81, 0xfe, ...u32(span), //                             cmp esi, span
            { jump: 'jb', to: 'commit' },
            0x31, 0xf6, //                                           xor esi, esi
            { label: 'check' },
            0x8d, 0x1c, 0x37, //                                     lea ebx, [edi + esi]
            0x39, 0x1b, { jump: 'jnz', to: 'moved' }, //             cmp [ebx], ebx
            0x39, 0x9b, ...u32(piece - 4), { jump: 'jnz', to: 'moved' },
            0x81, 0xc6, ...u32(piece), 0x81, 0xfe, ...u32(span), { jump: 'jb', to: 'check' },
            0xa1, ...u32(0x7ffe026c), //                             mov eax, [NtMajorVersion]
            0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
            { label: 'moved' }, 0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ...failing(iat),
        ]) });
        const app = await createApp({ executable, imagePath: 'C:\\App\\span.exe', memorySize: ram,
            cpu: { cores } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 240_000 }), 5,
            'every piece kept its marks, and the page its version: Windows XP is NT 5');
    });
}

for (const eager of [false, true])
{
    test('a process run on eight executors starts with a memory of what it holds, not its whole'
        + ' RAM: the other executors\' pages cut out of the heap and reached as one opens ('
        + `${eager ? 'all of them, at its start' : 'none, a program of one thread'})`,
    { timeout: 120_000 }, async t=>{
        const ram = 2 ** 31;
        const made = watchMemories(t, ram);
        const executable = buildExe({ imports, codeSize: 0x80, code: ({ iat })=>assemble([
            ...commit(iat, 0, 32 * MIB),
            0xc6, 0x80, ...u32(32 * MIB - 1), 1, //              mov byte [eax + 32 MiB - 1], 1
            0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ...failing(iat),
        ]) });
        const app = await createApp({ executable, imagePath: 'C:\\App\\eight.exe',
            memorySize: ram, cpu: { cores: 8, eager, space: false } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0, 'committed and written');
        // The run's memory (its cache and links) first, then the process's own.
        assert.equal(made.length, 2);
        const bytes = made[1].buffer.byteLength;
        if (eager)
        {
            // Every executor's pages, cut out at 0x14000000: under 512 MiB.
            assert.ok(bytes < 512 * MIB, `the executors' pages and no more: ${bytes}`);
        }
        else
        {
            // What one executor's holds: the RAM up to the system's shared page
            // past the stacks, 256 MiB, and the engine's slack -- where every
            // process on eight executors started at 512 MiB.
            assert.ok(bytes <= 256 * MIB + 0x20000, `as one executor's: ${bytes}`);
        }
    });
}
