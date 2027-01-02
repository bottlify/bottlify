/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createComObject } from '../ole32/objects.js';

/**
 * ID3DXMatrixStack: matrices in the program's memory, the top one worked on in place and
 * handed out by its address. A change is multiplied on the right, or on the left for a
 * method ending in Local. A stack emptied holds the identity.
 */

const IID_ID3DXMATRIXSTACK = '{C7885BA7-F990-4FE7-922D-8515E477DD85}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const MATRIX_BYTES = 64;
/** The matrices a stack begins with room for. */
const FIRST_ROOM = 16;
/** The bits of 1, for the identity. */
const ONE = 0x3f800000;

/**
 * @typedef {Object} MatrixStackHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 */

/**
 * @param {MatrixStackHost} host
 * @param {(name: string, args: number[]) => number} maths
 *     A function of D3DX's own by name, over the program's memory; a FLOAT as its bits.
 */
export function createMatrixStacks(host, maths){
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<MatrixStackHost['heap']>} */ (host.heap);
    /** @param {any} state */
    const topOf = state=>state.at + state.depth * MATRIX_BYTES;
    /** @param {number} at */
    const loadIdentity = at=>guest.set32s(at, Array.from({ length: 16 }, (_, i)=>(i % 5 === 0
        ? ONE : 0)));

    /**
     * The top multiplied by a matrix: one the program gives, or one of D3DX's functions
     * makes in the room after the stack's last.
     *
     * @param {any} state @param {boolean} local @param {number} given @param {string} [name]
     * @param {number[]} [args]
     */
    const multiply = (state, local, given, name, args = [])=>{
        const made = state.at + state.room * MATRIX_BYTES;
        if (name)
        {
            maths(name, [made, ...args]);
        }
        const by = name ? made : given;
        const top = topOf(state);
        maths('D3DXMatrixMultiply', local ? [top, by, top] : [top, top, by]);
        return D3D_OK;
    };

    /**
     * A change and its Local twin.
     *
     * @param {string} name @param {string} params
     * @param {(state: any, args: number[], local: boolean) => number} apply
     * @returns {import('../ole32/objects.js').ComMethod[]}
     */
    const pair = (name, params, apply)=>[false, true].map(local=>{
        const full = local ? `${name}Local` : name;
        return { name: full, sig: `HRESULT ${full}(${params})`,
            invoke: (object, args)=>apply(object.state, args, local) };
    });

    /** Push: the top twice, in more room where there is none left. @param {any} state */
    const push = state=>{
        if (state.depth + 1 >= state.room)
        {
            const bytes = state.room * MATRIX_BYTES;
            const larger = heap().allocate(bytes * 2 + MATRIX_BYTES);
            if (larger === 0)
            {
                return E_OUTOFMEMORY;
            }
            guest.copy(larger, state.at, bytes);
            heap().free(state.at);
            Object.assign(state, { at: larger, room: state.room * 2 });
        }
        const top = topOf(state);
        guest.copy(top + MATRIX_BYTES, top, MATRIX_BYTES);
        state.depth++;
        return D3D_OK;
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const matrixStack = {
        id: IID_ID3DXMATRIXSTACK,
        methods: [
            { sig: 'HRESULT Pop()', name: 'Pop', invoke: ({ state })=>{
                if (state.depth === 0)
                {
                    loadIdentity(state.at);
                }
                state.depth = Math.max(0, state.depth - 1);
                return D3D_OK;
            } },
            { sig: 'HRESULT Push()', name: 'Push', invoke: ({ state })=>push(state) },
            { sig: 'HRESULT LoadIdentity()', name: 'LoadIdentity', invoke: ({ state })=>{
                loadIdentity(topOf(state));
                return D3D_OK;
            } },
            { sig: 'HRESULT LoadMatrix(const D3DXMATRIX *pM)', name: 'LoadMatrix',
                invoke: ({ state }, [m])=>{
                    if (m === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    guest.copy(topOf(state), m, MATRIX_BYTES, true);
                    return D3D_OK;
                } },
            ...pair('MultMatrix', 'const D3DXMATRIX *pM', (state, [m], local)=>(m === 0
                ? D3DERR_INVALIDCALL : multiply(state, local, m))),
            ...pair('RotateAxis', 'const D3DXVECTOR3 *pV, FLOAT Angle', (state, [v, angle], local)=>
                (v === 0 ? D3DERR_INVALIDCALL
                    : multiply(state, local, 0, 'D3DXMatrixRotationAxis', [v, angle]))),
            ...pair('RotateYawPitchRoll', 'FLOAT Yaw, FLOAT Pitch, FLOAT Roll',
                (state, args, local)=>multiply(state, local, 0,
                    'D3DXMatrixRotationYawPitchRoll', args)),
            ...pair('Scale', 'FLOAT x, FLOAT y, FLOAT z', (state, args, local)=>
                multiply(state, local, 0, 'D3DXMatrixScaling', args)),
            ...pair('Translate', 'FLOAT x, FLOAT y, FLOAT z', (state, args, local)=>
                multiply(state, local, 0, 'D3DXMatrixTranslation', args)),
            { sig: 'D3DXMATRIX *GetTop()', name: 'GetTop', invoke: ({ state })=>topOf(state) },
        ],
    };

    /**
     * HRESULT D3DXCreateMatrixStack(DWORD Flags, LPD3DXMATRIXSTACK *ppStack)
     *
     * @param {number[]} args
     */
    const create = ([, out])=>{
        if (out === 0 || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        guest.setPtr(out, 0);
        // One matrix more than the stack holds: what a change is made in.
        const at = host.heap.allocate((FIRST_ROOM + 1) * MATRIX_BYTES);
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        loadIdentity(at);
        const state = { at, depth: 0, room: FIRST_ROOM };
        const object = createComObject(IID_ID3DXMATRIXSTACK, { interfaces: [matrixStack], state,
            destroy: ()=>heap().free(state.at) });
        const pointer = host.vtables.publish(object, IID_ID3DXMATRIXSTACK);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return D3D_OK;
    };

    return { create, matrixStack };
}
