/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { UNKNOWN_RELEASE, createDeviceCalls } from '../d3dx9/device.js';
import { struct } from '../../../system/layout.js';
import { bitsFloat } from '../../../system/floats.js';
import { BLENDED, SPRITE10 } from './sprite.js';

/**
 * ID3DX10Font's part that is Direct3D 10's: a page is a texture the shaders read and a view of
 * it, beside a staging one of the same size that the glyphs are written in, and the glyphs are
 * drawn through ID3DX10Sprite, a text's pixels the viewport's.
 */

const S_OK = 0;
const DXGI_FORMAT_R8G8B8A8_UNORM = 28;
const BIND_SHADER_RESOURCE = 8;
const USAGE_STAGING = 3;
/** D3D10_CPU_ACCESS_READ and WRITE. */
const CPU_ACCESS = 0x30000;
const MAP_READ_WRITE = 3;
const DEVICE = Object.freeze({ CopyResource: 33, RSGetViewports: 61, CreateTexture2D: 73,
    CreateShaderResourceView: 75 });
const TEXTURE = Object.freeze({ Map: 10, Unmap: 11 });
/** D3D10_TEXTURE2D_DESC, D3D10_VIEWPORT and D3D10_MAPPED_TEXTURE2D. */
const DESC_BYTES = 44;
const VIEWPORT_BYTES = 24;
const MAPPED = struct([['pData', 'ptr'], ['RowPitch', 'u32']]);

/**
 * @param {import('../d3dx9/font.js').FontHost} host
 * @param {ReturnType<typeof import('./sprite.js').createSprites10>} sprites
 * @returns {import('../d3dx9/font.js').FontPages}
 */
export function createFontPages10(host, sprites){
    const { methodStep, stepped } = createDeviceCalls(host);
    const { guest } = host;
    const heap = ()=>/** @type {NonNullable<typeof host.heap>} */ (host.heap);

    /**
     * The viewport text lies in: its corner and size, or null for none.
     *
     * @param {number} device @param {any} thread
     * @returns {Generator<any, number[] | null, any>}
     */
    const viewport = function*(device, thread){
        const at = heap().allocate(4 + VIEWPORT_BYTES);
        if (at === 0)
        {
            return null;
        }
        guest.fill(at, 0, 4 + VIEWPORT_BYTES);
        guest.set32(at, 1);
        yield* methodStep(thread, device, DEVICE.RSGetViewports, [at, at + 4]);
        const area = [guest.i32(at + 4), guest.i32(at + 8), guest.u32(at + 12), guest.u32(at + 16)];
        const some = guest.u32(at) !== 0 && area[2] !== 0 && area[3] !== 0;
        heap().free(at);
        return some ? area : null;
    };

    return {
        texture: 'ID3D10ShaderResourceView *', sprite: 'ID3DX10Sprite *', color: 'D3DXCOLOR',
        methods: [],
        *make(state, page, size, levels, scratch, thread){
            const desc = heap().allocate(DESC_BYTES);
            if (desc === 0)
            {
                return 0x8007000e;
            }
            try
            {
                for (const [name, usage, bind, cpu] of /** @type {const} */ ([
                    ['shown', 0, BIND_SHADER_RESOURCE, 0],
                    ['texture', USAGE_STAGING, 0, CPU_ACCESS]]))
                {
                    guest.set32s(desc, [size, size, levels, 1, DXGI_FORMAT_R8G8B8A8_UNORM, 1, 0,
                        usage, bind, cpu, 0]);
                    guest.setPtr(scratch, 0);
                    const made = yield* methodStep(thread, state.device, DEVICE.CreateTexture2D,
                        [desc, 0, scratch]);
                    if (made !== S_OK)
                    {
                        return made;
                    }
                    page[name] = guest.ptr(scratch);
                }
                guest.setPtr(scratch, 0);
                const answer = yield* methodStep(thread, state.device,
                    DEVICE.CreateShaderResourceView, [page.shown, 0, scratch]);
                page.view = guest.ptr(scratch);
                page.device = state.device;
                page.size = size;
                return answer;
            }
            finally
            {
                heap().free(desc);
            }
        },
        *lock(page, level, scratch, thread){
            const answer = yield* methodStep(thread, page.texture, TEXTURE.Map,
                [level, MAP_READ_WRITE, 0, scratch]);
            const M = MAPPED.at(guest.pointerSize);
            return answer === S_OK ? { bits: guest.ptr(scratch + M.pData),
                pitch: guest.u32(scratch + M.RowPitch) } : answer;
        },
        unlock: (page, level, thread)=>methodStep(thread, page.texture, TEXTURE.Unmap, [level]),
        written: (page, thread)=>methodStep(thread, page.device, DEVICE.CopyResource,
            [page.shown, page.texture]),
        view: page=>page.view,
        *draw(state, spriteAt, placed, color, thread){
            const area = placed.length === 0 ? null : yield* viewport(state.device, thread);
            if (!area)
            {
                return S_OK;
            }
            const given = spriteAt === 0 ? null : sprites.stateAt(spriteAt);
            if (spriteAt !== 0 && !given)
            {
                host.divergence?.('ID3DX10Font::DrawText', 'a sprite that is not D3DX\'s own: '
                    + 'drawn with the font\'s');
            }
            const target = given ?? (state.sprite ??= sprites.detached(state.device));
            if (!given)
            {
                yield* sprites.start(target, SPRITE10.SAVE_STATE | BLENDED, thread);
            }
            const [left, top, width, height] = area;
            const floats = color.map(bitsFloat);
            yield* sprites.add(target, placed.map(({ page, source, at })=>{
                const [u, v, right, bottom] = source;
                const [w, h] = [right - u, bottom - v];
                // A unit about the middle of where the glyph is, a pixel the viewport's.
                return { texture: page.view, slice: 0, color: floats,
                    place: [u / page.size, v / page.size], size: [w / page.size, h / page.size],
                    world: [2 * w / width, 0, 0, 0, 0, 2 * h / height, 0, 0, 0, 0, 1, 0,
                        (2 * (at[0] - left) + w) / width - 1,
                        1 - (2 * (at[1] - top) + h) / height, 0, 1] };
            }), thread);
            return given ? S_OK : yield* sprites.finish(target, thread);
        },
        letGo: async(state, thread)=>{
            await stepped((function*(){
                for (const page of state.pages)
                {
                    for (const object of [page.view, page.shown, page.texture])
                    {
                        if (object)
                        {
                            yield* methodStep(thread, object, UNKNOWN_RELEASE, []);
                        }
                    }
                }
                return state.sprite ? yield* sprites.letGo(state.sprite, thread) : S_OK;
            })());
        },
    };
}
