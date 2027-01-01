/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectX 3 execute buffers share the later device so matrix handles,
 * lighting and render state agree with Direct3D 7 ProcessVertices.
 * D3DINSTRUCTION operands follow the guest vertices and can produce more
 * vertices than they consume, so each execution keeps its own D3DTLVERTEX
 * array for indexed point, line and triangle draws.
 * Software spans (D3DOP_SPAN) are skipped and UPDATEEXTENTS leaves the
 * status extents unchanged.
 */

import {
    D3DDEB_BUFSIZE, D3DDEB_CAPS, D3DDEB_LPDATA, D3DERR_EXECUTE_LOCKED,
    D3DERR_EXECUTE_NOT_LOCKED, D3DFVF_LVERTEX, D3DFVF_TLVERTEX, D3DFVF_VERTEX, D3DOP, D3DPT,
    D3DPROCESSVERTICES, D3D_OK, DDERR_INVALIDPARAMS,
} from './constants.js';
import { DDERR_OUTOFMEMORY } from '../ddraw/constants.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { D3DVOP, processVertices, processorFor } from './process.js';
import { loadTexture } from './load.js';
import { multiplyMatrices } from '../d3d8/matrix.js';
import { decodeFvf } from '../webgpu/internal/vertexformat.js';
import { bufferPort, guestFields, verifyGuestRange } from '../../../system/port.js';

/** Every vertex an execute buffer holds is 32 bytes, whichever of the three it is. */
const VERTEX_BYTES = 32;

/** The most vertices one run may process: a D3DPROCESSVERTICES index is a WORD. */
const MAX_VERTICES = 0x10000;

/** D3DINSTRUCTION: the opcode, one operand's size and the count, in four bytes. */
const INSTRUCTION_BYTES = 4;

/**
 * @typedef {Object} ExecuteData  D3DEXECUTEDATA's fields.
 * @property {number} vertexOffset
 * @property {number} vertexCount
 * @property {number} instructionOffset
 * @property {number} instructionLength
 * @property {number} hVertexOffset
 * @property {{ flags: number, status: number, extent: number[] }} status
 */

/**
 * An execute buffer over `size` bytes at `data`: the program's own memory
 * when it named some, a fresh allocation otherwise.
 *
 * @param {{ caps: number, size: number, data: number }} desc
 */
export function createExecuteBuffer(desc){
    let locked = false;
    let count = 1;
    /** @type {ExecuteData} */
    let executeData = {
        vertexOffset: 0, vertexCount: 0, instructionOffset: 0, instructionLength: 0,
        hVertexOffset: 0, status: { flags: 0, status: 0, extent: [0, 0, 0, 0] },
    };
    const buffer = {
        caps: desc.caps >>> 0,
        size: desc.size >>> 0,
        data: desc.data,
        get locked(){
            return locked;
        },
        get refCount(){
            return count;
        },
        addRef(){
            count++;
            return count;
        },
        release(){
            count = Math.max(count - 1, 0);
            return count;
        },

        /** @returns {{ hr: number, desc?: { flags: number, caps: number, size: number, data: number } }} */
        lock(){
            if (locked)
            {
                return { hr: D3DERR_EXECUTE_LOCKED };
            }
            locked = true;
            return {
                hr: D3D_OK,
                desc: { flags: D3DDEB_BUFSIZE | D3DDEB_CAPS | D3DDEB_LPDATA, caps: buffer.caps,
                    size: buffer.size, data: buffer.data },
            };
        },
        unlock(){
            if (!locked)
            {
                return D3DERR_EXECUTE_NOT_LOCKED;
            }
            locked = false;
            return D3D_OK;
        },

        /**
         * Stored as given: Windows checks the structure's size and nothing
         * else (Wine's ddraw1.c test_execute_data).
         *
         * @param {ExecuteData} value
         */
        setExecuteData(value){
            executeData = { ...value,
                status: { ...value.status, extent: [...value.status.extent] } };
            return D3D_OK;
        },
        /** @returns {ExecuteData} */
        getExecuteData: ()=>({ ...executeData, status: { ...executeData.status,
            extent: [...executeData.status.extent] } }),
    };
    return buffer;
}

/**
 * @param {Object} request
 * @param {import('../../../system/port.js').Port & {
 *     run?: import('../../../system/byte-range.js').ByteRun }} request.guest
 * @param {import('../../../system/byte-range.js').ByteRun} [request.run]
 * @param {any} request.device    A legacy device (`d3d7/legacy.js`).
 * @param {ReturnType<typeof createExecuteBuffer>} request.buffer
 * @param {any} request.viewport  One of the device's.
 * @returns {number} HRESULT: the first draw's failure, or D3D_OK
 */
export function executeBuffer({ guest, run = guest.run, device, buffer, viewport }){
    if (!buffer || !viewport)
    {
        return DDERR_INVALIDPARAMS;
    }
    if (buffer.locked)
    {
        return D3DERR_EXECUTE_LOCKED;
    }
    const data = buffer.getExecuteData();
    const end = buffer.size;
    // Reads stay inside the buffer, whatever the execute data claims.
    /** @param {number} offset @param {number} length */
    const inside = (offset, length)=>offset >= 0 && offset + length <= end;

    // The transformed array holds what the processing instructions put in it:
    // D3DEXECUTEDATA's vertex count does not bound it (Wine's ddraw1
    // test_execute_buffer_updates), only the most an index can name does.
    let vertexCount = Math.min(data.vertexCount, MAX_VERTICES);
    const transformed = new ByteRange(run);
    const indices = new ByteRange(run);
    /** @type {import('../../../system/port.js').Port | undefined} */
    let into;
    /** @param {number} count  Vertices this instruction needs. */
    const holding = count=>{
        const length = count * VERTEX_BYTES;
        if (length > transformed.used)
        {
            transformed.reserve(length);
            transformed.bytes.fill(0, transformed.used, length);
            transformed.used = length;
            into = undefined;
        }
        vertexCount = Math.max(vertexCount, count);
    };
    // An execute-buffer device draws nothing through a viewport its target
    // cannot hold (Wine's ddraw1.c test_viewport); its states still apply.
    const drawing = viewport.data !== null && device.holds(viewport.data);

    try
    {
        return device.through(viewport, execute);
    }
    catch (e){
        if (!roomDenied(e))
        {
            throw e;
        }
        return DDERR_OUTOFMEMORY;
    }
    finally
    {
        indices.dispose();
        transformed.dispose();
    }

    function execute(){
        let at = data.instructionOffset;
        const stop = Math.min(data.instructionOffset + data.instructionLength, end);
        const kernel = processorFor(guest);
        if (kernel)
        {
            return kernel.execute(guest, buffer.data, at, stop, end, {
                status: ()=>data.status.status,
                /** @param {number} op @param {number} size @param {number} repeat
                 * @param {number} address */
                issue: (op, size, repeat, address)=>perform(op, size, repeat,
                    guestFields(guest, buffer.data + address, size * repeat)),
            });
        }
        let hr = D3D_OK;
        while (at + INSTRUCTION_BYTES <= stop)
        {
            const header = guest.u32(buffer.data + at);
            const opcode = header & 0xff;
            const size = header >>> 8 & 0xff;
            const repeat = header >>> 16;
            const operands = at + INSTRUCTION_BYTES;
            if (opcode === D3DOP.EXIT)
            {
                break;
            }
            if (!inside(operands, size * repeat))
            {
                break;
            }
            const view = guestFields(guest, buffer.data + operands, size * repeat);
            const next = operands + size * repeat;
            if (opcode === D3DOP.BRANCHFORWARD)
            {
                const taken = branch(view, data.status.status);
                if (taken === 0)
                {
                    break;
                }
                at = taken === null ? next : at + taken;
                continue;
            }
            const failed = perform(opcode, size, repeat, view);
            if (failed !== D3D_OK && hr === D3D_OK)
            {
                hr = failed;
            }
            at = next;
        }
        return hr;
    }

    /**
     * D3DBRANCH: taken when the status masked equals the value, or when it
     * does not and the branch is negated; an offset of zero ends the run.
     *
     * @param {import('../../../system/port.js').GuestFields} view @param {number} status
     * @returns {number | null} how far forward from this instruction, or null to go on
     */
    function branch(view, status){
        const mask = view.getUint32(0, true);
        const value = view.getUint32(4, true);
        const negate = view.getUint32(8, true) !== 0;
        const offset = view.getUint32(12, true);
        return ((status & mask) >>> 0 === value) !== negate ? offset : null;
    }

    /**
     * @param {number} opcode @param {number} size @param {number} repeat
     * @param {import('../../../system/port.js').GuestFields} view  The operands.
     * @returns {number} HRESULT
     */
    function perform(opcode, size, repeat, view){
        /** @param {number} k @param {number} offset */
        const field32 = (k, offset)=>view.getUint32(k * size + offset, true);
        /** @param {number} k @param {number} offset */
        const field16 = (k, offset)=>view.getUint16(k * size + offset, true);
        switch (opcode)
        {
            case D3DOP.STATERENDER:
                for (let k = 0; k < repeat; k++)
                {
                    device.setRenderState(field32(k, 0), field32(k, 4));
                }
                return D3D_OK;
            case D3DOP.STATELIGHT:
                for (let k = 0; k < repeat; k++)
                {
                    device.setLightState(field32(k, 0), field32(k, 4));
                }
                return D3D_OK;
            case D3DOP.STATETRANSFORM:
                for (let k = 0; k < repeat; k++)
                {
                    device.bindMatrix(field32(k, 0), field32(k, 4));
                }
                return D3D_OK;
            case D3DOP.MATRIXLOAD:
                for (let k = 0; k < repeat; k++)
                {
                    const source = device.getMatrix(field32(k, 4));
                    if (source)
                    {
                        device.setMatrix(field32(k, 0), source);
                    }
                }
                return D3D_OK;
            case D3DOP.MATRIXMULTIPLY:
                for (let k = 0; k < repeat; k++)
                {
                    const a = device.getMatrix(field32(k, 4));
                    const b = device.getMatrix(field32(k, 8));
                    if (a && b)
                    {
                        device.setMatrix(field32(k, 0), multiplyMatrices(a, b));
                    }
                }
                return D3D_OK;
            case D3DOP.PROCESSVERTICES:
                for (let k = 0; k < repeat; k++)
                {
                    process(field32(k, 0), field16(k, 4), field16(k, 6), field32(k, 8));
                }
                return D3D_OK;
            case D3DOP.TEXTURELOAD:
                for (let k = 0; k < repeat; k++)
                {
                    const dest = device.legacy.textures.surfaceOf(field32(k, 0));
                    const src = device.legacy.textures.surfaceOf(field32(k, 4));
                    loadTexture({ guest, dest, destPoint: null, src, srcRect: null,
                        keepDestinationKey: true });
                }
                return D3D_OK;
            case D3DOP.SETSTATUS:
                if (repeat > 0)
                {
                    const status = {
                        flags: field32(0, 0), status: field32(0, 4),
                        extent: [0, 1, 2, 3].map(index=>field32(0, 8 + index * 4) | 0),
                    };
                    buffer.setExecuteData({ ...buffer.getExecuteData(), status });
                    data.status = status;
                }
                return D3D_OK;
            case D3DOP.TRIANGLE:
                return drawIndexed(D3DPT.TRIANGLELIST, repeat, 3, field16);
            case D3DOP.LINE:
                return drawIndexed(D3DPT.LINELIST, repeat, 2, field16);
            case D3DOP.POINT: {
                let hr = D3D_OK;
                for (let k = 0; k < repeat && hr === D3D_OK; k++)
                {
                    const points = field16(k, 0);
                    const first = field16(k, 2);
                    hr = drawRange(first, points);
                }
                return hr;
            }
            default:
                // D3DOP_SPAN and anything unknown: skipped whole, by its sizes.
                return D3D_OK;
        }
    }

    /**
     * D3DPROCESSVERTICES: `count` vertices of the buffer from `start` into
     * the transformed array at `dest`, transformed and lit, transformed, or
     * copied as they are.
     *
     * @param {number} flags @param {number} start @param {number} dest @param {number} count
     */
    function process(flags, start, dest, count){
        const n = Math.max(0, Math.min(count, MAX_VERTICES - dest));
        const from = data.vertexOffset + start * VERTEX_BYTES;
        holding(dest + n);
        const operation = flags & D3DPROCESSVERTICES.OPMASK;
        if (operation === D3DPROCESSVERTICES.COPY)
        {
            if (inside(from, n * VERTEX_BYTES))
            {
                guest.snapshot(buffer.data + from, n * VERTEX_BYTES,
                    transformed.bytes.subarray(dest * VERTEX_BYTES, (dest + n) * VERTEX_BYTES));
            }
            return;
        }
        const fvf = operation === D3DPROCESSVERTICES.TRANSFORMLIGHT
            ? D3DFVF_VERTEX
            : D3DFVF_LVERTEX;
        const layout = decodeFvf(fvf);
        if (!inside(from, n * VERTEX_BYTES))
        {
            return;
        }
        verifyGuestRange(guest, buffer.data + from, n * VERTEX_BYTES);
        processVertices({
            // The source is the program's buffer; what is written is this run's array.
            memory: { from: guest, into: into ??= bufferPort(transformed.bytes) },
            vertexOp: operation === D3DPROCESSVERTICES.TRANSFORMLIGHT
                ? D3DVOP.TRANSFORM | D3DVOP.LIGHT
                : D3DVOP.TRANSFORM,
            dest: { base: 0, fvf: D3DFVF_TLVERTEX, numVertices: vertexCount,
                stride: VERTEX_BYTES },
            destIndex: dest,
            count: n,
            source: {
                fvf,
                addressOf: (name, k)=>{
                    const attribute = layout.attributes.find(entry=>entry.name === name);
                    return attribute
                        ? buffer.data + from + k * VERTEX_BYTES + attribute.offset
                        : null;
                },
            },
            state: device.processingState(),
            flags: 0,
        });
    }

    /**
     * @param {number} type @param {number} repeat @param {number} per
     * @param {(record: number, offset: number) => number} field16
     */
    function drawIndexed(type, repeat, per, field16){
        if (!drawing || !repeat)
        {
            return D3D_OK;
        }
        const count = repeat * per;
        indices.reserve(count * 2);
        let at = 0;
        let reach = 0;
        for (let k = 0; k < repeat; k++)
        {
            for (let i = 0; i < per; i++)
            {
                const index = field16(k, i * 2);
                reach = Math.max(reach, index + 1);
                indices.bytes[at++] = index;
                indices.bytes[at++] = index >>> 8;
            }
        }
        if (reach > vertexCount)
        {
            return DDERR_INVALIDPARAMS;
        }
        holding(reach);
        return device.drawIndexedPrimitive(type, D3DFVF_TLVERTEX,
            transformed.bytes.subarray(0, reach * VERTEX_BYTES), reach,
            indices.bytes.subarray(0, at), count, 0);
    }

    /** @param {number} first @param {number} count @returns {number} */
    function drawRange(first, count){
        if (!drawing || count === 0)
        {
            return D3D_OK;
        }
        if (first + count > vertexCount)
        {
            return DDERR_INVALIDPARAMS;
        }
        holding(first + count);
        const vertices = transformed.bytes.subarray(first * VERTEX_BYTES,
            (first + count) * VERTEX_BYTES);
        return device.drawPrimitive(D3DPT.POINTLIST, D3DFVF_TLVERTEX, vertices, count, 0);
    }
}
