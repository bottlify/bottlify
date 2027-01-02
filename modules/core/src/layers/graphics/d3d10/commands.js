/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls a Direct3D 10 device's command ring carried
 * (`seam/d3d10-inguest.js`), made on the device in the order the program
 * made them, as Direct3D 8's and 9's are (`d3d8/commands.js`, whose reader
 * this is).
 *
 * Each is made with the arguments the seam's own handler of the call makes
 * it with: the same objects, the same numbers, the same structures -- so a
 * call through the ring and a call through a trap are one call to the
 * device, which is what the ring's gate holds them to.
 */

import { sizedList } from '../internal/sized-list.js';
import { atRunsEnd } from '../../../system/run-scratch.js';
import { commandSet } from '../d3d8/commands.js';
import { ID3D10DEVICE_SLOTS } from './slots.js';

/** The lists `objectsOf` hands on: the device copies one into its slots before it returns. */
const OBJECTS = /** @type {any[][]} */ ([]);
atRunsEnd(()=>{
    OBJECTS.length = 0;
});
/**
 * The next `count` objects the record names.
 *
 * @param {import('../d3d8/commands.js').CommandArgs} c @param {number} count
 */
const objectsOf = (c, count)=>{
    const objects = sizedList(OBJECTS, count);
    for (let k = 0; k < count; k++)
    {
        objects[k] = c.object();
    }
    return objects;
};

/**
 * Structures of a call, as many as it says, filled again by the next call of that many: the
 * device copies each.
 *
 * @template T
 * @param {()=>T} blank
 * @param {(one: T, c: import('../d3d8/commands.js').CommandArgs, k: number) => void} fill
 * @returns {(c: import('../d3d8/commands.js').CommandArgs) => T[]}
 */
const structures = (blank, fill)=>{
    /** @type {T[][]} */
    const lists = [];
    return c=>{
        const count = c.arg(0);
        const list = lists[count] ??= Array.from({ length: count }, blank);
        for (let k = 0; k < count; k++)
        {
            fill(list[k], c, k);
        }
        return list;
    };
};

const blankViewport = ()=>({ TopLeftX: 0, TopLeftY: 0, Width: 0, Height: 0, MinDepth: 0,
    MaxDepth: 0 });
/** Six words a viewport: two signed, two unsigned, two floats. */
const viewportsOf = structures(blankViewport, (one, c, k)=>{
    one.TopLeftX = c.ints[k * 6];
    one.TopLeftY = c.ints[k * 6 + 1];
    one.Width = c.words[k * 6 + 2];
    one.Height = c.words[k * 6 + 3];
    one.MinDepth = c.floats[k * 6 + 4];
    one.MaxDepth = c.floats[k * 6 + 5];
});
/** Direct3D 11's: six floats a viewport. */
const floatViewportsOf = structures(blankViewport, (one, c, k)=>{
    one.TopLeftX = c.floats[k * 6];
    one.TopLeftY = c.floats[k * 6 + 1];
    one.Width = c.floats[k * 6 + 2];
    one.Height = c.floats[k * 6 + 3];
    one.MinDepth = c.floats[k * 6 + 4];
    one.MaxDepth = c.floats[k * 6 + 5];
});
const scissorsOf = structures(()=>({ left: 0, top: 0, right: 0, bottom: 0 }), (one, c, k)=>{
    one.left = c.ints[k * 4];
    one.top = c.ints[k * 4 + 1];
    one.right = c.ints[k * 4 + 2];
    one.bottom = c.ints[k * 4 + 3];
});

/** The strides of `IASetVertexBuffers` and its offsets or `SOSetTargets`'s, by how many. */
const STRIDES = /** @type {Uint32Array[]} */ ([]);
const OFFSETS = /** @type {Uint32Array[]} */ ([]);
/** @param {Uint32Array[]} lists @param {Uint32Array} words @param {number} from @param {number} count */
const wordsFrom = (lists, words, from, count)=>{
    const list = lists[count] ??= new Uint32Array(count);
    for (let k = 0; k < count; k++)
    {
        list[k] = words[from + k];
    }
    return list;
};

/** A shader, a layout or a state: one object. @param {string} name */
const one = name=>({ args: 1, objects: [0],
    make: (/** @type {any} */ d, /** @type {any} */ c)=>{
        d[name](c.object());
    } });

/** A stage's slots: the first, how many, and the objects. @param {string} name */
const slots = name=>({ args: 2, copiedObjects: (/** @type {(i: number) => number} */ arg)=>arg(1),
    make: (/** @type {any} */ d, /** @type {any} */ c)=>{
        d[name](c.arg(0), objectsOf(c, c.arg(1)));
    } });

/** @type {Record<string, import('../d3d8/commands.js').CommandEntry>} */
const TABLE = {
    VSSetShader: one('VSSetShader'),
    PSSetShader: one('PSSetShader'),
    GSSetShader: one('GSSetShader'),
    IASetInputLayout: one('IASetInputLayout'),
    RSSetState: one('RSSetState'),
    IASetPrimitiveTopology: { args: 1, make: (d, c)=>{
        d.IASetPrimitiveTopology(c.arg(0));
    } },
    VSSetConstantBuffers: slots('VSSetConstantBuffers'),
    PSSetConstantBuffers: slots('PSSetConstantBuffers'),
    GSSetConstantBuffers: slots('GSSetConstantBuffers'),
    VSSetShaderResources: slots('VSSetShaderResources'),
    PSSetShaderResources: slots('PSSetShaderResources'),
    GSSetShaderResources: slots('GSSetShaderResources'),
    VSSetSamplers: slots('VSSetSamplers'),
    PSSetSamplers: slots('PSSetSamplers'),
    GSSetSamplers: slots('GSSetSamplers'),
    // The buffers, then the strides and the offsets, `count` words each.
    IASetVertexBuffers: { args: 2, copiedObjects: arg=>arg(1), make: (d, c)=>{
        const count = c.arg(1);
        d.IASetVertexBuffers(c.arg(0), objectsOf(c, count),
            wordsFrom(STRIDES, c.words, count, count),
            wordsFrom(OFFSETS, c.words, count * 2, count));
    } },
    IASetIndexBuffer: { args: 3, objects: [0], make: (d, c)=>{
        d.IASetIndexBuffer(c.object(), c.arg(1), c.arg(2));
    } },
    // How many, the depth view, then the targets.
    OMSetRenderTargets: { args: 2, objects: [1], copiedObjects: arg=>arg(0), make: (d, c)=>{
        const depth = c.object();
        d.OMSetRenderTargets(objectsOf(c, c.arg(0)), depth);
    } },
    // The state, the mask, whether there is a factor, and its four floats.
    OMSetBlendState: { args: 3, objects: [0], make: (d, c)=>{
        d.OMSetBlendState(c.object(), c.arg(2) === 0 ? null : c.first('floats', 4), c.arg(1));
    } },
    OMSetDepthStencilState: { args: 2, objects: [0], make: (d, c)=>{
        d.OMSetDepthStencilState(c.object(), c.arg(1));
    } },
    // How many, the buffers, then where each is written on from.
    SOSetTargets: { args: 1, copiedObjects: arg=>arg(0), make: (d, c)=>{
        const count = c.arg(0);
        d.SOSetTargets(objectsOf(c, count), wordsFrom(OFFSETS, c.words, count, count));
    } },
    RSSetViewports: { args: 1, make: (d, c)=>{
        d.RSSetViewports(viewportsOf(c));
    } },
    RSSetScissorRects: { args: 1, make: (d, c)=>{
        d.RSSetScissorRects(scissorsOf(c));
    } },
    Draw: { args: 2, make: (d, c)=>{
        d.Draw(c.arg(0), c.arg(1));
    } },
    DrawIndexed: { args: 3, make: (d, c)=>{
        d.DrawIndexed(c.arg(0), c.arg(1), c.arg(2) | 0);
    } },
    DrawInstanced: { args: 4, make: (d, c)=>{
        d.DrawInstanced(c.arg(0), c.arg(1), c.arg(2), c.arg(3));
    } },
    DrawIndexedInstanced: { args: 5, make: (d, c)=>{
        d.DrawIndexedInstanced(c.arg(0), c.arg(1), c.arg(2), c.arg(3) | 0, c.arg(4));
    } },
    ClearRenderTargetView: { args: 1, objects: [0], make: (d, c)=>{
        // The device copies the colour at once.
        d.ClearRenderTargetView(c.object(), c.first('floats', 4));
    } },
    ClearDepthStencilView: { args: 4, objects: [0], make: (d, c)=>{
        d.ClearDepthStencilView(c.object(), c.arg(1), c.argFloats[2], c.arg(3) & 0xff);
    } },
    // A buffer updated whole: the buffer, the pitches, how many bytes, then the bytes.
    UpdateSubresource: { args: 4, objects: [0], kept: true, make: (d, c)=>{
        d.UpdateSubresource(c.object(), 0, null, c.window(c.arg(3)), c.arg(1), c.arg(2));
    } },
    // The buffer, the storage it is on, and how it was mapped.
    'Buffer.Unmap': { args: 3, objects: [0], make: (d, c)=>{
        c.object()?.UnmapStorage(c.arg(1), c.arg(2));
    } },
    'Context.RSSetViewports': { args: 1, make: (d, c)=>{
        d.RSSetViewports(floatViewportsOf(c));
    } },
};

/**
 * Records numbered past the device's slots: a dynamic buffer's unmap, which
 * the guest made (`seam/d3d10-inguest.js`, `BufferUnmap`), and Direct3D 11's
 * viewports, which are floats where 10's are integers (`ContextRSSetViewports`).
 */
const BUFFER_SLOTS = /** @type {[string, number][]} */ ([['Buffer.Unmap', 2],
    ['Context.RSSetViewports', 2]]);

/** The Direct3D 10 device's command set: its table, read by ID3D10Device's slots. */
export const D3D10_COMMANDS = commandSet([...ID3D10DEVICE_SLOTS, ...BUFFER_SLOTS], TABLE);
