/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The pixel paths: the raster position, reading the framebuffer back, and
 * drawing pixels straight into it.
 *
 * A read goes out through the pack state the way an upload comes in through
 * the unpack state, and both count rows from the bottom, which is GL's way
 * and the opposite of the framebuffer's. A program that reads a screenshot
 * and finds it upside down has met exactly one missing flip.
 */

import { GL } from './constants.js';
import { IDENTITY, transform } from './matrix.js';
import { writeFragment } from './raster.js';
import { fogFactor } from './pipeline.js';
import { createTextureObject, levelKey, levelOf, markDirty } from './objects.js';
import { createTextureEnvironment, imageBytes } from './texture.js';
import { packFromStorage } from './texture-transfer.js';
import { SIZED_FORMATS } from './formats.js';

/** @type {Set<number>} */
const COLOUR_FORMATS = new Set([
    GL.RGBA, GL.RGB, GL.BGRA, GL.BGR, GL.LUMINANCE, GL.LUMINANCE_ALPHA, GL.ALPHA, GL.RED,
    GL.GREEN, GL.BLUE,
]);

/** The types a read may ask for. */
const READ_TYPES = [GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT, GL.FLOAT];

/** The components of each readable format, as indices into r, g, b, a. */
const COMPONENTS = Object.freeze({
    [GL.RGBA]: [0, 1, 2, 3],
    [GL.RGB]: [0, 1, 2],
    [GL.BGRA]: [2, 1, 0, 3],
    [GL.BGR]: [2, 1, 0],
    [GL.LUMINANCE]: [0],
    [GL.LUMINANCE_ALPHA]: [0, 3],
    [GL.ALPHA]: [3],
    [GL.RED]: [0],
    [GL.GREEN]: [1],
    [GL.BLUE]: [2],
});

/**
 * @typedef {Object} PackState
 * @property {number} alignment
 * @property {number} rowLength
 * @property {number} skipRows
 * @property {number} skipPixels
 */

/**
 * Lays RGBA texels out as a program reads them: the format's components, in
 * the type asked for, rows padded to the pack alignment.
 *
 * @param {Uint8Array} texels  width * height RGBA, bottom row first
 * @param {number} width
 * @param {number} height
 * @param {number} format
 * @param {number} type
 * @param {PackState} pack
 * @returns {Uint8Array | null} null for a layout no reader writes
 */
export function packImage(texels, width, height, format, type, pack){
    const components = /** @type {any} */ (COMPONENTS)[format];
    const componentBytes = type === GL.UNSIGNED_BYTE ? 1 : type === GL.UNSIGNED_SHORT ? 2
        : type === GL.UNSIGNED_INT || type === GL.FLOAT ? 4 : 0;
    if (!components || componentBytes === 0)
    {
        // A packed type, a signed one, a format of 3.0: the general writer's.
        return packFromStorage(texels, width, height, 1, format, type,
            { ...pack, swapBytes: false },
            /** @type {import('./formats.js').SizedFormat} */ (SIZED_FORMATS.get(GL.RGBA8)));
    }
    const count = components.length;
    const pixelBytes = count * componentBytes;
    const groups = pack.rowLength > 0 ? pack.rowLength : width;
    const alignment = Math.max(1, pack.alignment);
    const stride = componentBytes >= alignment
        ? groups * pixelBytes
        : Math.ceil(groups * pixelBytes / alignment) * alignment;
    const total = (pack.skipRows + height - 1) * stride + (pack.skipPixels + width) * pixelBytes;
    const out = new Uint8Array(Math.max(0, total));
    const view = new DataView(out.buffer);
    for (let y = 0; y < height; y++)
    {
        const first = (pack.skipRows + y) * stride + pack.skipPixels * pixelBytes;
        // A component at a time, its place and its type settled once a row.
        for (let which = 0; which < count; which++)
        {
            let from = y * width * 4 + components[which];
            let at = first + which * componentBytes;
            const end = from + width * 4;
            switch (type)
            {
                case GL.UNSIGNED_BYTE:
                    for (; from < end; from += 4, at += pixelBytes)
                    {
                        out[at] = texels[from];
                    }
                    break;
                case GL.UNSIGNED_SHORT:
                    for (; from < end; from += 4, at += pixelBytes)
                    {
                        view.setUint16(at, texels[from] * 257, true);
                    }
                    break;
                case GL.FLOAT:
                    for (; from < end; from += 4, at += pixelBytes)
                    {
                        view.setFloat32(at, texels[from] / 255, true);
                    }
                    break;
                default:
                    for (; from < end; from += 4, at += pixelBytes)
                    {
                        view.setUint32(at, texels[from] * 16843009, true);
                    }
            }
        }
    }
    return out;
}

/**
 * A block of a processor's framebuffer as RGBA, bottom row first: what lies outside it zero.
 *
 * @param {import('./raster.js').Framebuffer} frame
 * @param {number} x @param {number} y  its lower left corner
 * @param {number} width @param {number} height
 */
export function readRows(frame, x, y, width, height){
    const { bytes } = frame;
    const texels = new Uint8Array(width * height * 4);
    const left = Math.max(0, -x);
    const right = Math.min(width, frame.width - x);
    for (let row = Math.max(0, -y); row < Math.min(height, frame.height - y); row++)
    {
        let from = ((frame.height - 1 - y - row) * frame.width + x + left) * 4;
        let to = (row * width + left) * 4;
        for (let column = left; column < right; column++, from += 4, to += 4)
        {
            // The framebuffer is B, G, R, A.
            texels[to] = bytes[from + 2];
            texels[to + 1] = bytes[from + 1];
            texels[to + 2] = bytes[from];
            texels[to + 3] = bytes[from + 3];
        }
    }
    return texels;
}

/**
 * The source index for each visible destination pixel, using the same
 * floored edges as the processor path, including negative zoom.
 *
 * @param {number} origin @param {number} zoom @param {number} count
 * @param {number} start @param {number} end
 */
function sourceIndices(origin, zoom, count, start, end){
    const indices = new Uint32Array(end - start);
    const edge = (/** @type {number} */ i)=>Math.max(start,
        Math.min(end, Math.floor(origin + i * zoom))) - start;
    let previous = edge(0);
    for (let i = 0; i < count; i++)
    {
        const next = edge(i + 1);
        indices.fill(i, Math.min(previous, next), Math.max(previous, next));
        previous = next;
    }
    return indices;
}

/**
 * A corner of a pixel rectangle: in window coordinates, after vertex processing.
 *
 * @param {{ width: number, height: number }} into @param {number} depth @param {number} fogCoord
 * @param {number} x @param {number} y @param {number} u @param {number} v
 */
const cornerOf = ({ width, height }, depth, fogCoord, x, y, u, v)=>({ // cold: as below
    position: [2 * x / width - 1, 2 * y / height - 1, 2 * depth - 1, 1],
    // cold: the texture made for the call outweighs its corners
    color: [1, 1, 1, 1], secondary: [0, 0, 0, 1], normal: [0, 0, 1],
    texCoords: [[u, v, 0, 1]], fogCoord,
});

/**
 * One textured rectangle through the ordinary draw recording: its depth, scissor, stencil, colour
 * masks and blending are the draw's own.
 *
 * @param {import('./kernel.js').ContextKernel} kernel @param {DevicePixels} draw
 * @param {Uint8Array} texels @param {number} width @param {number} height
 * @param {number} rx @param {number} ry @param {number} rz @param {number} zx @param {number} zy
 */
function deviceTexels(kernel, draw, texels, width, height, rx, ry, rz, zx, zy){
    if (!width || !height || !zx || !zy || !Number.isFinite(zx) || !Number.isFinite(zy))
    {
        return;
    }
    if (!kernel.side.drawComplete())
    {
        kernel.setError(GL.INVALID_FRAMEBUFFER_OPERATION);
        return;
    }
    const scene = kernel.side.scene();
    const { width: fw, height: fh } = scene.target ?? scene.framebuffer;
    let left = Math.floor(rx);
    let right = Math.floor(rx + width * zx);
    let bottom = Math.floor(ry);
    let top = Math.floor(ry + height * zy);
    const x0 = Math.max(0, Math.min(left, right));
    const x1 = Math.min(fw, Math.max(left, right));
    const y0 = Math.max(0, Math.min(bottom, top));
    const y1 = Math.min(fh, Math.max(bottom, top));
    if (!(x0 < x1 && y0 < y1))
    {
        return;
    }

    // Integer zoom with no clipping sends the original image, even for
    // magnification. Nonuniform spans need one texel per visible pixel.
    if (!Number.isInteger(zx) || !Number.isInteger(zy)
        || Math.abs(right - left) !== x1 - x0 || Math.abs(top - bottom) !== y1 - y0)
    {
        const xs = sourceIndices(rx, zx, width, x0, x1);
        const ys = sourceIndices(ry, zy, height, y0, y1);
        const visible = new Uint8Array(xs.length * ys.length * 4);
        let at = 0;
        for (const y of ys)
        {
            for (const x of xs)
            {
                const from = (y * width + x) * 4;
                for (let k = 0; k < 4; k++)
                {
                    visible[at++] = texels[from + k];
                }
            }
        }
        texels = visible;
        width = xs.length;
        height = ys.length;
        left = x0;
        right = x1;
        bottom = y0;
        top = y1;
    }

    const texture = createTextureObject(0, GL.TEXTURE_2D);
    const key = levelKey(0);
    texture.levels.set(key, levelOf({ width, height, texels, internalFormat: GL.RGBA,
        baseFormat: GL.RGBA }));
    markDirty(texture, key, null);
    texture.parameters.set(GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    texture.parameters.set(GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    texture.parameters.set(GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
    texture.parameters.set(GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE);
    const env = createTextureEnvironment();
    env.mode = GL.REPLACE;
    const unit = { index: 0, texture, images: [{ width, height, texels }], cube: false,
        baseFormat: GL.RGBA, env, matrix: IDENTITY, generation: null,
        parameters: { minFilter: GL.NEAREST, magFilter: GL.NEAREST,
            wrapS: GL.CLAMP_TO_EDGE, wrapT: GL.CLAMP_TO_EDGE } };
    const fogCoord = kernel.record(GL.CURRENT_RASTER_DISTANCE).values[0];
    const into = { width: fw, height: fh };
    try
    {
        // cold: a texture is made for the call, which outweighs its scene
        draw({ ...scene, version: undefined, boxes: undefined, texturesBound: undefined,
            viewport: [0, 0, fw, fh], depthRange: [0, 1], clipControl: undefined,
            modelview: IDENTITY, projection: IDENTITY,
            // cold: as above
            matrices: { ...scene.matrices, mvp: IDENTITY, mvpVersion: scene.matrices.version },
            programs: { vertex: null, fragment: null }, units: [unit], samplers: null,
            clipPlanes: [], clipNumbers: [], lighting: null, cull: null, colourSum: false,
            // cold: as above
            fog: scene.fog ? { ...scene.fog, fromCoordinate: true } : null,
            polygonMode: [GL.FILL, GL.FILL], polygonOffset: null, polygonStipple: null,
            feedback: null, flat: false, twoSide: false, frontIsCcw: true },
        [cornerOf(into, rz, fogCoord, left, bottom, 0, 0),
            cornerOf(into, rz, fogCoord, right, bottom, 1, 0),
            cornerOf(into, rz, fogCoord, right, top, 1, 1),
            cornerOf(into, rz, fogCoord, left, top, 0, 1)]);
    }
    finally
    {
        kernel.textureGone?.(texture);
        texture.levels.clear();
    }
}

/**
 * @typedef {(scene: import('./pipeline.js').Scene,
 *     vertices: import('./pipeline.js').PipelineVertex[]) => void} DevicePixels
 */


/**
 * @param {any} context
 * @param {import('./kernel.js').ContextKernel} kernel
 * @param {DevicePixels | null} [deviceDraw]
 */
export function installPixelCalls(context, kernel, deviceDraw = null){
    const { enter, setError, record, setState, setValue, diverge } = kernel;

    /** @returns {PackState} */
    const packState = ()=>({
        alignment: record(GL.PACK_ALIGNMENT).values[0],
        rowLength: record(GL.PACK_ROW_LENGTH).values[0],
        skipRows: record(GL.PACK_SKIP_ROWS).values[0],
        skipPixels: record(GL.PACK_SKIP_PIXELS).values[0],
    });

    /**
     * An unpacked image through the pixel transfer, a copy when it changes
     * anything (`context-legacy.js`).
     *
     * @param {Uint8Array} texels
     * @returns {Uint8Array}
     */
    const transferred = texels=>{
        const transfer = kernel.side.pixelTransfer?.();
        if (!transfer)
        {
            return texels;
        }
        const copy = texels.slice();
        transfer(copy);
        return copy;
    };

    /**
     * Draws a block of RGBA texels at the raster position, through the
     * fragment operations, zoomed as GL_ZOOM_X and GL_ZOOM_Y say.
     *
     * @param {Uint8Array} texels  bottom row first
     * @param {number} width
     * @param {number} height
     */
    function drawTexels(texels, width, height){
        if (record(GL.CURRENT_RASTER_POSITION_VALID).values[0] === 0)
        {
            return;
        }
        const [rx, ry, rz] = record(GL.CURRENT_RASTER_POSITION).values;
        const zoomX = record(GL.ZOOM_X).values[0];
        const zoomY = record(GL.ZOOM_Y).values[0];
        const frame = kernel.framebuffer();
        if (kernel.gpuBacked())
        {
            if (deviceDraw)
            {
                deviceTexels(kernel, deviceDraw, texels, width, height, rx, ry, rz, zoomX, zoomY);
            }
            return;
        }
        const scene = kernel.side.scene();
        const box = kernel.scissorBox();
        const fog = scene.fog
            ? fogFactor(scene.fog, record(GL.CURRENT_RASTER_DISTANCE).values[0])
            : 1;
        for (let row = 0; row < height; row++)
        {
            for (let column = 0; column < width; column++)
            {
                const at = (row * width + column) * 4;
                const x0 = Math.floor(rx + column * zoomX);
                const x1 = Math.floor(rx + (column + 1) * zoomX);
                const y0 = Math.floor(ry + row * zoomY);
                const y1 = Math.floor(ry + (row + 1) * zoomY);
                let colour = [texels[at], texels[at + 1], texels[at + 2], texels[at + 3]];
                if (scene.fog)
                {
                    const fc = scene.fog.colour;
                    colour = [
                        fog * colour[0] + (1 - fog) * fc[0] * 255,
                        fog * colour[1] + (1 - fog) * fc[1] * 255,
                        fog * colour[2] + (1 - fog) * fc[2] * 255,
                        colour[3],
                    ];
                }
                if (scene.alphaTest && !context.compare(scene.alphaTest.func,
                    Math.round(colour[3]), Math.round(scene.alphaTest.reference * 255)))
                {
                    continue;
                }
                for (let y = Math.min(y0, y1); y < Math.max(y0, y1); y++)
                {
                    for (let x = Math.min(x0, x1); x < Math.max(x0, x1); x++)
                    {
                        const fy = frame.height - 1 - y;
                        if (x < box.x0 || x >= box.x1 || fy < box.y0 || fy >= box.y1
                            || x < 0 || x >= frame.width || fy < 0 || fy >= frame.height)
                        {
                            continue;
                        }
                        writeFragment(frame, x, fy, rz, colour, scene.operations);
                    }
                }
            }
        }
    }

    Object.assign(context, {
        /**
         * The raster position is a vertex that goes through the whole vertex
         * stage and stops: what it leaves behind is a window position, the
         * lit colour and a distance for fog.
         *
         * @param {number} x
         * @param {number} y
         * @param {number} z
         * @param {number} w
         */
        glRasterPos4f(x, y, z, w){
            if (!enter('glRasterPos4f', x, y, z, w))
            {
                return;
            }
            const eye = transform(kernel.matrices.modelview.current, [x, y, z, w]);
            const clip = transform(kernel.matrices.projection.current, eye);
            const cw = clip[3];
            const inside = cw > 0 && clip[2] >= -cw && clip[2] <= cw;
            setValue(GL.CURRENT_RASTER_POSITION_VALID, inside ? 1 : 0);
            if (!inside)
            {
                return;
            }
            const [vx, vy, vw, vh] = record(GL.VIEWPORT).values;
            const [near, far] = record(GL.DEPTH_RANGE).values;
            setState(GL.CURRENT_RASTER_POSITION, [
                (clip[0] / cw * 0.5 + 0.5) * vw + vx,
                (clip[1] / cw * 0.5 + 0.5) * vh + vy,
                (far + near) / 2 + (far - near) / 2 * (clip[2] / cw),
                cw,
            ]);
            const vertex = kernel.currentVertex();
            const lit = kernel.side.scene().lit(vertex, eye);
            setState(GL.CURRENT_RASTER_COLOR, lit);
            setState(GL.CURRENT_RASTER_TEXTURE_COORDS, [...vertex.texCoord]);
            setValue(GL.CURRENT_RASTER_DISTANCE, Math.abs(eye[2] / (eye[3] === 0 ? 1 : eye[3])));
        },

        /** @param {number} x @param {number} y */
        glRasterPos2f(x, y){
            context.glRasterPos4f(x, y, 0, 1);
        },

        /** @param {number} x @param {number} y @param {number} z */
        glRasterPos3f(x, y, z){
            context.glRasterPos4f(x, y, z, 1);
        },

        /** @param {number} x @param {number} y */
        glPixelZoom(x, y){
            if (enter('glPixelZoom', x, y))
            {
                setValue(GL.ZOOM_X, x);
                setValue(GL.ZOOM_Y, y);
            }
        },

        /**
         * glReadnPixels (4.5, KHR_robustness): glReadPixels into a buffer of
         * `size` bytes, refused when the pixels would not fit it.
         *
         * @param {number} x @param {number} y @param {number} width @param {number} height
         * @param {number} format @param {number} type @param {number} size
         * @returns {Uint8Array | Promise<Uint8Array | null> | null}
         */
        glReadnPixels(x, y, width, height, format, type, size){
            if (!enter('glReadnPixels', x, y, width, height, format, type, size))
            {
                return null;
            }
            if (width > 0 && height > 0 && imageBytes(width, height, format, type,
                { ...packState(), swapBytes: false }) > size)
            {
                setError(GL.INVALID_OPERATION);
                return null;
            }
            return context.glReadPixels(x, y, width, height, format, type);
        },

        /**
         * @param {number} x
         * @param {number} y
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {number} type
         * @returns {Uint8Array | Promise<Uint8Array | null> | null} the packed
         *          pixels, for the caller to write where the program asked: a
         *          promise of them for a framebuffer on the device
         */
        glReadPixels(x, y, width, height, format, type){
            if (!enter('glReadPixels', x, y, width, height, format, type))
            {
                return null;
            }
            if (width < 0 || height < 0)
            {
                setError(GL.INVALID_VALUE);
                return null;
            }
            const frame = kernel.framebuffer();
            const onDevice = kernel.gpuBacked();
            if (format === GL.DEPTH_COMPONENT)
            {
                if (onDevice)
                {
                    kernel.diverge('glReadPixels of depth was accepted and read zero: the'
                        + ' depth buffer lives on the device and is not read back');
                }
                if (!frame.depth)
                {
                    setError(GL.INVALID_OPERATION);
                    return null;
                }
                if (!READ_TYPES.some(t=>t === type))
                {
                    setError(GL.INVALID_ENUM);
                    return null;
                }
                const texels = new Uint8Array(width * height * 4);
                for (let row = 0; row < height; row++)
                {
                    for (let column = 0; column < width; column++)
                    {
                        const fx = x + column;
                        const fy = frame.height - 1 - (y + row);
                        if (fx < 0 || fx >= frame.width || fy < 0 || fy >= frame.height)
                        {
                            continue;
                        }
                        texels[(row * width + column) * 4]
                            = Math.round(frame.depth[fy * frame.width + fx] * 255);
                    }
                }
                return packImage(texels, width, height, GL.RED, type, packState());
            }
            if (format === GL.STENCIL_INDEX || format === GL.COLOR_INDEX)
            {
                setError(GL.INVALID_OPERATION);
                return null;
            }
            if (!COLOUR_FORMATS.has(format))
            {
                setError(GL.INVALID_ENUM);
                return null;
            }
            if (!READ_TYPES.some(t=>t === type))
            {
                diverge(`glReadPixels with type ${type} was refused: only the byte, short,`
                    + ' int and float types are written');
                setError(GL.INVALID_ENUM);
                return null;
            }
            if (onDevice)
            {
                const pack = packState();
                const reading = kernel.readBack?.({ x, y, width, height }) ?? null;
                if (reading)
                {
                    const transfer = kernel.side.pixelTransfer?.() ?? null;
                    return reading.then(texels=>{
                        const read = texels ?? new Uint8Array(width * height * 4);
                        transfer?.(read);
                        return packImage(read, width, height, format, type, pack);
                    });
                }
                kernel.diverge('glReadPixels was accepted and read black: the read buffer'
                    + ' lives on the device and is not one it reads back');
            }
            const texels = readRows(frame, x, y, width, height);
            kernel.side.pixelTransfer?.()?.(texels);
            return packImage(texels, width, height, format, type, packState());
        },

        /**
         * @param {number} width
         * @param {number} height
         * @param {number} format
         * @param {number} type
         * @param {Uint8Array | null} texels  already unpacked to RGBA, bottom row first
         */
        glDrawPixels(width, height, format, type, texels){
            if (!enter('glDrawPixels', width, height, format, type, texels))
            {
                return;
            }
            if (width < 0 || height < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (format === GL.DEPTH_COMPONENT || format === GL.STENCIL_INDEX
                || format === GL.COLOR_INDEX)
            {
                diverge(`glDrawPixels with format ${format} was accepted and drew nothing`);
                return;
            }
            if (texels)
            {
                // A list keeps the unpacked image; the transfer is the state at the draw.
                drawTexels(transferred(texels), width, height);
            }
        },

        /**
         * @param {number} x
         * @param {number} y
         * @param {number} width
         * @param {number} height
         * @param {number} type
         */
        glCopyPixels(x, y, width, height, type){
            if (!enter('glCopyPixels', x, y, width, height, type))
            {
                return;
            }
            if (width < 0 || height < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (type !== GL.COLOR)
            {
                if (type !== GL.DEPTH && type !== GL.STENCIL)
                {
                    setError(GL.INVALID_ENUM);
                    return;
                }
                diverge('glCopyPixels of depth or stencil was accepted and copied nothing');
                return;
            }
            if (kernel.gpuBacked())
            {
                diverge('glCopyPixels was accepted and copied nothing: the framebuffer lives'
                    + ' on the device');
                return;
            }
            const texels = readRows(kernel.framebuffer(), x, y, width, height);
            // The copy passes through the transfer as a read and a draw would.
            kernel.side.pixelTransfer?.()?.(texels);
            drawTexels(texels, width, height);
        },

        /**
         * The glyph is not drawn; the raster position still advances, so
         * that text laid out by a program keeps its spacing for whatever
         * does draw.
         *
         * @param {number} width
         * @param {number} height
         * @param {number} xorig
         * @param {number} yorig
         * @param {number} xmove
         * @param {number} ymove
         */
        glBitmap(width, height, xorig, yorig, xmove, ymove){
            if (!enter('glBitmap', width, height, xorig, yorig, xmove, ymove))
            {
                return;
            }
            if (width < 0 || height < 0)
            {
                setError(GL.INVALID_VALUE);
                return;
            }
            if (record(GL.CURRENT_RASTER_POSITION_VALID).values[0] === 0)
            {
                return;
            }
            if (width > 0 && height > 0)
            {
                diverge('glBitmap was accepted and drew nothing: bitmap glyphs are not'
                    + ' rasterised, so text drawn through them is missing');
            }
            const position = record(GL.CURRENT_RASTER_POSITION).values;
            setState(GL.CURRENT_RASTER_POSITION,
                [position[0] + xmove, position[1] + ymove, position[2], position[3]]);
        },

        /** @param {number} operation @param {number} value */
        glAccum(operation, value){
            if (!enter('glAccum', operation, value))
            {
                return;
            }
            diverge('the accumulation buffer is accepted and empty: glAccum has no effect');
        },
    });
}
