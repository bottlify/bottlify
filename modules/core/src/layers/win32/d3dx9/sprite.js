/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
import { DEVICE, STATEBLOCK_APPLY, TEXTURE, UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls }
    from './device.js';
import { createDeviceObjects } from './device-object.js';

/**
 * ID3DXSprite: textured rectangles queued between Begin and End and drawn on the
 * program's device. Begin sets the states the SDK lists for it once, so what the program
 * sets after it is what the sprites are drawn under; End puts the device's own back.
 *
 * A sprite's centre is moved to its position and through the sprite transform. Begin
 * points the device's transforms at the viewport's pixels; in object space they stay the
 * program's, and a billboard faces the view SetWorldViewLH or RH gave.
 */

const IID_ID3DXSPRITE = '{BA0B762D-7D28-43EC-B9DC-2F84443B0614}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;

/** D3DXSPRITE flags. */
export const SPRITE = Object.freeze({
    DONOTSAVESTATE: 0x1, DONOTMODIFY_RENDERSTATE: 0x2, OBJECTSPACE: 0x4, BILLBOARD: 0x8,
    ALPHABLEND: 0x10, SORT_TEXTURE: 0x20, SORT_DEPTH_FRONTTOBACK: 0x40,
    SORT_DEPTH_BACKTOFRONT: 0x80, DO_NOT_ADDREF_TEXTURE: 0x100,
});

/** XYZ | DIFFUSE | TEX1: x, y, z, colour, u, v. */
const FVF = 0x142;
const STRIDE = 24;
const QUAD = 6 * STRIDE;
const D3DPT_TRIANGLELIST = 4;

/**
 * The render, stage and sampler states Begin's page lists, as [state, value]. The
 * depth states are not among them: a program draws its sprites under its own.
 */
const RENDER_STATES = [[8, 3], [9, 2], [15, 1], [19, 5], [20, 6], [22, 1], [24, 0], [25, 5],
    [28, 0], [29, 0], [48, 0], [52, 0], [128, 0], [136, 1], [137, 0], [145, 1], [151, 0], [152, 0],
    [167, 0], [168, 0xf], [171, 1], [184, 0], [194, 0], [206, 0]];
const ALPHABLENDENABLE = 27;
const STAGE_STATES = [[0, 1, 4], [0, 2, 2], [0, 3, 0], [0, 4, 4], [0, 5, 2], [0, 6, 0],
    [0, 11, 0], [0, 24, 0], [1, 1, 1], [1, 4, 1]];
/** Clamped, and filtered linearly within a level and between two. */
const SAMPLER_STATES = [[1, 3], [2, 3], [5, 2], [6, 2], [7, 2], [8, 0], [9, 0], [11, 0]];

const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/**
 * @typedef {import('./device-object.js').DeviceObjectHost & {
 *     divergence?: (api: string, detail: string) => void }} SpriteHost
 */

/** @typedef {import('./device.js').Steps} Steps */

/**
 * @typedef {Object} Queued
 * @property {number} texture
 * @property {number[] | null} source   left, top, right, bottom; null for the whole texture.
 * @property {number[]} center
 * @property {number[]} position
 * @property {number} color
 * @property {number[]} transform  The sprite transform when it was drawn.
 */

/**
 * @typedef {Object} SpriteState
 * @property {number} device
 * @property {number[]} transform
 * @property {number[]} facing  The axes a billboard lies along, right then up.
 * @property {Queued[]} queue
 * @property {number[]} held    The textures the queue holds a reference on.
 * @property {boolean} begun
 * @property {number} flags
 * @property {number} saved     The state block End applies, or 0.
 */

/** @param {number} device @returns {SpriteState} */
const fresh = device=>({ device, transform: [...IDENTITY], facing: [1, 0, 0, 0, 1, 0], queue: [],
    held: [], begun: false, flags: 0, saved: 0 });

/**
 * @param {SpriteHost} host
 */
export function createSprites(host){
    const { answerWith, methodStep, stepped, toPixels } = createDeviceCalls(host);
    const objects = createDeviceObjects(host);
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<SpriteHost['heap']>} */ (host.heap);
    /** @param {number} at @param {number} count @returns {number[]} */
    const floats = (at, count)=>guest.f32s(at, count, new Array(count));

    /**
     * The vertices of one run of the queue drawn.
     *
     * @param {SpriteState} state @param {Queued[]} run @param {number[]} size  The texture's.
     * @param {any} thread
     * @returns {Steps}
     */
    const drawRun = function*(state, run, size, thread){
        const bytes = run.length * QUAD;
        const data = heap().allocate(bytes);
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        const facing = state.flags & SPRITE.BILLBOARD ? state.facing : null;
        try
        {
            writeRecords(guest, data, bytes, (part, offset)=>{
                const view = new DataView(part.buffer, part.byteOffset, part.length);
                for (let at = 0; at < part.length; at += QUAD)
                {
                    writeQuad(view, at, run[(offset + at) / QUAD], size, facing);
                }
            }, QUAD);
            yield* methodStep(thread, state.device, DEVICE.SetTexture, [0, run[0].texture]);
            return yield* methodStep(thread, state.device, DEVICE.DrawPrimitiveUP,
                [D3DPT_TRIANGLELIST, run.length * 2, data, STRIDE]);
        }
        finally
        {
            heap().free(data);
        }
    };

    /**
     * Everything queued drawn, one DrawPrimitiveUP for each run of one texture,
     * and the textures let go.
     *
     * @param {SpriteState} state @param {any} thread
     * @returns {Steps}
     */
    const flush = function*(state, thread){
        const queue = sorted(state.queue, state.flags);
        state.queue = [];
        if (queue.length === 0)
        {
            return D3D_OK;
        }
        const desc = heap().allocate(32);
        if (desc === 0)
        {
            yield* release(state, thread);
            return E_OUTOFMEMORY;
        }
        let answer = D3D_OK;
        /** @type {Map<number, number[]>} */
        const sizes = new Map();
        try
        {
            yield* methodStep(thread, state.device, DEVICE.SetFVF, [FVF]);
            for (let first = 0; first < queue.length && answer === D3D_OK;)
            {
                const texture = queue[first].texture;
                let end = first;
                while (end < queue.length && queue[end].texture === texture)
                {
                    end++;
                }
                if (!sizes.has(texture))
                {
                    yield* methodStep(thread, texture, TEXTURE.GetLevelDesc, [0, desc]);
                    sizes.set(texture, [guest.u32(desc + 24), guest.u32(desc + 28)]);
                }
                answer = yield* drawRun(state, queue.slice(first, end),
                    /** @type {number[]} */ (sizes.get(texture)), thread);
                first = end;
            }
        }
        finally
        {
            heap().free(desc);
        }
        yield* release(state, thread);
        return answer;
    };

    /** The queue's references given up. @param {SpriteState} state @param {any} thread */
    const release = function*(state, thread){
        const held = state.held;
        state.held = [];
        for (const texture of held)
        {
            yield* methodStep(thread, texture, UNKNOWN_RELEASE, []);
        }
    };

    /**
     * A texture the queue draws kept till it is drawn, as D3DX keeps it: a program
     * may release its own reference between Draw and End.
     *
     * @param {SpriteState} state @param {number} texture @param {any} thread
     * @returns {Steps}
     */
    const hold = function*(state, texture, thread){
        if (!(state.flags & SPRITE.DO_NOT_ADDREF_TEXTURE))
        {
            state.held.push(texture);
            yield* methodStep(thread, texture, UNKNOWN_ADDREF, []);
        }
        return D3D_OK;
    };

    /**
     * Begin's work: the device's state kept in a state block, unless the flags
     * say not to, and the states a sprite is drawn under set.
     *
     * @param {SpriteState} state @param {number} flags @param {any} thread
     * @returns {Steps}
     */
    const start = function*(state, flags, thread){
        state.begun = true;
        state.flags = flags >>> 0;
        const { device } = state;
        if (!(state.flags & SPRITE.DONOTSAVESTATE))
        {
            const out = heap().allocate(guest.pointerSize);
            if (out === 0)
            {
                state.begun = false;
                return E_OUTOFMEMORY;
            }
            try
            {
                guest.setPtr(out, 0);
                const answer = yield* methodStep(thread, device, DEVICE.CreateStateBlock,
                    [1, out]);
                state.saved = answer === D3D_OK ? guest.ptr(out) : 0;
            }
            finally
            {
                heap().free(out);
            }
        }
        if (!(state.flags & SPRITE.DONOTMODIFY_RENDERSTATE))
        {
            yield* methodStep(thread, device, DEVICE.SetVertexShader, [0]);
            yield* methodStep(thread, device, DEVICE.SetPixelShader, [0]);
            const blend = state.flags & SPRITE.ALPHABLEND ? 1 : 0;
            for (const [name, value] of [...RENDER_STATES, [ALPHABLENDENABLE, blend]])
            {
                yield* methodStep(thread, device, DEVICE.SetRenderState, [name, value]);
            }
            for (const [stage, name, value] of STAGE_STATES)
            {
                yield* methodStep(thread, device, DEVICE.SetTextureStageState,
                    [stage, name, value]);
            }
            for (const [name, value] of SAMPLER_STATES)
            {
                yield* methodStep(thread, device, DEVICE.SetSamplerState, [0, name, value]);
            }
        }
        return state.flags & SPRITE.OBJECTSPACE ? D3D_OK : yield* toPixels(device, thread);
    };

    /**
     * End's work: what is queued drawn, and the device's state put back.
     *
     * @param {SpriteState} state @param {any} thread
     * @returns {Steps}
     */
    const finish = function*(state, thread){
        state.begun = false;
        try
        {
            return yield* flush(state, thread);
        }
        finally
        {
            const { saved } = state;
            state.saved = 0;
            if (saved !== 0)
            {
                yield* methodStep(thread, saved, STATEBLOCK_APPLY, []);
                yield* methodStep(thread, saved, UNKNOWN_RELEASE, []);
            }
        }
    };

    /**
     * What a begun sprite holds of the device let go undrawn: for a device lost or
     * reset, and a sprite released between Begin and End.
     *
     * @param {SpriteState} state @param {any} thread
     * @returns {Steps}
     */
    const abandon = function*(state, thread){
        state.queue = [];
        yield* release(state, thread);
        const { saved } = state;
        state.saved = 0;
        if (saved !== 0)
        {
            yield* methodStep(thread, saved, UNKNOWN_RELEASE, []);
        }
        return D3D_OK;
    };

    /**
     * SetWorldViewLH and RH: the axes that face the viewer, which are the same for
     * both hands - across the view, and up it.
     *
     * @type {import('../ole32/objects.js').ComMethod['invoke']}
     */
    const worldView = (object, [world, view])=>{
        const [w, v] = [world, view].map(at=>(at === 0 ? IDENTITY : floats(at, 16)));
        const axis = (/** @type {number} */ column)=>{
            const along = [0, 1, 2].map(row=>[0, 1, 2].reduce((sum, k)=>
                sum + w[row * 4 + k] * v[k * 4 + column], 0));
            const length = Math.hypot(...along);
            return along.map(x=>(length === 0 ? 0 : x / length));
        };
        object.state.facing = [...axis(0), ...axis(1)];
        return D3D_OK;
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const sprite = {
        id: IID_ID3DXSPRITE,
        methods: [
            objects.getDevice,
            { sig: 'HRESULT GetTransform(D3DXMATRIX *pTransform)',
                name: 'GetTransform', invoke: (object, [out])=>{
                    if (out === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    object.state.transform.forEach((/** @type {number} */ value,
                        /** @type {number} */ i)=>guest.setF32(out + i * 4, value));
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetTransform(CONST D3DXMATRIX *pTransform)',
                name: 'SetTransform', invoke: (object, [at])=>{
                    if (at === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    object.state.transform = floats(at, 16);
                    return D3D_OK;
                } },
            { sig: 'HRESULT SetWorldViewRH(CONST D3DXMATRIX *pWorld, CONST D3DXMATRIX *pView)',
                name: 'SetWorldViewRH', invoke: worldView },
            { sig: 'HRESULT SetWorldViewLH(CONST D3DXMATRIX *pWorld, CONST D3DXMATRIX *pView)',
                name: 'SetWorldViewLH', invoke: worldView },
            { sig: 'HRESULT Begin(DWORD Flags)',
                name: 'Begin', invoke: (object, [flags])=>{
                    if (object.state.begun)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    return answerWith(start(object.state, flags, host.currentThread?.()));
                } },
            { sig: 'HRESULT Draw(LPDIRECT3DTEXTURE9 pTexture, CONST RECT *pSrcRect, '
                  + 'CONST D3DXVECTOR3 *pCenter, CONST D3DXVECTOR3 *pPosition, D3DCOLOR Color)',
            name: 'Draw', invoke: (object, args)=>{
                const [texture, source, center, position] = args;
                const state = /** @type {SpriteState} */ (object.state);
                if (!state.begun || texture === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                state.queue.push({ texture, source: source === 0 ? null
                    : [0, 1, 2, 3].map(i=>guest.i32(source + i * 4)),
                center: center === 0 ? [0, 0, 0] : floats(center, 3),
                position: position === 0 ? [0, 0, 0] : floats(position, 3),
                color: args[4] >>> 0, transform: state.transform });
                return answerWith(hold(state, texture, host.currentThread?.()));
            } },
            { sig: 'HRESULT Flush()',
                name: 'Flush', invoke: object=>(object.state.begun
                    ? answerWith(flush(object.state, host.currentThread?.()))
                    : D3DERR_INVALIDCALL) },
            { sig: 'HRESULT End()',
                name: 'End', invoke: object=>(object.state.begun
                    ? answerWith(finish(object.state, host.currentThread?.()))
                    : D3DERR_INVALIDCALL) },
            { sig: 'HRESULT OnLostDevice()', name: 'OnLostDevice',
                invoke: object=>answerWith(abandon(object.state, host.currentThread?.())) },
            // A Begin before the reset is forgotten: End is refused until the next.
            { sig: 'HRESULT OnResetDevice()', name: 'OnResetDevice',
                invoke: object=>{
                    object.state.begun = false;
                    return answerWith(abandon(object.state, host.currentThread?.()));
                } },
        ],
    };

    /**
     * HRESULT D3DXCreateSprite(LPDIRECT3DDEVICE9 pDevice, LPD3DXSPRITE *ppSprite)
     *
     * @param {number[]} args
     */
    const create = ([device, out])=>objects.create(device, out, ()=>({ descriptor: sprite,
        state: fresh(0), letGo: (state, thread)=>stepped(abandon(state, thread)) }));

    return { create, start, finish, hold, sprite, objectAt: objects.objectAt,
        /** A sprite of its own for whoever draws without one: begun, filled, ended. */
        detached: fresh,
        /** @param {number} pointer */
        stateAt: pointer=>objects.objectAt(pointer)?.state ?? null };
}

/**
 * The queue in the order the flags of Begin ask for; sprites that are equal keep theirs.
 *
 * @param {Queued[]} queue @param {number} flags
 * @returns {Queued[]}
 */
function sorted(queue, flags){
    // Asked for with an order by depth, it is the second of the two.
    const byTexture = (/** @type {Queued} */ a, /** @type {Queued} */ b)=>
        (flags & SPRITE.SORT_TEXTURE ? a.texture - b.texture : 0);
    const depthOf = (/** @type {Queued} */ { position, transform: m })=>
        position[0] * m[2] + position[1] * m[6] + position[2] * m[10] + m[14];
    if (flags & (SPRITE.SORT_DEPTH_FRONTTOBACK | SPRITE.SORT_DEPTH_BACKTOFRONT))
    {
        const way = flags & SPRITE.SORT_DEPTH_FRONTTOBACK ? 1 : -1;
        return [...queue].sort((a, b)=>way * (depthOf(a) - depthOf(b)) || byTexture(a, b));
    }
    return flags & SPRITE.SORT_TEXTURE ? [...queue].sort(byTexture) : queue;
}

/**
 * Two triangles for one sprite: its corners about its centre, along the axes of a
 * billboard where it is one, at its position, through its transform.
 *
 * @param {DataView} view @param {number} at @param {Queued} one
 * @param {number[]} size  The texture's. @param {number[] | null} facing
 */
function writeQuad(view, at, one, [width, height], facing){
    const [left, top, right, bottom] = one.source ?? [0, 0, width, height];
    const m = one.transform;
    for (let k = 0; k < 6; k++)
    {
        const u = k === 1 || k === 3 || k === 4 ? right : left;
        const v = k === 2 || k >= 4 ? bottom : top;
        const dx = u - left - one.center[0];
        const dy = v - top - one.center[1];
        let x = one.position[0];
        let y = one.position[1];
        let z = one.position[2] - one.center[2];
        if (facing)
        {
            x += dx * facing[0] + dy * facing[3];
            y += dx * facing[1] + dy * facing[4];
            z += dx * facing[2] + dy * facing[5];
        }
        else
        {
            x += dx;
            y += dy;
        }
        const w = x * m[3] + y * m[7] + z * m[11] + m[15];
        const scale = w === 0 ? 1 : 1 / w;
        const o = at + k * STRIDE;
        for (let axis = 0; axis < 3; axis++)
        {
            view.setFloat32(o + axis * 4, (x * m[axis] + y * m[axis + 4] + z * m[axis + 8]
                + m[axis + 12]) * scale, true);
        }
        view.setUint32(o + 12, one.color, true);
        view.setFloat32(o + 16, u / width, true);
        view.setFloat32(o + 20, v / height, true);
    }
}
