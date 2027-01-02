/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DX10Sprite: textured rectangles of a unit's size, each through a matrix of its own and the
 * sprite's view and projection, queued between Begin and End or drawn at once.
 *
 * A sprite is drawn under the blend, depth and rasterizer states the program has set, as D3DX
 * draws it: what it sets itself is the input assembler's, the shaders and the first sampler and
 * resource of the pixel shader's, and D3DX10_SPRITE_SAVE_STATE puts those back at End (Wine's
 * d3dx10 test says which). The corners are transformed here, so no constant buffer is needed.
 */

import { writeRecords } from '../../../system/records.js';
import { struct } from '../../../system/layout.js';
import { UNKNOWN_ADDREF, UNKNOWN_RELEASE, createDeviceCalls } from '../d3dx9/device.js';
import { createDeviceObjects } from '../d3dx9/device-object.js';
import { SPRITE_SHADERS } from './sprite-shaders.js';

const IID_ID3DX10SPRITE = '{BA0B762D-8D28-43EC-B9DC-2F84443B0614}';

const S_OK = 0;
const E_FAIL = 0x80004005;
const E_OUTOFMEMORY = 0x8007000e;

/** D3DX10_SPRITE_FLAG. */
export const SPRITE10 = Object.freeze({ SORT_TEXTURE: 1, SORT_DEPTH_BACK_TO_FRONT: 2,
    SORT_DEPTH_FRONT_TO_BACK: 4, SAVE_STATE: 8, ADDREF_TEXTURES: 0x10 });
/** A flag of ours, past D3DX's: drawn by its alpha, for a font that has no sprite given. */
export const BLENDED = 0x10000;

/** ID3D10Device's methods used here, by vtable slot. */
const DEVICE = Object.freeze({ PSSetShaderResources: 4, PSSetShader: 5, PSSetSamplers: 6,
    VSSetShader: 7, Draw: 9, IASetInputLayout: 11, IASetVertexBuffers: 12, GSSetShader: 17,
    IASetPrimitiveTopology: 18, OMSetBlendState: 25, CreateBuffer: 71, CreateInputLayout: 78,
    CreateVertexShader: 79, CreatePixelShader: 82, CreateBlendState: 83, CreateSamplerState: 86 });

/**
 * What Begin keeps and End puts back, as the getter's slot, the setter's and how the two are
 * called: one pointer, a list of one from the first slot on, or a number.
 *
 * @type {readonly (readonly [number, number, 'pointer' | 'list' | 'number'])[]}
 */
const KEPT = Object.freeze([[50, 18, 'number'], [45, 11, 'pointer'], [43, 7, 'pointer'],
    [49, 17, 'pointer'], [41, 5, 'pointer'], [42, 6, 'list'], [40, 4, 'list'], [44, 10, 'list'],
    [48, 16, 'list']]);
/** The vertex shader's first constant buffer, kept by the versions to 40. */
const KEPT_TO_40 = Object.freeze(/** @type {const} */ ([39, 3, 'list']));
const IA_GET_VERTEX_BUFFERS = 46;
const OM_GET_BLEND_STATE = 57;

const BUFFER = Object.freeze({ Map: 10, Unmap: 11 });
const VIEW_GET_DESC = 8;
const MAP_WRITE_DISCARD = 4;
const TRIANGLE_LIST = 4;
/** D3D10_SRV_DIMENSION_TEXTURE2DARRAY. */
const TEXTURE2DARRAY = 5;

/** A corner: position, place in the texture with its slice, colour. */
const STRIDE = 44;
const QUAD = 6 * STRIDE;
/** The sprites a vertex buffer holds when D3DX10CreateSprite is given no number. */
const DEFAULT_SPRITES = 4096;

/** D3DX10_SPRITE. */
const SPRITE_DESC = struct([['matWorld', 'f32', 16], ['TexCoord', 'f32', 2], ['TexSize', 'f32', 2],
    ['ColorModulate', 'f32', 4], ['pTexture', 'ptr'], ['TextureIndex', 'u32']]);
/** D3D10_INPUT_ELEMENT_DESC. */
const INPUT_ELEMENT = struct([['SemanticName', 'ptr'], ['SemanticIndex', 'u32'], ['Format', 'u32'],
    ['InputSlot', 'u32'], ['AlignedByteOffset', 'u32'], ['InputSlotClass', 'u32'],
    ['InstanceDataStepRate', 'u32']]);
/** The corner's elements: name, DXGI_FORMAT, offset. */
const ELEMENTS = Object.freeze(/** @type {const} */ ([['POSITION', 2, 0], ['TEXCOORD', 6, 16],
    ['COLOR', 2, 28]]));
/** D3D10_SAMPLER_DESC: linear, clamped, every level. */
const SAMPLER = Object.freeze([0x15, 3, 3, 3, 0, 1, 1, 0, 0, 0, 0, 0, 0x7f7fffff]);
/** D3D10_BLEND_DESC's words but the write masks: by the source's alpha. */
const BY_ALPHA = Object.freeze([0, 1, 0, 0, 0, 0, 0, 0, 0, 5, 6, 1, 2, 6, 1]);
/** What calls are asked with at most: a description, or nine pointers. */
const ROOM = 128;

const IDENTITY = Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);

/** @typedef {import('../d3dx9/device.js').Steps} Steps */

/**
 * One sprite as it is drawn: `texture` a shader resource view or 0, `world` its matrix.
 *
 * @typedef {{ texture: number, world: number[], place: number[], size: number[],
 *     color: number[], slice: number }} Queued
 */

/**
 * `most`: sprites in a vertex buffer at most, and `room` in the one there is; `made`: the objects
 * it draws with, none before the first draw; `saved`: the steps that put the state back.
 *
 * @typedef {{ device: number, most: number, view: number[], projection: number[],
 *     queue: Queued[], held: number[], begun: boolean, flags: number,
 *     made: Record<string, number> | null, room: number,
 *     saved: ((thread: any) => Steps) | null }} SpriteState
 */

/** @param {number} device @param {number} [most] @returns {SpriteState} */
const fresh = (device, most = 0)=>({ device, most: most === 0 ? DEFAULT_SPRITES : most,
    view: [...IDENTITY], projection: [...IDENTITY], queue: [], held: [], begun: false, flags: 0,
    made: null, room: 0, saved: null });

/** @param {readonly number[]} a @param {readonly number[]} b */
const product = (a, b)=>Array.from({ length: 16 }, (_, i)=>[0, 1, 2, 3].reduce((sum, k)=>
    sum + a[(i & 12) + k] * b[k * 4 + (i & 3)], 0));

/**
 * @param {import('../d3dx9/device-object.js').DeviceObjectHost} host
 * @param {number} version  the library's: which constant buffers End puts back
 */
export function createSprites10(host, version){
    const { answerWith, methodStep, stepped } = createDeviceCalls(host);
    const objects = createDeviceObjects(host);
    const { guest } = host;
    const pointer = guest.pointerSize;
    const heap = ()=>/** @type {NonNullable<typeof host.heap>} */ (host.heap);

    /**
     * Steps with room in the guest for what they ask with, given back after them.
     *
     * @param {number} bytes @param {(at: number) => Steps} use
     * @returns {Steps}
     */
    const withRoom = function*(bytes, use){
        const at = heap().allocate(bytes);
        if (at === 0)
        {
            return E_OUTOFMEMORY;
        }
        try
        {
            return yield* use(at);
        }
        finally
        {
            heap().free(at);
        }
    };

    /**
     * An object of the device's made, kept by its name with those that let go with the sprite.
     *
     * @param {SpriteState} state @param {string} name @param {number} slot
     * @param {number[]} args  The create's, but the pointer out. @param {any} thread
     * @returns {Steps}
     */
    const make = (state, name, slot, args, thread)=>withRoom(pointer, function*(out){
        guest.setPtr(out, 0);
        const answer = yield* methodStep(thread, state.device, slot, [...args, out]);
        if (answer === S_OK)
        {
            (state.made ??= {})[name] = guest.ptr(out);
        }
        return answer;
    });

    /**
     * A shader of the library's made.
     *
     * @param {SpriteState} state @param {keyof typeof SPRITE_SHADERS} name
     * @param {number} slot @param {any} thread
     */
    const shader = (state, name, slot, thread)=>{
        const bytes = SPRITE_SHADERS[name];
        return withRoom(bytes.length, at=>{
            guest.setBytes(at, bytes);
            return make(state, name, slot, [at, bytes.length], thread);
        });
    };

    /**
     * The input layout, by the vertex shader's own signature.
     *
     * @param {SpriteState} state @param {any} thread
     */
    const layout = (state, thread)=>{
        const E = INPUT_ELEMENT.at(pointer);
        const names = ELEMENTS.reduce((sum, [name])=>sum + name.length + 1, 0);
        const bytes = SPRITE_SHADERS.VERTEX;
        return withRoom(ELEMENTS.length * E.SIZE + bytes.length + names, at=>{
            const code = at + ELEMENTS.length * E.SIZE;
            guest.setBytes(code, bytes);
            let text = code + bytes.length;
            ELEMENTS.forEach(([name, format, offset], i)=>{
                const element = at + i * E.SIZE;
                guest.fill(element, 0, E.SIZE);
                guest.writeAnsi(text, name, name.length + 1);
                guest.setPtr(element + E.SemanticName, text);
                guest.set32(element + E.Format, format);
                guest.set32(element + E.AlignedByteOffset, offset);
                text += name.length + 1;
            });
            return make(state, 'layout', DEVICE.CreateInputLayout, [at, ELEMENTS.length, code,
                bytes.length], thread);
        });
    };

    /**
     * An object made from a description of words.
     *
     * @param {SpriteState} state @param {string} name @param {number} slot
     * @param {readonly number[]} words @param {any} thread
     */
    const described = (state, name, slot, words, thread)=>withRoom(words.length * 4, at=>{
        guest.set32s(at, [...words]);
        return make(state, name, slot, [at], thread);
    });

    /**
     * What the sprite draws with, made before its first draw.
     *
     * @param {SpriteState} state @param {any} thread
     * @returns {Steps}
     */
    const prepare = function*(state, thread){
        for (const [name, step] of /** @type {[string, () => Steps][]} */ ([
            ['VERTEX', ()=>shader(state, 'VERTEX', DEVICE.CreateVertexShader, thread)],
            ['TEXTURE', ()=>shader(state, 'TEXTURE', DEVICE.CreatePixelShader, thread)],
            ['SLICE', ()=>shader(state, 'SLICE', DEVICE.CreatePixelShader, thread)],
            ['layout', ()=>layout(state, thread)],
            ['sampler', ()=>described(state, 'sampler', DEVICE.CreateSamplerState, SAMPLER,
                thread)],
            // All four channels written, of each of the eight targets.
            ...state.flags & BLENDED ? [['blend', ()=>described(state, 'blend',
                DEVICE.CreateBlendState, [...BY_ALPHA, 0x0f0f0f0f, 0x0f0f0f0f], thread)]] : []]))
        {
            const answer = state.made?.[name] ? S_OK : yield* step();
            if (answer !== S_OK)
            {
                return answer;
            }
        }
        return S_OK;
    };

    /**
     * A vertex buffer with room for that many sprites, or the most it may have.
     *
     * @param {SpriteState} state @param {number} count @param {any} thread
     * @returns {Steps}
     */
    const grow = function*(state, count, thread){
        const wanted = Math.min(state.most, 2 ** Math.ceil(Math.log2(Math.max(count, 16))));
        if (state.room >= wanted)
        {
            return S_OK;
        }
        const before = state.made?.vertices ?? 0;
        // Dynamic, a vertex buffer, written by the processor.
        const answer = yield* withRoom(20, at=>{
            guest.set32s(at, [wanted * QUAD, 2, 1, 0x10000, 0]);
            return make(state, 'vertices', DEVICE.CreateBuffer, [at, 0], thread);
        });
        if (answer === S_OK)
        {
            state.room = wanted;
            if (before !== 0)
            {
                yield* methodStep(thread, before, UNKNOWN_RELEASE, []);
            }
        }
        return answer;
    };

    /**
     * A setter of a list given one thing at its first slot.
     *
     * @param {SpriteState} state @param {number} slot @param {number} value
     * @param {number} room @param {any} thread
     */
    const setOne = (state, slot, value, room, thread)=>{
        guest.setPtr(room, value);
        return methodStep(thread, state.device, slot, [0, 1, room]);
    };

    /** @param {SpriteState} state @param {number} room @param {any} thread @returns {Steps} */
    const bind = function*(state, room, thread){
        const { device } = state;
        const made = /** @type {Record<string, number>} */ (state.made);
        yield* methodStep(thread, device, DEVICE.IASetPrimitiveTopology, [TRIANGLE_LIST]);
        yield* methodStep(thread, device, DEVICE.IASetInputLayout, [made.layout]);
        yield* methodStep(thread, device, DEVICE.VSSetShader, [made.VERTEX]);
        yield* methodStep(thread, device, DEVICE.GSSetShader, [0]);
        yield* setOne(state, DEVICE.PSSetSamplers, made.sampler, room, thread);
        guest.setPtr(room, made.vertices);
        guest.set32s(room + pointer, [STRIDE, 0]);
        yield* methodStep(thread, device, DEVICE.IASetVertexBuffers,
            [0, 1, room, room + pointer, room + pointer + 4]);
        if (state.flags & BLENDED)
        {
            yield* methodStep(thread, device, DEVICE.OMSetBlendState, [made.blend, 0, 0xffffffff]);
        }
        return S_OK;
    };

    /**
     * Sprites drawn, a draw for each run of one texture, as many at once as the buffer holds.
     *
     * @param {SpriteState} state @param {Queued[]} sprites @param {any} thread
     * @returns {Steps}
     */
    const drawn = function*(state, sprites, thread){
        for (const step of [()=>prepare(state, thread), ()=>grow(state, sprites.length, thread)])
        {
            const answer = yield* step();
            if (answer !== S_OK)
            {
                return answer;
            }
        }
        const through = product(state.view, state.projection);
        return yield* withRoom(ROOM, function*(room){
            const made = /** @type {Record<string, number>} */ (state.made);
            yield* bind(state, room, thread);
            /** Which pixel shader a view takes. @type {Map<number, number>} */
            const shaders = new Map([[0, made.TEXTURE]]);
            for (let from = 0; from < sprites.length; from += state.room)
            {
                const part = sprites.slice(from, from + state.room);
                const mapped = yield* methodStep(thread, made.vertices, BUFFER.Map,
                    [MAP_WRITE_DISCARD, 0, room]);
                if (mapped !== S_OK)
                {
                    return mapped;
                }
                writeRecords(guest, guest.ptr(room), part.length * QUAD, (bytes, offset)=>{
                    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
                    for (let at = 0; at < bytes.length; at += QUAD)
                    {
                        writeQuad(view, at, part[(offset + at) / QUAD], through);
                    }
                }, QUAD);
                yield* methodStep(thread, made.vertices, BUFFER.Unmap, []);
                for (let first = 0; first < part.length;)
                {
                    const { texture } = part[first];
                    let end = first;
                    while (end < part.length && part[end].texture === texture)
                    {
                        end++;
                    }
                    if (!shaders.has(texture))
                    {
                        yield* methodStep(thread, texture, VIEW_GET_DESC, [room]);
                        shaders.set(texture, guest.u32(room + 4) === TEXTURE2DARRAY ? made.SLICE
                            : made.TEXTURE);
                    }
                    yield* methodStep(thread, state.device, DEVICE.PSSetShader,
                        [shaders.get(texture) ?? made.TEXTURE]);
                    yield* setOne(state, DEVICE.PSSetShaderResources, texture, room, thread);
                    yield* methodStep(thread, state.device, DEVICE.Draw,
                        [(end - first) * 6, first * 6]);
                    first = end;
                }
            }
            return S_OK;
        });
    };

    /** The queue drawn in the order the flags ask for, and its references given up. */
    const flush = function*(/** @type {SpriteState} */ state, /** @type {any} */ thread){
        const queue = sorted(state.queue, state.flags, state.view);
        state.queue = [];
        const answer = queue.length === 0 ? S_OK : yield* drawn(state, queue, thread);
        yield* release(state, thread);
        return answer;
    };

    /** @param {SpriteState} state @param {any} thread @returns {Steps} */
    const release = function*(state, thread){
        const held = state.held;
        state.held = [];
        for (const texture of held)
        {
            yield* methodStep(thread, texture, UNKNOWN_RELEASE, []);
        }
        return S_OK;
    };

    /**
     * The device's state a sprite changes, kept: answers the steps that put it back and give up
     * the references the getters took.
     *
     * @param {SpriteState} state @param {any} thread
     * @returns {Generator<any, ((thread: any) => Steps) | null, any>}  Null for no room.
     */
    const keep = function*(state, thread){
        const { device } = state;
        /** @type {{ slot: number, how: string, value: number, more: number[] }[]} */
        const kept = [];
        const room = heap().allocate(ROOM);
        if (room === 0)
        {
            return null;
        }
        for (const [getter, slot, how] of version <= 40 ? [...KEPT, KEPT_TO_40] : KEPT)
        {
            guest.setPtr(room, 0);
            yield* methodStep(thread, device, getter, how === 'list' ? [0, 1, room] : [room]);
            kept.push({ slot, how, value: how === 'number' ? guest.u32(room) : guest.ptr(room),
                more: [] });
        }
        guest.setPtr(room, 0);
        yield* methodStep(thread, device, IA_GET_VERTEX_BUFFERS, [0, 1, room, room + pointer,
            room + pointer + 4]);
        kept.push({ slot: DEVICE.IASetVertexBuffers, how: 'vertices', value: guest.ptr(room),
            more: [guest.u32(room + pointer), guest.u32(room + pointer + 4)] });
        if (state.flags & BLENDED)
        {
            guest.setPtr(room, 0);
            yield* methodStep(thread, device, OM_GET_BLEND_STATE, [room, room + 8, room + 24]);
            kept.push({ slot: DEVICE.OMSetBlendState, how: 'blend', value: guest.ptr(room),
                more: [0, 1, 2, 3, 4].map(i=>guest.u32(room + 8 + i * 4)) });
        }
        heap().free(room);
        return after=>withRoom(ROOM, function*(at){
            for (const { slot, how, value, more } of kept)
            {
                guest.setPtr(at, value);
                guest.set32s(at + 8, more);
                yield* methodStep(after, device, slot, how === 'list' ? [0, 1, at]
                    : how === 'vertices' ? [0, 1, at, at + 8, at + 12]
                        : how === 'blend' ? [value, at + 8, more[4]] : [value]);
                if (how !== 'number' && value !== 0)
                {
                    yield* methodStep(after, value, UNKNOWN_RELEASE, []);
                }
            }
            return S_OK;
        });
    };

    /** @param {SpriteState} state @param {number} flags @param {any} thread @returns {Steps} */
    const start = function*(state, flags, thread){
        state.flags = flags;
        state.saved = flags & SPRITE10.SAVE_STATE ? yield* keep(state, thread) : null;
        state.begun = state.saved !== null || !(flags & SPRITE10.SAVE_STATE);
        return state.begun ? S_OK : E_OUTOFMEMORY;
    };

    /** @param {SpriteState} state @param {any} thread @returns {Steps} */
    const finish = function*(state, thread){
        state.begun = false;
        const answer = yield* flush(state, thread);
        const { saved } = state;
        state.saved = null;
        if (saved)
        {
            yield* saved(thread);
        }
        return answer;
    };

    /** @param {SpriteState} state @param {Queued[]} sprites @param {any} thread */
    const add = function*(state, sprites, thread){
        state.queue.push(...sprites);
        if (state.flags & SPRITE10.ADDREF_TEXTURES)
        {
            for (const { texture } of sprites)
            {
                if (texture !== 0)
                {
                    state.held.push(texture);
                    yield* methodStep(thread, texture, UNKNOWN_ADDREF, []);
                }
            }
        }
        return S_OK;
    };

    /** The program's sprites. @param {number} at @param {number} count @param {number} stride */
    const spritesAt = (at, count, stride)=>{
        const L = SPRITE_DESC.at(pointer);
        /** @param {number} from @param {number} n @returns {number[]} */
        const floats = (from, n)=>guest.f32s(from, n, new Array(n));
        return Array.from({ length: count }, (_, i)=>{
            const one = at + i * stride;
            return { world: floats(one + L.matWorld, 16), place: floats(one + L.TexCoord, 2),
                size: floats(one + L.TexSize, 2), color: floats(one + L.ColorModulate, 4),
                texture: guest.ptr(one + L.pTexture), slice: guest.u32(one + L.TextureIndex) };
        });
    };

    /** What a sprite has of the device let go: for the last Release, begun or not. */
    const letGo = function*(/** @type {SpriteState} */ state, /** @type {any} */ thread){
        yield* release(state, thread);
        const made = Object.values(state.made ?? {});
        state.made = null;
        for (const object of made)
        {
            yield* methodStep(thread, object, UNKNOWN_RELEASE, []);
        }
        if (state.saved)
        {
            yield* state.saved(thread);
        }
        return S_OK;
    };

    /** The getter and setter of a matrix. @param {string} name @param {'view' | 'projection'} key */
    const transform = (name, key)=>/** @type {import('../ole32/objects.js').ComMethod[]} */ ([
        { sig: `HRESULT Get${name}Transform(D3DXMATRIX *p${name}Transform)`,
            name: `Get${name}Transform`, invoke: (object, [out])=>{
                if (out === 0)
                {
                    return E_FAIL;
                }
                object.state[key].forEach((/** @type {number} */ value, /** @type {number} */ i)=>
                    guest.setF32(out + i * 4, value));
                return S_OK;
            } },
        { sig: `HRESULT Set${name}Transform(D3DXMATRIX *p${name}Transform)`,
            name: `Set${name}Transform`, invoke: (object, [at])=>{
                if (at === 0)
                {
                    return E_FAIL;
                }
                object.state[key] = guest.f32s(at, 16, new Array(16));
                return S_OK;
            } }]);

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const sprite = {
        id: IID_ID3DX10SPRITE,
        methods: [
            { sig: 'HRESULT Begin(UINT flags)', name: 'Begin', invoke: (object, [flags])=>(
                object.state.begun ? E_FAIL
                    : answerWith(start(object.state, flags & 0x1f, host.currentThread?.()))) },
            { sig: 'HRESULT DrawSpritesBuffered(D3DX10_SPRITE *pSprites, UINT cSprites)',
                name: 'DrawSpritesBuffered', invoke: (object, [at, count])=>(
                    !object.state.begun || at === 0 || count === 0 ? E_FAIL
                        : answerWith(add(object.state, spritesAt(at, count,
                            SPRITE_DESC.at(pointer).SIZE), host.currentThread?.()))) },
            { sig: 'HRESULT Flush()', name: 'Flush', invoke: object=>(object.state.begun
                ? answerWith(flush(object.state, host.currentThread?.())) : E_FAIL) },
            { sig: 'HRESULT DrawSpritesImmediate(D3DX10_SPRITE *pSprites, UINT cSprites, '
                + 'UINT cbSprite, UINT flags)',
            name: 'DrawSpritesImmediate', invoke: (object, [at, count, stride])=>(
                at === 0 || count === 0 ? E_FAIL : answerWith(drawn(object.state, spritesAt(at,
                    count, stride || SPRITE_DESC.at(pointer).SIZE),
                host.currentThread?.()))) },
            { sig: 'HRESULT End()', name: 'End', invoke: object=>(object.state.begun
                ? answerWith(finish(object.state, host.currentThread?.())) : E_FAIL) },
            ...transform('View', 'view'),
            ...transform('Projection', 'projection'),
            { sig: 'HRESULT GetDevice(ID3D10Device **ppDevice)', name: 'GetDevice',
                invoke: (object, args)=>(args[0] === 0 ? E_FAIL
                    : /** @type {Function} */ (objects.getDevice.invoke)(object, args)) },
        ],
    };

    return { start, finish, add, letGo, sprite,
        /** HRESULT D3DX10CreateSprite(ID3D10Device*, UINT cDeviceBufferSize, ID3DX10Sprite**) */
        create: (/** @type {number[]} */ [device, most, out])=>objects.create(device, out, ()=>({
            descriptor: sprite, state: fresh(0, most),
            letGo: (state, thread)=>stepped(letGo(state, thread)) })),
        /** A sprite of a font's own, for text drawn with none. */
        detached: fresh,
        /** @param {number} at */
        stateAt: at=>objects.objectAt(at)?.state ?? null };
}

/**
 * The queue in the order asked for, by depth first; equals as they were queued.
 *
 * @param {Queued[]} queue @param {number} flags @param {number[]} view
 */
function sorted(queue, flags, view){
    const byTexture = (/** @type {Queued} */ a, /** @type {Queued} */ b)=>
        (flags & SPRITE10.SORT_TEXTURE ? a.texture - b.texture : 0);
    const way = flags & SPRITE10.SORT_DEPTH_BACK_TO_FRONT ? -1
        : flags & SPRITE10.SORT_DEPTH_FRONT_TO_BACK ? 1 : 0;
    if (way === 0)
    {
        return flags & SPRITE10.SORT_TEXTURE ? [...queue].sort(byTexture) : queue;
    }
    // How far along the view's axis its middle lies.
    const depthOf = (/** @type {Queued} */ { world: m })=>
        m[12] * view[2] + m[13] * view[6] + m[14] * view[10] + view[14];
    return [...queue].sort((a, b)=>way * (depthOf(a) - depthOf(b)) || byTexture(a, b));
}

/**
 * Two triangles for a sprite: a unit about the middle, its top edge the texture's.
 *
 * @param {DataView} view @param {number} at @param {Queued} one
 * @param {number[]} through  The view and the projection.
 */
function writeQuad(view, at, one, through){
    const m = product(one.world, through);
    for (let k = 0; k < 6; k++)
    {
        const right = k === 1 || k === 3 || k === 4 ? 1 : 0;
        const below = k === 2 || k >= 4 ? 1 : 0;
        const [x, y] = [right - 0.5, 0.5 - below];
        const o = at + k * STRIDE;
        for (let axis = 0; axis < 4; axis++)
        {
            view.setFloat32(o + axis * 4, x * m[axis] + y * m[axis + 4] + m[axis + 12], true);
            view.setFloat32(o + 28 + axis * 4, one.color[axis], true);
        }
        view.setFloat32(o + 16, one.place[0] + right * one.size[0], true);
        view.setFloat32(o + 20, one.place[1] + below * one.size[1], true);
        view.setFloat32(o + 24, one.slice, true);
    }
}
