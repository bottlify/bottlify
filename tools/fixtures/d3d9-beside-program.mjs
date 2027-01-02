/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A Direct3D 9 program that draws on a thread of its own, held to another executor than the
 * process's: `frames` frames of `draws` draws, each after its constants, its stream, two textures
 * and a state. Beside it the first thread has the host at the same device all the while: a texture
 * locked, unlocked and sent by UpdateTexture. It exits with 0, or 1 where a call of either was
 * refused. Dev tooling, like `make-pe.mjs`.
 */

import { IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DTEXTURE9_SLOTS,
    IDIRECT3DVERTEXBUFFER9_SLOTS } from '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { at, held, widthProgram } from './width-program.mjs';

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {readonly [string, number, string?][]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/** Software vertices with D3DCREATE_MULTITHREADED, and D3DPRESENT_INTERVAL_IMMEDIATE. */
const BEHAVIOUR = 0x24;
const IMMEDIATE = 0x80000000;
const [ARGB, FVF] = [21, 0x142];
const [POOL_DEFAULT, POOL_MANAGED, POOL_SYSTEM] = [0, 1, 2];
/** A dynamic buffer the program only writes, and its lock that lets go of what was there. */
const [DYNAMIC, DISCARD] = [0x208, 0x2000];
/** The drawing thread's executor, as an affinity mask: not the process's own. */
const ANOTHER = 2;
/** What the first thread does between two of its calls, in turns of a loop. */
const PAUSE = 20_000;

/** @param {{ frames: number, draws: number }} shape @returns {Uint8Array} */
export const besideProgram = ({ frames, draws })=>{
    /** @typedef {import('./width-program.mjs').Writer} Writer */
    /** @typedef {import('./width-program.mjs').Argument} Argument */
    /** What a call answered joined to what those before it did, a word of the thread's own.
     * @param {Writer} w @param {string} refused */
    const told = (w, refused)=>{
        w.put(0x89, 0xc1); // mov ecx, eax
        w.load(refused);
        w.put(0x09, 0xc8); // or eax, ecx
        w.keep(refused);
    };
    /** @param {Writer} w @param {string} name @param {Argument[]} [args]
     * @param {string} [refused] */
    const device = (w, name, args, refused = 'painted')=>{
        w.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), args);
        told(w, refused);
    };
    /** @param {Writer} w @param {string} name @param {Argument[]} args */
    const texture = (w, name, args)=>{
        w.method('system', slotIn(IDIRECT3DTEXTURE9_SLOTS, name), args);
        told(w, 'refused');
    };
    const paint = (/** @type {Writer} */ w)=>{
        w.store('frames', 0, frames);
        w.label('frame');
        device(w, 'Clear', [0, 0, 1, 0xff000000, { float: 1 }, 0]);
        device(w, 'BeginScene');
        w.method('buffer', slotIn(IDIRECT3DVERTEXBUFFER9_SLOTS, 'Lock'),
            [0, 0, at('place'), DISCARD]);
        w.method('buffer', slotIn(IDIRECT3DVERTEXBUFFER9_SLOTS, 'Unlock'));
        w.store('draws', 0, draws);
        w.label('draw');
        device(w, 'SetVertexShaderConstantF', [0, at('constants'), 4]);
        device(w, 'SetStreamSource', [0, held('buffer'), 0, 20]);
        device(w, 'SetTexture', [0, held('one')]);
        device(w, 'SetTexture', [0, held('other')]);
        device(w, 'SetRenderState', [27, 1]);
        device(w, 'DrawPrimitive', [4, 0, 2]);
        w.add('draws', -1);
        w.jump('jnz', 'draw');
        device(w, 'EndScene');
        device(w, 'Present', [0, 0, 0, 0]);
        w.add('frames', -1);
        w.jump('jnz', 'frame');
        w.store('over', 0, 1);
    };
    return widthProgram(32, {
        imports: { 'USER32.dll': ['CreateWindowExA'], 'D3D9.dll': ['Direct3DCreate9'],
            'KERNEL32.dll': ['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
                'WaitForSingleObject', 'ExitProcess'] },
        data: { refused: 8, painted: 8, d3d: 8, device: 8, window: 8, buffer: 8, one: 8, other: 8,
            system: 8, sent: 8, level: 16, constants: 64, place: 8, thread: 8, over: 8,
            turns: 8, frames: 8, draws: 8,
            present: [64, 32, 22, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, IMMEDIATE].flatMap(u32) },
        text: { kind: 'STATIC' },
        routines: { paint: { args: 1, body: paint } },
    }, w=>{
        w.call('CreateWindowExA', [0, at('kind'), at('kind'), 0x10cf0000, 0, 0, 64, 32,
            0, 0, 0, 0]);
        w.keep('window');
        w.keep('present', 28);
        w.call('Direct3DCreate9', [32]);
        w.keep('d3d');
        w.method('d3d', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'),
            [0, 1, held('window'), BEHAVIOUR, at('present'), at('device')]);
        told(w, 'refused');
        device(w, 'CreateVertexBuffer', [4096, DYNAMIC, 0, POOL_DEFAULT, at('buffer'), 0],
            'refused');
        for (const [name, size, pool] of /** @type {const} */ ([['one', 16, POOL_MANAGED],
            ['other', 16, POOL_MANAGED], ['system', 64, POOL_SYSTEM], ['sent', 64, POOL_DEFAULT]]))
        {
            device(w, 'CreateTexture', [size, size, 1, 0, ARGB, pool, at(name), 0],
                'refused');
        }
        device(w, 'SetFVF', [FVF], 'refused');
        w.call('CreateThread', [0, 0, at('paint'), 0, 4, 0]);
        w.keep('thread');
        w.call('SetThreadAffinityMask', [held('thread'), ANOTHER]);
        w.call('ResumeThread', [held('thread')]);
        w.label('beside');
        texture(w, 'LockRect', [0, at('level'), 0, 0]);
        texture(w, 'UnlockRect', [0]);
        device(w, 'UpdateTexture', [held('system'), held('sent')], 'refused');
        w.store('turns', 0, PAUSE);
        w.label('pause');
        w.add('turns', -1);
        w.jump('jnz', 'pause');
        w.compare('over', 0, 0);
        w.jump('jz', 'beside');
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        w.load('painted');
        told(w, 'refused');
        w.put(0x85, 0xc0, 0x0f, 0x95, 0xc0, 0x0f, 0xb6, 0xf8); // edi = eax !== 0
        w.exit();
    });
};
