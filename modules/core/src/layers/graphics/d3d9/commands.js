/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 9's command ring (`../d3d8/commands.js`): its streams take an
 * offset, its indices no base vertex, its declaration and shaders are
 * objects, its sampler states and format are calls of their own, and its
 * shader constants come as floats, integers or booleans, up to the most a
 * device of this version has.
 */

import { IDIRECT3DDEVICE9_SLOTS } from './interfaces.js';
import {
    BUFFER_COMMANDS, BUFFER_SLOTS, SHARED_COMMANDS, TEXTURE_COMMANDS, TEXTURE_SLOTS, commandSet,
    argAt, rectIn, vectorAt,
} from '../d3d8/commands.js';
import { DRAW } from '../seam/block.js';
import { D3DERR_INVALIDCALL } from './constants.js';

/** D3DUSAGE_RENDERTARGET and D3DUSAGE_DEPTHSTENCIL. */
const D3DUSAGE_RENDERTARGET = 0x1;
const D3DUSAGE_DEPTHSTENCIL = 0x2;

/**
 * A constant setter: `count` registers of four floats or integers, or of one
 * boolean, from the copy.
 *
 * @param {string} name @param {'floats' | 'ints' | 'words'} kind @param {number} width
 * @param {number} most
 * @returns {import('../d3d8/commands.js').CommandEntry}
 */
const constants = (name, kind, width, most)=>({
    args: 3, pointer: 1, count: { arg: 2, shift: width === 1 ? 2 : 4, most }, span: 0,
    play: (d, w, at)=>d[name](argAt(w, at),
        vectorAt(w, at + 3, kind, argAt(w, at + 2) * width), argAt(w, at + 2)),
});

/**
 * A state block's own methods, which the device's ring carries with the
 * block beside the record: numbered past the device's own, so a record
 * names them as it names the device's.
 */
const STATE_BLOCK_SLOTS = /** @type {[string, number][]} */ ([
    ['StateBlock.Capture', 0],
    ['StateBlock.Apply', 0],
]);

const set = commandSet([...IDIRECT3DDEVICE9_SLOTS, ...STATE_BLOCK_SLOTS, ...TEXTURE_SLOTS,
    ...BUFFER_SLOTS], {
    ...SHARED_COMMANDS,
    ...TEXTURE_COMMANDS,
    ...BUFFER_COMMANDS,
    // The stages, the displacement map's sampler and the vertex shader's four.
    SetTexture: { args: 2, objects: [1], within: [{ arg: 0, ranges: [[0, 15], [256, 260]] }],
        make: (d, c)=>d.SetTexture(c.arg(0), c.object()) },
    // D3DSAMP_ADDRESSU to D3DSAMP_DMAPOFFSET: any other type is refused.
    SetSamplerState: { args: 3, within: [{ arg: 1, ranges: [[1, 13]] }],
        play: (d, w, at)=>d.SetSamplerState(argAt(w, at), argAt(w, at + 1),
            argAt(w, at + 2)) },
    SetStreamSource: { args: 4, objects: [1], within: [{ arg: 0, ranges: [[0, 15]] }],
        make: (d, c)=>d.SetStreamSource(c.arg(0), c.object(), c.arg(2), c.arg(3)) },
    SetIndices: { args: 1, objects: [0], make: (d, c)=>d.SetIndices(c.object()) },
    // A stream's divider and its kind, as the device takes them by their bits
    // alone: a divider of one or more, or of any with the indexed geometry's
    // flag or the instances' but not both, and the instances' on any stream
    // but the first.
    SetStreamSourceFreq: { args: 2, within: [{ arg: 0, ranges: [[0, 15]] },
        { arg: 1, ranges: [[1, 0x3fffffff], [0x40000000, 0x7fffffff], [0x80000000, 0xbfffffff]] }],
    refusedWhen: { arg: 0, equals: 0, flagsOf: 1, mask: 0x80000000 },
    make: (d, c)=>d.SetStreamSourceFreq(c.arg(0), c.arg(1)) },
    // Any of the four targets, of a surface made to be one or, past the first, none; the
    // first resets the viewport, which the block mirrors from the surface's
    // (`RENDER_TARGET_MIRROR`), and the scissor.
    SetRenderTarget: { args: 2, objects: [1], within: [{ arg: 0, ranges: [[0, 3]] }],
        surfaceUsage: { arg: 1, mask: D3DUSAGE_RENDERTARGET, nullable: true },
        make: (d, c)=>d.SetRenderTarget(c.arg(0), c.object()) },
    // A depth surface, or none.
    SetDepthStencilSurface: { args: 1, objects: [0],
        surfaceUsage: { arg: 0, mask: D3DUSAGE_DEPTHSTENCIL, nullable: true },
        make: (d, c)=>d.SetDepthStencilSurface(c.object()) },
    // Between two render targets of a device that draws elsewhere, each
    // rectangle within its surface or none (`STRETCH_GUARD`): a copy or a
    // stretch the GPU makes.
    StretchRect: { args: 5, objects: [0, 2], within: [{ arg: 4, ranges: [[0, 2]] }],
        rects: [1, 3],
        make: (d, c)=>d.StretchRect(c.object(), c.arg(1) === 0 ? null : rectIn(c, 0, 0),
            c.object(), c.arg(3) === 0 ? null : rectIn(c, 4, 1), c.arg(4)) },
    SetVertexDeclaration: { args: 1, objects: [0],
        make: (d, c)=>d.SetVertexDeclaration(c.object()) },
    SetVertexShader: { args: 1, objects: [0], make: (d, c)=>d.SetVertexShader(c.object()) },
    SetPixelShader: { args: 1, objects: [0], make: (d, c)=>d.SetPixelShader(c.object()) },
    // Whether a format is one is a matter of its bits alone.
    SetFVF: { args: 1, validated: { arg: 0, when: 0xffffffff },
        make: (d, c)=>d.SetFVF(c.arg(0)) },
    SetScissorRect: { args: 1, pointer: 0, bytes: 16,
        make: (d, c)=>d.SetScissorRect(rectIn(c)) },
    // Taken or not by what the device was made for (`SOFTWARE_MIRROR`).
    SetSoftwareVertexProcessing: { args: 1,
        make: (d, c)=>d.SetSoftwareVertexProcessing(c.arg(0) !== 0) },
    SetVertexShaderConstantF: constants('SetVertexShaderConstantF', 'floats', 4, 256),
    SetVertexShaderConstantI: constants('SetVertexShaderConstantI', 'ints', 4, 16),
    SetVertexShaderConstantB: constants('SetVertexShaderConstantB', 'words', 1, 16),
    SetPixelShaderConstantF: constants('SetPixelShaderConstantF', 'floats', 4, 224),
    SetPixelShaderConstantI: constants('SetPixelShaderConstantI', 'ints', 4, 16),
    SetPixelShaderConstantB: constants('SetPixelShaderConstantB', 'words', 1, 16),
    DrawIndexedPrimitive: { args: 6, draws: true, fresh: true,
        within: [{ arg: 0, ranges: [[1, 6]] }, { arg: 5, ranges: [[1, 0xffffffff]] }],
        needs: DRAW.SCENE | DRAW.DECLARED | DRAW.STREAM | DRAW.INDEXED,
        play: (d, w, at)=>d.DrawIndexedPrimitive(argAt(w, at), w[at + 1], argAt(w, at + 2),
            argAt(w, at + 3), argAt(w, at + 4), argAt(w, at + 5)) },
    'StateBlock.Capture': { args: 1, self: true, objects: [0],
        make: (d, c)=>c.object()?.Capture() ?? D3DERR_INVALIDCALL },
    // What the block applies is the device's state, which the guest's getters
    // read from the device's block: they wait for the host (`FLAG_STALE`).
    'StateBlock.Apply': { args: 1, self: true, stale: true, objects: [0],
        make: (d, c)=>c.object()?.Apply() ?? D3DERR_INVALIDCALL },
});

export const { COMMANDS, commandSlot, commandName, commandObjects, runCommands } = set;
/**
 * The calls the ring carries that no run hands on: the host makes each by itself between the runs
 * before and after it, and the renderer's table has none of them. UpdateTexture, between two flat
 * textures of one shape (`UPDATE_GUARD`), reads its source then, so a lock of either waits for it.
 *
 * @type {Record<'UpdateTexture', import('../d3d8/commands.js').CommandEntry>}
 */
export const APART_COMMANDS = { UpdateTexture: { args: 2, objects: [0, 1], pends: true } };
export const D3D9_COMMANDS = set;
