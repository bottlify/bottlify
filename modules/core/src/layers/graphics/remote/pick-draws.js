/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which draws painted a pixel (`app.debug.pick`): one frame is taken apart as it is drawn, the
 * place read out of every colour target after each draw into it. Done to the device, so it says
 * it of every renderer alike. In a diagnostics build only.
 *
 * cold: a person asks for a frame.
 */

import { fromHalf } from '../../../system/floats.js';

const [RENDER_ATTACHMENT, COPIED_FROM] = [0x10, 0x01];
/** GPUBufferUsage: read by a map, copied from, copied to. */
const [MAP_READ, COPY_SRC, COPY_DST] = [0x01, 0x04, 0x08];
/** Bytes a texel read has, the widest format's, and how many a frame may have. */
const [SHOT, SHOTS] = [16, 65536];
/** How long the next two frames are waited for. */
const PATIENCE_MS = 10_000;
const PACKED = Object.freeze({ rg11b10ufloat: (/** @type {number} */ w)=>
    [(w & 0x7ff) << 4, (w >>> 11 & 0x7ff) << 4, w >>> 22 << 5].map(fromHalf),
rgb10a2unorm: (/** @type {number} */ w)=>[w & 1023, w >>> 10 & 1023, w >>> 20 & 1023, w >>> 30] });

/**
 * A texel's channels, red first, as text: a NaN is not lost on the way to a page. A normalised
 * one is the whole number it is stored as.
 *
 * @param {string} format @param {DataView} at @returns {string}
 */
export function texelText(format, at){
    const packed = /** @type {any} */ (PACKED)[format];
    if (packed)
    {
        return packed(at.getUint32(0, true)).join(' ');
    }
    const parts = /^([rgba]+)(8|16|32)([a-z]+)/.exec(format);
    return parts ? channelsText(parts, at) : `0x${at.getUint32(0, true).toString(16)}`;
}

/** The same of a format whose channels are alike. @param {RegExpExecArray} parts its name's:
 * channels, bits, kind @param {DataView} at @returns {string} */
function channelsText(parts, at){
    const [, names, bits, kind] = parts;
    const bytes = Number(bits) / 8;
    const signed = kind === 'snorm' || kind === 'sint';
    const read = kind !== 'float' ? `get${signed ? 'Int' : 'Uint'}${bits}`
        : bytes === 4 ? 'getFloat32' : 'getUint16';
    const values = [...names].map((_, i)=>{
        const value = /** @type {any} */ (at)[read](i * bytes, true);
        return kind === 'float' && bytes === 2 ? fromHalf(value) : value;
    });
    return [...'rgba'].filter(name=>names.includes(name))
        .map(name=>values[names.indexOf(name)]).join(' ');
}

/**
 * @typedef {{ texture: any, level: number, layer: number }} Seen  what a view shows
 * @typedef {{ key: string, at: number, format: string, target: string, pass: string,
 *     what: string, pipeline: string }} Shot
 * @typedef {{ pass: string, what: string, pipeline: string, target: string, from: string,
 *     to: string }} Painted
 * @typedef {{ x?: number, y?: number, place: number[] | null, pixel: number[], shots: Shot[],
 *     unread: Set<string>, done: (made: Promise<any>) => void }} Asked
 */

/**
 * @param {any} device  its textures and encoders are made through this from now on
 * @returns {{ pick: (x?: number, y?: number) => Promise<{ x: number, y: number,
 *     painted: Painted[], unread: string[] }>,
 *     presented: (surface: { width: number, height: number }) => void }}
 *     `pick` takes the next whole frame; `presented` is told of each, once it is submitted
 */
export function pickDraws(device){
    /** @type {WeakMap<object, Seen>} */
    const seen = new WeakMap();
    /** @type {WeakMap<object, number>} */
    const numbers = new WeakMap();
    let numbered = 0;
    /** @type {Asked | null} */
    let asked = null;
    /** Where the texels are copied to: never mapped, so a late submit of a frame finds it free.
     * @type {any} */
    let room = null;

    const makeTexture = device.createTexture.bind(device);
    device.createTexture = (/** @type {any} */ descriptor)=>{
        const texture = makeTexture(descriptor);
        if (descriptor.usage & RENDER_ATTACHMENT)
        {
            const view = texture.createView.bind(texture);
            texture.createView = (/** @type {any} */ how)=>{
                const made = view(how);
                seen.set(made, { texture, level: how?.baseMipLevel ?? 0,
                    layer: how?.baseArrayLayer ?? 0 });
                return made;
            };
        }
        return texture;
    };

    /** @param {any} texture */
    const nameOf = texture=>{
        numbers.has(texture) || numbers.set(texture, ++numbered);
        return `#${numbers.get(texture)} ${texture.label || 'target'} ${texture.format} `
            + `${texture.width}x${texture.height}`;
    };

    /**
     * The place of a colour attachment, one drawn with several samples where it resolves to.
     *
     * @param {any} attachment @param {Asked} now
     */
    const placeOf = (attachment, now)=>{
        const one = attachment && seen.get(attachment.resolveTarget ?? attachment.view);
        if (!one)
        {
            attachment && now.unread.add('a target made before the engine watched');
            return null;
        }
        const { texture, level } = one;
        const layer = attachment.depthSlice ?? one.layer;
        const target = nameOf(texture) + (level ? ` level ${level}` : '')
            + (layer ? ` layer ${layer}` : '');
        if (texture.sampleCount > 1 || !(texture.usage & COPIED_FROM))
        {
            now.unread.add(target);
            return null;
        }
        const [u, v] = /** @type {number[]} */ (now.place);
        const along = (/** @type {number} */ share, /** @type {number} */ size)=>
            Math.floor(share * Math.max(1, size >> level));
        return { target, format: texture.format, from: { texture, mipLevel: level,
            origin: [along(u, texture.width), along(v, texture.height), layer] } };
    };

    /**
     * A pass ended and begun again around each draw, what was set in it set again.
     *
     * @param {any} encoder @param {any} descriptor @param {Asked} now
     */
    const watched = (encoder, descriptor, now)=>{
        const places = descriptor.colorAttachments.map((/** @type {any} */ one)=>
            placeOf(one, now));
        if (!places.some(Boolean))
        {
            return encoder.beginRenderPass(descriptor);
        }
        const depth = descriptor.depthStencilAttachment;
        const kept = { ...descriptor,
            colorAttachments: descriptor.colorAttachments.map((/** @type {any} */ one)=>
                one && { ...one, storeOp: 'store' }),
            ...depth && { depthStencilAttachment: { ...depth,
                ...depth.depthStoreOp && { depthStoreOp: 'store' },
                ...depth.stencilStoreOp && { stencilStoreOp: 'store' } } } };
        const again = { ...kept, timestampWrites: undefined,
            colorAttachments: kept.colorAttachments.map((/** @type {any} */ one)=>
                one && { ...one, loadOp: 'load' }),
            ...depth && { depthStencilAttachment: { ...kept.depthStencilAttachment,
                ...depth.depthLoadOp && { depthLoadOp: 'load' },
                ...depth.stencilLoadOp && { stencilLoadOp: 'load' } } } };
        const pass = descriptor.label ?? '';
        const cleared = descriptor.colorAttachments.some((/** @type {any} */ one)=>
            one?.loadOp === 'clear');
        /** @type {Map<string, any[]>} */
        const state = new Map();
        let pipeline = '';
        /** The draws of the occlusion query open, which a pass may not end in.
         * @type {string[] | null} */
        let counted = null;
        let real = encoder.beginRenderPass(kept);
        /** @param {string} what */
        const shoot = what=>{
            real.end();
            for (const place of places)
            {
                if (place && now.shots.length < SHOTS)
                {
                    const at = now.shots.length * SHOT;
                    encoder.copyTextureToBuffer(place.from, { buffer: room, offset: at },
                        [1, 1, 1]);
                    now.shots.push({ key: place.target, at, format: place.format,
                        target: place.target, pass, what, pipeline });
                }
                else if (place)
                {
                    now.unread.add(`draws past the ${SHOTS}th texel read`);
                }
            }
            real = encoder.beginRenderPass(again);
            state.forEach((args, name)=>real[name.split(' ')[0]](...args));
        };
        shoot(cleared ? 'the clear' : 'a copy, a compute pass or a write before this pass');
        /** @param {string} name @param {any[]} args */
        const call = (name, args)=>{
            if (name.startsWith('set'))
            {
                // The caller fills its lists again: what is kept is its own.
                const own = name !== 'setBindGroup' || args.length < 4 ? args
                    : [args[0], args[1], args[2].subarray(args[3], args[3] + args[4])];
                state.set(/^set(BindGroup|VertexBuffer)$/.test(name) ? `${name} ${args[0]}` : name,
                    own.map(one=>(Array.isArray(one) || ArrayBuffer.isView(one)
                        ? /** @type {any} */ (one).slice() : one)));
                pipeline = name === 'setPipeline' ? args[0].label ?? '' : pipeline;
            }
            real[name](...args);
            if (name === 'beginOcclusionQuery')
            {
                counted = [];
            }
            const what = `${name} ${args.filter(one=>typeof one === 'number').join()}`;
            if (/^(draw|executeBundles)/.test(name))
            {
                counted ? counted.push(what) : shoot(what);
            }
            if (name === 'endOcclusionQuery')
            {
                const draws = counted ?? [];
                counted = null;
                draws.length && shoot(draws.join('; '));
            }
        };
        return new Proxy({}, { get: (_, /** @type {string} */ name)=>
            (/** @type {any[]} */ ...args)=>call(name, args) });
    };

    const makeEncoder = device.createCommandEncoder.bind(device);
    device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
        const encoder = makeEncoder(descriptor);
        return asked === null ? encoder : new Proxy(encoder, { get(_, name){
            if (name === 'beginRenderPass')
            {
                return (/** @type {any} */ pass)=>(asked?.place ? watched(encoder, pass, asked)
                    : encoder.beginRenderPass(pass));
            }
            const own = encoder[name];
            return typeof own === 'function' ? own.bind(encoder) : own;
        } });
    };

    /** The draws that changed the place, from the texels read. @param {Asked} now */
    const answer = async now=>{
        const { shots, unread } = now;
        const size = Math.max(SHOT, shots.length * SHOT);
        const read = device.createBuffer({ label: 'picked', size, usage: MAP_READ | COPY_DST });
        const encoder = makeEncoder();
        encoder.copyBufferToBuffer(room, 0, read, 0, size);
        device.queue.submit([encoder.finish()]);
        await read.mapAsync(1);
        const bytes = read.getMappedRange();
        /** @type {Map<string, string>} */
        const last = new Map();
        /** @type {Painted[]} */
        const painted = [];
        for (const { key, at, format, target, pass, what, pipeline } of shots)
        {
            const to = texelText(format, new DataView(bytes, at, SHOT));
            const from = last.get(key);
            last.set(key, to);
            if (from !== undefined && from !== to)
            {
                painted.push({ pass, what, pipeline, target, from, to });
            }
        }
        read.destroy();
        return { x: now.pixel[0], y: now.pixel[1], painted, unread: [...unread] };
    };

    /** Asks for the next whole frame. @param {number | undefined} x @param {number | undefined} y */
    const ask = (x, y)=>{
        room ??= device.createBuffer({ label: 'picked texels', size: SHOT * SHOTS,
            usage: COPY_SRC | COPY_DST });
        return new Promise((resolve, reject)=>{
            const late = setTimeout(()=>{
                asked = null;
                reject(new Error('pick: no two frames were shown in ten seconds'));
            }, PATIENCE_MS);
            asked = { x, y, place: null, pixel: [], shots: [], unread: new Set(), done(made){
                clearTimeout(late);
                resolve(made);
            } };
        });
    };

    return {
        pick: async(x, y)=>{
            if (asked)
            {
                throw new Error('pick: a frame is being taken apart already');
            }
            return await ask(x, y);
        },
        presented({ width, height }){
            if (asked === null)
            {
                return;
            }
            if (asked.place)
            {
                const now = asked;
                asked = null;
                now.done(answer(now));
                return;
            }
            const { x = width >> 1, y = height >> 1 } = asked;
            asked.pixel = [x, y];
            asked.place = [(x + 0.5) / width, (y + 0.5) / height];
        },
    };
}
