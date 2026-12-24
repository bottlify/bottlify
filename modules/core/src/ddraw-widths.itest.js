/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A DirectDraw 7 program built from one source at both widths (`test/fixtures/src/ddraw.c` says
 * which calls): its own checks pass, a surface handed to a pointer it cannot write refused among
 * them, and the picture it puts on the screen is the same, byte for byte. It asks for d3d8.dll as
 * well, which a 64-bit program does not find (`libraries-32.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp, isWindowsLibrary } from './app.js';
import { createFakeDevice } from './layers/graphics/webgpu/internal/fake-device.fixture.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const WIDTH = 640;
const HEIGHT = 480;

/** What the program leaves on the screen. @param {string} name @param {number} checks */
async function pictureOf(name, checks){
    const gpu = createFakeDevice();
    Object.assign(gpu.device, { features: new Set(),
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }) });
    const app = await createApp({
        executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
            import.meta.url))),
        device: { device: gpu.device, queue: gpu.queue, screen: gpu.screen, canvas: gpu.canvas,
            adapter: { vendor: 'fake', architecture: '', description: 'a stand-in' } } });
    try
    {
        /** @type {string[]} */
        const output = [];
        app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
            output.push(text));
        const code = await app.run({ timeoutMs: 100000 });
        const lines = output.join('').split('\r\n').filter(Boolean);
        assert.deepEqual(lines.filter(line=>!line.startsWith('ok   ')), [], name);
        assert.equal(lines.length, checks, `every check was reached:\n${lines.join('\n')}`);
        assert.equal(code, 0);
        assert.deepEqual([gpu.canvas.width, gpu.canvas.height], [WIDTH, HEIGHT]);
        return gpu.screen.getCurrentTexture().bytes.slice(0, WIDTH * HEIGHT * 4);
    }
    finally
    {
        await app.dispose();
    }
}

test('a DirectDraw program shows the same picture at both widths', { timeout: 120000 }, async()=>{
    const narrow = await pictureOf('ddraw', 15);
    const wide = await pictureOf('ddraw64', 17);
    /** @param {number} x @param {number} y */
    const pixel = (x, y)=>[...narrow.subarray((y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3)];
    assert.deepEqual(pixel(10, 10), [0x60, 0x40, 0x20], 'the fill');
    assert.deepEqual(pixel(100 + 5, 50 + 7), [7, 5, 0x80], 'the picture');
    assert.ok(Buffer.from(narrow).equals(Buffer.from(wide)));
});

test('d3d8.dll is Windows\' own in a 32-bit process and in no list of a 64-bit one', ()=>{
    assert.equal(isWindowsLibrary('D3D8.dll'), true);
    assert.equal(isWindowsLibrary('D3D8.dll', undefined, 64), false);
    assert.equal(isWindowsLibrary('d3d9.dll', undefined, 64), true);
});

const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);
/** What Wine's ddraw tests hand a clipper's methods for an object: nowhere a program may read. */
const NOWHERE = 0xdeadbeef;

/**
 * A program that makes a clipper and calls the method in `slot` of its table on `NOWHERE`, with
 * a place for an answer after it; its exit code is what that answered.
 *
 * @param {32 | 64} bits @param {number} slot @param {boolean} answers
 */
const clipperCall = (bits, slot, answers)=>buildExe({
    bits, codeSize: 0x100,
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'DDRAW.dll': ['DirectDrawCreateClipper'] },
    data: { clipper: new Array(8).fill(0), out: new Array(8).fill(0) },
    code: ({ iat, at, code })=>{
        const long = bits === 64;
        /** @type {number[]} */
        const bytes = long ? [0x48, 0x83, 0xec, 0x28] : [];
        /** An instruction whose last operand is a datum's address, RIP-relative at 64 bits. */
        const place = (/** @type {number[]} */ op, /** @type {number} */ to)=>bytes.push(...op,
            ...u32(long ? to - (code(bytes.length) + op.length + 4) : to));
        if (long)
        {
            bytes.push(0x31, 0xc9); //                       xor ecx, ecx
            place([0x48, 0x8d, 0x15], at('clipper')); //      lea rdx, [clipper]
            bytes.push(0x4d, 0x31, 0xc0); //                 xor r8, r8
            place([0xff, 0x15], iat('DirectDrawCreateClipper'));
            place([0x48, 0x8b, 0x05], at('clipper')); //      mov rax, [clipper]
            bytes.push(0x48, 0x8b, 0x00, 0xb9, ...u32(NOWHERE)); // mov rax, [rax]; mov ecx, NOWHERE
            place([0x48, 0x8d, 0x15], at('out')); //          lea rdx, [out]
            bytes.push(0xff, 0x50, slot * 8, 0x89, 0xc1); //  call [rax + slot]; mov ecx, eax
        }
        else
        {
            bytes.push(0x6a, 0, 0x68, ...u32(at('clipper')), 0x6a, 0);
            place([0xff, 0x15], iat('DirectDrawCreateClipper'));
            place([0xa1], at('clipper')); //                  mov eax, [clipper]
            bytes.push(0x8b, 0x00, //                        mov eax, [eax]
                ...answers ? [0x68, ...u32(at('out'))] : [], 0x68, ...u32(NOWHERE),
                0xff, 0x50, slot * 4, 0x50); //              call [eax + slot]; push eax
        }
        place([0xff, 0x15], iat('ExitProcess'));
        return bytes;
    },
});

test('a clipper\'s methods answer through a pointer that is no object at both widths', async()=>{
    // Wine's ddraw7.c test_clipper_refcount.
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        for (const [name, slot, wanted] of /** @type {[string, number, number][]} */ ([
            ['AddRef', 1, 0], ['Release', 2, 0], ['IsClipListChanged', 6, 0x80070057]]))
        {
            const app = await createApp({ executable: clipperCall(bits, slot, slot === 6) });
            const code = await app.run({ timeoutMs: 20000 }).catch((/** @type {Error} */ e)=>
                e.message);
            await app.dispose();
            assert.equal(typeof code === 'number' ? code >>> 0 : code, wanted,
                `${bits} bits, ${name}`);
        }
    }
});
