/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pixels WIC and GDI+ work on, by the crate beside (`lib.rs`): a row in another format, a row
 * of a picture made another size or turned, and the colours a picture is cut to. Who renders
 * (`windowscodecs/sources.js`, `gdiplus/image.js`) keeps the order of the rows and where they lie.
 */

import { FORMATS, putRow, rowBytes } from '../windowscodecs/formats.js';
import { commandsOf } from './commands.js';

/** @typedef {import('./commands.js').Commands} Commands */
/** @typedef {import('./commands.js').Bytes} Bytes */
/** @typedef {import('../windowscodecs/formats.js').PixelFormat} PixelFormat */

/** The number the crate knows a format by. @type {Map<PixelFormat, number>} */
const NUMBERS = new Map(FORMATS.map((format, at)=>[format, at + 1]));
/** @param {PixelFormat} format */
const numberOf = format=>/** @type {number} */ (NUMBERS.get(format));
/** WICBitmapTransformFlipHorizontal. */
const MIRRORED = 8;
/** 32bppBGRA's number, and the colours a palette may have. */
const BGRA = 17;
const MOST_COLOURS = 256;
/** Any mode of WIC's but the nearest: the crate averages by area in all of them. */
const AREA = 1;

/** What each value of eight bits is in linear light, for a grey is made of that, and a format of
 * floats holds it: the sRGB curve is the cost of both. */
const LINEAR = new Uint8Array(Float64Array.from({ length: 256 }, (_, at)=>{
    const value = at / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}).buffer);

/** One for the commands of a run. @type {WeakMap<Commands, ReturnType<typeof createRows>>} */
const made = new WeakMap();

/** The pixels of a run's pictures. @param {import('./commands.js').Run | undefined} run */
export function rowsOf(run){
    const commands = commandsOf(run);
    const known = made.get(commands) ?? createRows(commands);
    made.set(commands, known);
    return known;
}

/** @param {Commands} commands */
function createRows(commands){
    const { f, words } = commands;
    /** A call that gives one row of a format. @param {number} operation @param {PixelFormat} format
     * @param {Bytes} row @param {number} columns @param {number} x @param {number} width
     * @param {Uint8Array} into */
    const rowOf = (operation, format, row, columns, x, width, into)=>{
        commands.begin(operation);
        commands.read(f.src, row);
        commands.write(into);
        words[f.from] = words[f.to] = numberOf(format);
        words[f.columns] = columns;
        words[f.rows] = 1;
        words[f.pitch] = words[f.stride] = Math.max(row.byteLength, into.length);
        words[f.x] = x;
        words[f.width] = width;
        words[f.height] = 1;
        words[f.size] = into.length;
    };
    return {
        /**
         * A row of one format in another.
         *
         * @param {PixelFormat} from @param {PixelFormat} to @param {Bytes} row
         * @param {number} width @param {ArrayLike<number> | null} fromPalette
         * @param {ArrayLike<number> | null} toPalette @param {Uint8Array} into
         */
        convert(from, to, row, width, fromPalette, toPalette, into){
            const length = rowBytes(to, width);
            if (from === to)
            {
                putRow(into, 0, row, length);
                return into;
            }
            rowOf(f.WIC_CONVERT, from, row, width, 0, width, into);
            words[f.to] = numberOf(to);
            if (fromPalette && from.indexed)
            {
                commands.readWords(f.palette, fromPalette);
                words[f.entries] = fromPalette.length;
            }
            if (!from.linear && (to.linear || to.channels === 1 && !to.indexed))
            {
                commands.read(f.table, LINEAR);
            }
            if (toPalette && to.indexed)
            {
                commands.readWords(f.table, toPalette);
                words[f.count] = toPalette.length;
            }
            commands.done(`a row of ${from.name} in ${to.name}`);
            return into;
        },
        /**
         * Part of a row made another length, each pixel the one its centre falls on.
         *
         * @param {PixelFormat} format @param {Bytes} row @param {number} columns
         * @param {number} toColumns @param {number} x @param {number} width
         * @param {Uint8Array} into
         */
        pick(format, row, columns, toColumns, x, width, into){
            rowOf(f.WIC_SCALE, format, row, columns, x, width, into);
            words[f.scaled_width] = toColumns;
            words[f.scaled_height] = 1;
            commands.done(`a row of ${format.name} picked`);
        },
        /**
         * Part of a row of a picture made another size, each pixel the average of the area it
         * covers, by how much of each pixel that is and by its alpha.
         *
         * @param {PixelFormat} format @param {Bytes} rows  the source's rows the target's
         *     reaches, or more @param {number} first  which of them is the first
         * @param {number} pitch @param {{ width: number, height: number }} source
         * @param {{ width: number, height: number }} target @param {number} x @param {number} y
         * @param {number} width @param {Uint8Array} into
         */
        average(format, rows, first, pitch, source, target, x, y, width, into){
            rowOf(f.WIC_SCALE, format, rows, source.width, x, width, into);
            words[f.rows] = source.height;
            words[f.pitch] = pitch;
            words[f.offset] = first;
            words[f.y] = y;
            words[f.scaled_width] = target.width;
            words[f.scaled_height] = target.height;
            words[f.mode] = AREA;
            commands.done(`a row of ${format.name} averaged`);
        },
        /** Part of a row as it is. @param {PixelFormat} format @param {Bytes} row
         * @param {number} columns @param {number} x @param {number} width
         * @param {Uint8Array} into */
        part(format, row, columns, x, width, into){
            rowOf(f.WIC_FLIP, format, row, columns, x, width, into);
            commands.done(`part of a row of ${format.name}`);
        },
        /** Part of a row, its last pixel first. @param {PixelFormat} format @param {Bytes} row
         * @param {number} columns @param {number} x  of the row mirrored @param {number} width
         * @param {Uint8Array} into */
        mirror(format, row, columns, x, width, into){
            rowOf(f.WIC_FLIP, format, row, columns, x, width, into);
            words[f.mode] = MIRRORED;
            commands.done(`a row of ${format.name} mirrored`);
        },
        /**
         * Rows of a picture turned, as WICBitmapTransformOptions says.
         *
         * @param {PixelFormat} format @param {Bytes} plane  the picture whole
         * @param {number} pitch @param {{ width: number, height: number }} source
         * @param {number} options @param {{ x: number, y: number, width: number,
         *     height: number }} rect  of the picture turned @param {Uint8Array} into
         */
        turn(format, plane, pitch, source, options, rect, into){
            rowOf(f.WIC_FLIP, format, plane, source.width, rect.x, rect.width, into);
            words[f.rows] = source.height;
            words[f.pitch] = pitch;
            words[f.stride] = rowBytes(format, rect.width);
            words[f.y] = rect.y;
            words[f.height] = rect.height;
            words[f.mode] = options;
            commands.done(`a picture of ${format.name} turned`);
        },
        /** Pixels of 32bppBGRA made 32bppPBGRA where they are. @param {Uint8Array} bgra */
        premultiply(bgra){
            commands.begin(f.PREMULTIPLY);
            commands.read(f.src, bgra);
            commands.write(bgra, true);
            words[f.from] = words[f.to] = BGRA;
            words[f.columns] = words[f.width] = bgra.length / 4;
            words[f.rows] = words[f.height] = 1;
            words[f.pitch] = words[f.stride] = words[f.size] = bgra.length;
            commands.done('pixels premultiplied');
        },
        /**
         * The colours a picture is cut to: the widest channel split at its median, each box
         * averaged; with `alpha`, one of them transparent where some pixel is below half.
         *
         * @param {Uint8Array} bgra @param {number} count @param {boolean} alpha
         * @returns {number[]}
         */
        medianCut(bgra, count, alpha){
            const pixels = bgra.length / 4;
            const most = Math.max(1, Math.min(MOST_COLOURS, count));
            const colours = new Uint8Array(4 * (most + 1));
            if (pixels === 0)
            {
                return [];
            }
            commands.begin(f.MEDIAN);
            commands.read(f.src, bgra);
            commands.write(colours);
            words[f.from] = BGRA;
            words[f.columns] = pixels;
            words[f.rows] = 1;
            words[f.pitch] = bgra.length;
            words[f.count] = most;
            words[f.alpha] = alpha ? 1 : 0;
            commands.done('a picture\'s colours');
            return [...new Uint32Array(colours.buffer, 0, words[f.result])];
        },
    };
}
