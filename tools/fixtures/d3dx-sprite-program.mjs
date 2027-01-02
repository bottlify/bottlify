/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs that draw with D3DX 9's ID3DXSprite and ID3DXFont as a game draws its interface, one
 * picture each, and then compare the device's state with what it was before: a bar along the
 * bottom is green where all of it is the same, and red where it is not, its blue telling how many
 * words from the end the first difference is. For `tools/gates/d3dx-sprite-gate.mjs`.
 */

import { IDIRECT3D9_SLOTS, IDIRECT3DDEVICE9_SLOTS, IDIRECT3DTEXTURE9_SLOTS } from
    '../../modules/core/src/layers/graphics/d3d9/interfaces.js';
import { callProgram, le } from './call-program.mjs';

export const WIDTH = 640;
export const HEIGHT = 480;
/** The bar's first row, and where a picture's own part ends. */
export const BAR = 464;
/** A texture's side. */
const SIDE = 32;

const WS_POPUP_VISIBLE = 0x90000000;
const WHITE = 0xffffffff;
/** ID3DXSprite's and ID3DXFont's methods. */
const SPRITE = { SetTransform: 5, Begin: 8, Draw: 9, Flush: 10, End: 11 };
const DRAW_TEXT_A = 14;
/** D3DXSPRITE_*. */
const FLAG = { KEEP_STATE: 1, KEEP_RENDERSTATE: 2, BLEND: 16, BY_TEXTURE: 32, NEAR_FIRST: 64,
    FAR_FIRST: 128 };

/** @param {number} value */
const floatBits = value=>new Uint32Array(new Float32Array([value]).buffer)[0];
/** @param {number[]} values */
const floats = values=>values.flatMap(value=>le(floatBits(value), 4));
/** @param {number[]} values */
const words = values=>values.flatMap(value=>le(value, 4));
/** @param {string} said */
const text = said=>[...Buffer.from(said), 0];
/** @param {readonly (readonly [string, number, string?])[]} slots @param {string} name */
const slotIn = (slots, name)=>3 + slots.findIndex(([entry])=>entry === name);

/**
 * A picture whose every texel is its own, an eighth of them clear and a half of them half so.
 *
 * @param {number} seed
 */
const texels = seed=>Array.from({ length: SIDE * SIDE }, (_, i)=>{
    const [x, y] = [i % SIDE, Math.floor(i / SIDE)];
    const alpha = (x >> 2) + (y >> 2) & 7;
    return ((alpha === 0 ? 0 : alpha < 5 ? 0x80 : 0xff) << 24 | (x * 8 ^ seed) << 16
        | (y * 8) << 8 | (x * y + seed & 0xff)) >>> 0;
});

/** A 2D transform. @param {number} turn  degrees @param {number} across @param {number} down
 * @param {number} x @param {number} y */
const transform = (turn, across, down, x, y)=>{
    const [sine, cosine] = [Math.sin(turn * Math.PI / 180), Math.cos(turn * Math.PI / 180)];
    return [across * cosine, across * sine, 0, 0, -down * sine, down * cosine, 0, 0,
        0, 0, 1, 0, x, y, 0, 1];
};

/**
 * @typedef {{ texture?: 'first' | 'second', rect?: number[], centre?: number[], at?: number[],
 *     colour?: number, matrix?: number[], flush?: boolean }} Draw
 * @typedef {{ flags: number, draws: Draw[] }} Scene  One Begin to End.
 * @typedef {{ say: string, rect: number[], format: number, colour: number, sprite?: boolean }}
 *     Line
 */

/** What an interface calls by default: whole and part, at whole and broken places.
 * @type {Scene[]} */
const USUAL = [
    { flags: FLAG.BLEND, draws: [{ at: [10, 10, 0] }, { at: [60, 10, 0], texture: 'second' },
        { at: [110.5, 10.25, 0] }, { at: [160.3, 10.7, 0.5] },
        { at: [230, 30, 0], rect: [8, 4, 24, 28], centre: [8, 12, 0], colour: 0x80ff8040 },
        { at: [270, 10, 0], rect: [0, 0, 16, 32], colour: 0xff8080ff }] },
    { flags: 0, draws: [{ at: [310, 10, 0] }, { at: [360.5, 10.5, 0], colour: 0xff80ff80 }] },
    { flags: FLAG.BLEND, draws: [{ at: [420, 10, 0] }, { at: [436, 18, 0], texture: 'second' },
        { at: [444, 26, 0], colour: 0xc0ffffff }] },
    { flags: FLAG.BLEND, draws: [{ matrix: transform(0, 1, 1, 10, 60) }, { at: [40, 4, 0] },
        { matrix: transform(0, 2, 1.5, 100, 60) }, { at: [5, 5, 0] },
        { matrix: transform(30, 1, 1, 240, 80), centre: [16, 16, 0] },
        { matrix: transform(-45, 1.5, 0.75, 320, 90), at: [3, 2, 0], rect: [4, 4, 28, 20] },
        { matrix: transform(90, 1, 1, 420, 70), at: [0.5, 0.5, 0] }] },
];

/** The flags that order sprites and that leave the device as it is. @type {Scene[]} */
const ORDERED = [
    ...[FLAG.BY_TEXTURE, FLAG.NEAR_FIRST, FLAG.FAR_FIRST].map((flag, row)=>({
        flags: FLAG.BLEND | flag, draws: [0.8, 0.2, 0.5, 0.2].map((depth, i)=>(
            /** @type {Draw} */ ({ texture: i % 2 === 0 ? 'first' : 'second',
                at: [20 + i * 12, 20 + row * 60 + i * 8, depth] }))) })),
    { flags: FLAG.BLEND | FLAG.KEEP_RENDERSTATE, draws: [{ at: [150, 20, 0] },
        { at: [166, 30, 0], texture: 'second' }] },
    { flags: FLAG.BLEND, draws: [{ at: [220, 20, 0], flush: true }, { at: [232, 28, 0] }] },
    { flags: FLAG.BLEND, draws: Array.from({ length: 300 }, (_, i)=>({
        at: [150 + i % 30 * 15, 100 + Math.floor(i / 30) * 33, 0],
        rect: [i % 16, i % 8, i % 16 + 14, i % 8 + 24] })) },
];

/** DT_*: to the left, the middle, the right, the lines broken and not cut. */
const [LEFT, CENTRE, RIGHT, MIDDLE, BREAK, SINGLE, WHOLE] = [0, 1, 2, 4, 0x10, 0x20, 0x100];
/** @type {Line[]} */
const LINES = [
    { say: 'Score 01234', rect: [10, 10, 300, 40], format: LEFT, colour: WHITE },
    { say: 'Score 01234', rect: [310, 10, 630, 40], format: LEFT, colour: WHITE, sprite: true },
    { say: 'in the middle', rect: [10, 50, 300, 90], format: CENTRE | MIDDLE | SINGLE,
        colour: 0xffffff00 },
    { say: 'in the middle', rect: [310, 50, 630, 90], format: CENTRE | MIDDLE | SINGLE,
        colour: 0xffffff00, sprite: true },
    { say: 'to the right, AWAY', rect: [10, 100, 300, 130], format: RIGHT, colour: 0xff80ffff },
    { say: 'a longer line that is broken where a word ends and goes on below it',
        rect: [10, 140, 200, 300], format: BREAK, colour: 0xffc0c0c0 },
    { say: 'cut at the side of what it is given', rect: [310, 100, 400, 130], format: SINGLE,
        colour: WHITE },
    { say: 'and not cut at the side', rect: [310, 140, 340, 170], format: SINGLE | WHOLE,
        colour: 0x80ffffff, sprite: true },
];

/** What of the device is compared: render states, a stage's, a sampler's, and the matrices. */
const RENDER_STATES = [7, 8, 9, 14, 15, 16, 19, 20, 22, 23, 24, 25, 26, 27, 28, 29, 34, 35, 36, 37,
    38, 48, 52, 53, 54, 55, 56, 57, 58, 59, 60, 128, 129, 130, 131, 132, 133, 134, 135, 136, 137,
    139, 141, 142, 143, 145, 146, 147, 148, 151, 152, 154, 155, 156, 157, 161, 162, 165, 166, 167,
    168, 171, 174, 175, 181, 185, 194, 195, 206, 207, 208, 209];
const STAGE_STATES = [1, 2, 3, 4, 5, 6, 11, 24, 26, 27, 28];
const SAMPLER_STATES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
const TRANSFORMS = [2, 3, 16, 256];
/** One word each: the texture, the FVF, the two shaders, the vertices and the indices. */
const ONE_WORD = ['GetTexture', 'GetFVF', 'GetVertexShader', 'GetPixelShader',
    'GetVertexDeclaration', 'GetIndices'];
const STATE_WORDS = RENDER_STATES.length + 2 * STAGE_STATES.length + SAMPLER_STATES.length
    + TRANSFORMS.length * 16 + ONE_WORD.length + 3;

/** The programs by name. @type {Record<string, { scenes: Scene[], lines: Line[] }>} */
export const PICTURES = {
    usual: { scenes: USUAL, lines: [] },
    ordered: { scenes: ORDERED, lines: [] },
    text: { scenes: [], lines: LINES },
};

/** @param {{ scenes: Scene[], lines: Line[] }} picture @returns {Uint8Array} */
export function spriteProgram({ scenes, lines }){
    /** What the calls point at, by its bytes. @type {Record<string, number[]>} */
    const shown = {};
    /** @param {number[]} bytes */
    const placed = bytes=>{
        const name = `shown${Object.keys(shown).length}`;
        shown[name] = bytes;
        return name;
    };
    const drawn = scenes.map(({ flags, draws })=>({ flags, draws: draws.map(draw=>({ ...draw,
        rectAt: draw.rect && placed(words(draw.rect)),
        centreAt: draw.centre && placed(floats(draw.centre)),
        placeAt: draw.at && placed(floats(draw.at)),
        matrixAt: draw.matrix && placed(floats(draw.matrix)) })) }));
    const written = lines.map(line=>({ ...line, sayAt: placed(text(line.say)),
        rectAt: placed(words(line.rect)) }));
    return callProgram({
        bits: 32,
        room: 0x10000,
        imports: {
            'KERNEL32.dll': ['Sleep'],
            'USER32.dll': ['CreateWindowExA', 'UpdateWindow'],
            'D3D9.dll': ['Direct3DCreate9'],
            'd3dx9_43.dll': ['D3DXCreateSprite', 'D3DXCreateFontA'],
        },
        cells: [],
        variables: ['window', 'direct3d', 'device', 'sprite', 'font', 'first', 'second', 'colour'],
        data: {
            className: text('STATIC'),
            face: text('Arial'),
            // 640x480 X8R8G8B8, one back buffer, DISCARD, in a window.
            present: words([WIDTH, HEIGHT, 22, 1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0]),
            locked: words([0, 0]),
            texels0: words(texels(0)),
            texels1: words(texels(0x5a)),
            bar: words([0, BAR, WIDTH, HEIGHT]),
            view: floats(transform(10, 1, 2, 3, 4)),
            before: new Array(STATE_WORDS * 4).fill(0),
            after: new Array(STATE_WORDS * 4).fill(0),
            ...shown,
        },
        routines: {},
        main: p=>{
            /** @param {string} name @param {import('./call-program.mjs').Arg[]} args */
            const device = (name, ...args)=>
                p.method('device', slotIn(IDIRECT3DDEVICE9_SLOTS, name), ...args);
            /** @param {string | undefined} name */
            const at = name=>(name ? p.at(name) : 0);
            p.call('CreateWindowExA', 0, p.at('className'), p.at('className'), WS_POPUP_VISIBLE,
                0, 0, WIDTH, HEIGHT, 0, 0, 0, 0);
            p.keep('window');
            p.call('UpdateWindow', { of: 'window' });
            p.call('Direct3DCreate9', 32);
            p.keep('direct3d');
            p.method('direct3d', slotIn(IDIRECT3D9_SLOTS, 'CreateDevice'), 0, 1, { of: 'window' },
                0x20, p.at('present'), p.at('device'));
            ['first', 'second'].forEach((name, i)=>{
                device('CreateTexture', SIDE, SIDE, 1, 0, 21, 1, p.at(name), 0);
                p.method(name, slotIn(IDIRECT3DTEXTURE9_SLOTS, 'LockRect'), 0, p.at('locked'), 0,
                    0);
                // cld; mov esi, texels; mov edi, [locked.pBits]; mov ecx, count; rep movsd
                p.bytes.push(0xfc, 0xbe, ...le(p.at(`texels${i}`), 4), 0x8b, 0x3d,
                    ...le(p.at('locked') + 4, 4), 0xb9, ...le(SIDE * SIDE, 4), 0xf3, 0xa5);
                p.method(name, slotIn(IDIRECT3DTEXTURE9_SLOTS, 'UnlockRect'), 0);
            });
            p.call('D3DXCreateSprite', { of: 'device' }, p.at('sprite'));
            lines.length > 0 && p.call('D3DXCreateFontA', { of: 'device' }, 24, 0, 400, 1, 0, 1, 0,
                4, 0, p.at('face'), p.at('font'));
            // A state that is nobody's default, for End to bring back.
            for (const [state, value] of [[7, 0], [22, 2], [24, 0x42], [60, 0x12345678],
                [137, 0], [19, 6], [20, 9]])
            {
                device('SetRenderState', state, value);
            }
            device('SetSamplerState', 0, 1, 3);
            device('SetSamplerState', 0, 5, 1);
            device('SetTextureStageState', 0, 1, 7);
            device('SetTransform', 2, p.at('view'));
            device('SetFVF', 0x44);
            device('SetTexture', 0, { of: 'second' });
            device('Clear', 0, 0, 1, 0xff204060, floatBits(1), 0);
            device('BeginScene');
            stateInto(p, device, 'before');
            for (const { flags, draws } of drawn)
            {
                p.method('sprite', SPRITE.Begin, flags);
                for (const draw of draws)
                {
                    draw.matrixAt && p.method('sprite', SPRITE.SetTransform, at(draw.matrixAt));
                    p.method('sprite', SPRITE.Draw, { of: draw.texture ?? 'first' },
                        at(draw.rectAt), at(draw.centreAt), at(draw.placeAt),
                        draw.colour ?? WHITE);
                    draw.flush && p.method('sprite', SPRITE.Flush);
                }
                p.method('sprite', SPRITE.End);
            }
            for (const line of written)
            {
                line.sprite && p.method('sprite', SPRITE.Begin, FLAG.BLEND);
                p.method('font', DRAW_TEXT_A, line.sprite ? { of: 'sprite' } : 0, at(line.sayAt),
                    0xffffffff, at(line.rectAt), line.format, line.colour);
                line.sprite && p.method('sprite', SPRITE.End);
            }
            stateInto(p, device, 'after');
            // mov esi, before; mov edi, after; mov ecx, count; xor eax, eax; repe cmpsd;
            // mov eax, red and what is left; jne over; mov eax, green; over: mov [colour], eax
            p.bytes.push(0xfc, 0xbe, ...le(p.at('before'), 4), 0xbf, ...le(p.at('after'), 4),
                0xb9, ...le(STATE_WORDS, 4), 0x31, 0xc0, 0xf3, 0xa7,
                0x8d, 0x81, ...le(0xffff0001, 4), 0x75, 0x05, 0xb8, ...le(0xff00ff00, 4),
                0xa3, ...le(p.at('colour'), 4));
            device('Clear', 1, p.at('bar'), 1, { of: 'colour' }, floatBits(1), 0);
            device('EndScene');
            device('Present', 0, 0, 0, 0);
            p.call('Sleep', 0x7fffffff);
        },
    });
}

/**
 * The device's state written into a row of words.
 *
 * @param {import('./call-program.mjs').Writer} p
 * @param {(name: string, ...args: import('./call-program.mjs').Arg[]) => void} device
 * @param {string} into
 */
function stateInto(p, device, into){
    let next = p.at(into);
    const room = (count = 1)=>{
        const at = next;
        next += count * 4;
        return at;
    };
    RENDER_STATES.forEach(state=>device('GetRenderState', state, room()));
    for (const stage of [0, 1])
    {
        STAGE_STATES.forEach(state=>device('GetTextureStageState', stage, state, room()));
    }
    SAMPLER_STATES.forEach(state=>device('GetSamplerState', 0, state, room()));
    TRANSFORMS.forEach(state=>device('GetTransform', state, room(16)));
    ONE_WORD.forEach(name=>device(name, ...name === 'GetTexture' ? [0] : [], room()));
    device('GetStreamSource', 0, room(), room(), room());
}
