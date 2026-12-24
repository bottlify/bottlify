/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { editRecords, writeRecords } from '../../../system/records.js';
/**
 * GDI+'s Graphics: a surface - a bitmap's pixels, or a DC's - and the
 * state a program draws on it with: world and page transforms, a clip, the
 * rendering hints, saved states and containers. Drawing builds the shape
 * as a path of the path family's own (`path.js`), takes it to device
 * pixels and lays the brush's colour on what it covers inside the clip
 * (`raster.js`).
 *
 * A bitmap's pixels are drawn in place. A DC's are read through a DIB
 * section, drawn, and written back with BitBlt, so what GDI drew before
 * stays under what GDI+ draws over it. A state saved and a container begun
 * share one stack of tokens numbered across every graphics, as GDI+'s do.
 * While a program holds the DC GetDC handed it, every other call on the
 * graphics is ObjectBusy.
 */

import { guestFields } from '../../../system/port.js';
import { Status, fn } from './kit.js';
import { IDENTITY, MatrixOrderAppend, apply, combine, invert, multiply, rotation } from
    './matrix.js';
import {
    DASHES, FLATNESS_DEFAULT, FillModeAlternate, FillModeWinding, PathPointTypeCloseSubpath,
    PathPointTypePathTypeMask, PathPointTypeStart, dashed, emptyPath, flatten,
} from './path.js';
import {
    boundsOfNode, cloneNode, combine as combineRegion, contains, infinite, rectNode, areaOf,
    transformNode, CombineMode, pathNode,
} from './region.js';
import { LineCap, boxOf, coverage, hatchPattern, paint, shaderOf, strokePolygons } from
    './raster.js';
import { combineAreas } from '../gdi32/regions.js';
import { partsOf } from '../../../system/signature.js';

/** Unit. */
export const Unit = Object.freeze({ World: 0, Display: 1, Pixel: 2, Point: 3, Inch: 4,
    Document: 5, Millimeter: 6 });

/** CoordinateSpace. */
const CoordinateSpaceWorld = 0;
const CoordinateSpaceDevice = 2;

/** SmoothingMode, InterpolationMode, PixelOffsetMode, CompositingMode. */
const SmoothingModeNone = 3;
const SmoothingModeAntiAlias = 4;
const SmoothingModeAntiAlias8x8 = 6;
const InterpolationModeBilinear = 3;
const InterpolationModeHighQualityBicubic = 7;
const InterpolationModeNearestNeighbor = 5;
const PixelOffsetModeHalf = 4;
const PixelOffsetModeHighQuality = 2;
const CompositingModeSourceCopy = 1;

/**
 * The colour a bitmap's DC starts filled with, to tell what GDI drew: COLORREF 0x0c0b0d, as GDI+'s.
 */
const DC_KEY = 0x0d0b0c;

/** The ROP BitBlt copies with. */
const SRCCOPY = 0x00cc0020;

/** How far a figure's straight pieces may stray from its curves, in device pixels. */
const FLATNESS = FLATNESS_DEFAULT;

/**
 * Pixels in one of a unit at a resolution.
 *
 * @param {number} unit @param {number} dpi
 */
export const pixelsPer = (unit, dpi)=>{
    switch (unit)
    {
        case Unit.Point: return dpi / 72;
        case Unit.Inch: return dpi;
        case Unit.Document: return dpi / 300;
        case Unit.Millimeter: return dpi / 25.4;
        default: return 1;
    }
};

/**
 * @typedef {import('./raster.js').Box} Box
 *
 * @typedef {Object} Target
 * @property {() => Box} bounds  the device pixels there are
 * @property {(box: Box, edit: (pixels: Uint8Array, first: number) => void) => void} modify
 *     BGRA pixels, straight alpha, with the first pixel's index in the box
 * @property {boolean} opaque  whether the surface keeps no alpha
 * @property {number} hdc  the DC, for a DC's graphics
 * @property {number} image  the bitmap's handle, for an image's
 *
 * @typedef {Object} State
 * @property {import('./matrix.js').Elements} world
 * @property {number} pageUnit @property {number} pageScale
 * @property {import('./region.js').Node} clip  in device pixels
 * @property {number} smoothing @property {number} compositing @property {number} quality
 * @property {number} interpolation @property {number} pixelOffset
 * @property {number} textHint @property {number} textContrast
 * @property {[number, number]} origin
 * @property {import('./matrix.js').Elements} base  a container's transform
 * @property {import('./region.js').Node} baseClip  a container's clip
 *
 * @typedef {Object} Graphics
 * @property {Target} target
 * @property {number} dpiX @property {number} dpiY
 * @property {State} state
 * @property {{ token: number, container: boolean, state: State }[]} stack
 * @property {number} heldDc  the DC GetDC handed out, 0 for none
 * @property {(() => void) | null} release  what ReleaseDC does with it
 * @property {number} window  the window a graphics of one keeps its DC for
 */

/** @returns {State} */
const freshState = ()=>({ world: [...IDENTITY], pageUnit: Unit.Display, pageScale: 1,
    clip: infinite(), smoothing: SmoothingModeNone, compositing: 0, quality: 0,
    interpolation: InterpolationModeBilinear, pixelOffset: 0, textHint: 0, textContrast: 4,
    origin: [0, 0], base: [...IDENTITY], baseClip: infinite() });

/** @param {State} state @returns {State} */
const copyState = state=>({ ...state, world: [...state.world], clip: cloneNode(state.clip),
    origin: [...state.origin], base: [...state.base], baseClip: cloneNode(state.baseClip) });

/**
 * @param {import('./kit.js').Kit} kit
 * @param {Object} deps
 * @param {import('./image.js').ImageHost & { divergence?: (api: string, detail: string,
 *     kind?: string) => void }} deps.host
 * @param {{ elements: (at: number) => (import('./matrix.js').Elements | undefined),
 *     set: (at: number, m: import('./matrix.js').Elements) => boolean }} deps.matrices
 * @param {{ functions: Record<string, { handler: (args: number[]) => any }>,
 *     get: (at: number) => (import('./path.js').Path | undefined) }} deps.paths
 * @param {{ get: (at: number) => (import('./brush.js').Brush | undefined) }} deps.brushes
 * @param {{ get: (at: number) => (import('./pen.js').Pen | undefined) }} deps.pens
 * @param {{ node: (at: number) => (import('./region.js').Node | undefined),
 *     set: (at: number, node: import('./region.js').Node) => boolean,
 *     hrgnRects: (hrgn: number) => number[][] | null }} deps.regions
 * @param {ReturnType<typeof import('./image.js').createImageFunctions>} deps.images
 * @param {(at: number) => ((pixel: number[]) => number[]) | null} deps.attributes  an
 *     ImageAttributes' colour adjustment, null for none
 */
export function createGraphicsFunctions(kit, deps){
    const { guest } = kit;
    const { host, matrices, paths, brushes, pens, regions, images, attributes } = deps;
    const { Ok, InvalidParameter, OutOfMemory, ObjectBusy, GenericError, NotImplemented }
        = Status;
    const gdi32 = host.gdi32;
    /** Tokens of saved states and containers, numbered across every graphics. */
    let nextToken = 1;
    /** @param {number} at @returns {Graphics | undefined} */
    const get = at=>kit.get(at, 'graphics');

    /** The divergences said: each once. @type {Set<string>} */
    const said = new Set();
    /** @param {string} api @param {string} detail @param {string} [kind] */
    const diverge = (api, detail, kind)=>{
        if (!said.has(`${api}:${detail}`))
        {
            said.add(`${api}:${detail}`);
            host.divergence?.(api, detail, kind);
        }
    };

    /**
     * Memory of `bytes` for the length of `use`.
     *
     * @template T
     * @param {number} bytes @param {(at: number) => T} use @param {T} none
     * @returns {T}
     */
    const withBlock = (bytes, use, none)=>{
        const at = host.allocate(bytes);
        if (at === 0)
        {
            return none;
        }
        try
        {
            return use(at);
        }
        finally
        {
            host.free(at);
        }
    };

    /** @param {number} at @returns {Target} */
    const imageTarget = at=>({
        bounds: ()=>{
            const image = images.get(at);
            return { left: 0, top: 0, right: image?.width ?? 0, bottom: image?.height ?? 0 };
        },
        modify: (box, edit)=>{
            const image = images.get(at);
            if (!image)
            {
                return;
            }
            const width = box.right - box.left;
            const height = box.bottom - box.top;
            images.editBgra(image, box.left, box.top, width, height, edit);
        },
        get opaque(){
            return ((images.get(at)?.format ?? 0) & 0xc0000) === 0;
        },
        hdc: 0,
        image: at,
    });

    /**
     * A DC's surface: its bounds GetClipBox's, its pixels through a DIB
     * section BitBlt fills from it and copies back.
     *
     * @param {number} hdc @returns {Target}
     */
    const dcTarget = hdc=>({
        bounds: ()=>withBlock(16, at=>{
            if (!gdi32 || gdi32('GetClipBox', [hdc, at]) === 0)
            {
                return { left: 0, top: 0, right: 0, bottom: 0 };
            }
            const [left, top, right, bottom] = kit.i32s(at, 4);
            return { left, top, right, bottom };
        }, { left: 0, top: 0, right: 0, bottom: 0 }),
        modify: (box, edit)=>{
            if (!gdi32)
            {
                return;
            }
            const width = box.right - box.left;
            const height = box.bottom - box.top;
            const memory = gdi32('CreateCompatibleDC', [hdc]);
            const made = memory === 0 ? null : images.dibSection(memory, width, height);
            if (!made)
            {
                diverge('GdipDraw', 'a DC whose pixels could not be read', 'loss');
                if (memory)
                {
                    gdi32('DeleteDC', [memory]);
                }
                return;
            }
            const old = gdi32('SelectObject', [memory, made.section]);
            try
            {
                gdi32('BitBlt', [memory, 0, 0, width, height, hdc, box.left, box.top, SRCCOPY]);
                // A shader reads its own sources. Only its destination and the
                // corresponding coverage and clip indices change between bands.
                editRecords(guest, made.bits, width * height * 4, (pixels, offset)=>{
                    for (let i = 3; i < pixels.length; i += 4)
                    {
                        pixels[i] = 255;
                    }
                    edit(pixels, offset / 4);
                }, 4);
                gdi32('BitBlt', [hdc, box.left, box.top, width, height, memory, 0, 0, SRCCOPY]);
            }
            finally
            {
                gdi32('SelectObject', [memory, old]);
                gdi32('DeleteObject', [made.section]);
                gdi32('DeleteDC', [memory]);
            }
        },
        opaque: true,
        hdc,
        image: 0,
    });

    /**
     * A new graphics on a surface, published to `out`.
     *
     * @param {Target} target @param {number} out @param {number} [dpiX] @param {number} [dpiY]
     * @param {number} [window]
     */
    const create = (target, out, dpiX = 96, dpiY = 96, window = 0)=>{
        /** @type {Graphics} */
        const graphics = { target, dpiX, dpiY, state: freshState(), stack: [], heldDc: 0,
            release: null, window };
        kit.add('graphics', graphics, out);
        return Ok;
    };

    /** Page units to device pixels. @param {Graphics} g */
    const pageFactor = g=>{
        const { pageUnit, pageScale } = g.state;
        return pixelsPer(pageUnit, g.dpiX) * pageScale;
    };
    /** World to device. @param {Graphics} g @returns {import('./matrix.js').Elements} */
    const deviceOf = g=>{
        const s = pageFactor(g);
        return multiply(multiply(g.state.world, [s, 0, 0, s, 0, 0]), g.state.base);
    };
    /** @param {Graphics} g */
    const effectiveClip = g=>(g.state.baseClip.type === 'infinite' ? g.state.clip
        : combineRegion(cloneNode(g.state.baseClip), g.state.clip, CombineMode.Intersect));
    /** The pixel-centre offset of the graphics' PixelOffsetMode. @param {Graphics} g */
    const offsetOf = g=>(g.state.pixelOffset === PixelOffsetModeHalf
        || g.state.pixelOffset === PixelOffsetModeHighQuality ? 0.5 : 0);
    /** @param {Graphics} g */
    const antialiased = g=>g.state.smoothing >= SmoothingModeAntiAlias
        && g.state.smoothing <= SmoothingModeAntiAlias8x8;

    /**
     * The clip as a mask over a box, 1 where it lets a pixel through; null
     * where it lets every one through.
     *
     * @param {Graphics} g @param {Box} box
     */
    const clipMask = (g, box)=>{
        const clip = effectiveClip(g);
        if (clip.type === 'infinite')
        {
            return null;
        }
        const width = box.right - box.left;
        const mask = new Uint8Array(width * (box.bottom - box.top));
        for (const r of areaOf(clip))
        {
            const left = Math.max(r.left, box.left);
            const right = Math.min(r.right, box.right);
            for (let y = Math.max(r.top, box.top); y < Math.min(r.bottom, box.bottom); y++)
            {
                if (right > left)
                {
                    mask.fill(1, (y - box.top) * width + left - box.left,
                        (y - box.top) * width + right - box.left);
                }
            }
        }
        return mask;
    };

    /**
     * Sources a shader reads: a texture's pixels and a hatch's pattern.
     *
     * @param {Graphics} g
     */
    const sources = g=>({
        /** @param {number} at */
        texture: at=>{
            const image = images.get(at);
            return image ? { width: image.width, height: image.height,
                sample: images.sampler(image, images.get(g.target.image)) } : null;
        },
        /** @param {number} style */
        hatch: style=>hatchPattern(style),
        origin: /** @type {[number, number]} */ (g.state.origin),
    });

    /**
     * Lays a shader on device polygons inside the clip.
     *
     * @param {Graphics} g @param {[number, number][][]} polygons @param {number} fill
     * @param {import('./raster.js').Shader} shader
     * @param {boolean} [aa]  antialiasing, the graphics' own by default
     */
    const lay = (g, polygons, fill, shader, aa = antialiased(g))=>{
        const box = boxOf(polygons, g.target.bounds());
        if (!box)
        {
            return Ok;
        }
        const offset = offsetOf(g);
        const cover = coverage(polygons, fill, box, aa, offset);
        const mask = clipMask(g, box);
        g.target.modify(box, (pixels, first)=>paint(pixels, cover, mask, box, shader,
            g.state.compositing === CompositingModeSourceCopy, g.target.opaque, offset, first));
        return Ok;
    };

    /**
     * A path in world space taken to device polygons, flattened there.
     *
     * @param {Graphics} g @param {import('./path.js').Path} path
     */
    const devicePath = (g, path)=>{
        const m = deviceOf(g);
        return { ...path, points: path.points.map(p=>/** @type {[number, number]} */ (
            [p[0] * m[0] + p[1] * m[2] + m[4], p[0] * m[1] + p[1] * m[3] + m[5]])) };
    };

    /** @param {import('./path.js').Path} path */
    const polygonsOf = path=>{
        const flat = flatten(path, FLATNESS);
        /** @type {{ line: [number, number][], closed: boolean }[]} */
        const lines = [];
        flat.types.forEach((type, at)=>{
            if ((type & PathPointTypePathTypeMask) === PathPointTypeStart || lines.length === 0)
            {
                lines.push({ line: [], closed: false });
            }
            const figure = lines[lines.length - 1];
            figure.line.push(flat.points[at]);
            figure.closed = (type & PathPointTypeCloseSubpath) !== 0;
        });
        return lines;
    };

    /**
     * Fills a world-space path with a brush.
     *
     * @param {Graphics} g @param {import('./brush.js').Brush} brush
     * @param {import('./path.js').Path} path @param {string} api
     */
    const fillPath = (g, brush, path, api)=>{
        const shader = shaderOf(brush, deviceOf(g), sources(g));
        if (!shader)
        {
            diverge(api, `a brush of type ${brush.type} that could not be laid`, 'loss');
            return Ok;
        }
        return lay(g, polygonsOf(devicePath(g, path)).map(l=>l.line), path.fill, shader);
    };

    /**
     * Strokes a world-space path with a pen: the pen's width in device
     * pixels (a world width through the transform's scale, at least one
     * pixel), its dashes, joins and caps.
     *
     * @param {Graphics} g @param {import('./pen.js').Pen} pen
     * @param {import('./path.js').Path} path @param {string} api
     */
    const strokePath = (g, pen, path, api)=>{
        const m = deviceOf(g);
        const scale = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2]));
        const width = Math.max(1, pen.unit === Unit.World ? pen.width * scale
            : pen.width * pixelsPer(pen.unit, g.dpiX));
        if (pen.compound.length > 0 || pen.alignment !== 0 || pen.customStart || pen.customEnd)
        {
            diverge(api, 'a pen\'s compound lines, inset alignment and custom caps are drawn '
                + 'as a plain pen');
        }
        const pattern = pen.dashStyle === 5 ? pen.dashes : DASHES[pen.dashStyle] ?? [];
        /** @type {{ line: [number, number][], closed: boolean }[]} */
        const lines = [];
        for (const { line, closed } of polygonsOf(devicePath(g, path)))
        {
            if (pattern.length === 0)
            {
                lines.push({ line, closed });
                continue;
            }
            for (const piece of dashed(closed ? [...line, line[0]] : line, pattern, width))
            {
                lines.push({ line: piece, closed: false });
            }
        }
        const polygons = strokePolygons(lines, { width, startCap: pen.startCap & 0xff,
            endCap: pen.endCap & 0xff, join: pen.join, miterLimit: pen.miterLimit });
        if (pen.startCap === LineCap.Custom || pen.endCap === LineCap.Custom)
        {
            diverge(api, 'a custom line cap is drawn flat');
        }
        const shader = shaderOf(pen.brush, m, sources(g));
        if (!shader)
        {
            diverge(api, `a pen's brush of type ${pen.brush.type} that could not be laid`, 'loss');
            return Ok;
        }
        return lay(g, polygons, FillModeWinding, shader);
    };

    /**
     * A temporary path built by the path family's own export, handed to `use`.
     *
     * @param {string} adder  the GdipAddPath* export
     * @param {number[]} args  its arguments after the path
     * @param {(path: import('./path.js').Path) => number} use
     * @param {number} [fill]
     */
    const withShape = (adder, args, use, fill = FillModeAlternate)=>{
        const at = kit.add('path', emptyPath(fill));
        try
        {
            const status = paths.functions[adder].handler([at, ...args]);
            if (status !== Ok)
            {
                return status;
            }
            return use(/** @type {import('./path.js').Path} */ (paths.get(at)));
        }
        finally
        {
            kit.remove(at, 'path');
        }
    };

    /**
     * @param {(g: Graphics, args: number[]) => number | Promise<number>} body
     * @returns {(args: number[]) => number | Promise<number>}
     */
    const onGraphics = body=>([at, ...rest])=>{
        const g = get(at);
        if (!g)
        {
            return InvalidParameter;
        }
        return g.heldDc !== 0 ? ObjectBusy : body(g, rest);
    };

    /**
     * A Draw* export: a pen along the shape a path adder makes.
     *
     * @param {string} sig @param {string} adder
     */
    const draw = (sig, adder)=>fn(sig, onGraphics((g, [penAt, ...args])=>{
        const pen = pens.get(penAt);
        if (!pen)
        {
            return InvalidParameter;
        }
        return withShape(adder, args, path=>strokePath(g, pen, path, partsOf(sig).name));
    }));

    /**
     * A Fill* export: a brush inside the shape a path adder makes.
     *
     * @param {string} sig @param {string} adder
     * @param {(args: number[]) => number} [fillOf]  where the fill mode is among the arguments
     */
    const fillShape = (sig, adder, fillOf)=>fn(sig,
        onGraphics((g, [brushAt, ...args])=>{
            const brush = brushes.get(brushAt);
            if (!brush)
            {
                return InvalidParameter;
            }
            const fill = fillOf ? fillOf(args) : FillModeAlternate;
            if (fill !== FillModeAlternate && fill !== FillModeWinding)
            {
                return InvalidParameter;
            }
            return withShape(adder, fillOf ? args.slice(0, -1) : args,
                path=>fillPath(g, brush, path, partsOf(sig).name), fill);
        }));

    /**
     * The polygons of a region in world space, in device pixels.
     *
     * @param {Graphics} g @param {import('./region.js').Node} node
     */
    const regionPolygons = (g, node)=>areaOf(transformNode(node, deviceOf(g))).map(r=>
        /** @type {[number, number][]} */ ([[r.left, r.top], [r.right, r.top], [r.right, r.bottom],
            [r.left, r.bottom]]));

    /**
     * Combines a world-space shape into the clip.
     *
     * @param {Graphics} g @param {import('./region.js').Node} node @param {number} mode
     * @param {boolean} [device]  whether the shape is in device pixels already
     */
    const clipWith = (g, node, mode, device = false)=>{
        if ((mode | 0) < 0 || (mode | 0) > CombineMode.Complement)
        {
            return InvalidParameter;
        }
        const shape = device ? node : transformNode(node, deviceOf(g));
        g.state.clip = combineRegion(g.state.clip, shape, mode | 0);
        return Ok;
    };

    /** The clip in world space. @param {Graphics} g */
    const worldClip = g=>{
        const inverse = invert(deviceOf(g));
        return inverse ? transformNode(g.state.clip, inverse) : g.state.clip;
    };

    /** What of the surface the clip lets through, in device pixels. @param {Graphics} g */
    const visibleArea = g=>{
        const b = g.target.bounds();
        return combineAreas(areaOf(effectiveClip(g)), b.right > b.left && b.bottom > b.top
            ? [b] : [], 1) ?? [];
    };

    /**
     * World bounds of device pixels.
     *
     * @param {Graphics} g @param {import('../gdi32/regions.js').Rect[]} area
     */
    const worldBounds = (g, area)=>{
        if (area.length === 0)
        {
            return [0, 0, 0, 0];
        }
        const left = Math.min(...area.map(r=>r.left));
        const top = Math.min(...area.map(r=>r.top));
        const right = Math.max(...area.map(r=>r.right));
        const bottom = Math.max(...area.map(r=>r.bottom));
        const inverse = invert(deviceOf(g)) ?? [...IDENTITY];
        return boundsOfNode(transformNode(rectNode([left, top, right - left, bottom - top]),
            inverse)) ?? [0, 0, 0, 0];
    };

    /**
     * The matrix from one coordinate space to another.
     *
     * @param {Graphics} g @param {number} space
     * @returns {import('./matrix.js').Elements}
     */
    const toDevice = (g, space)=>{
        if (space === CoordinateSpaceWorld)
        {
            return deviceOf(g);
        }
        if (space === CoordinateSpaceDevice)
        {
            return [...IDENTITY];
        }
        const s = pageFactor(g);
        return multiply([s, 0, 0, s, 0, 0], g.state.base);
    };

    /**
     * Draws an image: its source rectangle onto the parallelogram whose
     * top-left, top-right and bottom-left corners are `corners` in world
     * space, sampled nearest or bilinear as the interpolation asks, through
     * the image attributes given.
     *
     * @param {Graphics} g @param {number} imageAt @param {[number, number][]} corners
     * @param {number[]} source  x y width height, in `unit`
     * @param {number} unit @param {number} attributesAt
     */
    const drawImage = (g, imageAt, corners, source, unit, attributesAt)=>{
        const image = images.get(imageAt);
        if (!image)
        {
            return InvalidParameter;
        }
        const factor = unit === Unit.Pixel || unit === Unit.World || unit === Unit.Display ? 1
            : pixelsPer(unit, image.dpiX);
        const [sx, sy, sw, sh] = source.map(v=>v * factor);
        if (!(sw !== 0 && sh !== 0))
        {
            return Ok;
        }
        const m = deviceOf(g);
        const [p0, p1, p2] = corners.map(p=>/** @type {[number, number]} */ (
            [p[0] * m[0] + p[1] * m[2] + m[4], p[0] * m[1] + p[1] * m[3] + m[5]]));
        const p3 = /** @type {[number, number]} */ ([p1[0] + p2[0] - p0[0], p1[1] + p2[1] - p0[1]]);
        // Source pixels from device: the inverse of the map taking the source rectangle there.
        const map = invert([(p1[0] - p0[0]) / sw, (p1[1] - p0[1]) / sw, (p2[0] - p0[0]) / sh,
            (p2[1] - p0[1]) / sh, p0[0] - sx * (p1[0] - p0[0]) / sw - sy * (p2[0] - p0[0]) / sh,
            p0[1] - sx * (p1[1] - p0[1]) / sw - sy * (p2[1] - p0[1]) / sh]);
        if (!map)
        {
            return Ok;
        }
        const adjust = !attributesAt ? null : attributes(attributesAt);
        const nearest = g.state.interpolation === InterpolationModeNearestNeighbor;
        const left = Math.max(0, Math.ceil(Math.min(sx, sx + sw)));
        const top = Math.max(0, Math.ceil(Math.min(sy, sy + sh)));
        if (left >= image.width || top >= image.height)
        {
            return Ok;
        }
        const right = Math.max(left, Math.min(image.width, Math.ceil(Math.max(sx, sx + sw))) - 1);
        const bottom = Math.max(top, Math.min(image.height, Math.ceil(Math.max(sy, sy + sh))) - 1);
        const sample = images.sampler(image, images.get(g.target.image), left, top,
            right - left + 1, bottom - top + 1);
        /** @param {number} x @param {number} y */
        const texel = (x, y)=>sample(Math.max(left, Math.min(right, x)),
            Math.max(top, Math.min(bottom, y)));
        // paint consumes the colour before it asks for another pixel.
        const colour = [0, 0, 0, 0];
        /** @type {import('./raster.js').Shader} */
        const shader = (x, y)=>{
            const u = Math.fround(x * map[0] + y * map[2] + map[4]);
            const v = Math.fround(x * map[1] + y * map[3] + map[5]);
            if (nearest)
            {
                const c = texel(Math.floor(u), Math.floor(v));
                colour[0] = c & 255;
                colour[1] = c >>> 8 & 255;
                colour[2] = c >>> 16 & 255;
                colour[3] = c >>> 24;
            }
            else
            {
                const fx = u - 0.5;
                const fy = v - 0.5;
                const x0 = Math.floor(fx);
                const y0 = Math.floor(fy);
                const tx = fx - x0;
                const ty = fy - y0;
                const a = texel(x0, y0);
                const b = texel(x0 + 1, y0);
                const c = texel(x0, y0 + 1);
                const d = texel(x0 + 1, y0 + 1);
                // Weighted by alpha, so a transparent neighbour lends no colour.
                const wa = (1 - tx) * (1 - ty) * (a >>> 24);
                const wb = tx * (1 - ty) * (b >>> 24);
                const wc = (1 - tx) * ty * (c >>> 24);
                const wd = tx * ty * (d >>> 24);
                const alpha = wa + wb + wc + wd;
                for (let k = 0; k < 3; k++)
                {
                    const shift = k * 8;
                    colour[k] = alpha === 0 ? 0 : Math.round(((a >>> shift & 255) * wa
                        + (b >>> shift & 255) * wb + (c >>> shift & 255) * wc
                        + (d >>> shift & 255) * wd) / alpha);
                }
                colour[3] = Math.round(alpha);
            }
            return adjust ? adjust(colour) : colour;
        };
        return lay(g, [[p0, p1, p3, p2]], FillModeAlternate, shader, false);
    };

    /**
     * The destination of a DrawImage at a point: the image at its physical
     * size, its resolution against the graphics'.
     *
     * @param {Graphics} g @param {number} imageAt @param {number} x @param {number} y
     * @returns {[number, number][] | null}
     */
    const naturalCorners = (g, imageAt, x, y)=>{
        const image = images.get(imageAt);
        if (!image)
        {
            return null;
        }
        const s = pageFactor(g);
        const w = image.width * g.dpiX / image.dpiX / s;
        const h = image.height * g.dpiY / image.dpiY / s;
        return [[x, y], [x + w, y], [x, y + h]];
    };

    /**
     * Whether the pixel a world point falls in is on the surface and inside the clip.
     *
     * @param {Graphics} g @param {number} x @param {number} y @param {number} out
     */
    const isVisiblePoint = (g, x, y, out)=>{
        if (!out)
        {
            return InvalidParameter;
        }
        const [dx, dy] = apply(deviceOf(g), [x, y]);
        const b = g.target.bounds();
        const px = Math.floor(dx);
        const py = Math.floor(dy);
        guest.set32(out, Number(px >= b.left && px < b.right && py >= b.top && py < b.bottom
            && contains(effectiveClip(g), px + 0.5, py + 0.5)));
        return Ok;
    };

    /** @param {number} at @param {number} count @param {boolean} integers */
    const cornersAt = (at, count, integers)=>kit.points(at, count, integers);

    /**
     * Saves the state on the stack, its token to `out`.
     *
     * @param {Graphics} g @param {number} out @param {boolean} container
     */
    const push = (g, out, container)=>{
        const token = nextToken++;
        g.stack.push({ token, container, state: copyState(g.state) });
        guest.set32(out, token);
        return token;
    };
    /**
     * Restores a state of the kind given: that one and every one above it
     * are gone. A token of the other kind, or of none, changes nothing.
     *
     * @param {Graphics} g @param {number} token @param {boolean} container
     */
    const pop = (g, token, container)=>{
        const at = g.stack.findIndex(entry=>entry.token === (token >>> 0));
        if (at < 0 || g.stack[at].container !== container)
        {
            return Ok;
        }
        g.state = g.stack[at].state;
        g.stack.length = at;
        return Ok;
    };

    /**
     * Begins a container: the state saved, the transform so far its base,
     * the clip so far its own, and the world, page and clip begun anew.
     *
     * @param {Graphics} g @param {number} out @param {import('./matrix.js').Elements} inner
     */
    const beginContainer = (g, out, inner)=>{
        if (!out)
        {
            return InvalidParameter;
        }
        push(g, out, true);
        const outer = deviceOf(g);
        g.state.baseClip = effectiveClip(g);
        g.state.base = multiply(inner, outer);
        g.state.world = [...IDENTITY];
        g.state.pageUnit = Unit.Display;
        g.state.pageScale = 1;
        g.state.clip = infinite();
        return Ok;
    };

    /**
     * A container's map of a source rectangle in `unit` onto a destination
     * rectangle in the world outside.
     *
     * @param {Graphics} g @param {number[]} dest @param {number[]} source @param {number} unit
     * @returns {import('./matrix.js').Elements | null}
     */
    const containerMap = (g, dest, source, unit)=>{
        const s = unit === Unit.World || unit === Unit.Display ? 1
            : pixelsPer(unit, g.dpiX) / pageFactor(g);
        const [sx, sy, sw, sh] = source.map(v=>v * s);
        const [dx, dy, dw, dh] = dest;
        if (sw === 0 || sh === 0)
        {
            return null;
        }
        return [dw / sw, 0, 0, dh / sh, dx - sx * dw / sw, dy - sy * dh / sh];
    };

    /**
     * A setter of a hint in [low, high].
     *
     * @param {string} sig @param {keyof State} key @param {number} low @param {number} high
     * @param {(v: number) => number} [map]
     */
    const setter = (sig, key, low, high, map = v=>v)=>fn(sig, onGraphics((g, [value])=>{
        if ((value | 0) < low || (value | 0) > high)
        {
            return InvalidParameter;
        }
        /** @type {any} */ (g.state)[key] = map(value | 0);
        return Ok;
    }));
    /** @param {string} sig @param {keyof State} key */
    const getter = (sig, key)=>fn(sig, onGraphics((g, [out])=>{
        if (!out)
        {
            return InvalidParameter;
        }
        guest.set32(out, /** @type {number} */ (g.state[key]));
        return Ok;
    }));

    /**
     * Fills rectangles, REALs or INTs, each a shape of its own.
     *
     * @param {string} sig @param {boolean} integers
     */
    const fillRects = (sig, integers)=>fn(sig, onGraphics((g, [brushAt, rects, count])=>{
        const brush = brushes.get(brushAt);
        if (!brush || !rects || (count | 0) <= 0)
        {
            return InvalidParameter;
        }
        const values = integers ? kit.i32s(rects, (count | 0) * 4) : kit.f32s(rects,
            (count | 0) * 4);
        const path = emptyPath();
        for (let i = 0; i < (count | 0); i++)
        {
            const [x, y, w, h] = values.slice(i * 4, i * 4 + 4);
            path.points.push([x, y], [x + w, y], [x + w, y + h], [x, y + h]);
            path.types.push(0, 1, 1, 1 | PathPointTypeCloseSubpath);
        }
        return fillPath(g, brush, path, integers ? 'GdipFillRectanglesI' : 'GdipFillRectangles');
    }));

    /**
     * Transforms points between coordinate spaces, REALs or INTs (rounded).
     *
     * @param {string} sig @param {boolean} integers
     */
    const transformPoints = (sig, integers)=>fn(sig, onGraphics((g, args)=>{
        const [destSpace, sourceSpace, at, count] = args;
        if (!at || (count | 0) <= 0 || (destSpace >>> 0) > 2
            || (sourceSpace >>> 0) > 2)
        {
            return InvalidParameter;
        }
        const inverse = invert(toDevice(g, destSpace >>> 0));
        if (!inverse)
        {
            return InvalidParameter;
        }
        const m = multiply(toDevice(g, sourceSpace >>> 0), inverse);
        const moved = kit.points(at, count | 0, integers).map(p=>{
            const [x, y] = [p[0] * m[0] + p[1] * m[2] + m[4], p[0] * m[1] + p[1] * m[3] + m[5]];
            return /** @type {[number, number]} */ (integers ? [Math.floor(x + 0.5),
                Math.floor(y + 0.5)] : [x, y]);
        });
        kit.putPoints(at, moved, integers);
        return Ok;
    }));

    /**
     * A world transform operation, the matrix it multiplies by in order.
     *
     * @param {string} sig
     * @param {(args: number[]) => import('./matrix.js').Elements | null} matrixOf
     */
    const worldOp = (sig, matrixOf)=>fn(sig, onGraphics((g, args)=>{
        const order = args[args.length - 1] >>> 0;
        const m = matrixOf(args);
        if (!m || order > MatrixOrderAppend)
        {
            return InvalidParameter;
        }
        g.state.world = combine(g.state.world, m, order);
        return Ok;
    }));

    const functions = {
        GdipCreateFromHDC: fn('Status GdipCreateFromHDC(HDC hdc, GpGraphics **graphics)',
            ([hdc, out])=>{
                if (!hdc)
                {
                    return OutOfMemory;
                }
                if (!out)
                {
                    return InvalidParameter;
                }
                return create(dcTarget(hdc >>> 0), out);
            }),
        GdipCreateFromHDC2: fn('Status GdipCreateFromHDC2(HDC hdc, HANDLE device, '
            + 'GpGraphics **graphics)', ([hdc, , out])=>functions.GdipCreateFromHDC.handler([hdc,
            out])),
        /**
         * A window's graphics draws on its DC, taken now and given back when
         * the graphics goes: what WinForms makes for a control
         * (Control.CreateGraphics), NULL being the screen's.
         */
        GdipCreateFromHWND: fn('Status GdipCreateFromHWND(HWND hwnd, GpGraphics **graphics)',
            ([hwnd, out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                const hdc = host.user32 ? host.user32('GetDC', [hwnd]) >>> 0 : 0;
                if (hdc === 0)
                {
                    return OutOfMemory;
                }
                return create(dcTarget(hdc), out, 96, 96, hwnd >>> 0 || -1);
            }),
        GdipCreateFromHWNDICM: fn('Status GdipCreateFromHWNDICM(HWND hwnd, GpGraphics **graphics)',
            ([hwnd, out])=>functions.GdipCreateFromHWND.handler([hwnd,
                out])),
        /** A bitmap's graphics at its resolution; an indexed bitmap has none. */
        GdipGetImageGraphicsContext: fn('Status GdipGetImageGraphicsContext(GpImage *image, '
            + 'GpGraphics **graphics)', ([at, out])=>{
            const image = images.get(at);
            if (!image || !out)
            {
                return InvalidParameter;
            }
            if ((image.format & 0x10000) !== 0)
            {
                return OutOfMemory;
            }
            return create(imageTarget(at), out, image.dpiX, image.dpiY);
        }),
        /** 32bpp PARGB at the graphics' resolution. */
        GdipCreateBitmapFromGraphics: fn('Status GdipCreateBitmapFromGraphics(INT width, '
            + 'INT height, GpGraphics *graphics, GpBitmap **bitmap)', ([width, height, at, out])=>{
            const g = get(at);
            if (!g || !out || (width | 0) <= 0 || (height | 0) <= 0)
            {
                return InvalidParameter;
            }
            const made = images.create(width | 0, height | 0, 0xe200b, g.dpiX, g.dpiY);
            if (made === 0)
            {
                return OutOfMemory;
            }
            guest.setPtr(out, made);
            return Ok;
        }),
        GdipDeleteGraphics: fn('Status GdipDeleteGraphics(GpGraphics *graphics)', ([at])=>{
            const g = get(at);
            if (!g)
            {
                return InvalidParameter;
            }
            if (g.heldDc !== 0)
            {
                return ObjectBusy;
            }
            if (g.window !== 0 && host.user32)
            {
                host.user32('ReleaseDC', [g.window === -1 ? 0 : g.window, g.target.hdc]);
            }
            kit.remove(at, 'graphics');
            return Ok;
        }),
        /**
         * A DC's graphics hands its DC; a bitmap's, a memory DC filled with a
         * key colour, as GDI+'s is - the bitmap's pixels are not read - and
         * on ReleaseDC every pixel GDI drew, the key's aside, goes into it.
         */
        GdipGetDC: fn('Status GdipGetDC(GpGraphics *graphics, HDC *hdc)', onGraphics((g, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            if (g.target.hdc !== 0)
            {
                g.heldDc = g.target.hdc;
                g.release = null;
                guest.setPtr(out, g.heldDc);
                return Ok;
            }
            const image = images.get(g.target.image);
            if (!image || !gdi32)
            {
                return GenericError;
            }
            const memory = gdi32('CreateCompatibleDC', [0]);
            const made = memory === 0 ? null : images.dibSection(memory, image.width,
                image.height);
            if (!made)
            {
                return GenericError;
            }
            const { section, bits } = made;
            const old = gdi32('SelectObject', [memory, section]);
            const count = image.width * image.height;
            writeRecords(guest, bits, count * 4, chunk=>{
                new Uint32Array(chunk.buffer, chunk.byteOffset, chunk.length / 4).fill(DC_KEY);
            }, 4);
            g.heldDc = memory;
            g.release = ()=>{
                // Only what GDI drew goes back, opaque: the key marks the rest.
                for (let i = 0; i < count; i++)
                {
                    const v = guest.u32(bits + i * 4);
                    if ((v & 0xffffff) !== DC_KEY)
                    {
                        images.writeBgra(image, i % image.width, Math.floor(i / image.width),
                            1, 1,
                            Uint8Array.of(v & 0xff, v >>> 8 & 0xff, v >>> 16 & 0xff, 255));
                    }
                }
                gdi32('SelectObject', [memory, old]);
                gdi32('DeleteObject', [section]);
                gdi32('DeleteDC', [memory]);
            };
            guest.setPtr(out, memory);
            return Ok;
        })),
        GdipReleaseDC: fn('Status GdipReleaseDC(GpGraphics *graphics, HDC hdc)', ([at, hdc])=>{
            const g = get(at);
            if (!g || g.heldDc === 0 || (hdc >>> 0) !== g.heldDc)
            {
                return InvalidParameter;
            }
            g.release?.();
            g.release = null;
            g.heldDc = 0;
            return Ok;
        }),
        /**
         * A
         * comment is a metafile's, and nothing here records one.
         */
        GdipComment: fn('Status GdipComment(GpGraphics *graphics, UINT size, const BYTE *data)',
            onGraphics((_g, [, data])=>(!data ? InvalidParameter
                : Ok))),
        /** A copy of the bitmap, drawn as it is. */
        GdipCreateCachedBitmap: fn('Status GdipCreateCachedBitmap(GpBitmap *bitmap, '
            + 'GpGraphics *graphics, GpCachedBitmap **cached)', ([at, graphicsAt, out])=>{
            if (!images.get(at) || !get(graphicsAt) || !out)
            {
                return InvalidParameter;
            }
            const copy = images.clone(at);
            if (copy === 0)
            {
                return OutOfMemory;
            }
            kit.add('cached', { image: copy }, out);
            return Ok;
        }),
        GdipDeleteCachedBitmap: fn('Status GdipDeleteCachedBitmap(GpCachedBitmap *cached)',
            ([at])=>{
                const cached = kit.get(at, 'cached');
                if (!cached)
                {
                    return InvalidParameter;
                }
                images.functions.GdipDisposeImage.handler([cached.image]);
                kit.remove(at, 'cached');
                return Ok;
            }),
        /** Its pixels one to one at the device point the world point lands on. */
        GdipDrawCachedBitmap: fn('Status GdipDrawCachedBitmap(GpGraphics *graphics, '
            + 'GpCachedBitmap *cached, INT x, INT y)', onGraphics((g, [at, x, y])=>{
            const cached = kit.get(at, 'cached');
            const image = cached && images.get(cached.image);
            if (!image)
            {
                return InvalidParameter;
            }
            const inverse = invert(deviceOf(g)) ?? [...IDENTITY];
            const [dx, dy] = apply(deviceOf(g), [x | 0, y | 0]);
            const corners = /** @type {[number, number][]} */ ([[dx, dy], [dx + image.width,
                dy],
            [dx, dy + image.height]]).map(p=>apply(inverse, p));
            return drawImage(g, cached.image, corners, [0, 0, image.width, image.height],
                Unit.Pixel, 0);
        })),
        /** Drawn already. */
        GdipFlush: fn('Status GdipFlush(GpGraphics *graphics, FlushIntention intention)',
            onGraphics(()=>Ok)),
        GdipGraphicsSetAbort: fn('Status GdipGraphicsSetAbort(GpGraphics *graphics, '
            + 'GdiplusAbort *abort)', onGraphics(()=>Ok)),
        /** World is not a page unit. */
        GdipSetPageUnit: fn('Status GdipSetPageUnit(GpGraphics *graphics, GpUnit unit)',
            onGraphics((g, [unit])=>{
                if ((unit >>> 0) === Unit.World || (unit >>> 0) > Unit.Millimeter)
                {
                    return InvalidParameter;
                }
                g.state.pageUnit = unit >>> 0;
                return Ok;
            })),
        GdipGetPageUnit: getter('Status GdipGetPageUnit(GpGraphics *graphics, GpUnit *unit)',
            'pageUnit'),
        GdipSetPageScale: fn('Status GdipSetPageScale(GpGraphics *graphics, REAL scale)',
            onGraphics((g, [scale])=>{
                const value = kit.real(scale);
                if (!(value > 0) || value > 1000000032)
                {
                    return InvalidParameter;
                }
                g.state.pageScale = value;
                return Ok;
            })),
        GdipGetPageScale: fn('Status GdipGetPageScale(GpGraphics *graphics, REAL *scale)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, g.state.pageScale);
                return Ok;
            })),
        GdipResetPageTransform: fn('Status GdipResetPageTransform(GpGraphics *graphics)',
            onGraphics(g=>{
                g.state.pageUnit = Unit.Display;
                g.state.pageScale = 1;
                return Ok;
            })),
        GdipSetWorldTransform: fn('Status GdipSetWorldTransform(GpGraphics *graphics, '
            + 'GpMatrix *matrix)', onGraphics((g, [matrix])=>{
            const m = matrices.elements(matrix);
            if (!m || !invert(m))
            {
                return InvalidParameter;
            }
            g.state.world = [...m];
            return Ok;
        })),
        GdipGetWorldTransform: fn('Status GdipGetWorldTransform(GpGraphics *graphics, '
            + 'GpMatrix *matrix)', onGraphics((g, [matrix])=>(matrices.set(matrix,
            [...g.state.world]) ? Ok : InvalidParameter))),
        GdipResetWorldTransform: fn('Status GdipResetWorldTransform(GpGraphics *graphics)',
            onGraphics(g=>{
                g.state.world = [...IDENTITY];
                return Ok;
            })),
        GdipMultiplyWorldTransform: worldOp('Status GdipMultiplyWorldTransform(GpGraphics *, '
            + 'const GpMatrix *, MatrixOrder)', ([matrix])=>{
            const m = matrices.elements(matrix);
            return m && invert(m) ? m : null;
        }),
        GdipTranslateWorldTransform: worldOp('Status GdipTranslateWorldTransform('
            + 'GpGraphics *graphics, REAL dx, REAL dy, GpMatrixOrder order)',
        ([dx, dy])=>[1, 0, 0, 1, kit.real(dx),
            kit.real(dy)]),
        GdipScaleWorldTransform: worldOp('Status GdipScaleWorldTransform(GpGraphics *graphics, '
            + 'REAL sx, REAL sy, GpMatrixOrder order)', ([sx, sy])=>{
            const [x, y] = [kit.real(sx), kit.real(sy)];
            return x === 0 || y === 0 ? null : [x, 0, 0, y, 0, 0];
        }),
        GdipRotateWorldTransform: worldOp('Status GdipRotateWorldTransform(GpGraphics *graphics, '
            + 'REAL angle, GpMatrixOrder order)', ([angle])=>rotation(kit.real(angle))),
        GdipTransformPoints: transformPoints('Status GdipTransformPoints(GpGraphics *graphics, '
            + 'GpCoordinateSpace dest, GpCoordinateSpace source, GpPointF *points, INT count)',
        false),
        GdipTransformPointsI: transformPoints('Status GdipTransformPointsI(GpGraphics *graphics, '
            + 'GpCoordinateSpace dest, GpCoordinateSpace src, GpPoint *points, INT count)', true),
        /**
         * Default and HighSpeed are None, HighQuality AntiAlias, as GDI+
         * reports them back.
         */
        GdipSetSmoothingMode: setter('Status GdipSetSmoothingMode(GpGraphics *graphics, '
            + 'SmoothingMode mode)', 'smoothing', 0, SmoothingModeAntiAlias8x8, v=>(v === 0
        || v === 1 ? SmoothingModeNone : v === 2 ? SmoothingModeAntiAlias : v)),
        GdipGetSmoothingMode: getter('Status GdipGetSmoothingMode(GpGraphics *graphics, '
            + 'SmoothingMode *mode)', 'smoothing'),
        GdipSetCompositingMode: setter('Status GdipSetCompositingMode(GpGraphics *graphics, '
            + 'CompositingMode mode)', 'compositing', 0, 1),
        GdipGetCompositingMode: getter('Status GdipGetCompositingMode(GpGraphics *graphics, '
            + 'CompositingMode *mode)', 'compositing'),
        GdipSetCompositingQuality: setter('Status GdipSetCompositingQuality(GpGraphics *graphics, '
            + 'CompositingQuality quality)', 'quality', 0, 4),
        GdipGetCompositingQuality: getter('Status GdipGetCompositingQuality(GpGraphics *graphics, '
            + 'CompositingQuality *quality)', 'quality'),
        /** Default and LowQuality are Bilinear, HighQuality HighQualityBicubic. */
        GdipSetInterpolationMode: setter('Status GdipSetInterpolationMode(GpGraphics *graphics, '
            + 'InterpolationMode mode)', 'interpolation', 0, InterpolationModeHighQualityBicubic,
        v=>(v === 0 || v === 1 ? InterpolationModeBilinear : v === 2
            ? InterpolationModeHighQualityBicubic : v)),
        GdipGetInterpolationMode: getter('Status GdipGetInterpolationMode(GpGraphics *graphics, '
            + 'InterpolationMode *mode)', 'interpolation'),
        GdipSetPixelOffsetMode: setter('Status GdipSetPixelOffsetMode(GpGraphics *graphics, '
            + 'PixelOffsetMode mode)', 'pixelOffset', 0, 4),
        GdipGetPixelOffsetMode: getter('Status GdipGetPixelOffsetMode(GpGraphics *graphics, '
            + 'PixelOffsetMode *mode)', 'pixelOffset'),
        GdipSetTextRenderingHint: setter('Status GdipSetTextRenderingHint(GpGraphics *graphics, '
            + 'TextRenderingHint hint)', 'textHint', 0, 5),
        GdipGetTextRenderingHint: getter('Status GdipGetTextRenderingHint(GpGraphics *graphics, '
            + 'TextRenderingHint *hint)', 'textHint'),
        /** 0 to 12. */
        GdipSetTextContrast: setter('Status GdipSetTextContrast(GpGraphics *graphics, '
            + 'UINT contrast)', 'textContrast', 0, 12),
        GdipGetTextContrast: getter('Status GdipGetTextContrast(GpGraphics *graphics, '
            + 'UINT *contrast)', 'textContrast'),
        GdipSetRenderingOrigin: fn('Status GdipSetRenderingOrigin(GpGraphics *graphics, INT x, '
            + 'INT y)', onGraphics((g, [x, y])=>{
            g.state.origin = [x | 0, y | 0];
            return Ok;
        })),
        GdipGetRenderingOrigin: fn('Status GdipGetRenderingOrigin(GpGraphics *graphics, INT *x, '
            + 'INT *y)', onGraphics((g, [x, y])=>{
            if (!x || !y)
            {
                return InvalidParameter;
            }
            guest.set32(x, g.state.origin[0]);
            guest.set32(y, g.state.origin[1]);
            return Ok;
        })),
        GdipGetDpiX: fn('Status GdipGetDpiX(GpGraphics *graphics, REAL *dpi)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, g.dpiX);
                return Ok;
            })),
        GdipGetDpiY: fn('Status GdipGetDpiY(GpGraphics *graphics, REAL *dpi)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.setF32(out, g.dpiY);
                return Ok;
            })),
        /**
         * Every
         * surface here is 32 bits, so each colour is its own nearest.
         */
        GdipGetNearestColor: fn('Status GdipGetNearestColor(GpGraphics *graphics, ARGB *color)',
            onGraphics((_g, [colour])=>(!colour
                ? InvalidParameter : Ok))),
        GdipSaveGraphics: fn('Status GdipSaveGraphics(GpGraphics *graphics, GraphicsState *state)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                push(g, out, false);
                return Ok;
            })),
        GdipRestoreGraphics: fn('Status GdipRestoreGraphics(GpGraphics *graphics, '
            + 'GraphicsState state)', onGraphics((g, [token])=>pop(g, token, false))),
        GdipBeginContainer2: fn('Status GdipBeginContainer2(GpGraphics *graphics, '
            + 'GraphicsContainer *state)', onGraphics((g, [out])=>beginContainer(g, out,
            [...IDENTITY]))),
        GdipBeginContainer: fn('Status GdipBeginContainer(GpGraphics *graphics, '
            + 'const GpRectF *dest, const GpRectF *source, GpUnit unit, GraphicsContainer *state)',
        onGraphics((g, [dest, source, unit, out])=>{
            if (!dest || !source || (unit >>> 0) > Unit.Millimeter)
            {
                return InvalidParameter;
            }
            const inner = containerMap(g, kit.f32s(dest, 4), kit.f32s(source, 4), unit >>> 0);
            return inner ? beginContainer(g, out, inner) : InvalidParameter;
        })),
        GdipBeginContainerI: fn('Status GdipBeginContainerI(GpGraphics *graphics, '
            + 'const GpRect *dstrect, const GpRect *srcrect, GpUnit unit, '
            + 'GraphicsContainer *state)', onGraphics((g, [dest, source, unit, out])=>{
            if (!dest || !source || (unit >>> 0) > Unit.Millimeter)
            {
                return InvalidParameter;
            }
            const inner = containerMap(g, kit.i32s(dest, 4), kit.i32s(source, 4), unit >>> 0);
            return inner ? beginContainer(g, out, inner) : InvalidParameter;
        })),
        GdipEndContainer: fn('Status GdipEndContainer(GpGraphics *graphics, '
            + 'GraphicsContainer state)', onGraphics((g, [token])=>pop(g, token, true))),
        GdipSetClipRect: fn('Status GdipSetClipRect(GpGraphics *graphics, REAL x, REAL y, '
            + 'REAL width, REAL height, CombineMode mode)',
        onGraphics((g, [x, y, w, h, mode])=>clipWith(g,
            rectNode([x, y, w, h].map(kit.real)), mode))),
        GdipSetClipRectI: fn('Status GdipSetClipRectI(GpGraphics *, INT x, INT y, INT w, INT h, '
            + 'INT CombineMode)', onGraphics((g, [x, y, w, h, mode])=>clipWith(g,
            rectNode([x, y, w, h].map(v=>v | 0)), mode))),
        GdipSetClipPath: fn('Status GdipSetClipPath(GpGraphics *graphics, GpPath *path, '
            + 'CombineMode mode)', onGraphics((g, [at, mode])=>{
            const path = paths.get(at);
            return path ? clipWith(g, pathNode(path), mode) : InvalidParameter;
        })),
        GdipSetClipRegion: fn('Status GdipSetClipRegion(GpGraphics *graphics, GpRegion *region, '
            + 'CombineMode mode)', onGraphics((g, [at, mode])=>{
            const node = regions.node(at);
            return node ? clipWith(g, node, mode) : InvalidParameter;
        })),
        /** The HRGN is in device pixels; NULL is infinite. */
        GdipSetClipHrgn: fn('Status GdipSetClipHrgn(GpGraphics *graphics, HRGN hrgn, '
            + 'CombineMode mode)', onGraphics((g, [hrgn, mode])=>{
            if (!hrgn)
            {
                return clipWith(g, infinite(), mode, true);
            }
            const rects = regions.hrgnRects(hrgn);
            if (!rects)
            {
                return InvalidParameter;
            }
            /** @type {import('./region.js').Node} */
            let node = { type: 'empty' };
            for (const [l, t, r, b] of rects)
            {
                node = combineRegion(node, rectNode([l, t, r - l, b - t]), CombineMode.Union);
            }
            return clipWith(g, node, mode, true);
        })),
        GdipSetClipGraphics: fn('Status GdipSetClipGraphics(GpGraphics *graphics, '
            + 'GpGraphics *other, CombineMode)', onGraphics((g, [at, mode])=>{
            const other = get(at);
            return other ? clipWith(g, other.state.clip, mode, true) : InvalidParameter;
        })),
        GdipResetClip: fn('Status GdipResetClip(GpGraphics *graphics)', onGraphics(g=>{
            g.state.clip = infinite();
            return Ok;
        })),
        /** In world units. */
        GdipTranslateClip: fn('Status GdipTranslateClip(GpGraphics *graphics, REAL dx, REAL dy)',
            onGraphics((g, [dx, dy])=>{
                const m = deviceOf(g);
                const [x, y] = [kit.real(dx), kit.real(dy)];
                g.state.clip = transformNode(g.state.clip, [1, 0, 0, 1, x * m[0] + y * m[2],
                    x * m[1] + y * m[3]]);
                return Ok;
            })),
        GdipTranslateClipI: fn('Status GdipTranslateClipI(GpGraphics *graphics, INT dx, INT dy)',
            onGraphics((g, [dx, dy])=>{
                const m = deviceOf(g);
                g.state.clip = transformNode(g.state.clip, [1, 0, 0, 1,
                    (dx | 0) * m[0] + (dy | 0) * m[2], (dx | 0) * m[1] + (dy | 0) * m[3]]);
                return Ok;
            })),
        /** In world space. */
        GdipGetClip: fn('Status GdipGetClip(GpGraphics *graphics, GpRegion *region)',
            onGraphics((g, [at])=>(regions.set(at, worldClip(g)) ? Ok
                : InvalidParameter))),
        GdipGetClipBounds: fn('Status GdipGetClipBounds(GpGraphics *graphics, GpRectF *rect)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                kit.putF32s(out, boundsOfNode(worldClip(g)) ?? [0, 0, 0, 0]);
                return Ok;
            })),
        GdipGetClipBoundsI: fn('Status GdipGetClipBoundsI(GpGraphics *graphics, GpRect *rect)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32s(out, (boundsOfNode(worldClip(g)) ?? [0, 0, 0,
                    0]).map(v=>Math.round(v)));
                return Ok;
            })),
        GdipGetVisibleClipBounds: fn('Status GdipGetVisibleClipBounds(GpGraphics *graphics, '
            + 'GpRectF *rect)', onGraphics((g, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            kit.putF32s(out, worldBounds(g, visibleArea(g)));
            return Ok;
        })),
        GdipGetVisibleClipBoundsI: fn('Status GdipGetVisibleClipBoundsI(GpGraphics *graphics, '
            + 'GpRect *rect)', onGraphics((g, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            guest.set32s(out, worldBounds(g, visibleArea(g)).map(v=>Math.round(v)));
            return Ok;
        })),
        GdipIsClipEmpty: fn('Status GdipIsClipEmpty(GpGraphics *graphics, BOOL *result)',
            onGraphics((g, [out])=>{
                if (!out)
                {
                    return InvalidParameter;
                }
                guest.set32(out, Number(areaOf(g.state.clip).length === 0));
                return Ok;
            })),
        GdipIsVisibleClipEmpty: fn('Status GdipIsVisibleClipEmpty(GpGraphics *graphics, '
            + 'BOOL *result)', onGraphics((g, [out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            guest.set32(out, Number(visibleArea(g).length === 0));
            return Ok;
        })),
        GdipIsVisiblePoint: fn('Status GdipIsVisiblePoint(GpGraphics *graphics, REAL x, REAL y, '
            + 'BOOL *result)', onGraphics((g, [x, y, out])=>isVisiblePoint(g, kit.real(x),
            kit.real(y), out))),
        GdipIsVisiblePointI: fn('Status GdipIsVisiblePointI(GpGraphics *graphics, INT x, INT y, '
            + 'BOOL *result)', onGraphics((g, [x, y, out])=>isVisiblePoint(g, x | 0, y | 0,
            out))),
        GdipIsVisibleRect: fn('Status GdipIsVisibleRect(GpGraphics *, REAL x, REAL y, REAL w, '
            + 'REAL h, BOOL *)', onGraphics((g, [x, y, w, h, out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            const shape = transformNode(rectNode([x, y, w, h].map(kit.real)), deviceOf(g));
            guest.set32(out, Number((combineAreas(visibleArea(g), areaOf(shape), 1) ?? [])
                .length > 0));
            return Ok;
        })),
        GdipIsVisibleRectI: fn('Status GdipIsVisibleRectI(GpGraphics *, INT x, INT y, INT w, '
            + 'INT h, BOOL *)', onGraphics((g, [x, y, w, h, out])=>{
            if (!out)
            {
                return InvalidParameter;
            }
            const shape = transformNode(rectNode([x, y, w, h].map(v=>v | 0)), deviceOf(g));
            guest.set32(out, Number((combineAreas(visibleArea(g), areaOf(shape), 1) ?? [])
                .length > 0));
            return Ok;
        })),
        /** Every pixel inside the clip becomes the colour, as SourceCopy lays it. */
        GdipGraphicsClear: fn('Status GdipGraphicsClear(GpGraphics *graphics, ARGB color)',
            onGraphics((g, [colour])=>{
                const b = g.target.bounds();
                if (b.right <= b.left || b.bottom <= b.top)
                {
                    return Ok;
                }
                const value = [colour & 0xff, colour >>> 8 & 0xff, colour >>> 16 & 0xff,
                    colour >>> 24];
                const mode = g.state.compositing;
                g.state.compositing = CompositingModeSourceCopy;
                lay(g, [[[b.left, b.top], [b.right, b.top], [b.right, b.bottom], [b.left,
                    b.bottom]]],
                FillModeAlternate, ()=>value, false);
                g.state.compositing = mode;
                return Ok;
            })),
        GdipDrawLine: draw('Status GdipDrawLine(GpGraphics *, GpPen *, REAL x1, REAL y1, REAL x2, '
            + 'REAL y2)', 'GdipAddPathLine'),
        GdipDrawLineI: draw('Status GdipDrawLineI(GpGraphics *, GpPen *, INT x1, INT y1, INT x2, '
            + 'INT y2)', 'GdipAddPathLineI'),
        GdipDrawLines: draw('Status GdipDrawLines(GpGraphics *, GpPen *, const GpPointF *, '
            + 'INT count)', 'GdipAddPathLine2'),
        GdipDrawLinesI: draw('Status GdipDrawLinesI(GpGraphics *, GpPen *, const GpPoint *, '
            + 'INT count)', 'GdipAddPathLine2I'),
        GdipDrawArc: draw('Status GdipDrawArc(GpGraphics *, GpPen *, REAL x, REAL y, REAL w, '
            + 'REAL h, REAL start, REAL sweep)', 'GdipAddPathArc'),
        GdipDrawArcI: draw('Status GdipDrawArcI(GpGraphics *, GpPen *, INT x, INT y, INT w, '
            + 'INT h, REAL start, REAL sweep)', 'GdipAddPathArcI'),
        GdipDrawBezier: draw('Status GdipDrawBezier(GpGraphics *graphics, GpPen *pen, REAL x1, '
            + 'REAL y1, REAL x2, REAL y2, REAL x3, REAL y3, REAL x4, REAL y4)',
        'GdipAddPathBezier'),
        GdipDrawBezierI: draw('Status GdipDrawBezierI(GpGraphics *graphics, GpPen *pen, INT x1, '
            + 'INT y1, INT x2, INT y2, INT x3, INT y3, INT x4, INT y4)', 'GdipAddPathBezierI'),
        GdipDrawBeziers: draw('Status GdipDrawBeziers(GpGraphics *, GpPen *, const GpPointF *, '
            + 'INT count)', 'GdipAddPathBeziers'),
        GdipDrawBeziersI: draw('Status GdipDrawBeziersI(GpGraphics *, GpPen *, const GpPoint *, '
            + 'INT count)', 'GdipAddPathBeziersI'),
        GdipDrawCurve: draw('Status GdipDrawCurve(GpGraphics *, GpPen *, const GpPointF *, '
            + 'INT count)', 'GdipAddPathCurve'),
        GdipDrawCurveI: draw('Status GdipDrawCurveI(GpGraphics *, GpPen *, const GpPoint *, '
            + 'INT count)', 'GdipAddPathCurveI'),
        GdipDrawCurve2: draw('Status GdipDrawCurve2(GpGraphics *, GpPen *, const GpPointF *, INT, '
            + 'REAL tension)', 'GdipAddPathCurve2'),
        GdipDrawCurve2I: draw('Status GdipDrawCurve2I(GpGraphics *, GpPen *, const GpPoint *, '
            + 'INT, REAL tension)', 'GdipAddPathCurve2I'),
        GdipDrawCurve3: draw('Status GdipDrawCurve3(GpGraphics *graphics, GpPen *pen, '
            + 'const GpPointF *points, INT count, INT offset, INT numberOfSegments, REAL tension)',
        'GdipAddPathCurve3'),
        GdipDrawCurve3I: draw('Status GdipDrawCurve3I(GpGraphics *graphics, GpPen *pen, '
            + 'const GpPoint *points, INT count, INT offset, INT numberOfSegments, REAL tension)',
        'GdipAddPathCurve3I'),
        GdipDrawClosedCurve: draw('Status GdipDrawClosedCurve(GpGraphics *, GpPen *, '
            + 'const GpPointF *, INT count)', 'GdipAddPathClosedCurve'),
        GdipDrawClosedCurveI: draw('Status GdipDrawClosedCurveI(GpGraphics *, GpPen *, '
            + 'const GpPoint *, INT count)', 'GdipAddPathClosedCurveI'),
        GdipDrawClosedCurve2: draw('Status GdipDrawClosedCurve2(GpGraphics *graphics, GpPen *pen, '
            + 'const GpPointF *points, INT count, REAL tension)', 'GdipAddPathClosedCurve2'),
        GdipDrawClosedCurve2I: draw('Status GdipDrawClosedCurve2I(GpGraphics *graphics, '
            + 'GpPen *pen, const GpPoint *points, INT count, REAL tension)',
        'GdipAddPathClosedCurve2I'),
        GdipDrawEllipse: draw('Status GdipDrawEllipse(GpGraphics *, GpPen *, REAL x, REAL y, '
            + 'REAL w, REAL h)', 'GdipAddPathEllipse'),
        GdipDrawEllipseI: draw('Status GdipDrawEllipseI(GpGraphics *, GpPen *, INT x, INT y, '
            + 'INT w, INT h)', 'GdipAddPathEllipseI'),
        GdipDrawPie: draw('Status GdipDrawPie(GpGraphics *, GpPen *, REAL x, REAL y, REAL w, '
            + 'REAL h, REAL start, REAL sweep)', 'GdipAddPathPie'),
        GdipDrawPieI: draw('Status GdipDrawPieI(GpGraphics *, GpPen *, INT x, INT y, INT w, '
            + 'INT h, REAL start, REAL sweep)', 'GdipAddPathPieI'),
        GdipDrawPolygon: draw('Status GdipDrawPolygon(GpGraphics *, GpPen *, const GpPointF *, '
            + 'INT count)', 'GdipAddPathPolygon'),
        GdipDrawPolygonI: draw('Status GdipDrawPolygonI(GpGraphics *, GpPen *, const GpPoint *, '
            + 'INT count)', 'GdipAddPathPolygonI'),
        GdipDrawRectangle: draw('Status GdipDrawRectangle(GpGraphics *, GpPen *, REAL x, REAL y, '
            + 'REAL w, REAL h)', 'GdipAddPathRectangle'),
        GdipDrawRectangleI: draw('Status GdipDrawRectangleI(GpGraphics *, GpPen *, INT x, INT y, '
            + 'INT w, INT h)', 'GdipAddPathRectangleI'),
        GdipDrawRectangles: draw('Status GdipDrawRectangles(GpGraphics *, GpPen *, '
            + 'const GpRectF *, INT count)', 'GdipAddPathRectangles'),
        GdipDrawRectanglesI: draw('Status GdipDrawRectanglesI(GpGraphics *, GpPen *, '
            + 'const GpRect *, INT count)', 'GdipAddPathRectanglesI'),
        GdipDrawPath: fn('Status GdipDrawPath(GpGraphics *graphics, GpPen *pen, GpPath *path)',
            onGraphics((g, [penAt, at])=>{
                const pen = pens.get(penAt);
                const path = paths.get(at);
                return pen && path ? strokePath(g, pen, path, 'GdipDrawPath') : InvalidParameter;
            })),
        GdipFillPath: fn('Status GdipFillPath(GpGraphics *graphics, GpBrush *brush, GpPath *path)',
            onGraphics((g, [brushAt, at])=>{
                const brush = brushes.get(brushAt);
                const path = paths.get(at);
                return brush && path ? fillPath(g, brush, path, 'GdipFillPath') : InvalidParameter;
            })),
        GdipFillRectangle: fillShape('Status GdipFillRectangle(GpGraphics *, GpBrush *, REAL x, '
            + 'REAL y, REAL w, REAL h)', 'GdipAddPathRectangle'),
        GdipFillRectangleI: fillShape('Status GdipFillRectangleI(GpGraphics *, GpBrush *, INT x, '
            + 'INT y, INT w, INT h)', 'GdipAddPathRectangleI'),
        GdipFillRectangles: fillRects('Status GdipFillRectangles(GpGraphics *, GpBrush *, '
            + 'const GpRectF *, INT count)', false),
        GdipFillRectanglesI: fillRects('Status GdipFillRectanglesI(GpGraphics *, GpBrush *, '
            + 'const GpRect *, INT count)', true),
        GdipFillEllipse: fillShape('Status GdipFillEllipse(GpGraphics *, GpBrush *, REAL x, '
            + 'REAL y, REAL w, REAL h)', 'GdipAddPathEllipse'),
        GdipFillEllipseI: fillShape('Status GdipFillEllipseI(GpGraphics *, GpBrush *, INT x, '
            + 'INT y, INT w, INT h)', 'GdipAddPathEllipseI'),
        GdipFillPie: fillShape('Status GdipFillPie(GpGraphics *, GpBrush *, REAL x, REAL y, '
            + 'REAL w, REAL h, REAL start, REAL sweep)', 'GdipAddPathPie'),
        GdipFillPieI: fillShape('Status GdipFillPieI(GpGraphics *, GpBrush *, INT x, INT y, '
            + 'INT w, INT h, REAL start, REAL sweep)', 'GdipAddPathPieI'),
        GdipFillPolygon: fillShape('Status GdipFillPolygon(GpGraphics *, GpBrush *, '
            + 'const GpPointF *, INT, IN GpFillMode)', 'GdipAddPathPolygon',
        args=>args[args.length - 1] >>> 0),
        GdipFillPolygonI: fillShape('Status GdipFillPolygonI(GpGraphics *, GpBrush *, '
            + 'const GpPoint *, INT, IN GpFillMode)', 'GdipAddPathPolygonI',
        args=>args[args.length - 1] >>> 0),
        GdipFillPolygon2: fillShape('Status GdipFillPolygon2(GpGraphics *, GpBrush *, '
            + 'const GpPointF *, INT count)', 'GdipAddPathPolygon'),
        GdipFillPolygon2I: fillShape('Status GdipFillPolygon2I(GpGraphics *, GpBrush *, '
            + 'const GpPoint *, INT count)', 'GdipAddPathPolygonI'),
        GdipFillClosedCurve: fillShape('Status GdipFillClosedCurve(GpGraphics *, GpBrush *, '
            + 'const GpPointF *, INT count)', 'GdipAddPathClosedCurve'),
        GdipFillClosedCurveI: fillShape('Status GdipFillClosedCurveI(GpGraphics *, GpBrush *, '
            + 'const GpPoint *, INT count)', 'GdipAddPathClosedCurveI'),
        GdipFillClosedCurve2: fillShape('Status GdipFillClosedCurve2(GpGraphics *, GpBrush *, '
            + 'const GpPointF *, INT count, REAL tension, GpFillMode fill)',
        'GdipAddPathClosedCurve2',
        args=>args[args.length - 1] >>> 0),
        GdipFillClosedCurve2I: fillShape('Status GdipFillClosedCurve2I(GpGraphics *, GpBrush *, '
            + 'const GpPoint *, INT, IN REAL, IN GpFillMode)',
        'GdipAddPathClosedCurve2I',
        args=>args[args.length - 1] >>> 0),
        GdipFillRegion: fn('Status GdipFillRegion(GpGraphics *graphics, GpBrush *brush, '
            + 'GpRegion *region)', onGraphics((g, [brushAt, at])=>{
            const brush = brushes.get(brushAt);
            const node = regions.node(at);
            if (!brush || !node)
            {
                return InvalidParameter;
            }
            const shader = shaderOf(brush, deviceOf(g), sources(g));
            if (!shader)
            {
                diverge('GdipFillRegion',
                    `a brush of type ${brush.type} that could not be laid`,
                    'loss');
                return Ok;
            }
            const polygons = regionPolygons(g, node);
            return polygons.length === 0 ? Ok : lay(g, polygons, FillModeWinding, shader,
                false);
        })),
        GdipDrawImage: fn('Status GdipDrawImage(GpGraphics *graphics, GpImage *image, REAL x, '
            + 'REAL y)', onGraphics((g, [at, x, y])=>{
            const corners = naturalCorners(g, at, kit.real(x), kit.real(y));
            const image = images.get(at);
            return corners && image ? drawImage(g, at, corners, [0, 0, image.width,
                image.height],
            Unit.Pixel, 0) : InvalidParameter;
        })),
        GdipDrawImageI: fn('Status GdipDrawImageI(GpGraphics *graphics, GpImage *image, INT x, '
            + 'INT y)', onGraphics((g, [at, x, y])=>{
            const corners = naturalCorners(g, at, x | 0, y | 0);
            const image = images.get(at);
            return corners && image ? drawImage(g, at, corners, [0, 0, image.width,
                image.height],
            Unit.Pixel, 0) : InvalidParameter;
        })),
        GdipDrawImageRect: fn('Status GdipDrawImageRect(GpGraphics *, GpImage *, REAL x, REAL y, '
            + 'REAL w, REAL h)', onGraphics((g, [at, ...rect])=>{
            const image = images.get(at);
            const [x, y, w, h] = rect.map(kit.real);
            return image ? drawImage(g, at, [[x, y], [x + w, y], [x, y + h]],
                [0, 0, image.width, image.height], Unit.Pixel, 0)
                : InvalidParameter;
        })),
        GdipDrawImageRectI: fn('Status GdipDrawImageRectI(GpGraphics *, GpImage *, INT x, INT y, '
            + 'INT w, INT h)', onGraphics((g, [at, ...rect])=>{
            const image = images.get(at);
            const [x, y, w, h] = rect.map(v=>v | 0);
            return image ? drawImage(g, at, [[x, y], [x + w, y], [x, y + h]],
                [0, 0, image.width, image.height], Unit.Pixel, 0)
                : InvalidParameter;
        })),
        GdipDrawImagePoints: fn('Status GdipDrawImagePoints(GpGraphics *, GpImage *, '
            + 'const GpPointF *, INT count)', onGraphics((g, [at, points, count])=>{
            const image = images.get(at);
            if (!image || !points || (count | 0) !== 3)
            {
                return (count | 0) === 4 ? NotImplemented : InvalidParameter;
            }
            return drawImage(g, at, cornersAt(points, 3, false), [0, 0, image.width,
                image.height], Unit.Pixel, 0);
        })),
        GdipDrawImagePointsI: fn('Status GdipDrawImagePointsI(GpGraphics *, GpImage *, '
            + 'const GpPoint *, INT count)', onGraphics((g, [at, points, count])=>{
            const image = images.get(at);
            if (!image || !points || (count | 0) !== 3)
            {
                return (count | 0) === 4 ? NotImplemented : InvalidParameter;
            }
            return drawImage(g, at, cornersAt(points, 3, true), [0, 0, image.width,
                image.height], Unit.Pixel, 0);
        })),
        /** The part at its size. */
        GdipDrawImagePointRect: fn('Status GdipDrawImagePointRect(GpGraphics *, GpImage *, '
            + 'REAL x, REAL y, REAL srcx, srcy, srcwidth, srcheight, GpUnit unit)',
        onGraphics((g, [at, x, y, ...rest])=>{
            const source = rest.slice(0, 4).map(kit.real);
            const [px, py] = [kit.real(x), kit.real(y)];
            return drawImage(g, at, [[px, py], [px + source[2], py], [px, py + source[3]]],
                source, rest[4] >>> 0, 0);
        })),
        GdipDrawImagePointRectI: fn('Status GdipDrawImagePointRectI(GpGraphics *graphics, '
            + 'GpImage *image, INT x, INT y, INT srcx, INT srcy, INT srcwidth, INT srcheight, '
            + 'GpUnit srcUnit)', onGraphics((g, [at, x, y, ...rest])=>{
            const source = rest.slice(0, 4).map(v=>v | 0);
            return drawImage(g, at, [[x | 0, y | 0], [(x | 0) + source[2], y | 0],
                [x | 0, (y | 0) + source[3]]], source, rest[4] >>> 0, 0);
        })),
        GdipDrawImageRectRect: fn('Status GdipDrawImageRectRect(GpGraphics *, GpImage *, '
            + 'REAL dstx, dsty, dstwidth, dstheight, srcx, srcy, srcwidth, srcheight, '
            + 'GpUnit unit, const GpImageAttributes *attributes, DrawImageAbort callback, '
            + 'VOID *data)', onGraphics((g, [at, ...rest])=>{
            const [x, y, w, h, ...source] = rest.slice(0, 8).map(kit.real);
            return drawImage(g, at, [[x, y], [x + w, y], [x, y + h]], source, rest[8] >>> 0,
                rest[9]);
        })),
        GdipDrawImageRectRectI: fn('Status GdipDrawImageRectRectI(GpGraphics *graphics, '
            + 'GpImage *image, INT dstx, INT dsty, INT dstwidth, INT dstheight, INT srcx, '
            + 'INT srcy, INT srcwidth, INT srcheight, GpUnit srcUnit, '
            + 'const GpImageAttributes *imageAttributes, DrawImageAbort callback, '
            + 'VOID *callbackData)', onGraphics((g, [at, ...rest])=>{
            const [x, y, w, h, ...source] = rest.slice(0, 8).map(v=>v | 0);
            return drawImage(g, at, [[x, y], [x + w, y], [x, y + h]], source, rest[8] >>> 0,
                rest[9]);
        })),
        GdipDrawImagePointsRect: fn('Status GdipDrawImagePointsRect(GpGraphics *, GpImage *, '
            + 'const GpPointF *points, INT count, REAL srcx, srcy, srcwidth, srcheight, '
            + 'GpUnit unit, const GpImageAttributes *, DrawImageAbort, VOID *)',
        onGraphics((g, [at, points, count, ...rest])=>{
            if (!points || (count | 0) !== 3)
            {
                return (count | 0) === 4 ? NotImplemented : InvalidParameter;
            }
            return drawImage(g, at, cornersAt(points, 3, false), rest.slice(0, 4).map(kit.real),
                rest[4] >>> 0, rest[5]);
        })),
        GdipDrawImagePointsRectI: fn('Status GdipDrawImagePointsRectI(GpGraphics *graphics, '
            + 'GpImage *image, const GpPoint *points, INT count, INT srcx, INT srcy, '
            + 'INT srcwidth, INT srcheight, GpUnit srcUnit, '
            + 'const GpImageAttributes *imageAttributes, DrawImageAbort callback, '
            + 'VOID *callbackData)', onGraphics((g, [at, points, count, ...rest])=>{
            if (!points || (count | 0) !== 3)
            {
                return (count | 0) === 4 ? NotImplemented : InvalidParameter;
            }
            return drawImage(g, at, cornersAt(points, 3, true), rest.slice(0, 4).map(v=>v | 0),
                rest[4] >>> 0, rest[5]);
        })),
        /**
         * The image's source rectangle (all of it with none) through the
         * matrix; an effect is not applied.
         */
        GdipDrawImageFX: fn('Status GdipDrawImageFX(GpGraphics *, GpImage *, GpRectF *source, '
            + 'GpMatrix *xform, CGpEffect *effect, GpImageAttributes *attributes, GpUnit unit)',
        onGraphics((g, [at, source, xform, effect, attributesAt, unit])=>{
            const image = images.get(at);
            if (!image)
            {
                return InvalidParameter;
            }
            if (effect !== 0)
            {
                diverge('GdipDrawImageFX', 'an effect is not applied');
            }
            const rect = !source ? [0, 0, image.width, image.height]
                : kit.f32s(source, 4);
            const m = !xform ? [...IDENTITY] : matrices.elements(xform);
            if (!m)
            {
                return InvalidParameter;
            }
            const [x, y, w, h] = rect;
            const corners = /** @type {[number, number][]} */ ([[x, y], [x + w, y], [x, y + h]])
                .map(p=>apply(/** @type {import('./matrix.js').Elements} */ (m), p));
            return drawImage(g, at, corners, rect, unit >>> 0, attributesAt);
        })),
    };

    return {
        functions,
        get,
        isGraphics: (/** @type {number} */ at)=>Boolean(get(at)),
        /** The world to device transform of a graphics. @param {number} at */
        device: at=>{
            const g = get(at);
            return g ? deviceOf(g) : null;
        },
        /**
         * Lays coverage of device pixels with a brush, for text: the box and
         * its coverage, laid as a fill is.
         *
         * @param {number} at @param {import('./brush.js').Brush} brush
         * @param {Box} box @param {number} bits  top-down glyph DIB
         * @param {number[] | null} clip  layout rectangle
         */
        layCoverage: (at, brush, box, bits, clip)=>{
            const g = get(at);
            if (!g)
            {
                return InvalidParameter;
            }
            const shader = shaderOf(brush, deviceOf(g), sources(g));
            if (!shader)
            {
                diverge('GdipDrawString', `a brush of type ${brush.type} that could not be laid`,
                    'loss');
                return Ok;
            }
            const b = g.target.bounds();
            const clipped = { left: Math.max(b.left, box.left), top: Math.max(b.top, box.top),
                right: Math.min(b.right, box.right), bottom: Math.min(b.bottom, box.bottom) };
            if (clipped.right <= clipped.left || clipped.bottom <= clipped.top)
            {
                return Ok;
            }
            const width = clipped.right - clipped.left;
            const pitch = box.right - box.left;
            const mask = clipMask(g, clipped);
            const offset = offsetOf(g);
            const copy = g.state.compositing === CompositingModeSourceCopy;
            const opaque = g.target.opaque;
            g.target.modify(clipped, (pixels, first)=>{
                const top = clipped.top + Math.floor(first / width);
                const last = first + pixels.length / 4 - 1;
                const rows = clipped.top + Math.floor(last / width) - top + 1;
                const bytes = guestFields(guest, bits + (top - box.top) * pitch * 4,
                    rows * pitch * 4);
                paint(pixels, { bytes, pitch, left: box.left, top, clip }, mask, clipped,
                    shader, copy, opaque, offset, first);
            });
            return Ok;
        },
        dpi: (/** @type {number} */ at)=>get(at)?.dpiY ?? 96,
        /** The DC of a graphics, 0 for a bitmap's. @param {number} at */
        hdcOf: at=>get(at)?.target.hdc ?? 0,
        pageFactor: (/** @type {number} */ at)=>{
            const g = get(at);
            return g ? pageFactor(g) : 1;
        },
        busy: (/** @type {number} */ at)=>(get(at)?.heldDc ?? 0) !== 0,
    };
}
