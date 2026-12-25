/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createComObject } from '../ole32/objects.js';
import { DEVICE, STATEBLOCK_APPLY, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls }
    from './device.js';
import { wholeAddress } from '../common/pointers.js';
import { bitsFloat, floatBits } from '../../../system/floats.js';
import { writeMade } from '../../../system/port.js';

/**
 * ID3DXLine: polylines drawn on the program's device as pre-transformed,
 * coloured vertices -- a list of lines at a width of one pixel or less, a quad
 * along each segment, its sides half the width out, wider than that.
 *
 * Between Begin and End the device's state is kept in a state block and put
 * back at End, as ID3DXSprite does; a Draw outside the pair does its own
 * Begin and End, as the documentation says. DrawTransform takes each vertex
 * through the matrix, divides by w and places it in the device's viewport;
 * a segment with an end at or behind the eye (w <= 0) is not drawn.
 *
 * Not drawn as asked, and told as divergences: the stipple pattern (the line
 * is drawn solid) and OpenGL-style lines (the width is laid across the
 * segment, not along the minor axis). Antialiasing is asked of the device
 * through D3DRS_ANTIALIASEDLINEENABLE, which reaches a one-pixel line only.
 */

const IID_ID3DXLINE = '{D379BA7F-9042-4AC4-9F5E-58192A4C6BD8}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/** XYZRHW | DIFFUSE: x, y, z, rhw, colour. */
const FVF = 0x44;
const STRIDE = 20;
const D3DPT_LINELIST = 2;
const D3DPT_TRIANGLELIST = 4;
const SOLID = 0xffffffff;
const D3DRS_ANTIALIASEDLINEENABLE = 176;

/** The render and stage states a line draws under, as [state, value]: the colour as given. */
const RENDER_STATES = [[137, 0], [22, 1], [27, 1], [19, 5], [20, 6], [171, 1], [8, 3],
    [15, 0], [28, 0], [52, 0], [168, 0xf]];
const STAGE_STATES = [[0, 1, 2], [0, 2, 0], [0, 4, 2], [0, 5, 0], [1, 1, 1], [1, 4, 1]];

/**
 * A FLOAT a method answers is left in ST0, which a trap cannot reach: the
 * slot is code that calls the method's own trap for the float's bits and
 * loads them.
 *
 *     push dword [esp+4]; call <trap>; push eax; fld dword [esp]; pop eax; ret 4
 */
const FLOAT_RETURN_LENGTH = 17;

/**
 * @typedef {Object} LineHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {(api: string, detail: string) => void} [divergence]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any,
 *     allocateCode?: (bytes: number) => number }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any }) => Promise<number>}
 *     [callGuest]
 * @property {() => any} [currentThread]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 */

/**
 * @param {DataView} out @param {number} at @param {number[]} p
 * @param {number} color @param {number} [dx] @param {number} [dy]
 */
function vertex(out, at, p, color, dx = 0, dy = 0){
    out.setFloat32(at, p[0] + dx, true);
    out.setFloat32(at + 4, p[1] + dy, true);
    out.setFloat32(at + 8, p[2], true);
    out.setFloat32(at + 12, p[3], true);
    out.setUint32(at + 16, color, true);
}

/**
 * @param {DataView} out @param {number} at @param {number[]} a @param {number[]} b
 * @param {number} color @param {number} width
 */
function segment(out, at, a, b, color, width){
    if (width <= 1)
    {
        vertex(out, at, a, color);
        vertex(out, at + STRIDE, b, color);
        return 2 * STRIDE;
    }
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const length = Math.hypot(dx, dy);
    if (length === 0)
    {
        return 0;
    }
    const nx = -dy / length * width / 2;
    const ny = dx / length * width / 2;
    vertex(out, at, a, color, nx, ny);
    vertex(out, at + STRIDE, b, color, nx, ny);
    vertex(out, at + 2 * STRIDE, a, color, -nx, -ny);
    vertex(out, at + 3 * STRIDE, b, color, nx, ny);
    vertex(out, at + 4 * STRIDE, b, color, -nx, -ny);
    vertex(out, at + 5 * STRIDE, a, color, -nx, -ny);
    return 6 * STRIDE;
}

/**
 * @param {LineHost} host
 */
export function createLines(host){
    const { method } = createDeviceCalls(host);
    const { guest } = host;

    /**
     * Begin's work, once its handler has returned: the state saved, then set.
     *
     * @param {any} state @param {any} thread
     */
    const start = async(state, thread)=>{
        await null;
        const heap = /** @type {NonNullable<LineHost['heap']>} */ (host.heap);
        /** @param {number} slot @param {number[]} rest */
        const call = (slot, rest)=>method(thread, state.device, slot, rest);
        const out = heap.allocate(guest.pointerSize);
        if (out === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            guest.setPtr(out, 0);
            state.saved = await call(DEVICE.CreateStateBlock, [1, out]) === D3D_OK
                ? guest.ptr(out) : 0;
        }
        finally
        {
            heap.free(out);
        }
        await call(DEVICE.SetVertexShader, [0]);
        await call(DEVICE.SetPixelShader, [0]);
        await call(DEVICE.SetTexture, [0, 0]);
        await call(DEVICE.SetFVF, [FVF]);
        for (const [name, value] of RENDER_STATES)
        {
            await call(DEVICE.SetRenderState, [name, value]);
        }
        await call(DEVICE.SetRenderState, [D3DRS_ANTIALIASEDLINEENABLE, state.antialias ? 1 : 0]);
        for (const [stage, name, value] of STAGE_STATES)
        {
            await call(DEVICE.SetTextureStageState, [stage, name, value]);
        }
        return D3D_OK;
    };

    /** End's work: the device's state put back. @param {any} state @param {any} thread */
    const finish = async(state, thread)=>{
        await null;
        if (state.saved)
        {
            const saved = state.saved;
            state.saved = 0;
            try
            {
                await method(thread, saved, STATEBLOCK_APPLY, []);
            }
            finally
            {
                await method(thread, saved, UNKNOWN_RELEASE, []);
            }
        }
        return D3D_OK;
    };

    /**
     * Keep the original failure visible even when restoring the device fails too.
     * @param {any} state @param {any} thread @param {unknown} reason
     * @returns {Promise<never>}
     */
    const failed = async(state, thread, reason)=>{
        try
        {
            await finish(state, thread);
        }
        catch (e){
            const message = reason instanceof Error ? reason.message : String(reason);
            throw new AggregateError([reason, e], message, { cause: e });
        }
        throw reason;
    };

    /** @param {any} state @param {any} thread */
    const begin = async(state, thread)=>{
        try
        {
            const result = await start(state, thread);
            if (result !== D3D_OK)
            {
                state.begun = false;
            }
            return result;
        }
        catch (e){
            state.begun = false;
            return failed(state, thread, e);
        }
    };

    /**
     * Pack visible segments directly into the guest allocation consumed by
     * DrawPrimitiveUP. Two endpoints carry the polyline across scratch chunks.
     * @param {number} width @param {number} list @param {number} count
     * @param {number} color @param {(p: number[]) => boolean} [project]
     */
    const geometry = (width, list, count, color, project)=>{
        const thin = width <= 1;
        const unit = (thin ? 2 : 6) * STRIDE;
        let a = [0, 0, 0, 1];
        let b = [0, 0, 0, 1];
        /** @param {number[]} point @param {number} index */
        const take = (point, index)=>{
            const words = project ? 3 : 2;
            guest.f32s(list + index * words * 4, words, point);
            return !project || project(point);
        };
        let visible = take(a, 0);
        const heap = /** @type {NonNullable<LineHost['heap']>} */ (host.heap);
        const size = (count - 1) * unit;
        const data = size > 0xffffffff ? 0 : heap.allocate(size);
        if (!data)
        {
            return null;
        }
        let written = 0;
        let used = 0;
        try
        {
            // take and project must not re-enter writeMade or setMade on this shared scratch.
            writeMade((_, bytes)=>{
                if (used)
                {
                    guest.setBytes(data + written, used === bytes.length
                        ? bytes : bytes.subarray(0, used));
                    written += used;
                }
            }, 0, size, (bytes, offset)=>{
                const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                used = 0;
                for (let at = 0; at < bytes.length; at += unit)
                {
                    const next = take(b, 1 + (offset + at) / unit);
                    if (visible && next)
                    {
                        used += segment(view, used, a, b, color, width);
                    }
                    const previous = a;
                    a = b;
                    b = previous;
                    visible = next;
                }
            }, unit);
            return { data, type: thin ? D3DPT_LINELIST : D3DPT_TRIANGLELIST,
                count: written / unit * (thin ? 1 : 2) };
        }
        catch (e){
            heap.free(data);
            throw e;
        }
    };

    /**
     * Only the transformed call has to wait for the viewport before packing.
     * Keep its input in guest memory across that call. The plain call packs
     * synchronously, so neither path consults changed inputs after a wait.
     * @param {any} state @param {number} list @param {number} count
     * @param {number} color @param {any} thread @param {number} [matrix]
     */
    const draw = async(state, list, count, color, thread, matrix = 0)=>{
        const heap = /** @type {NonNullable<LineHost['heap']>} */ (host.heap);
        const length = count * (matrix ? 12 : 8);
        if (count)
        {
            guest.assertRange?.(list, length, 'read');
        }
        const m = matrix ? guest.f32s(matrix, 16, new Array(16)) : null;
        let held = 0;
        let viewport = 0;
        let own = false;
        let shape = null;
        try
        {
            if (count >= 2 && m)
            {
                held = length > 0xffffffff ? 0 : heap.allocate(length);
                if (!held)
                {
                    return E_OUTOFMEMORY;
                }
                guest.copy(held, list, length, true);
            }
            else if (count >= 2)
            {
                shape = geometry(state.width, list, count, color);
            }
            await null;
            if (!state.begun)
            {
                own = true;
                const begun = await start(state, thread);
                if (begun !== D3D_OK)
                {
                    return begun;
                }
            }
            if (state.pattern !== SOLID)
            {
                host.divergence?.('ID3DXLine::Draw', 'a stipple pattern: drawn solid');
            }
            if (state.glLines && state.width > 1)
            {
                host.divergence?.('ID3DXLine::Draw', 'OpenGL-style lines: the width is laid '
                    + 'across each segment');
            }
            if (count < 2)
            {
                return D3D_OK;
            }
            if (m)
            {
                viewport = heap.allocate(24);
                if (!viewport)
                {
                    return E_OUTOFMEMORY;
                }
                const status = await method(thread, state.device, DEVICE.GetViewport, [viewport]);
                if (status !== D3D_OK)
                {
                    return status;
                }
                const x0 = guest.u32(viewport);
                const y0 = guest.u32(viewport + 4);
                const width = guest.u32(viewport + 8);
                const height = guest.u32(viewport + 12);
                const minZ = guest.f32(viewport + 16);
                const maxZ = guest.f32(viewport + 20);
                heap.free(viewport);
                viewport = 0;
                shape = geometry(state.width, held, count, color, point=>{
                    const [x, y, z] = point;
                    const w = x * m[3] + y * m[7] + z * m[11] + m[15];
                    if (!(w > 0))
                    {
                        return false;
                    }
                    const u = x * m[0] + y * m[4] + z * m[8] + m[12];
                    const v = x * m[1] + y * m[5] + z * m[9] + m[13];
                    const depth = x * m[2] + y * m[6] + z * m[10] + m[14];
                    point[0] = x0 + (u / w + 1) * width / 2;
                    point[1] = y0 + (1 - v / w) * height / 2;
                    point[2] = minZ + depth / w * (maxZ - minZ);
                    point[3] = 1 / w;
                    return true;
                });
                heap.free(held);
                held = 0;
            }
            if (!shape)
            {
                return E_OUTOFMEMORY;
            }
            return shape.count ? await method(thread, state.device, DEVICE.DrawPrimitiveUP,
                [shape.type, shape.count, shape.data, STRIDE]) : D3D_OK;
        }
        catch (e){
            if (own)
            {
                own = false;
                return failed(state, thread, e);
            }
            throw e;
        }
        finally
        {
            if (viewport)
            {
                heap.free(viewport);
            }
            if (held)
            {
                heap.free(held);
            }
            if (shape)
            {
                heap.free(shape.data);
            }
            if (own)
            {
                await finish(state, thread);
            }
        }
    };

    /** Lines by the interface pointer a program holds. @type {Map<number, any>} */
    const byPointer = new Map();
    /** The code of each slot that answers a FLOAT, by method, once placed. */
    /** @type {Map<string, number>} */
    const floatSlots = new Map();

    /**
     * A slot whose method answers a FLOAT: its code, placed once and shared by
     * every line, calls the trap of the first table built -- a trap finds its
     * object by the interface pointer, so any line's will do.
     *
     * @param {string} name @param {(state: any) => number} value
     * @returns {import('../ole32/objects.js').ComMethod}
     */
    const floatMethod = (name, value)=>/** @type {any} */ ({
        name, sig: `FLOAT ${name}()`,
        invoke: (/** @type {any} */ object)=>floatBits(value(object.state)),
        guest: (/** @type {{ trap: number }} */ { trap })=>{
            const placed = floatSlots.get(name);
            if (placed !== undefined)
            {
                return placed;
            }
            const heap = /** @type {NonNullable<LineHost['heap']>} */ (host.heap);
            const at = (heap.allocateCode ?? heap.allocate)(FLOAT_RETURN_LENGTH);
            if (at === 0)
            {
                return trap;
            }
            const relative = (trap - (at + 9)) | 0;
            guest.setBytes(at, Uint8Array.of(0xff, 0x74, 0x24, 0x04, 0xe8,
                relative & 0xff, relative >>> 8 & 0xff, relative >>> 16 & 0xff,
                relative >>> 24 & 0xff, 0x50, 0xd9, 0x04, 0x24, 0x58, 0xc2, 0x04, 0x00));
            floatSlots.set(name, at);
            return at;
        },
    });

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const line = {
        id: IID_ID3DXLINE,
        methods: [
            { sig: 'HRESULT GetDevice(LPDIRECT3DDEVICE9 *ppDevice)',
                name: 'GetDevice', invoke: (object, [out])=>{
                    if ((out >>> 0) === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.setPtr(out, object.state.device);
                    // A reference the caller releases.
                    const thread = host.currentThread?.();
                    return Promise.resolve().then(()=>method(thread, object.state.device,
                        UNKNOWN_ADDREF, [])).then(()=>D3D_OK);
                } },
            { sig: 'HRESULT Begin()',
                name: 'Begin', invoke: object=>{
                    const state = object.state;
                    if (state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    state.begun = true;
                    const thread = host.currentThread?.();
                    return begin(state, thread);
                } },
            { sig: 'HRESULT Draw(CONST D3DXVECTOR2 *pVertexList, DWORD dwVertexListCount, '
                  + 'D3DCOLOR)',
            name: 'Draw', invoke: (object, [list, count, color])=>{
                if ((list >>> 0) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                return draw(object.state, list, count >>> 0, color, host.currentThread?.());
            } },
            { sig: 'HRESULT DrawTransform(CONST D3DXVECTOR3 *pVertexList, '
                  + 'DWORD dwVertexListCount, CONST D3DXMATRIX *pTransform, D3DCOLOR Color)',
            name: 'DrawTransform', invoke: (object, [list, count, at, color])=>{
                if ((list >>> 0) === 0 || (at >>> 0) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                return draw(object.state, list, count >>> 0, color, host.currentThread?.(), at);
            } },
            { sig: 'HRESULT SetPattern(DWORD dwPattern)',
                name: 'SetPattern', invoke: (object, [pattern])=>{
                    object.state.pattern = pattern >>> 0;
                    return D3D_OK;
                } },
            { sig: 'DWORD GetPattern()', name: 'GetPattern', invoke: object=>object.state.pattern },
            { sig: 'HRESULT SetPatternScale(FLOAT fPatternScale)',
                name: 'SetPatternScale', invoke: (object, [scale])=>{
                    object.state.patternScale = bitsFloat(scale);
                    return D3D_OK;
                } },
            /** FLOAT GetPatternScale() */
            floatMethod('GetPatternScale', state=>state.patternScale),
            /** A width of zero or less is refused. */
            { sig: 'HRESULT SetWidth(FLOAT fWidth)',
                name: 'SetWidth', invoke: (object, [bits])=>{
                    const width = bitsFloat(bits);
                    if (!(width > 0))
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    object.state.width = width;
                    return D3D_OK;
                } },
            /** FLOAT GetWidth() */
            floatMethod('GetWidth', state=>state.width),
            { sig: 'HRESULT SetAntialias(BOOL bAntialias)',
                name: 'SetAntialias', invoke: (object, [on])=>{
                    object.state.antialias = on ? 1 : 0;
                    return D3D_OK;
                } },
            { sig: 'BOOL GetAntialias()', name: 'GetAntialias',
                invoke: object=>object.state.antialias },
            { sig: 'HRESULT SetGLLines(BOOL bGLLines)',
                name: 'SetGLLines', invoke: (object, [on])=>{
                    object.state.glLines = on ? 1 : 0;
                    return D3D_OK;
                } },
            { sig: 'BOOL GetGLLines()', name: 'GetGLLines', invoke: object=>object.state.glLines },
            { sig: 'HRESULT End()',
                name: 'End', invoke: object=>{
                    const state = object.state;
                    if (!state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    state.begun = false;
                    return finish(state, host.currentThread?.());
                } },
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice', invoke: ()=>D3D_OK },
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice', invoke: ()=>D3D_OK },
        ],
    };

    /**
     * HRESULT D3DXCreateLine(LPDIRECT3DDEVICE9 pDevice, LPD3DXLINE *ppLine)
     *
     * A line one pixel wide, solid, its pattern scale 1, neither antialiased
     * nor OpenGL-style.
     *
     * @param {number[]} args
     * @returns {number}
     */
    const create = ([device, out])=>{
        if ((out >>> 0) !== 0)
        {
            guest.set32s(out, [0]);
        }
        if ((device >>> 0) === 0 || (out >>> 0) === 0 || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        let pointer = 0;
        const object = createComObject(IID_ID3DXLINE, { interfaces: [line],
            state: { device: wholeAddress(device), width: 1, pattern: SOLID, patternScale: 1,
                antialias: 0, glLines: 0, begun: false, saved: 0 },
            destroy: ()=>byPointer.delete(pointer) });
        pointer = host.vtables.publish(object, IID_ID3DXLINE);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        byPointer.set(pointer, object);
        guest.set32s(out, [pointer]);
        return D3D_OK;
    };

    return { create, line,
        /** @param {number} pointer */
        objectAt: pointer=>byPointer.get(pointer >>> 0) ?? null,
        /** @param {string} name  Where that FLOAT slot's code is, once a table is built. */
        floatSlot: name=>floatSlots.get(name) ?? 0 };
}
