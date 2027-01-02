/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createComObject } from '../ole32/objects.js';
import { functionLength } from '../common/shader-tokens.js';
import { registerWords } from './constant-layout.js';
import { findConstantTable } from './constants.js';
import { UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls } from './device.js';
import { PreshaderError, readPreshader } from './preshader.js';

/**
 * ID3DXTextureShader: a function compiled for tx_1_0, which D3DX runs itself to fill a texture.
 * Its program is the kind an effect's expressions are (`preshader.js`), over a constant buffer
 * the setters of an ID3DXConstantTable write (`constants.js`), the texel's place in the first
 * input register and its size in the second.
 */

const IID_ID3DXTEXTURESHADER = '{3E3D67F8-AA7A-405D-A857-BA01D4758426}';
const TX = 0x5458;
const REGISTER_BYTES = 16;

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
const E_OUTOFMEMORY = 0x8007000e;

/**
 * @typedef {import('./constants.js').ConstantTableHost & {
 *     divergence?: (api: string, detail: string) => void }} TextureShaderHost
 */

/**
 * @param {TextureShaderHost} host
 * @param {ReturnType<typeof import('./constants.js').createConstantTableObjects>} tables
 * @param {(out: number, address: number, size: number) => number} publishBuffer
 *     An ID3DXBuffer over memory of the heap's, which it owns.
 */
export function createTextureShaders(host, tables, publishBuffer){
    const { guest } = host;
    const { method } = createDeviceCalls(host);
    /** Shaders by the interface pointer a program holds. @type {Map<number, any>} */
    const byPointer = new Map();
    const heap = ()=>/** @type {NonNullable<TextureShaderHost['heap']>} */ (host.heap);

    /**
     * One of the two buffers a shader holds, handed out with a reference for the caller.
     *
     * @param {string} name @param {'code' | 'constants'} which
     * @returns {import('../ole32/objects.js').ComMethod}
     */
    const buffer = (name, which)=>({ name, sig: `HRESULT ${name}(LPD3DXBUFFER *)`,
        invoke: (object, [out])=>{
            if (out === 0)
            {
                return D3DERR_INVALIDCALL;
            }
            const held = object.state.buffers[which].object;
            guest.setPtr(out, held);
            const thread = host.currentThread?.();
            return Promise.resolve().then(()=>method(thread, held, UNKNOWN_ADDREF, []))
                .then(()=>D3D_OK);
        } });

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const descriptor = {
        id: IID_ID3DXTEXTURESHADER,
        methods: [
            buffer('GetFunction', 'code'),
            buffer('GetConstantBuffer', 'constants'),
            ...tables.describing.filter(one=>one.name !== 'GetSamplerIndex'),
            { name: 'SetDefaults', sig: 'HRESULT SetDefaults()', invoke: ({ state })=>{
                for (const { constant, count } of tables.defaultsOf(state))
                {
                    guest.copy(state.buffers.constants.data + constant.index * REGISTER_BYTES,
                        constant.defaultAt, count * REGISTER_BYTES);
                }
                return D3D_OK;
            } },
            ...tables.settersInto((table, _, constant, given)=>{
                const words = registerWords(constant, given);
                if (words)
                {
                    guest.set32s(/** @type {any} */ (table).buffers.constants.data
                        + constant.index * REGISTER_BYTES, words);
                }
                return D3D_OK;
            }, false),
        ],
    };

    /**
     * A buffer of the shader's, whose pointer and memory it keeps.
     *
     * @param {number} cell  Room for a pointer. @param {number} size
     * @param {(at: number) => void} write
     * @returns {{ object: number, data: number } | null}
     */
    const bufferOf = (cell, size, write)=>{
        const data = heap().allocate(Math.max(size, 4));
        if (data === 0)
        {
            return null;
        }
        write(data);
        return publishBuffer(cell, data, size) === D3D_OK ? { object: guest.ptr(cell), data }
            : null;
    };

    /** @param {number[]} args */
    const create = ([code, out])=>{
        if (code === 0 || out === 0 || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const length = guest.u32(code) >>> 16 === TX
            ? functionLength(index=>guest.u32(code + index * 4)) : 0;
        const found = length === 0 ? null : findConstantTable(guest.u32, code);
        if (!found)
        {
            return D3DXERR_INVALIDDATA;
        }
        let program;
        try
        {
            program = readPreshader(Uint32Array.from({ length }, (_, i)=>guest.u32(code + i * 4)));
        }
        catch (e){
            if (!(e instanceof PreshaderError))
            {
                throw e;
            }
            host.divergence?.('D3DXCreateTextureShader', `answered D3DXERR_INVALIDDATA: ${
                e.message}`);
            return D3DXERR_INVALIDDATA;
        }
        const table = tables.tableFrom(found, found.version);
        if (typeof table === 'number')
        {
            return table;
        }
        const registers = Math.max(0, ...table.constants.map(one=>one.index + one.count));
        const cell = heap().allocate(guest.pointerSize);
        const buffers = { code: cell && bufferOf(cell, length * 4, at=>
            guest.copy(at, code, length * 4)),
        constants: cell && bufferOf(cell, registers * REGISTER_BYTES, at=>
            guest.fill(at, 0, registers * REGISTER_BYTES)) };
        heap().free(cell);
        const held = [buffers.code, buffers.constants].flatMap(one=>(one ? [one.object] : []));
        const letGo = ()=>{
            const thread = host.currentThread?.();
            return (async()=>{
                await null;
                for (const one of held)
                {
                    await method(thread, one, UNKNOWN_RELEASE, []);
                }
            })();
        };
        let pointer = 0;
        const object = createComObject(IID_ID3DXTEXTURESHADER, { interfaces: [descriptor],
            state: Object.assign(table, { buffers, program, registers }), lastRelease: letGo,
            destroy: ()=>{
                byPointer.delete(pointer);
                table.owned.forEach(address=>heap().free(address));
            } });
        pointer = held.length === 2 ? host.vtables.publish(object, IID_ID3DXTEXTURESHADER) : 0;
        if (pointer === 0)
        {
            return letGo().then(()=>{
                object.release();
                return E_OUTOFMEMORY;
            });
        }
        byPointer.set(pointer, object);
        guest.setPtr(out, pointer);
        return D3D_OK;
    };

    /**
     * What a shader says of a texel, its constants as they are when the fill begins.
     *
     * @param {number} pointer
     * @returns {import('./fill-texture.js').Painter | null}
     */
    const painterOf = pointer=>{
        const state = byPointer.get(pointer)?.state;
        if (!state)
        {
            return null;
        }
        const read = (/** @type {number} */ at, /** @type {number} */ count)=>
            guest.f32s(at, count, new Array(count));
        const constants = read(state.buffers.constants.data, state.registers * 4);
        return (out, at, size)=>{
            const colour = state.program.over(constants, [...read(at, 3), 0, ...read(size, 3), 0]);
            for (let lane = 0; lane < 4; lane++)
            {
                guest.setF32(out + lane * 4, colour[lane] ?? 0);
            }
        };
    };

    return { painterOf, exports: {
        D3DXCreateTextureShader: {
            sig: 'HRESULT D3DXCreateTextureShader(const DWORD *pFunction, '
                + 'LPD3DXTEXTURESHADER *ppTextureShader)',
            handler: create,
        },
    } };
}
