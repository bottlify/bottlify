/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that gives 64 MiB back and a while later asks for as many is not held for their zeros:
 * they were written meanwhile, by the thread the run's memory is kept on (`run-cache.js`). And what
 * it is given is zeros.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const MIB = 2 ** 20;
/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
const ROUNDS = 4;
/** Sleeps of 16 ms before each, more than a second of them: the keeper's sweep falls among them. */
const WAKES = 90;
const NOT_ZERO = 0xbad00bad;

/** Allocates, writes and frees `ROUNDS` times, each after `WAKES` sleeps as a game's are, and exits
 * with 0, or with `NOT_ZERO` where it was given other bytes. */
const program = ()=>buildExe({ codeSize: 0x400, data: { rounds: u32(ROUNDS) },
    imports: { 'KERNEL32.dll': ['VirtualAlloc', 'VirtualFree', 'Sleep', 'ExitProcess'] },
    code: ({ iat, at })=>{
        const call = (/** @type {string} */ name, /** @type {number[][]} */ ...args)=>[
            ...args.reverse().flat(), 0xff, 0x15, ...u32(iat(name))];
        const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
        const sleep = [...call('Sleep', push(16)), 0x4e]; // dec esi
        const turn = [
            0xbe, ...u32(WAKES), ...sleep, 0x75, -(sleep.length + 2) & 0xff,
            ...call('VirtualAlloc', push(0), push(64 * MIB), push(0x3000), push(4)),
            0x89, 0xc3, //                                    mov ebx, eax
            0x89, 0xdf, 0xb9, ...u32(16 * MIB), 0x31, 0xc0, // edi = ebx, ecx = dwords, eax = 0
            0xf3, 0xaf, //                                    repe scasd
            0x74, 5 + 6, ...push(NOT_ZERO), 0xff, 0x15, ...u32(iat('ExitProcess')),
            0x89, 0xdf, 0xb9, ...u32(16 * MIB), 0xb8, ...u32(7), 0xf3, 0xab, // all written
            ...call('VirtualFree', [0x53], push(0), push(0x8000)),
            0xff, 0x0d, ...u32(at('rounds')), //              dec [rounds]
        ];
        return [...turn, 0x0f, 0x85, ...u32(-(turn.length + 6)),
            ...call('ExitProcess', push(0))];
    } });

test('64 MiB asked for a while after as many were given back are zeros, and ready', async t=>{
    const app = await createApp({ executable: program(), memorySize: 256 * MIB,
        cpu: { cores: 1 } });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 0);
    const { zeroedAhead } = app.runCache();
    // The last round's are given back as it ends, and may be zeroed too.
    assert.ok(zeroedAhead >= (ROUNDS - 1) * 1024, `${zeroedAhead} pages zeroed ahead`);
});
