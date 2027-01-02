/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pixels of D3DX's textures, read and written by the crate beside (`lib.rs`): a level of any
 * format into the working form, BGRA, and back, a level halved and a level picked at another size.
 * Bytes of the run's memory are worked on where they lie; others through a place of the call's.
 */

import { pixelBytes } from '../../media/internal/encoded-image.js';
import { FMT, layoutOf } from '../d3dx9/formats.js';
import { commandsOf } from './commands.js';

/** @typedef {import('./commands.js').Run} Run */
/** @typedef {import('./commands.js').Commands} Commands */
/** @typedef {import('../../media/internal/encoded-image.js').PixelTarget} PixelTarget */
/** @typedef {{ format: number, width: number, height: number }} Level */

/** D3DX_FILTER_BOX, and the kind of a 2D texture, as the crate takes them. */
const BOX = 5;
const PLANE = 3;

/** One for the commands of a run. @type {WeakMap<Commands, ReturnType<typeof createTexels>>} */
const made = new WeakMap();

/** The texels of a run's textures. @param {Run | undefined} run */
export function texelsOf(run){
    const commands = commandsOf(run);
    const known = made.get(commands) ?? createTexels(commands);
    made.set(commands, known);
    return known;
}

/** @param {Commands} commands */
function createTexels(commands){
    const { f, words } = commands;
    /**
     * A level in another format, or picked at another size: rows apart by their pitch.
     *
     * @param {Uint8Array} data @param {Level} from @param {number} pitch
     * @param {Uint8Array} out @param {Level} to @param {number} stride
     * @param {Uint8Array} [palette]  P8's 256 entries, PALETTEENTRY order (r, g, b, flags).
     */
    const transfer = (data, from, pitch, out, to, stride, palette)=>{
        const { rowBytes } = layoutOf(to.format, to.width, to.height);
        commands.begin(f.TEXELS);
        commands.read(f.src, data);
        commands.write(out, stride !== rowBytes);
        palette && commands.read(f.palette, palette);
        words[f.from] = from.format;
        words[f.to] = to.format;
        words[f.columns] = from.width;
        words[f.rows] = from.height;
        words[f.pitch] = pitch;
        words[f.stride] = stride;
        words[f.width] = to.width;
        words[f.height] = to.height;
        commands.done(`a level of format ${from.format} into ${to.format}`);
        return out;
    };

    return {
        transfer,
        dispose: commands.dispose,
        /**
         * A level, its rows packed, in the working form.
         *
         * @param {number} format @param {Uint8Array} data @param {number} width
         * @param {number} height @param {PixelTarget} [target] @param {Uint8Array} [palette]
         */
        decode(format, data, width, height, target, palette){
            const { rowBytes, rows } = layoutOf(format, width, height);
            if (data.length < rowBytes * rows)
            {
                throw new Error(`a ${width}x${height} level of format ${format} in ${
                    data.length} bytes`);
            }
            return transfer(data, { format, width, height }, rowBytes,
                pixelBytes(width * height * 4, target), { format: FMT.A8R8G8B8, width, height },
                width * 4, palette);
        },
        /**
         * A level in the working form, encoded into `format`, its rows packed.
         *
         * @param {number} format @param {Uint8Array} bgra @param {number} width
         * @param {number} height @param {PixelTarget} [target]
         */
        encode(format, bgra, width, height, target){
            const { rowBytes, rows } = layoutOf(format, width, height);
            return transfer(bgra, { format: FMT.A8R8G8B8, width, height }, width * 4,
                pixelBytes(rowBytes * rows, target), { format, width, height }, rowBytes);
        },
        /**
         * The level stretched to another size, each texel the one its centre falls on.
         *
         * @param {Uint8Array} bgra @param {number} width @param {number} height
         * @param {number} toWidth @param {number} toHeight @param {PixelTarget} [target]
         */
        resample: (bgra, width, height, toWidth, toHeight, target)=>transfer(bgra,
            { format: FMT.A8R8G8B8, width, height }, width * 4,
            pixelBytes(toWidth * toHeight * 4, target),
            { format: FMT.A8R8G8B8, width: toWidth, height: toHeight }, toWidth * 4),
        /**
         * The next smaller level: each texel the average of the two by two it covers, the edge
         * repeated where a side is odd (D3DX_FILTER_BOX). It may go over the start of its source.
         *
         * @param {Uint8Array} bgra @param {number} width @param {number} height
         * @param {PixelTarget} [target]
         */
        halve(bgra, width, height, target){
            const w = Math.max(1, width >> 1);
            const h = Math.max(1, height >> 1);
            const out = pixelBytes(w * h * 4, target);
            if (width === 1 && height === 1)
            {
                // The last level there is: nothing is below it.
                out.set(bgra.subarray(0, 4));
                return out;
            }
            commands.begin(f.FILTER);
            commands.read(f.src, bgra);
            commands.write(out);
            words[f.kind] = PLANE;
            words[f.mode] = BOX;
            words[f.from] = FMT.A8R8G8B8;
            words[f.columns] = width;
            words[f.rows] = height;
            words[f.pitch] = width * 4;
            words[f.levels] = 2;
            commands.done('a level halved');
            return out;
        },
    };
}
