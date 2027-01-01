/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The dump a program's own crash handler writes (`dbghelp/minidump.js`), read back by the format
 * as minidumpapiset.h lays it out: a program of each width that fails on its first thread while
 * another sleeps, its filter handing the exception to MiniDumpWriteDump.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const DUMP = 'C:\\crash.dmp';
/** What the sleeping thread has on its stack, and the address nothing is at. */
const MARK = 0x5eedf00d;
const NOWHERE = 0x00000010;

/** @param {32 | 64} bits @param {number} [process]  whose dump is asked for, if not its own */
const crashing = (bits, process)=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['SetUnhandledExceptionFilter', 'CreateThread', 'Sleep',
        'CreateFileA', 'CloseHandle', 'GetCurrentThreadId', 'GetCurrentProcess',
        'ExitProcess'],
    'DBGHELP.dll': ['MiniDumpWriteDump'] },
    data: { file: 8, information: 16, answer: 8, main: 4, process: 8 },
    text: { name: DUMP },
    routines: {
        sleeps: { args: 1, body: w=>{
            w.put(0x68, ...u32(MARK)); // push MARK
            bits === 64 && w.put(0x50); // push rax: RSP a multiple of 16 again
            w.label('again');
            w.call('Sleep', [50]);
            w.jump('jmp', 'again');
        } },
        filter: { args: 1, answers: 1, body: w=>{
            // MINIDUMP_EXCEPTION_INFORMATION: the thread, the pointers four bytes in, and FALSE.
            // mov rax, rcx, or mov eax, [esp + 4]: the argument
            w.put(...w.long ? [0x48, 0x89, 0xc8] : [0x8b, 0x44, 0x24, 0x04]);
            w.keep('information', 4);
            w.call('GetCurrentThreadId');
            w.put(...w.long ? [0x89, 0xc0] : []); // mov eax, eax
            w.keep('main');
            w.copy('main', 0, 'information');
            w.call('CreateFileA', [at('name'), 0x40000000, 0, 0, 2, 0, 0]);
            w.keep('file');
            w.call('GetCurrentProcess');
            w.keep('process');
            w.call('MiniDumpWriteDump', [process ?? held('process'), 0, held('file'), 0,
                at('information'), 0, 0]);
            w.keep('answer');
            w.call('CloseHandle', [held('file')]);
            w.put(0x31, 0xff); // xor edi, edi
            w.foldWord('answer');
            w.exit();
        } },
    },
}, w=>{
    w.call('SetUnhandledExceptionFilter', [at('filter')]);
    w.call('CreateThread', [0, 0, at('sleeps'), 0, 0, 0]);
    w.call('Sleep', [100]);
    w.put(0xb8, ...u32(NOWHERE), 0x8b, 0x00); // mov eax, NOWHERE; mov eax, [eax]
    w.exit();
});

/** @param {Uint8Array} bytes @param {32 | 64} bits */
function parsed(bytes, bits){
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const dword = (/** @type {number} */ where)=>view.getUint32(where, true);
    const quad = (/** @type {number} */ where)=>Number(view.getBigUint64(where, true));
    assert.equal(Buffer.from(bytes.subarray(0, 4)).toString(), 'MDMP');
    assert.equal(dword(4) & 0xffff, 0xa793);
    const streams = new Map(Array.from({ length: dword(8) }, (_, k)=>{
        const line = dword(12) + 12 * k;
        assert.ok(dword(line + 8) + dword(line + 4) <= bytes.length, 'within the file');
        return [dword(line), dword(line + 8)];
    }));
    /** @param {number} kind */
    const stream = kind=>/** @type {number} */ (streams.get(kind));
    /** @param {number} kind @param {number} size */
    const list = (kind, size)=>Array.from({ length: dword(stream(kind)) },
        (_, k)=>stream(kind) + 4 + size * k);
    const text = (/** @type {number} */ where)=>Buffer.from(bytes.subarray(where + 4,
        where + 4 + dword(where))).toString('utf16le');
    const [sp, ip, flags] = bits === 64 ? [0x98, 0xf8, 0x30] : [0xc4, 0xb8, 0];
    const pointer = bits === 64 ? quad : dword;
    /** @param {number} context */
    const contextAt = context=>({ sp: pointer(context + sp), ip: pointer(context + ip),
        flags: dword(context + flags) });
    const memory = list(5, 16).map(where=>({ from: quad(where), bytes: dword(where + 8),
        lies: dword(where + 12) }));
    memory.forEach(({ lies, bytes: length })=>assert.ok(lies + length <= bytes.length));
    const exception = stream(6);
    return {
        system: { architecture: view.getUint16(stream(7), true), processors: view.getUint8(
            stream(7) + 6), major: dword(stream(7) + 8), minor: dword(stream(7) + 12),
        build: dword(stream(7) + 16), platform: dword(stream(7) + 20), pack: text(
            dword(stream(7) + 24)) },
        modules: list(4, 108).map(where=>({ base: quad(where), size: dword(where + 8),
            name: text(dword(where + 20)) })),
        threads: list(3, 48).map(where=>({ id: dword(where), teb: quad(where + 16),
            stack: { from: quad(where + 24), bytes: dword(where + 32), lies: dword(where + 36) },
            context: contextAt(dword(where + 44)) })),
        exception: { thread: dword(exception), code: dword(exception + 8),
            address: quad(exception + 24), information: Array.from({ length: dword(
                exception + 32) }, (_, k)=>quad(exception + 40 + 8 * k)),
            context: contextAt(dword(exception + 164)) },
        memory,
        /** Whether a range of the file has a dword. @param {{ lies: number, bytes: number }} range
         * @param {number} value */
        has: ({ lies, bytes: length }, value)=>Array.from({ length: Math.floor(length / 4) },
            (_, k)=>dword(lies + 4 * k)).includes(value),
        /** The bytes at an address of the program's, by the memory list. @param {number} address
         * @param {number} length */
        at: (address, length)=>{
            const range = memory.find(one=>address >= one.from && address + length
                <= one.from + one.bytes);
            return range ? [...bytes.subarray(range.lies + address - range.from,
                range.lies + address - range.from + length)] : null;
        },
    };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a program's crash handler writes a dump a debugger can read`, async()=>{
        const app = await createApp({ executable: crashing(bits), imagePath: 'C:\\App\\game.exe',
            windows: 'win7', exitNotice: false });
        try
        {
            assert.equal(await app.run({ timeoutMs: 60_000 }), 1, 'TRUE');
            const dump = parsed(await app.files.read(DUMP), bits);
            const { processors, ...system } = dump.system;
            assert.deepEqual(system, { architecture: bits === 64 ? 9 : 0, major: 6, minor: 1,
                build: 7601, platform: 2, pack: '' });
            assert.ok(processors > 0);
            const game = dump.modules.find(({ name })=>name === 'C:\\App\\game.exe');
            assert.ok(game && game.size > 0);
            assert.ok(dump.modules.some(({ name })=>/\\kernel32\.dll$/i.test(name)));
            const { exception } = dump;
            assert.equal(exception.code, 0xc0000005);
            assert.deepEqual(exception.information, [0, NOWHERE]);
            assert.equal(exception.context.ip, exception.address);
            assert.ok(exception.address > game.base && exception.address < game.base + game.size);
            assert.deepEqual(dump.at(exception.address, 2), [0x8b, 0x00], 'the code it failed in');
            const failed = dump.threads.find(({ id })=>id === exception.thread);
            assert.deepEqual(failed?.context, exception.context);
            const sleeping = dump.threads.filter(one=>one.stack.bytes > 0
                && dump.has(one.stack, MARK));
            assert.equal(sleeping.length, 1, 'the other thread\'s stack');
            assert.notEqual(sleeping[0].id, exception.thread);
            for (const { stack, context } of dump.threads.filter(one=>one.stack.bytes > 0))
            {
                assert.equal(stack.from, context.sp);
            }
        }
        finally
        {
            await app.dispose();
        }
    });
}

test('a dump of another process is refused, and its file left empty', async()=>{
    const app = await createApp({ executable: crashing(32, 0x7777), exitNotice: false });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
        assert.equal((await app.files.read(DUMP)).length, 0);
    }
    finally
    {
        await app.dispose();
    }
});
