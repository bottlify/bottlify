/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An image that cannot be moved, its size no whole number of frames, in the middle of the
 * heap's addresses: mapped from its file as one that can be is, a frame read as it is
 * touched, and its last frame no one else's, as Windows gives out addresses by 64 KiB.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, programOf } from '../../../tools/fixtures/file-programs.mjs';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const FRAME = 0x10000;
/** What each image carries and nothing reads, in frames. */
const CARRIED = 32;

/** `bytes` saying it cannot be moved (IMAGE_FILE_RELOCS_STRIPPED), as a linker told /FIXED
 * writes it. @param {Uint8Array} bytes */
const fixed = bytes=>{
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    const flags = view.getUint32(0x3c, true) + 22;
    view.setUint16(flags, view.getUint16(flags, true) | 1, true);
    return bytes;
};
/** An image's SizeOfImage. @param {Uint8Array} bytes */
const sizeOf = bytes=>{
    const view = new DataView(bytes.buffer, bytes.byteOffset);
    return view.getUint32(view.getUint32(0x3c, true) + 24 + 56, true);
};

/** One of `CARRIED` frames and a little. @param {Omit<Parameters<typeof buildExe>[0],
 *     'imports'>} options */
const image = options=>fixed(buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
    data: { carried: new Array(CARRIED * FRAME).fill(0x5a) }, ...options }));

/** Where a library asks to lie, in the heap's addresses. */
const PLACES = { 32: 0x10000000, 64: 0x160000000 };
/** mov eax, 1; ret, 12 bytes of arguments popped at 32 bits. @param {32 | 64} bits */
const dllMain = bits=>[0xb8, 1, 0, 0, 0, ...bits === 64 ? [0xc3] : [0xc2, 12, 0]];

/** The space's frames read from a file: how many there are, and how many were read.
 * @param {any} app */
const framesOf = app=>app.debug.tables().find((/** @type {any} */ table)=>table.name === 'cpu')
    .metrics.frames;

test('a 64-bit program fixed past 4 GiB is mapped from its file', { timeout: 60000 }, async()=>{
    // xor eax, eax; ret
    const executable = image({ bits: 64, imageBase: 0x140000000, code: ()=>[0x31, 0xc0, 0xc3] });
    const { bundle, cleanup } = await countedBundle({ 'game.exe': executable });
    const app = await createApp({ bundle, executable, imagePath: 'C:\\game.exe' });
    try
    {
        assert.equal(await app.run({ timeoutMs: 30000 }), 0);
        const { sourced, filled } = framesOf(app);
        assert.ok(sourced > CARRIED, `${sourced} frames are the file's`);
        assert.ok(filled < CARRIED / 2, `${filled} of ${sourced} were read`);
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
});

// Where Crysis is linked at both widths, in the heap's addresses.
for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const whole of [false, true])
    {
        test(`a ${bits}-bit program fixed inside the heap is mapped from its file, the heap next to`
            + ` it by whole frames: it ends ${whole ? 'at' : 'inside'} one`,
        { timeout: 60000 }, async()=>{
            const imageBase = 0x39000000;
            /** @param {number} next @param {number} carried */
            const made = (next, carried)=>fixed(programOf(bits, [
                ...[next - 0x1000, next, imageBase - FRAME, 0].flatMap((at, turn)=>[
                    { call: 'VirtualAlloc', with: [at, 0x1000, 0x3000, 4], into: `a${turn}` },
                    { note: `a${turn}` }])], undefined, { imageBase, carried }));
            const carried = CARRIED * FRAME;
            const size = sizeOf(made(0, carried));
            const past = size % FRAME;
            assert.notEqual(past, 0);
            const next = imageBase + size - past + FRAME;
            const executable = made(next, carried + (whole ? FRAME - past : 0));
            assert.equal(sizeOf(executable) % FRAME, whole ? 0 : past);
            const { bundle, cleanup } = await countedBundle({ 'game.exe': executable });
            const app = await createApp({ bundle, executable, imagePath: 'C:\\game.exe' });
            try
            {
                assert.equal(await app.run({ timeoutMs: 30000 }), 0);
                const journal = await app.files.read('C:\\journal.bin');
                const [rest, after, before, any] = new Uint32Array(journal.buffer,
                    journal.byteOffset, 4);
                assert.deepEqual([rest, after, before], [0, next, imageBase - FRAME]);
                assert.equal(any % FRAME, 0);
                assert.ok(any > 0 && (any < imageBase || any > next), any.toString(16));
                const { sourced, filled } = framesOf(app);
                assert.ok(sourced > CARRIED, `${sourced} frames are the file's`);
                assert.ok(filled < CARRIED / 2, `${filled} of ${sourced} were read`);
            }
            finally
            {
                await app.dispose();
                await cleanup();
            }
        });
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a library fixed inside the heap is mapped from its file, its last frame its own, and`
        + ` again once let go of (${bits}-bit)`, { timeout: 60000 }, async()=>{
        const imageBase = PLACES[bits];
        const library = image({ bits, dll: true, imageBase, code: ()=>dllMain(bits) });
        const { bundle, cleanup } = await countedBundle({ 'lib.dll': library });
        const end = imageBase + Math.ceil(library.length / FRAME) * FRAME;
        const load = [{ call: 'LoadLibraryA', with: [{ text: 'C:\\lib.dll' }], into: 'lib' },
            { note: 'lib' }];
        // Out of one run, where a library this long is read whole as it is mapped.
        const app = await createApp({ bundle, cork: { config: { flatSpace: false } },
            executable: programOf(bits,
            /** @type {import('../../../tools/fixtures/file-programs.mjs').Step[]} */ ([
                    ...load,
                    // The rest of its last frame, then the frame after it.
                    { call: 'VirtualAlloc', with: [end - 0x1000, 0x1000, 0x3000, 4], into: 'rest' },
                    { note: 'rest' },
                    { call: 'VirtualAlloc', with: [end, 0x1000, 0x3000, 4], into: 'next' },
                    { note: 'next' },
                    { call: 'FreeLibrary', with: [{ of: 'lib' }] }, ...load])) });
        try
        {
            assert.equal(await app.run({ timeoutMs: 30000 }), 0);
            const journal = await app.files.read('C:\\journal.bin');
            const notes = [...new Uint32Array(journal.buffer, journal.byteOffset, 4)];
            assert.deepEqual(notes, [imageBase, 0, end, imageBase].map(at=>at % 2 ** 32));
            const { sourced, filled } = framesOf(app);
            assert.ok(sourced > CARRIED, `${sourced} frames are the file's`);
            assert.ok(filled < CARRIED / 2, `${filled} of ${sourced} were read`);
        }
        finally
        {
            await app.dispose();
            await cleanup();
        }
    });

    for (const mapped of [true, false])
    {
        test(`what the program left there before is not seen past a library's headers`
            + ` (${bits}-bit, ${mapped ? 'mapped from its file' : 'a file of its own'})`,
        { timeout: 60000 }, async()=>{
            const library = image({ bits, dll: true, imageBase: PLACES[bits],
                code: ()=>dllMain(bits) });
            const span = Math.ceil(library.length / FRAME) * FRAME;
            const files = await countedBundle({ [mapped ? 'lib.dll' : 'other.dll']: library });
            // Past the headers, before the first section.
            const gap = 0xf00;
            const app = await createApp({ bundle: files.bundle,
                files: mapped ? [] : [{ path: 'C:\\lib.dll', bytes: library }],
                executable: programOf(bits,
                    /** @type {import('../../../tools/fixtures/file-programs.mjs').Step[]} */ ([
                        { call: 'VirtualAlloc', with: [PLACES[bits], span, 0x3000, 4],
                            into: 'was' }, { note: 'was' },
                        { poke: 'was', at: gap, value: 0x77777777 },
                        { call: 'VirtualFree', with: [PLACES[bits], 0, 0x8000],
                            into: 'freed' }, { note: 'freed' },
                        { call: 'LoadLibraryA', with: [{ text: 'C:\\lib.dll' }], into: 'lib' },
                        { note: 'lib' },
                        { peek: 'lib', at: gap }])) });
            try
            {
                assert.equal(await app.run({ timeoutMs: 30000 }), 0);
                const journal = await app.files.read('C:\\journal.bin');
                const low = PLACES[bits] % 2 ** 32;
                assert.deepEqual([...new Uint32Array(journal.buffer, journal.byteOffset, 4)],
                    [low, 1, low, 0]);
            }
            finally
            {
                await app.dispose();
                await files.cleanup();
            }
        });
    }
}
