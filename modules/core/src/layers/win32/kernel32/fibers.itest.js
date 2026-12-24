/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Fibers in a real program on the translator: a stack switched under the
 * guest's feet, and back.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';

import { createApp } from '../../../app.js';
import { buildExe } from '../../../../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, value >>> 24 & 0xff];

const FIBER_ROUTINE = 0x100;
const PARAMETER = 0x22;
const KEPT = 0x5a5a5a5a;
const BAD = 0xdead;

test('a thread made a fiber switches to a fiber it made and back, each on its own stack', async()=>{
    const executable = buildExe({
        imports: { 'KERNEL32.dll': ['ConvertThreadToFiber', 'CreateFiberEx', 'SwitchToFiber',
            'ExitProcess'] },
        codeSize: FIBER_ROUTINE + 0x40,
        data: { home: [0, 0, 0, 0], fiber: [0, 0, 0, 0], data: [0, 0, 0, 0], passed: [0, 0, 0, 0] },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const main = [
                0x6a, 0x00, ...call('ConvertThreadToFiber'), //  ConvertThreadToFiber(NULL)
                0xa3, ...u32(at('home')), //                      mov [home], eax
                0x68, ...u32(PARAMETER), //                       CreateFiberEx(0, 0, 0, routine,
                //                                                    PARAMETER)
                0x68, ...u32(code(FIBER_ROUTINE)),
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, ...call('CreateFiberEx'),
                0xa3, ...u32(at('fiber')), //                     mov [fiber], eax
                0xbe, ...u32(KEPT), //                            mov esi, KEPT
                0xff, 0x35, ...u32(at('fiber')), ...call('SwitchToFiber'),
                // Back on the thread's own stack, with its own ESI.
                0x81, 0xfe, ...u32(KEPT), //                      cmp esi, KEPT
                0x75, 0x0d, //                                    jne bad
                0xa1, ...u32(at('data')), //                      mov eax, [data]
                0x3b, 0x05, ...u32(at('passed')), //              cmp eax, [passed]
                0x74, 0x05, //                                    je done
                0xb8, ...u32(BAD), //                             bad: mov eax, BAD
                0x50, ...call('ExitProcess'), //                  done: push eax; ExitProcess(eax)
            ];
            // The fiber's routine: its parameter on its stack and in its
            // record, and ESI clobbered for main to find its own again.
            const routine = [
                0x8b, 0x44, 0x24, 0x04, //                        mov eax, [esp+4]
                0xa3, ...u32(at('passed')), //                    mov [passed], eax
                0x64, 0x8b, 0x0d, 0x10, 0x00, 0x00, 0x00, //      mov ecx, fs:[0x10]
                0x8b, 0x09, //                                    mov ecx, [ecx]
                0x89, 0x0d, ...u32(at('data')), //                mov [data], ecx
                0x31, 0xf6, //                                    xor esi, esi
                0xff, 0x35, ...u32(at('home')), ...call('SwitchToFiber'),
                0xeb, 0xfe, //                                    never back here: spin
            ];
            return [...main, ...new Array(FIBER_ROUTINE - main.length).fill(0x90), ...routine];
        },
    });
    const app = await createApp({ executable });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        assert.notEqual(code >>> 0, BAD,
            'main came back with its ESI and the fiber saw its parameter');
        assert.equal(code >>> 0, PARAMETER);
    }
    finally
    {
        await app.dispose();
    }
});

/** @param {any} app @param {string} name @returns {any} */
const layerOf = (app, name)=>app.diagnostics()
    .find((/** @type {any} */ layer)=>layer.name === name);

/** The turns each fiber makes, far past where its code is translated. */
const TURNS = 20_000;

/**
 * Two fibers in one function, whose callee switches to the other each turn: a `ret` on one
 * fiber's stack comes back where the other's call waits. The function works off esp at once,
 * so one that went on with the other stack's place in the memory would add to the wrong sum.
 * @param {32 | 64} bits
 */
function fibersInOneFunction(bits){
    const wide = bits === 64 ? [0x48] : [];
    const slot = bits / 8;
    return buildExe({
        bits,
        imports: { 'KERNEL32.dll': ['ConvertThreadToFiber', 'CreateFiberEx', 'SwitchToFiber',
            'ExitProcess'] },
        codeSize: 0x300,
        data: { fibers: new Array(16).fill(0), sum: [0, 0, 0, 0], pad: [0, 0, 0, 0] },
        code: ({ iat, at, code })=>{
            const WORK = 0x180;
            const TURN = 0x200;
            const ROUTINE = 0x240;
            /** @type {number[]} */
            const bytes = [];
            /** An instruction whose disp32 names `to`: absolute, or past itself in long mode.
             * @param {number[]} op @param {number} to */
            const named = (op, to)=>bytes.push(...op, ...u32(bits === 32 ? to
                : to - (code(bytes.length) + op.length + 4)));
            /** @param {string} name */
            const call = name=>named([0xff, 0x15], iat(name));
            /** @param {number} to */
            const near = to=>bytes.push(0xe8, ...u32(to - (bytes.length + 5)));
            /** @param {number} to */
            const pad = to=>bytes.push(...new Array(to - bytes.length).fill(0x90));
            const [mine, other] = [at('fibers'), at('fibers') + slot];
            // main: the shadow space and the fifth argument's slot in long mode, aligned
            if (bits === 64)
            {
                bytes.push(0x48, 0x83, 0xec, 0x38); //      sub rsp, 38h
                bytes.push(0x31, 0xc9); //                  xor ecx, ecx
                call('ConvertThreadToFiber');
                named([0x48, 0x89, 0x05], mine); //         mov [mine], rax
                bytes.push(0x31, 0xc9, 0x31, 0xd2, 0x45, 0x31, 0xc0); // three zeros
                named([0x4c, 0x8d, 0x0d], code(ROUTINE)); // lea r9, [routine]
                bytes.push(0x48, 0xc7, 0x44, 0x24, 0x20, 0, 0, 0, 0);
            }
            else
            {
                bytes.push(0x6a, 0x00);
                call('ConvertThreadToFiber');
                named([0xa3], mine);
                bytes.push(0x6a, 0x00, 0x68, ...u32(code(ROUTINE)), 0x6a, 0x00, 0x6a, 0x00,
                    0x6a, 0x00);
            }
            call('CreateFiberEx');
            named([...wide, 0x89, 0x05], other); //         mov [other], eax
            named([...wide, 0x8d, 0x1d], other); //         lea ebx, [other]
            bytes.push(0xbe, ...u32(1)); //                 mov esi, 1
            near(WORK);
            bytes.push(0x89, 0xc7); //                      mov edi, eax
            // The other fiber has a turn left: until its sum is there.
            const wait = bytes.length;
            near(TURN);
            named([0x8b, 0x05], at('sum')); //              mov eax, [sum]
            bytes.push(0x85, 0xc0, 0x74, wait - (bytes.length + 4)); // test eax, eax; jz wait
            bytes.push(0x8d, 0x04, 0x47); //                lea eax, [edi + eax * 2]
            bytes.push(...bits === 64 ? [0x89, 0xc1] : [0x50]);
            call('ExitProcess');
            pad(WORK);
            // WORK: the sum of its turns' numbers and esi, kept on its own stack
            bytes.push(0x57, ...wide, 0x83, 0xec, 2 * slot); // push edi; sub esp, two slots
            bytes.push(0x89, 0x74, 0x24, slot, 0xbf, ...u32(TURNS)); // mov [esp+slot], esi
            const loop = bytes.length;
            bytes.push(0x57, 0x57); //                      push edi; push edi
            near(TURN);
            bytes.push(0x59, 0x59); //                      pop ecx; pop ecx
            bytes.push(0x01, 0x4c, 0x24, slot); //          add [esp+slot], ecx
            bytes.push(0xff, 0xcf, 0x75, loop - (bytes.length + 4)); // dec edi; jnz loop
            bytes.push(0x8b, 0x44, 0x24, slot); //          mov eax, [esp+slot]
            bytes.push(...wide, 0x83, 0xc4, 2 * slot, 0x5f, 0xc3);
            pad(TURN);
            // TURN: SwitchToFiber([ebx])
            bytes.push(...bits === 64 ? [0x48, 0x83, 0xec, 0x28, 0x48, 0x8b, 0x0b] : [0xff, 0x33]);
            call('SwitchToFiber');
            bytes.push(...bits === 64 ? [0x48, 0x83, 0xc4, 0x28] : [], 0xc3);
            pad(ROUTINE);
            // The fiber's routine: the same work with another seed, its sum, then only turns
            bytes.push(...wide, 0x83, 0xec, 0x28);
            named([...wide, 0x8d, 0x1d], mine);
            bytes.push(0xbe, ...u32(5));
            near(WORK);
            named([0x89, 0x05], at('sum'));
            const again = bytes.length;
            near(TURN);
            bytes.push(0xeb, again - (bytes.length + 2));
            return bytes;
        },
    });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`two fibers in one function keep each its own stack while translated, ${bits}-bit`,
        async()=>{
            const app = await createApp({ executable: fibersInOneFunction(bits),
                cork: { config: { feed: 'slice', timings: true, hotThreshold: 2,
                    worker: false, formDepth: 0 } } });
            try
            {
                const code = await app.run({ timeoutMs: 60_000 });
                const turns = TURNS * (TURNS + 1) / 2;
                assert.equal(code >>> 0, (turns + 1 + 2 * (turns + 5)) >>> 0);
                const { cork } = layerOf(app, 'cpu').metrics;
                assert.ok(cork.translatedShare > 0.9, `translated share ${cork.translatedShare}`);
                // A function met on the other stack leaves once, then is made for either.
                const { stackFrame } = cork.untranslatedBy;
                // By the table alone: flat code finds each stack where its address says.
                assert.ok(cork.oneRun ? stackFrame === 0 : stackFrame > 0 && stackFrame < 100,
                    `${stackFrame} left for a stack`);
            }
            finally
            {
                await app.dispose();
            }
        });
}

for (const [name, own] of /** @type {const} */ ([['fibers', false], ['fibers', true],
    ['fibers64', false], ['fibers64', true]]))
{
    test(`what a program counts on of fibers: ${name}${own ? ', its thread on its own stack' : ''}`,
        { timeout: 60_000 }, async()=>{
            const executable = new Uint8Array(await readFile(
                new URL(`../../../../test/fixtures/${name}.exe`, import.meta.url)));
            const app = await createApp({ executable, memorySize: 512 * 2 ** 20,
                commandLine: `"C:\\${name}.exe"${own ? ' own' : ''}` });
            let text = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ said)=>{
                text += said;
            });
            try
            {
                assert.equal(await app.run({ timeoutMs: 50_000 }), 0, text);
                assert.equal(text.match(/^ok /gm)?.length, own ? 9 : 8, text);
                assert.doesNotMatch(text, /FAIL/, text);
            }
            finally
            {
                await app.dispose();
            }
        });
}
