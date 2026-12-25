/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A sound buffer's calls answered in the guest (`inguest.js`) in a running program: fewer
 * crossings at both ways of asking, and threads on several executors locking one buffer.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import { mixBlock, playedTable } from '../output/mix.js';
import { directSoundTone, lockingThreads } from '../../../../../../tools/fixtures/tone-program.mjs';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';
import { listen } from '../../../../../../tools/lib/audio-thread.mjs';

const RATE = 48000;

/** @param {Uint8Array} executable @param {Record<string, any>} [options] */
async function run(executable, { audio = {}, ...options } = {}){
    const app = await createApp({ executable, windows: 'win7', ...options,
        audio: { drained: true, sampleRate: RATE, ...audio } });
    // A page's device plays before a program opens it: the first block as the output is made.
    app.on('sound-table', (/** @type {{ table: Uint8Array }} */ { table })=>
        void mixBlock(playedTable(table), new Float32Array(2), 1));
    const ear = await listen(app.soundOutput(), { rate: RATE });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const bridge = /** @type {any[]} */ (app.debug.tables())
            .find(layer=>layer.name === 'bridge');
        const crossed = (/** @type {string[]} */ (bridge?.metrics?.byFunction ?? []))
            .filter(line=>/::(GetCurrentPosition|Lock|Unlock) /.test(line))
            .reduce((sum, line)=>sum + Number(line.split(' ')[1]), 0);
        const { inGuest } = /** @type {any[]} */ (app.debug.tables())
            .find(layer=>layer.name === 'audio').metrics;
        return { code, crossed, answers: inGuest };
    }
    finally
    {
        await ear.done();
        await app.dispose();
    }
}

test('a program streaming to a buffer crosses for a few calls and a late pump', { timeout: 60_000 },
    async()=>{
        const inHost = await run(directSoundTone(), { audio: { soundRows: false } });
        const inGuest = await run(directSoundTone());
        assert.deepEqual([inHost.code, inGuest.code], [0, 0]);
        // The report counts each call once, by the guest or by why it reached the host.
        const { cursors, unlocks, ...why } = inGuest.answers;
        assert.equal(Object.values(why).reduce((sum, count)=>sum + count, 0), inGuest.crossed);
        // A cursor no pump looked at for 10 ms is asked of the host: how often is the machine's.
        const others = inGuest.crossed - why.stale;
        assert.ok(others <= 10 && inHost.crossed > 100,
            `${others} calls crossed, ${inHost.crossed} with every call the host's`);
        assert.ok(cursors > 100 && unlocks > 20, `${cursors} cursors, ${unlocks} unlocks`);
    });

test('threads on three executors locking one range never hold it together, and all get it',
    { timeout: 120_000 }, async()=>{
        for (const soundRows of [true, false])
        {
            const { code } = await run(lockingThreads(), { cpu: { cores: 3 },
                audio: { soundRows } });
            // The program's own count: 0 where a thread met another inside, or never got in.
            assert.equal(code, 1, `soundRows ${soundRows}`);
        }
    });

const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(shift=>value >>> shift & 0xff);
/** The buffer's bytes: a second, so that no turn is long enough to be taken for a lap. */
const LENGTH = RATE * 2;

/**
 * What a call is given: a number, the address of a datum or of a place on the stack, or what a
 * datum holds and more.
 *
 * @typedef {number | { to: string } | { local: number } | { of: string, more?: number }} Given
 */

/**
 * A program that plays a buffer, asks for its cursors twice so that the guest answers, and makes
 * one call more, whose answer is its exit code. `page` holds two pages, the second not committed;
 * `closed` one nobody may write. With `reads`, it asks for the cursors so many times more, and its
 * exit code is how often the write cursor went back.
 *
 * @param {32 | 64} bits @param {number} slot  The method's place in the interface.
 * @param {Given[]} given @param {number} [reads]
 */
function lastCall(bits, slot, given, reads = 0){
    const long = bits === 64;
    const word = bits / 8;
    return buildExe({
        bits, codeSize: 0x600,
        imports: { 'DSOUND.dll': ['DirectSoundCreate'],
            'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
        data: {
            format: [1, 0, 1, 0, ...u32(RATE), ...u32(RATE * 2), 2, 0, 16, 0, 0, 0],
            desc: [...u32(long ? 40 : 36), ...u32(0x18000), ...u32(LENGTH), ...u32(0),
                ...new Array(24).fill(0)],
            device: new Array(8).fill(0), buffer: new Array(8).fill(0),
            page: new Array(8).fill(0), closed: new Array(8).fill(0),
        },
        code: ({ iat, at, code })=>{
            /** @type {number[]} */
            const bytes = long ? [0x48, 0x81, 0xec, ...u32(0xa8)] : [0x83, 0xec, 0x40, 0x89, 0xe5];
            /** An instruction whose last operand is a datum's address, RIP-relative at 64 bits. */
            const place = (/** @type {number[]} */ op, /** @type {number} */ to)=>bytes.push(...op,
                ...u32(long ? to - (code(bytes.length) + op.length + 4) : to));
            /** eax or rax, what a call is given. */
            const load = (/** @type {Given} */ value)=>{
                if (typeof value === 'number')
                {
                    bytes.push(0xb8, ...u32(value));
                }
                else if ('local' in value)
                {
                    // lea rax, [rsp + 0x50 + local], above the arguments; lea eax, [ebp + local]
                    bytes.push(...long ? [0x48, 0x8d, 0x44, 0x24, 0x50 + value.local]
                        : [0x8d, 0x45, value.local]);
                }
                else if ('to' in value)
                {
                    place(long ? [0x48, 0x8d, 0x05] : [0xb8], at(value.to));
                }
                else
                {
                    place(long ? [0x48, 0x8b, 0x05] : [0xa1], at(value.of));
                    bytes.push(...long ? [0x48, 0x05] : [0x05], ...u32(value.more ?? 0));
                }
            };
            const put = (/** @type {Given[]} */ values)=>{
                // rcx, rdx, r8 and r9 from rax, then the stack; every one pushed at 32 bits.
                const registers = [[0x48, 0x89, 0xc1], [0x48, 0x89, 0xc2], [0x49, 0x89, 0xc0],
                    [0x49, 0x89, 0xc1]];
                [...values.entries()].reverse().forEach(([n, value])=>{
                    load(value);
                    bytes.push(...!long ? [0x50]
                        : registers[n] ?? [0x48, 0x89, 0x44, 0x24, n * 8]);
                });
            };
            const call = (/** @type {string} */ name, /** @type {Given[]} */ ...values)=>{
                put(values);
                place([0xff, 0x15], iat(name));
            };
            const method = (/** @type {string} */ object, /** @type {number} */ which,
                /** @type {Given[]} */ ...values)=>
            {
                put([{ of: object }, ...values]);
                // The object is in rcx or on the stack's top: mov rax, [it]; call [rax + slot]
                bytes.push(...long ? [0x48, 0x8b, 0x01] : [0x8b, 0x04, 0x24, 0x8b, 0x00],
                    0xff, 0x90, ...u32(which * word));
            };
            const keep = (/** @type {string} */ name)=>
                place(long ? [0x48, 0x89, 0x05] : [0xa3], at(name));
            call('DirectSoundCreate', 0, { to: 'device' }, 0);
            load({ to: 'format' });
            place(long ? [0x48, 0x89, 0x05] : [0xa3], at('desc') + 16);
            method('device', 3, { to: 'desc' }, { to: 'buffer' }, 0);
            call('VirtualAlloc', 0, 0x2000, 0x2000, 4);
            keep('page');
            call('VirtualAlloc', { of: 'page' }, 0x1000, 0x1000, 4);
            call('VirtualAlloc', 0, 0x1000, 0x3000, 2);
            keep('closed');
            method('buffer', 12, 0, 0, 1);
            method('buffer', 4, { local: 0 }, { local: 0 });
            method('buffer', 4, { local: 0 }, { local: 0 });
            if (reads > 0)
            {
                // The write cursor's place on the stack, read into eax.
                const written = long ? [0x8b, 0x44, 0x24, 0x58] : [0x8b, 0x45, 0x08];
                method('buffer', 4, { local: 0 }, { local: 8 });
                bytes.push(...written, 0x89, 0xc3, //     mov ebx, eax: the last one
                    0x31, 0xf6, //                        xor esi, esi: how often back
                    0xbf, ...u32(reads)); //              mov edi, reads
                const again = bytes.length;
                method('buffer', 4, { local: 0 }, { local: 8 });
                bytes.push(...written, 0x89, 0xc1, //     mov ecx, eax
                    0x29, 0xd8, 0x89, 0xcb, //            sub eax, ebx; mov ebx, ecx
                    0x85, 0xc0, 0x79, 5, //               test eax, eax; jns over the lap
                    0x05, ...u32(LENGTH), //              add eax, LENGTH
                    0x3d, ...u32(LENGTH / 2), //          cmp eax, LENGTH / 2
                    0x72, 2, 0xff, 0xc6, //               jb on; inc esi
                    0xff, 0xcf, //                        dec edi
                    0x0f, 0x85); //                       jnz again
                bytes.push(...u32(again - (bytes.length + 4)),
                    0x89, 0xf0); //                       mov eax, esi
            }
            else
            {
                method('buffer', slot, ...given);
            }
            bytes.push(...long ? [0x89, 0xc1] : [0x50]);
            place([0xff, 0x15], iat('ExitProcess'));
            return bytes;
        },
    });
}

test('a pointer that cannot be written ends or answers a call alike in the guest and the host',
    { timeout: 240_000 }, async()=>{
        const [GET, LOCK] = [4, 11];
        /** @type {Given} */
        const out = { local: 0 };
        /** @type {[string, Given][]} */
        const bad = [['null', 0], ['0x10', 0x10],
            ['past a committed page', { of: 'page', more: 0xffe }],
            ['a page not committed', { of: 'page', more: 0x1000 }],
            ['a page closed', { of: 'closed' }]];
        /** @type {[string, number, (at: Given) => Given[]][]} */
        const calls = [['the play cursor', GET, at=>[at, out]],
            ['the write cursor', GET, at=>[out, at]],
            ['the first pointer', LOCK, at=>[0, 64, at, out, out, out, 0]],
            ['the first size', LOCK, at=>[0, 64, out, at, out, out, 0]],
            ['the second pointer', LOCK, at=>[0, 64, out, out, at, out, 0]],
            ['the second size', LOCK, at=>[0, 64, out, out, out, at, 0]]];
        /** @type {string[]} */
        const apart = [];
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            for (const [where, slot, given] of calls)
            {
                for (const [what, at] of bad)
                {
                    const executable = lastCall(bits, slot, given(at));
                    const codes = [];
                    for (const soundRows of [true, false])
                    {
                        // A fault nobody handles ends the program, and the run says where.
                        codes.push(await run(executable, { audio: { soundRows } }).then(
                            ({ code, answers })=>{
                                assert.equal(answers.offStack, soundRows && at !== 0 ? 1 : 0,
                                    `${where} ${what}: counted as the host's`);
                                return `0x${(code >>> 0).toString(16)}`;
                            },
                            (/** @type {Error} */ error)=>error.message));
                    }
                    if (codes[0] !== codes[1])
                    {
                        apart.push(`${bits} bits, ${where} ${what}: ${codes.join(', the host ')}`);
                    }
                }
            }
        }
        assert.deepEqual(apart, []);
    });

test('the write cursor a running program reads round and round never goes back',
    { timeout: 240_000 }, async()=>{
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            for (const cores of [1, 3])
            {
                for (const soundRows of [true, false])
                {
                    const { code, answers } = await run(lastCall(bits, 0, [],
                        soundRows ? 400_000 : 20_000), { cpu: { cores }, audio: { soundRows } });
                    const where = `${bits} bits, ${cores} executors, soundRows ${soundRows}`;
                    assert.equal(code, 0, `${where}: went back ${code} times`);
                    assert.ok(!soundRows || answers.cursors > 300_000,
                        `${where}: ${answers.cursors} answered in the guest`);
                }
            }
        }
    });
