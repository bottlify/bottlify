/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program whose two threads, each held to an executor of its own, use one device of Direct3D 9 or
 * 10 at once: `rounds` times each adds one to a place of its own buffer, locked NOOVERWRITE, and
 * sets a state. It exits with 0 where every call was taken and every place holds what was added,
 * 1 where a call was refused, and 2 where an addition was lost. Dev tooling, like `make-pe.mjs`.
 */

import { IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DVERTEXBUFFER9_SLOTS }
    from '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { ID3D10BUFFER_SLOTS, ID3D10DEVICE_SLOTS }
    from '../../modules/core/src/layers/graphics/seam/d3d10.js';
import { buildExe } from './make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {number} value */
const push = value=>[0x68, ...u32(value)];
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

const PLACES = 64;
const PLACE_BYTES = 16;
const LENGTH = PLACES * PLACE_BYTES;
const NOOVERWRITE = 0x1000;
/** D3DUSAGE_DYNAMIC | D3DUSAGE_WRITEONLY, and hardware vertices with D3DCREATE_MULTITHREADED. */
const USAGE = 0x208;
const BEHAVIOUR = 0x24;
/** The first worker's executor, as an affinity mask: not the process's own. */
const FIRST = 2;

/** D3D10_BUFFER_DESC: a dynamic vertex buffer the program writes. */
const DESC10 = [LENGTH, 2, 1, 0x10000, 0];
/** D3D10_MAP_WRITE_NO_OVERWRITE and D3D10_SDK_VERSION. */
const MAP_NO_OVERWRITE = 5;
const SDK10 = 29;

/** @param {{ rounds: number, version?: 9 | 10 }} shape  a multiple of 64 @returns {Uint8Array} */
export const twoThreadsProgram = ({ rounds, version = 9 })=>buildExe({
    imports: { 'USER32.dll': ['CreateWindowExA'],
        ...(version === 9 ? { 'D3D9.dll': ['Direct3DCreate9'] }
            : { 'D3D10.dll': ['D3D10CreateDevice'] }),
        'KERNEL32.dll': ['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
            'WaitForMultipleObjects', 'ExitProcess'] },
    codeSize: 0x1000,
    data: { className: [...Buffer.from('STATIC'), 0], device: u32(0),
        present: [64, 32, 22, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0].flatMap(u32),
        desc: DESC10.flatMap(u32), buffers: [...u32(0), ...u32(0)], places: [...u32(0), ...u32(0)],
        threads: [...u32(0), ...u32(0)], refused: u32(0) },
    code: ({ iat, at, code })=>{
        const api = (/** @type {string} */ name)=>[0xff, 0x15, ...u32(iat(name))];
        /** A method of the object in esi, its arguments pushed last first.
         * @param {number} slot @param {number[][]} args */
        const call = (slot, args)=>[...args.slice().reverse().flat(),
            0x56, 0x8b, 0x06, 0xff, 0x90, ...u32(slot * 4)];
        const nine = version === 9;
        const device = (/** @type {string} */ name, /** @type {number[][]} */ args)=>[
            0x8b, 0x35, ...u32(at('device')), //                mov esi, [device]
            ...call(slotIn(nine ? IDIRECT3DDEVICE9_SLOTS : ID3D10DEVICE_SLOTS, name), args)];
        const buffer = (/** @type {string} */ name, /** @type {number[][]} */ args)=>
            call(slotIn(nine ? IDIRECT3DVERTEXBUFFER9_SLOTS : ID3D10BUFFER_SLOTS, name), args);
        const told = [0xf0, 0x09, 0x05, ...u32(at('refused'))]; // lock or [refused], eax
        const round = [
            0x8b, 0x34, 0xad, ...u32(at('buffers')), //         mov esi, [buffers+ebp*4]
            0x89, 0xdf, 0x83, 0xe7, PLACES - 1, 0xc1, 0xe7, 0x04, // edi = (ebx & 63) << 4
            0x8d, 0x0c, 0xad, ...u32(at('places')), //          lea ecx, [places+ebp*4]
            ...(nine ? buffer('Lock', [[0x57], push(PLACE_BYTES), [0x51], push(NOOVERWRITE)])
                : buffer('Map', [push(MAP_NO_OVERWRITE), push(0), [0x51]])), ...told,
            0x8b, 0x0c, 0xad, ...u32(at('places')), //          mov ecx, [places+ebp*4]
            ...(nine ? [] : [0x01, 0xf9]), //                   add ecx, edi: a map is whole
            0x83, 0x01, 0x01, //                                add dword [ecx], 1
            ...(nine ? [...buffer('Unlock', []), ...told,
                ...device('SetRenderState', [push(60), [0x53]]), ...told]
                : [...buffer('Unmap', []), ...device('RSSetState', [push(0)])]),
            0x4b, //                                            dec ebx
        ];
        // The worker, past the jump over it: its number is its argument.
        const worker = [0x8b, 0x6c, 0x24, 0x04, 0xbb, ...u32(rounds), ...round,
            0x0f, 0x85, ...u32(-(round.length + 6)), 0x31, 0xc0, 0xc2, 0x04, 0x00];
        const started = (/** @type {number} */ k)=>[
            ...(nine ? device('CreateVertexBuffer', [push(LENGTH), push(USAGE), push(0), push(0),
                push(at('buffers') + 4 * k), push(0)]) : device('CreateBuffer', [push(at('desc')),
                push(0), push(at('buffers') + 4 * k)])), ...told,
            ...push(0), ...push(4), ...push(k), ...push(code(5)), ...push(0), ...push(0),
            ...api('CreateThread'), 0xa3, ...u32(at('threads') + 4 * k),
            ...push(FIRST << k), 0x50, ...api('SetThreadAffinityMask')];
        const resumed = (/** @type {number} */ k)=>[
            0xff, 0x35, ...u32(at('threads') + 4 * k), ...api('ResumeThread')];
        const looked = [0x81, 0x3c, 0x39, ...u32(rounds / PLACES), // cmp [ecx+edi], rounds / 64
            0x0f, 0x95, 0xc0, 0x0f, 0xb6, 0xc0, 0x09, 0xc3, //  setne al; movzx eax, al; or ebx, eax
            0x83, 0xef, PLACE_BYTES]; //                        sub edi, 16
        const kept = (/** @type {number} */ k)=>[
            0x8b, 0x35, ...u32(at('buffers') + 4 * k),
            ...(nine ? buffer('Lock', [push(0), push(0), push(at('places')), push(0)])
                : buffer('Map', [push(MAP_NO_OVERWRITE), push(0), push(at('places'))])), ...told,
            0x8b, 0x0d, ...u32(at('places')), 0xbf, ...u32(LENGTH - PLACE_BYTES),
            ...looked, 0x0f, 0x89, ...u32(-(looked.length + 6)),
            ...buffer(nine ? 'Unlock' : 'Unmap', [])];
        // The device in `device`, `eax` what making it answered.
        const made = nine ? [
            ...Array.from({ length: 4 }, ()=>push(0)).flat(), ...push(32), ...push(64),
            ...push(0), ...push(0), ...push(0x10cf0000), ...push(at('className')),
            ...push(at('className')), ...push(0), ...api('CreateWindowExA'),
            0xa3, ...u32(at('present') + 28), 0x89, 0xc7,
            ...push(32), ...api('Direct3DCreate9'), 0x89, 0xc6,
            ...call(slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'), [push(0), push(1), [0x57],
                push(BEHAVIOUR), push(at('present')), push(at('device'))])]
            : [...push(at('device')), ...push(SDK10), ...Array.from({ length: 4 }, ()=>push(0))
                .flat(), ...api('D3D10CreateDevice')];
        return [0xe9, ...u32(worker.length), ...worker, ...made, ...told,
            ...started(0), ...started(1), ...resumed(0), ...resumed(1),
            ...push(0xffffffff), ...push(1), ...push(at('threads')), ...push(2),
            ...api('WaitForMultipleObjects'),
            0x31, 0xdb, ...kept(0), ...kept(1), 0x01, 0xdb, //  ebx = 2 where one was lost
            // The host's, so that it has read what the last calls left for it.
            ...(nine ? [...device('Present', [push(0), push(0), push(0), push(0)]), ...told]
                : device('Flush', [])),
            0xa1, ...u32(at('refused')), 0x85, 0xc0, 0x74, 0x05, 0xbb, ...u32(1),
            0x53, ...api('ExitProcess')];
    },
});
