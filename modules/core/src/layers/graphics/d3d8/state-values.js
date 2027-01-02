/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The structures a device's state is set with - a light, a material, a viewport - copied into
 * what the device holds: a program sets them for every model it draws, so a value set again is
 * written over the one before rather than made anew.
 */

import { viewportState } from '../webgpu/internal/viewport.js';

/**
 * @typedef {{ r: number, g: number, b: number, a: number }} Colour
 * @typedef {{ x: number, y: number, z: number }} Vector
 * @typedef {{ Diffuse: Colour, Ambient: Colour, Specular: Colour, Emissive: Colour,
 *     Power: number }} Material
 * @typedef {{ Type: number, Diffuse: Colour, Specular: Colour, Ambient: Colour,
 *     Position: Vector, Direction: Vector, Range: number, Falloff: number,
 *     Attenuation0: number, Attenuation1: number, Attenuation2: number, Theta: number,
 *     Phi: number, Legacy?: boolean }} Light
 */

const colour = ()=>({ r: 0, g: 0, b: 0, a: 0 });
const vector = ()=>({ x: 0, y: 0, z: 0 });

/** @returns {Material} */
export const blankMaterial = ()=>({ Diffuse: colour(), Ambient: colour(), Specular: colour(),
    Emissive: colour(), Power: 0 });

/** @returns {Light} */
export const blankLight = ()=>({ Type: 0, Diffuse: colour(), Specular: colour(),
    Ambient: colour(), Position: vector(), Direction: vector(), Range: 0, Falloff: 0,
    Attenuation0: 0, Attenuation1: 0, Attenuation2: 0, Theta: 0, Phi: 0 });

/** @param {Colour} into @param {Colour} from */
const writeColour = (into, from)=>{
    into.r = from.r;
    into.g = from.g;
    into.b = from.b;
    into.a = from.a;
};

/** @param {Vector} into @param {Vector} from */
const writeVector = (into, from)=>{
    into.x = from.x;
    into.y = from.y;
    into.z = from.z;
};

/** `Object.is`, which would box each number handed to it. @param {number} a @param {number} b */
const same = (a, b)=>(a === b ? a !== 0 || 1 / a === 1 / b
    : Number.isNaN(a) && Number.isNaN(b));

/** @param {Colour} a @param {Colour} b */
const sameColour = (a, b)=>same(a.r, b.r) && same(a.g, b.g) && same(a.b, b.b) && same(a.a, b.a);

/** @param {Material} into @param {Material} from @returns {Material} `into` */
export function writeMaterial(into, from){
    writeColour(into.Diffuse, from.Diffuse);
    writeColour(into.Ambient, from.Ambient);
    writeColour(into.Specular, from.Specular);
    writeColour(into.Emissive, from.Emissive);
    into.Power = from.Power;
    return into;
}

/** @param {Material} from */
export const copyMaterial = from=>writeMaterial(blankMaterial(), from);

/** @param {Material} a @param {Material} b */
export const sameMaterial = (a, b)=>sameColour(a.Diffuse, b.Diffuse)
    && sameColour(a.Ambient, b.Ambient) && sameColour(a.Specular, b.Specular)
    && sameColour(a.Emissive, b.Emissive) && same(a.Power, b.Power);

/** @param {Light} into @param {Light} from @returns {Light} `into` */
export function writeLight(into, from){
    into.Type = from.Type;
    writeColour(into.Diffuse, from.Diffuse);
    writeColour(into.Specular, from.Specular);
    writeColour(into.Ambient, from.Ambient);
    writeVector(into.Position, from.Position);
    writeVector(into.Direction, from.Direction);
    into.Range = from.Range;
    into.Falloff = from.Falloff;
    into.Attenuation0 = from.Attenuation0;
    into.Attenuation1 = from.Attenuation1;
    into.Attenuation2 = from.Attenuation2;
    into.Theta = from.Theta;
    into.Phi = from.Phi;
    if (into.Legacy !== from.Legacy)
    {
        into.Legacy = from.Legacy;
    }
    return into;
}

/**
 * Whether two lights hold the same values, field for field: a zero's sign and
 * not-a-number compared as `Object.is` compares them, so a light set again
 * with what it holds is told apart from one that reads back differently.
 *
 * @param {Light} a @param {Light} b
 */
export const sameLight = (a, b)=>a.Type === b.Type && sameColour(a.Diffuse, b.Diffuse)
    && sameColour(a.Specular, b.Specular) && sameColour(a.Ambient, b.Ambient)
    && same(a.Position.x, b.Position.x) && same(a.Position.y, b.Position.y)
    && same(a.Position.z, b.Position.z) && same(a.Direction.x, b.Direction.x)
    && same(a.Direction.y, b.Direction.y) && same(a.Direction.z, b.Direction.z)
    && same(a.Range, b.Range) && same(a.Falloff, b.Falloff)
    && same(a.Attenuation0, b.Attenuation0) && same(a.Attenuation1, b.Attenuation1)
    && same(a.Attenuation2, b.Attenuation2) && same(a.Theta, b.Theta)
    && same(a.Phi, b.Phi) && (a.Legacy === true) === (b.Legacy === true);

/** @param {Light} from */
export const copyLight = from=>writeLight(blankLight(), from);

const depthFloats = new Float32Array(2);
const depthBits = new Uint32Array(depthFloats.buffer);

/**
 * The depth range's words as the program gave them, in `depthBits`. A float taken through a
 * number loses a signalling NaN's bits, and GetViewport answers the words the program set.
 *
 * @param {{ MinZ?: number, MaxZ?: number, MinZWord?: number, MaxZWord?: number }} value
 */
const readDepthWords = value=>{
    depthFloats[0] = value.MinZ ?? 0;
    depthFloats[1] = value.MaxZ ?? 1;
    depthBits[0] = value.MinZWord ?? depthBits[0];
    depthBits[1] = value.MaxZWord ?? depthBits[1];
};

/**
 * @param {Parameters<typeof readDepthWords>[0]} value @returns {[number, number]}
 */
export function depthWordsOf(value){
    readDepthWords(value);
    return [depthBits[0], depthBits[1]];
}

/** How many viewports a device keeps: more than a program goes between in a frame. */
const VIEWPORTS_KEPT = 16;

/**
 * The viewports a device was set, made once each while it goes on being set: a renderer names
 * a state by the viewport it holds, so one is never written into.
 *
 * @returns {(value: { X: number, Y: number, Width: number, Height: number, MinZ?: number,
 *     MaxZ?: number, MinZWord?: number, MaxZWord?: number })
 *     => import('../webgpu/contract.js').ViewportState}
 */
export function createViewports(){
    /** @type {import('../webgpu/contract.js').ViewportState[]} */
    const kept = [];
    let next = 0;
    return value=>{
        readDepthWords(value);
        for (let at = 0; at < kept.length; at++)
        {
            const { rect, depthWords } = kept[at];
            if (rect.x === value.X && rect.y === value.Y && rect.width === value.Width
                && rect.height === value.Height && depthWords?.[0] === depthBits[0]
                && depthWords[1] === depthBits[1] && same(rect.minDepth, value.MinZ ?? 0)
                && same(rect.maxDepth, value.MaxZ ?? 1))
            {
                return kept[at];
            }
        }
        const made = viewportState({ x: value.X, y: value.Y, width: value.Width,
            height: value.Height, minDepth: value.MinZ, maxDepth: value.MaxZ });
        made.depthWords = [depthBits[0], depthBits[1]];
        kept[next] = made;
        next = (next + 1) % VIEWPORTS_KEPT;
        return made;
    };
}

/**
 * Whether a viewport is the one a device was set (`createViewports`): one a target gave it
 * has no words of its own.
 *
 * @param {import('../webgpu/contract.js').ViewportState} held
 * @param {import('../webgpu/contract.js').ViewportState} given
 */
export function sameViewport(held, given){
    if (held === given)
    {
        return true;
    }
    const a = held.rect;
    const b = given.rect;
    if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height)
    {
        return false;
    }
    const words = held.depthWords ?? depthWordsOf({ MinZ: a.minDepth, MaxZ: a.maxDepth });
    return words[0] === given.depthWords?.[0] && words[1] === given.depthWords[1];
}

/** Whether a clip plane is the one held, as floats. @param {ArrayLike<number>} held
 * @param {ArrayLike<number>} plane */
export const samePlane = (held, plane)=>Object.is(held[0], Math.fround(plane[0]))
    && Object.is(held[1], Math.fround(plane[1])) && Object.is(held[2], Math.fround(plane[2]))
    && Object.is(held[3], Math.fround(plane[3]));

/**
 * The value a light's enable flag reads back as once it has been enabled. Not
 * one: the flag is written as a boolean and read back as this.
 */
export const LIGHT_ENABLED = 128;

/**
 * GetViewport's answer: the viewport, and the depth range's words beside it
 * for whoever writes it out to the program.
 *
 * @param {import('../webgpu/contract.js').ViewportState} state
 * @param {{ viewport?: any, depthWords?: [number, number] }} out
 */
export function answerViewport(state, out){
    const rect = state.rect;
    out.viewport = { X: rect.x, Y: rect.y, Width: rect.width, Height: rect.height,
        MinZ: rect.minDepth, MaxZ: rect.maxDepth };
    out.depthWords = state.depthWords
        ?? depthWordsOf({ MinZ: rect.minDepth, MaxZ: rect.maxDepth });
}
