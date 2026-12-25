/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program that hands the graphics worker more than its stash holds, beside a thread
 * at THREAD_PRIORITY_TIME_CRITICAL that wakes every 20 ms, as one that feeds a sound's stream.
 * The main thread, `rounds` times: a system texture filled, carried over by UpdateTexture and
 * drawn. By `updates` it is filled between LockRect and UnlockRect, by `stores` through the pointer
 * of a lock long over, into pages still lent. The other thread writes a dot to the output at each
 * wake, for the host to time: the program's own clock is credited but a part of a stall. It
 * exits with 0. Dev tooling, like `make-pe.mjs`: never imported by a package.
 */

import { IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DTEXTURE9_SLOTS }
    from '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { buildExe } from './make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** What a round hands over: a texture of 1024 by 1024. */
export const HANDED = 4 << 20;
const SIDE = 1024;
const VERTEX_BYTES = 20;
/** Past the main thread's code. */
const FEEDER = 0x800;

/**
 * @param {{ by: 'stores' | 'updates', rounds?: number, frame?: number }} shape  `frame`: the
 *     rounds to a Present, a power of two, or none for one frame that never ends. A frame has
 *     to lend more than the stash holds: presented each round, the program waits in Present for
 *     the worker, where the others go on already
 * @returns {Uint8Array}
 */
export function graphicsWaitProgram({ by, rounds = 24, frame = 8 }){
    return buildExe({
        imports: {
            'USER32.dll': ['RegisterClassA', 'CreateWindowExA', 'DefWindowProcA'],
            'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['ExitProcess', 'CreateThread', 'SetThreadPriority', 'Sleep',
                'WaitForSingleObject', 'GetStdHandle', 'WriteFile'],
        },
        codeSize: 0x1000,
        data: {
            className: [...Buffer.from('BottlifyWait'), 0],
            wndclass: new Array(40).fill(0),
            present: [...u32(64), ...u32(32), ...u32(22), ...u32(1), ...u32(0), ...u32(0),
                ...u32(1), ...u32(0), ...u32(1), ...u32(0), ...u32(0), ...u32(0), ...u32(0),
                ...u32(0x80000000)],
            device: u32(0), source: u32(0), target: u32(0),
            vertices: new Array(3 * VERTEX_BYTES).fill(0),
            rect: new Array(8).fill(0), feeder: u32(0), done: u32(0),
            dot: [0x2e], output: u32(0), written: u32(0), rounds: u32(rounds),
        },
        code: (/** @type {{ iat: (name: string) => number, at: (name: string) => number,
            code: (offset: number) => number }} */ { iat, at, code })=>{
            const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
            const api = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>[
                ...args.slice().reverse().flat(), 0xff, 0x15, ...u32(iat(name))];
            /** A call through the vtable of the object the word `of` holds. */
            const method = (/** @type {string} */ of, /** @type {number} */ slot,
                /** @type {number[][]} */ args = [])=>[0x8b, 0x35, ...u32(at(of)),
                ...args.slice().reverse().flat(), 0x56, 0x8b, 0x06, 0xff, 0x90, ...u32(slot * 4)];
            const held = (/** @type {string} */ name)=>[0xff, 0x35, ...u32(at(name))];
            const device = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>
                method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
            const texture = (/** @type {string} */ name, /** @type {number[][]} */ args = [])=>
                method('source', slotIn(IDIRECT3DTEXTURE9_SLOTS, name), args);
            /** `HANDED` bytes at edi stored, a word at a time, by the round's number. */
            const fill = [0xa1, ...u32(at('rounds')), 0xb9, ...u32(HANDED / 4), // eax, ecx
                0x89, 0x07, 0x83, 0xc7, 0x04, 0x49, 0x75, 0xf8]; // L: mov [edi], eax; .. jnz L
            const made = (/** @type {string} */ into, /** @type {number} */ pool)=>
                device('CreateTexture', [push(SIDE), push(SIDE), push(1), push(0), push(22),
                    push(pool), push(at(into)), push(0)]);
            const lock = [...texture('LockRect', [push(0), push(at('rect')), push(0), push(0)])];
            const unlock = texture('UnlockRect', [push(0)]);
            const store = [0x8b, 0x3d, ...u32(at('rect') + 4), ...fill];
            const present = device('Present', [push(0), push(0), push(0), push(0)]);
            const round = [
                // By `stores` the pointer of a lock long over is written through: no call stands
                // between the program and the pages the last round lent.
                ...by === 'stores' ? [...texture('AddDirtyRect', [push(0)]), ...store]
                    : [...lock, ...store, ...unlock],
                ...device('UpdateTexture', [held('source'), held('target')]),
                ...device('BeginScene'),
                ...device('SetTexture', [push(0), held('target')]),
                ...device('DrawPrimitiveUP', [push(4), push(1), push(at('vertices')),
                    push(VERTEX_BYTES)]),
                ...device('EndScene'),
                ...frame === 0 ? [] : [0xf7, 0x05, ...u32(at('rounds')), ...u32(frame - 1),
                    0x0f, 0x85, ...u32(present.length), ...present], // the last of a frame's
                0xff, 0x0d, ...u32(at('rounds')), //                      dec [rounds]
            ];
            const main = [
                0xa1, ...u32(iat('DefWindowProcA')), 0xa3, ...u32(at('wndclass') + 4),
                0xc7, 0x05, ...u32(at('wndclass') + 36), ...u32(at('className')),
                ...api('RegisterClassA', [push(at('wndclass'))]),
                ...api('CreateWindowExA', [push(0), push(at('className')), push(at('className')),
                    push(0x10cf0000), push(0), push(0), push(64), push(32), push(0), push(0),
                    push(0), push(0)]),
                0xa3, ...u32(at('present') + 28), 0x89, 0xc7,
                ...api('Direct3DCreate9', [push(32)]), 0xa3, ...u32(at('source')),
                ...method('source', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'), [push(0), push(1),
                    [0x57], push(0x20), push(at('present')), push(at('device'))]),
                ...device('SetFVF', [push(0x44)]),
                ...made('source', 2), ...made('target', 0),
                ...api('CreateThread', [push(0), push(0), push(code(FEEDER)), push(0), push(0),
                    push(0)]),
                0xa3, ...u32(at('feeder')),
                ...api('SetThreadPriority', [held('feeder'), push(15)]),
                ...lock, ...unlock,
                ...round, 0x0f, 0x85, ...u32(-(round.length + 6)),
                0xc7, 0x05, ...u32(at('done')), ...u32(1),
                ...api('WaitForSingleObject', [held('feeder'), push(0xffffffff)]),
                ...api('ExitProcess', [push(0)]),
            ];
            const wake = [
                ...api('Sleep', [push(20)]),
                ...api('WriteFile', [held('output'), push(at('dot')), push(1),
                    push(at('written')), push(0)]),
                0x83, 0x3d, ...u32(at('done')), 0x00, //                 cmp [done], 0
            ];
            const feeder = [
                ...api('GetStdHandle', [push(-11)]), 0xa3, ...u32(at('output')),
                ...wake, 0x0f, 0x84, ...u32(-(wake.length + 6)), //      je wake
                0x31, 0xc0, 0xc2, 0x04, 0x00,
            ];
            if (main.length > FEEDER)
            {
                throw new Error(`graphics-wait-program: ${main.length} bytes of the main thread`);
            }
            return [...main, ...new Array(FEEDER - main.length).fill(0x90), ...feeder];
        },
    });
}
