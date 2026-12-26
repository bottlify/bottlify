/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A draw of a buffer and a texture of its own, for the Direct3D 8 and 9 programs of
 * `make-pe.mjs`: both made, written under a lock and bound for it, and those made `KEPT` draws
 * before let go of - a level's objects come and go as it is walked. Dev tooling, like
 * `make-pe.mjs`: never imported by a package.
 */

/** The buffers and textures there are at once: a power of two. */
export const KEPT = 64;
/** 128 vertices of 20 bytes, of which six are drawn; the texture's edge. */
const BUFFER_BYTES = 2560;
const EDGE = 16;
const D3DFVF_XYZRHW_DIFFUSE = 0x44;
const D3DFMT_A8R8G8B8 = 21;
const D3DPOOL_MANAGED = 1;

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/** What the draw keeps in the program's data. */
export const madeDrawData = ()=>({ slot: u32(0), made: u32(0), lockedAt: new Array(8).fill(0),
    buffers: new Array(KEPT * 4).fill(0), textures: new Array(KEPT * 4).fill(0) });

/**
 * @param {Object} by
 * @param {(name: string) => number} by.at
 * @param {(slot: number, args?: number[][]) => number[]} by.call  through esi's vtable
 * @param {(name: string, args?: number[][]) => number[]} by.device
 * @param {(name: string) => number} by.bufferSlot @param {(name: string) => number} by.textureSlot
 * @param {boolean} by.nine  Direct3D 9: a create has a shared handle, a stream an offset
 * @returns {number[]}
 */
export function madeDraw({ at, call, device, bufferSlot, textureSlot, nine }){
    const push = (/** @type {number} */ value)=>[0x68, ...u32(value)];
    const made = [0xff, 0x35, ...u32(at('made'))]; //                    push [made]
    const shared = nine ? [push(0)] : [];
    const onMade = (/** @type {number} */ slot, /** @type {number[][]} */ args = [])=>[
        0x8b, 0x35, ...u32(at('made')), ...call(slot, args)]; //        mov esi, [made]
    const release = call(2);
    /** The one of `table` in the slot let go of, and `create`'s kept there. */
    const renewed = (/** @type {string} */ table, /** @type {number[]} */ create)=>[
        0xa1, ...u32(at('slot')), //                                    mov eax, [slot]
        0x8b, 0x34, 0x85, ...u32(at(table)), //                         mov esi, [table + eax * 4]
        0x85, 0xf6, 0x74, release.length, ...release, //                test esi, esi; jz made
        ...create,
        0xa1, ...u32(at('slot')), 0x8b, 0x0d, ...u32(at('made')), //    mov ecx, [made]
        0x89, 0x0c, 0x85, ...u32(at(table)), //                         mov [table + eax * 4], ecx
    ];
    /** Written to: the draw's number at the start of what a lock at `lockedAt` + `bits` gave. */
    const written = (/** @type {number} */ bits)=>[
        0xa1, ...u32(at('lockedAt') + bits), 0x89, 0x18]; //  mov eax, [bits]; mov [eax], ebx
    return [
        0xa1, ...u32(at('slot')), 0x40, 0x25, ...u32(KEPT - 1), //      inc eax; and eax, KEPT - 1
        0xa3, ...u32(at('slot')),
        ...renewed('buffers', device('CreateVertexBuffer', [push(BUFFER_BYTES), push(0),
            push(D3DFVF_XYZRHW_DIFFUSE), push(D3DPOOL_MANAGED), push(at('made')), ...shared])),
        ...onMade(bufferSlot('Lock'), [push(0), push(0), push(at('lockedAt')), push(0)]),
        ...written(0),
        ...onMade(bufferSlot('Unlock')),
        ...device('SetStreamSource', [push(0), made, ...nine ? [push(0)] : [], push(20)]),
        ...renewed('textures', device('CreateTexture', [push(EDGE), push(EDGE), push(1), push(0),
            push(D3DFMT_A8R8G8B8), push(D3DPOOL_MANAGED), push(at('made')), ...shared])),
        ...onMade(textureSlot('LockRect'), [push(0), push(at('lockedAt')), push(0), push(0)]),
        ...written(4),
        ...onMade(textureSlot('UnlockRect'), [push(0)]),
        ...device('SetTexture', [push(0), made]),
        ...device('DrawPrimitive', [push(4), push(0), push(2)]),
        0x4b, //                                                        dec ebx
    ];
}
