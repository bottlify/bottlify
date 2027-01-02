/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { vertexCountOf } from '../../d3d8/primitives.js';
import { commandWord, indexedBytes, recordWords, wordBase } from '../../d3d8/commands.js';
import { putBytes, viewOf } from '../../internal/guest-span.js';
import { COMMANDS, commandSlot, D3D9_COMMANDS } from '../../d3d9/commands.js';

/** Convert a direct device call to the same wire format that Rust consumes from a batch. */
const simple = new Set(['DrawPrimitiveUP', 'DrawIndexedPrimitiveUP',
    'DrawIndexedPrimitive', 'DrawPrimitive', 'SetStreamSource',
    'SetStreamSourceFreq', 'SetVertexShader', 'SetPixelShader', 'SetIndices',
    'SetVertexDeclaration', 'SetTexture', 'SetRenderState', 'SetSamplerState',
    'SetTransform', 'MultiplyTransform', 'SetMaterial', 'SetClipPlane', 'SetLight',
    'LightEnable', 'SetFVF', 'SetViewport', 'SetScissorRect',
    'SetTextureStageState', 'SetRenderTarget', 'SetDepthStencilSurface', 'BeginScene', 'EndScene']);
const constants = new Set(['SetVertexShaderConstantF', 'SetPixelShaderConstantF',
    'SetVertexShaderConstantI', 'SetPixelShaderConstantI', 'SetVertexShaderConstantB',
    'SetPixelShaderConstantB']);
/** @param {string} name */
export function constantLimit(name){
    if (!constants.has(name))
    {
        return 0;
    }
    if (!name.endsWith('F'))
    {
        return 16;
    }
    return name === 'SetVertexShaderConstantF' ? 256 : 224;
}
export const individual = [...simple, ...constants];

/** @param {any} probe @param {any} [identify] @param {any} [legacy] */
export function packets(probe, identify, legacy){
    /** @type {any[]} */
    const refs = [];
    /** @type {any[]} */
    const direct = [];
    // Resolve resources first. identify() can grow Wasm and replace the input view.
    let transform, plane;
    /** @type {any} */
    let cached;
    /** @type {any} */
    let words;
    /** @type {any} */
    let floats;
    /** @type {any[]} */
    const none = [];
    const lightColors = ['Diffuse', 'Specular', 'Ambient'];
    const materialColors = ['Diffuse', 'Ambient', 'Specular', 'Emissive'];
    /** @param {any} records @param {any} [objects] */
    function send(records, objects = [], from = 0, to = records.byteLength){
        const n = to-from;
        const dst = probe.input;
        if (from < 0 || to > records.byteLength || n < 0 || (n & 3) || n > dst.byteLength)
        {
            throw new RangeError('Rust D3D9 packet size ' + n);
        }
        // The command area survives memory.grow. Resolve objects directly
        // into the module's ID table without a resizable JS staging array.
        if (records !== dst || from)
        {
            putBytes(dst, 0, records, from, n);
        }
        return probe.replay(n, objects, identify, legacy?.api);
    }
    /** How many objects a record of each slot names. @type {number[] | null} */
    let named = null;
    /**
     * Plays a run of a ring, which may be longer than the core's input (`createShadow`'s is twice
     * it where a worker plays it in place): in parts of whole records then, each with the
     * objects its own records name.
     *
     * @param {any} records @param {any} objects @param {number} from @param {number} to
     * @param {(records: any, objects: any, from: number, to: number) => number} play
     * @returns {number} the calls made
     */
    function inParts(records, objects, from, to, play){
        const most = probe.input.byteLength;
        if (to - from <= most)
        {
            return play(records, objects, from, to);
        }
        // cold: what is made here is made for a run of more than a MiB.
        named ??= Array.from((legacy?.set ?? D3D9_COMMANDS).namedArguments(), bits=>{
            let count = 0;
            for (let left = bits; left !== 0; left &= left - 1)
            {
                count++;
            }
            return count;
        });
        const read = recordWords(records), base = wordBase(records);
        let calls = 0, start = from, first = 0, next = 0;
        for (let at = from; at < to;)
        {
            const word = base + at / 4;
            const bytes = commandWord(read, word + 1);
            if (bytes < 8 || bytes % 4 || bytes > to - at)
            {
                throw new RangeError('Rust D3D9 record of ' + bytes + ' bytes');
            }
            if (at + bytes - start > most && at > start)
            {
                calls += play(records, objects.slice(first, next), start, at);
                start = at;
                first = next;
            }
            next += named[commandWord(read, word)] ?? 0;
            at += bytes;
        }
        return calls + play(records, objects.slice(first), start, to);
    }
    /** @param {any} name @param {any} a */
    function single(name, a){
        refs.length = 0;
        direct.length = 0;
        // MultiplyTransform is a direct-only COM method. Its payload matches
        // SetTransform, but keep its own slot so Rust reads the current matrix.
        const transformCall = name === 'SetTransform' || name === 'MultiplyTransform';
        const old = legacy?.set.COMMANDS[name];
        const spec = old ?? COMMANDS[transformCall ? 'SetTransform' : name];
        if (!simple.has(name) && !constants.has(name) && name !== 'SetSoftwareVertexProcessing')
        {
            throw new Error('Unsupported individual D3D9 call ' + name);
        }
        for (const index of spec.objects ?? none)
        {
            direct.push(a[index]);
            refs.push(a[index] == null ? 0 : identify(a[index]));
        }
        const { input } = probe;
        if (input !== cached || words.byteLength !== input.byteLength)
        {
            words = new Uint32Array(input.buffer, input.byteOffset, input.byteLength / 4);
            floats = new Float32Array(input.buffer, input.byteOffset, words.length);
            transform = plane = undefined;
            cached = input;
        }
        const dst = words;
        dst[0] = old ? legacy.set.commandSlot(name) : commandSlot(name);
        let count = 2 + spec.args;
        if (name === 'DrawPrimitiveUP' || name === 'DrawIndexedPrimitiveUP')
        {
            // A draw too large for the command ring arrives as a direct COM
            // call. Copy its borrowed bytes before control returns to the guest.
            const indexed = name === 'DrawIndexedPrimitiveUP';
            const type = a[0], n = a[indexed ? 3 : 1], step = a[indexed ? 7 : 3];
            const points = vertexCountOf(type, n);
            const reach = indexed ? a[1] + a[2] : points;
            if (!points || n > 0xffff || !(step > 0) || step > 2048 || step % 4
                || !(reach > 0) || reach > 0x1000000
                || (indexed && a[5] !== 101 && a[5] !== 102))
            {
                return -1;
            }
            const span = indexed ? indexedBytes(type, n, a[5], reach, step)
                : { indices: 0, at: 0, vertices: reach * step };
            const at = count * 4;
            const end = at + span.at + span.vertices;
            const vertices = viewOf(a[indexed ? 6 : 2]);
            /** @type {any} */
            const indices = indexed ? viewOf(a[4]) : null;
            if (at + span.at > input.byteLength || !(vertices?.byteLength >= span.vertices)
                || (indexed && !(indices?.byteLength >= span.indices)))
            {
                return -1;
            }
            dst[2] = type;
            if (indexed)
            {
                dst.set([a[1], a[2], n, 1, a[5], 1, step], 3);
                putBytes(input, at, indices, 0, span.indices);
                input.fill(0, at + span.indices, at + span.at);
            }
            else
            {
                dst.set([n, 1, step], 3);
            }
            if (end > input.byteLength || n > 16384 || reach > 16384)
            {
                dst[1] = at + span.at;
                return probe.replayUp(dst[1], span.vertices,
                    (/** @type {Uint8Array} */ target)=>putBytes(target, 0, vertices, 0, span.vertices));
            }
            putBytes(input, at + span.at, vertices, 0, span.vertices);
            count = end / 4;
        }
        else if (name === 'SetViewport')
        {
            const v = a[0];
            dst[2] = 0;
            dst[3] = v.X;
            dst[4] = v.Y;
            dst[5] = v.Width;
            dst[6] = v.Height;
            floats[7] = v.MinZ ?? 0;
            floats[8] = v.MaxZ ?? 1;
            dst[7] = v.MinZWord ?? dst[7];
            dst[8] = v.MaxZWord ?? dst[8];
            count = 9;
        }
        else if (name === 'SetScissorRect')
        {
            const v = a[0];
            dst[2] = 0;
            dst[3] = v.left;
            dst[4] = v.top;
            dst[5] = v.right;
            dst[6] = v.bottom;
            count = 7;
        }
        else if (transformCall || name === 'SetClipPlane')
        {
            dst[2] = a[0];
            dst[3] = 0;
            const size = transformCall ? 16 : 4;
            const part = size === 16
                ? (transform ??= new Float32Array(dst.buffer, dst.byteOffset + 16, 16))
                : (plane ??= new Float32Array(dst.buffer, dst.byteOffset + 16, 4));
            part.set(a[1]);
            count += size;
        }
        else if (name === 'SetMaterial' || name === 'SetLight')
        {
            const light = name === 'SetLight', data = a[+light];
            const f = floats;
            if (light)
            {
                dst[2] = a[0];
                dst[3] = 0;
                dst[count++] = data.Type;
            }
            else
            {
                dst[2] = 0;
            }
            const colors = light ? lightColors : materialColors;
            for (const field of colors)
            {
                const { r, g, b, a: alpha } = data[field];
                f[count++] = r;
                f[count++] = g;
                f[count++] = b;
                f[count++] = alpha;
            }
            if (light)
            {
                const p = data.Position, d = data.Direction;
                f[count++] = p.x;
                f[count++] = p.y;
                f[count++] = p.z;
                f[count++] = d.x;
                f[count++] = d.y;
                f[count++] = d.z;
                f[count++] = data.Range;
                f[count++] = data.Falloff;
                f[count++] = data.Attenuation0;
                f[count++] = data.Attenuation1;
                f[count++] = data.Attenuation2;
                f[count++] = data.Theta;
                f[count++] = data.Phi;
            }
            else
            {
                f[count++] = data.Power;
            }
        }
        else if (constants.has(name))
        {
            const [start, values, n] = a;
            const kind = name.at(-1);
            const Type = kind === 'F' ? Float32Array : kind === 'I' ? Int32Array : Uint32Array;
            const size = kind === 'B' ? n : n*4;
            if (!(values instanceof Type) || values.length < size)
            {
                throw new Error('Malformed D3D9 constants for ' + name);
            }
            dst[2] = start;
            dst[3] = 0;
            dst[4] = n;
            dst.set(new Uint32Array(values.buffer, values.byteOffset, size), 5);
            count = 5+size;
        }
        else
        {
            for (let j = 0; j < spec.args; j++)
            {
                dst[2+j] = spec.objects?.includes(j) ? 0 : a[j];
            }
        }
        dst[1] = count*4;
        if (old)
        {
            return probe.replay(count * 4, refs, undefined, legacy.api);
        }
        return probe.replayDirect ? probe.replayDirect(count*4, refs) : probe.replay(count*4, refs);
    }
    return { send, inParts, single, objects: direct };
}
