/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program's sound files through winmm, as a run wires it: found by the names
 * the program gives, played on the run's clock, and their ends told to its
 * thread and its window. Nothing drains the output here, so the clock plays.
 *
 * The program checks one property per bit of its exit code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { call, storeEax, u32 } from '../../../../../../tools/fixtures/gl-program.mjs';

const cString = (/** @type {string} */ text)=>[...text].map(c=>c.charCodeAt(0)).concat(0);

/** A fifth of a second of 8 kHz mono 8-bit sound. */
const sound = new Uint8Array(new Uint32Array([0x46464952, 36 + 1600, 0x45564157, 0x20746d66,
    16, 1 | 1 << 16, 8000, 8000, 1 | 8 << 16, 0x61746164, 1600,
    ...new Array(400).fill(0x90909090)]).buffer);
const LASTS = 190;

const CHECKS = ['mmioOpen finds a bare name beside the program', 'PlaySound finds a relative one',
    'and lasts the sound', 'MCI opens it', 'plays it', 'and tells the window at its end',
    'a play by file name waits', 'and lasts the sound'];

const program = ()=>buildExe({
    imports: {
        'KERNEL32.dll': ['SetCurrentDirectoryA', 'GetTickCount', 'ExitProcess'],
        'USER32.dll': ['CreateWindowExA', 'GetMessageA'],
        'WINMM.dll': ['mmioOpenA', 'PlaySoundA', 'mciSendStringA'],
    },
    data: {
        folder: cString('C:\\Sounds'), own: cString('own.wav'), bare: cString('sub\\tone'),
        open: cString('open sub\\tone.wav alias t'), play: cString('play t notify'),
        auto: cString('play own.wav wait'), window: cString('STATIC'),
        message: new Array(28).fill(0), hwnd: u32(0), since: u32(0), bits: u32(0),
    },
    codeSize: 0x300,
    code: ({ iat, at })=>{
        let bit = 0;
        /** Sets the next check's bit past a jump of `opcode` over it. @param {number} opcode */
        const unless = opcode=>[opcode, 7, 0x83, 0x0d, ...u32(at('bits')), 1 << bit++];
        const [JB, JZ, JNZ] = [0x72, 0x74, 0x75];
        const nonzero = ()=>[0x85, 0xc0, ...unless(JZ)];
        const zero = ()=>[0x85, 0xc0, ...unless(JNZ)];
        const start = [...call(iat, 'GetTickCount'), ...storeEax(at('since'))];
        const lasted = ()=>[...call(iat, 'GetTickCount'), 0x2b, 0x05, ...u32(at('since')),
            0x3d, ...u32(LASTS), ...unless(JB)];
        return [
            ...call(iat, 'SetCurrentDirectoryA', [at('folder')]),
            ...call(iat, 'mmioOpenA', [at('own'), 0, 0]), ...nonzero(),
            ...start,
            ...call(iat, 'PlaySoundA', [at('bare'), 0, 0x20002]), ...nonzero(), ...lasted(),
            // A message-only window (HWND_MESSAGE) to be told by.
            ...call(iat, 'CreateWindowExA', [0, at('window'), 0, 0, 0, 0, 0, 0, -3, 0, 0, 0]),
            ...storeEax(at('hwnd')),
            ...call(iat, 'mciSendStringA', [at('open'), 0, 0, 0]), ...zero(),
            0xff, 0x35, ...u32(at('hwnd')), ...call(iat, 'mciSendStringA', [at('play'), 0, 0]),
            ...zero(),
            ...call(iat, 'GetMessageA', [at('message'), 0, 0x3b9, 0x3b9]),
            // MCI_NOTIFY_SUCCESSFUL in wParam: cmp dword [message + 8], 1
            0x83, 0x3d, ...u32(at('message') + 8), 1, ...unless(JNZ),
            ...start,
            ...call(iat, 'mciSendStringA', [at('auto'), 0, 0, 0]), ...zero(), ...lasted(),
            0xff, 0x35, ...u32(at('bits')), ...call(iat, 'ExitProcess'),
        ];
    },
});

test('a program\'s sound files are found by its names, and their ends reach it',
    { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: program(), imagePath: 'C:\\App\\sounds.exe',
            audio: { drained: false, sampleRate: 48000 },
            storage: { load: async()=>({ files: [
                { path: 'C:\\App\\own.wav', bytes: sound.slice() },
                { path: 'C:\\Sounds\\sub\\tone.wav', bytes: sound.slice() }] }) } });
        t.after(()=>app.dispose());
        const bits = await app.run({ timeoutMs: 60_000 });
        assert.deepEqual(CHECKS.filter((_, at)=>(bits & 1 << at) === 0), []);
    });
