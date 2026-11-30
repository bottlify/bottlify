/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * DirectWrite's text analyzer and glyph run analysis.
 *
 * The analyzer reads the program's text through its IDWriteTextAnalysisSource
 * and answers through its IDWriteTextAnalysisSink: scripts, bidi levels, line
 * breaks and number substitution (`text.js`), then glyphs and their
 * placements. Shaping is a glyph a character, mirrored in right to left runs:
 * no ligatures, no reordering, no OpenType features (decision A239).
 *
 * A glyph run analysis is a run's coverage: its bounds from the glyphs'
 * boxes, its texture drawn from the font engine's glyphs (the browser's, as
 * GDI's text is), sampled through the run's transform. A face a program
 * loaded from a file has no rasteriser here, so its texture is empty and
 * that is said.
 */

import { createComObject } from '../ole32/objects.js';
import { outlinesOf, rasterize } from './outline.js';
import {
    JUSTIFY, SCRIPT, bidiLevels, codePoints, itemize, justification, lineBreakpoints, mirrored,
} from './text.js';
import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';

const S_OK = 0;
const E_INVALIDARG = 0x80070057 | 0;
const E_NOT_SUFFICIENT_BUFFER = 0x8007007a | 0;
const DWRITE_E_UNSUPPORTEDOPERATION = 0x88985009 | 0;

/** DWRITE_GLYPH_RUN: the face, its size, and the glyphs' arrays, at the process's width. */
const GLYPH_RUN = struct([['fontFace', 'ptr'], ['fontEmSize', 'f32'], ['glyphCount', 'u32'],
    ['glyphIndices', 'ptr'], ['glyphAdvances', 'ptr'], ['glyphOffsets', 'ptr'],
    ['isSideways', 'i32'], ['bidiLevel', 'u32']]);

const IID_TEXT_ANALYZER = '{B7E6163E-7F46-43B4-84B3-E4E6249C365D}';
const IID_GLYPH_RUN_ANALYSIS = '{7D97DBF7-E085-42D4-81E3-6A883BDED118}';

/** DWRITE_RENDERING_MODE. */
const RENDERING = Object.freeze({ DEFAULT: 0, ALIASED: 1, GDI_CLASSIC: 2,
    GDI_NATURAL: 3, NATURAL: 4, NATURAL_SYMMETRIC: 5, OUTLINE: 6 });
/** DWRITE_TEXTURE_TYPE. */
const TEXTURE = Object.freeze({ ALIASED_1x1: 0, CLEARTYPE_3x1: 1 });
/**
 * The gamma GDI's text is blended with: SPI_GETFONTSMOOTHINGCONTRAST over a
 * thousand, Windows' default 1400.
 */
const GDI_GAMMA = 1.4;


/** Characters that take no room: zero-width spaces and joiners. @param {number} code */
const isZeroWidth = code=>code === 0x200b || code === 0x200c || code === 0x200d
    || code === 0x2060 || code === 0xfeff;

/**
 * @typedef {Object} AnalysisHost
 * @property {import('./host.js').DwriteHost} host
 * @property {(thread: any, object: number, slot: number, rest: number[]) => Promise<number>} method
 * @property {(at: number, count: number) => number[]} u16sAt
 * @property {(bytes: number) => number} scratch
 * @property {(api: string, detail: string, kind?: 'loss') => void} say
 * @property {(bits: number) => number} floatOf
 * @property {(value: number) => number} bitsOf
 * @property {(pointer: number) => import('./fonts.js').Face | null} faceAt
 * @property {(face: import('./fonts.js').Face, glyph: number) => { advanceWidth: number,
 *     leftSideBearing: number, rightSideBearing: number, topSideBearing: number,
 *     advanceHeight: number, bottomSideBearing: number, verticalOriginY: number }}
 *     designMetrics
 */

/**
 * One glyph of a run laid over its coverage, read where the font engine
 * keeps it: each pixel's centre taken back through the transform into the
 * run, the glyph's coverage there kept where it is more than the pixel has.
 *
 * @param {import('../gdi32/drawing.js').GlyphRead} image
 * @param {{ out: Uint8Array, rect: { left: number, top: number }, width: number,
 *     height: number, origin: { x: number, y: number }, matrix: ArrayLike<number>, ppd: number,
 *     det: number, fit: number, ascent: number, x: number, y: number }} run
 * @returns {true}
 */
const coverGlyph = (image, run)=>{
    if (image.width === 0)
    {
        return true;
    }
    const { out, rect, width, height, origin, matrix, ppd, det, fit, ascent, x, y } = run;
    for (let row = 0; row < height; row++)
    {
        for (let column = 0; column < width; column++)
        {
            const tx = rect.left + column + 0.5 - origin.x - matrix[4] * ppd;
            const ty = rect.top + row + 0.5 - origin.y - matrix[5] * ppd;
            const rx = (tx * matrix[3] - ty * matrix[2]) / det;
            const ry = (ty * matrix[0] - tx * matrix[1]) / det;
            const gx = Math.floor((rx - x) / fit - image.left);
            const gy = Math.floor((ry - y) / fit + ascent - image.top);
            if (gx >= 0 && gy >= 0 && gx < image.width && gy < image.height)
            {
                const at = row * width + column;
                out[at] = Math.max(out[at], image.bytes[image.offset + gy * image.width + gx]);
            }
        }
    }
    return true;
};

/**
 * @param {AnalysisHost} a
 */
export function createAnalysis(a){
    const { host, method, u16sAt, scratch, say, floatOf, bitsOf, faceAt } = a;
    const { guest } = host;
    const pointer = guest.pointerSize;

    /** UTF-16 text in guest memory. @param {number} at @param {number} length */
    const textAt = (at, length)=>String.fromCharCode(...u16sAt(at, length));

    /**
     * The source's text from `position` for `length` units, as far as the
     * source has it.
     *
     * @param {any} thread @param {number} source @param {number} position @param {number} length
     */
    const sourceText = async(thread, source, position, length)=>{
        const cell = scratch(2 * pointer);
        let text = '';
        try
        {
            while (text.length < length)
            {
                // IDWriteTextAnalysisSource::GetTextAtPosition(position, &text, &length).
                const hr = await method(thread, source, 3, [position + text.length, cell,
                    cell + pointer]);
                const got = Math.min(guest.u32(cell + pointer), length - text.length);
                if (hr !== 0 || got === 0 || guest.ptr(cell) === 0)
                {
                    break;
                }
                text += textAt(guest.ptr(cell), got);
            }
        }
        finally
        {
            host.heap.free(cell);
        }
        return text;
    };

    /** @param {number} source @param {number} sink */
    const checked = (source, sink)=>(source >>> 0) !== 0 && (sink >>> 0) !== 0;

    const analyzer = createComObject(IID_TEXT_ANALYZER, { owned: true, state: null,
        interfaces: [{ id: IID_TEXT_ANALYZER, methods: [
            { sig: 'HRESULT AnalyzeScript(source*, UINT32 position, UINT32 length, sink*)',
                name: 'AnalyzeScript', invoke: async(_o, args)=>{
                    const [source, position, length, sink] = args;
                    if (!checked(source, sink))
                    {
                        return E_INVALIDARG;
                    }
                    const thread = host.currentThread();
                    const text = await sourceText(thread, source, position >>> 0, length >>> 0);
                    const cell = scratch(8);
                    try
                    {
                        for (const run of itemize(text))
                        {
                            guest.set32s(cell, [run.script, run.shapes]);
                            // IDWriteTextAnalysisSink::SetScriptAnalysis(position, length, &sa).
                            const hr = await method(thread, sink, 3, [(position >>> 0) + run.at,
                                run.length, cell]);
                            if (hr !== 0)
                            {
                                return hr | 0;
                            }
                        }
                    }
                    finally
                    {
                        host.heap.free(cell);
                    }
                    return S_OK;
                } },
            { sig: 'HRESULT AnalyzeBidi(source*, UINT32 position, UINT32 length, sink*)',
                name: 'AnalyzeBidi', invoke: async(_o, args)=>{
                    const [source, position, length, sink] = args;
                    if (!checked(source, sink))
                    {
                        return E_INVALIDARG;
                    }
                    const thread = host.currentThread();
                    const text = await sourceText(thread, source, position >>> 0, length >>> 0);
                    // IDWriteTextAnalysisSource::GetParagraphReadingDirection().
                    const base = (await method(thread, source, 5, [])) === 1 ? 1 : 0;
                    const { explicit, resolved } = bidiLevels(text, base);
                    for (let at = 0; at < resolved.length;)
                    {
                        let end = at + 1;
                        while (end < resolved.length && resolved[end] === resolved[at]
                        && explicit[end] === explicit[at])
                        {
                            end++;
                        }
                        // IDWriteTextAnalysisSink::SetBidiLevel(position, length, explicit,
                        // resolved).
                        const hr = await method(thread, sink, 5, [(position >>> 0) + at, end - at,
                            explicit[at], resolved[at]]);
                        if (hr !== 0)
                        {
                            return hr | 0;
                        }
                        at = end;
                    }
                    return S_OK;
                } },
            { sig: 'HRESULT AnalyzeNumberSubstitution(source*, UINT32 position, UINT32 length, '
                  + 'sink*)',
            name: 'AnalyzeNumberSubstitution', invoke: async(_o, args)=>{
                const [source, position, length, sink] = args;
                if (!checked(source, sink))
                {
                    return E_INVALIDARG;
                }
                const thread = host.currentThread();
                const cell = scratch(2 * pointer);
                try
                {
                    for (let at = 0; at < (length >>> 0);)
                    {
                        // GetNumberSubstitution(position, &length, &substitution).
                        let hr = await method(thread, source, 7, [(position >>> 0) + at, cell,
                            cell + pointer]);
                        const span = Math.min(guest.u32(cell), (length >>> 0) - at);
                        if (hr !== 0 || span === 0)
                        {
                            break;
                        }
                        if (guest.ptr(cell + pointer) !== 0)
                        {
                            // SetNumberSubstitution(position, length, substitution).
                            hr = await method(thread, sink, 6, [(position >>> 0) + at, span,
                                guest.ptr(cell + pointer)]);
                            if (hr !== 0)
                            {
                                return hr | 0;
                            }
                        }
                        at += span;
                    }
                }
                finally
                {
                    host.heap.free(cell);
                }
                return S_OK;
            } },
            { sig: 'HRESULT AnalyzeLineBreakpoints(source*, UINT32 position, UINT32 length, sink*)',
                name: 'AnalyzeLineBreakpoints', invoke: async(_o, args)=>{
                    const [source, position, length, sink] = args;
                    if (!checked(source, sink))
                    {
                        return E_INVALIDARG;
                    }
                    const thread = host.currentThread();
                    const text = await sourceText(thread, source, position >>> 0, length >>> 0);
                    if (!text.length)
                    {
                        return S_OK;
                    }
                    const breaks = lineBreakpoints(text);
                    const at = scratch(breaks.length);
                    try
                    {
                        guest.setBytes(at, breaks);
                        // IDWriteTextAnalysisSink::SetLineBreakpoints(position, length,
                        // breakpoints).
                        const hr = await method(thread, sink, 4, [position >>> 0, breaks.length,
                            at]);
                        return hr === 0 ? S_OK : hr | 0;
                    }
                    finally
                    {
                        host.heap.free(at);
                    }
                } },
            {
                sig: 'HRESULT GetGlyphs(WCHAR const *text, UINT32 length, IDWriteFontFace*, '
                    + 'BOOL isSideways, BOOL isRtl, DWRITE_SCRIPT_ANALYSIS const*, '
                    + 'WCHAR const *locale, IDWriteNumberSubstitution*, features**, '
                    + 'UINT32 const *featureLengths, UINT32 featureRanges, UINT32 maxGlyphs, '
                    + 'UINT16 *clusterMap, DWRITE_SHAPING_TEXT_PROPERTIES*, UINT16 *glyphs, '
                    + 'DWRITE_SHAPING_GLYPH_PROPERTIES*, UINT32 *glyphCount)',
                name: 'GetGlyphs', invoke: (_o, args)=>getGlyphs(args),
            },
            { sig: 'HRESULT GetGlyphPlacements(text, clusterMap, textProperties, UINT32 length, '
                  + 'glyphs, glyphProperties, UINT32 glyphCount, IDWriteFontFace*, FLOAT emSize, '
                  + 'BOOL isSideways, BOOL isRtl, DWRITE_SCRIPT_ANALYSIS const*, locale, '
                  + 'features**, featureLengths, UINT32 featureRanges, FLOAT *advances, '
                  + 'DWRITE_GLYPH_OFFSET *offsets)',
            name: 'GetGlyphPlacements', invoke: (_o, args)=>placements(
                args[6], args[4], args[5], args[7], floatOf(args[8]), args[15], args[16],
                args[17], null) },
            { sig: 'HRESULT GetGdiCompatibleGlyphPlacements(text, clusterMap, textProperties, '
                  + 'UINT32 length, glyphs, glyphProperties, UINT32 glyphCount, face, '
                  + 'FLOAT emSize, FLOAT pixelsPerDip, DWRITE_MATRIX const*, BOOL useGdiNatural, '
                  + 'isSideways, isRtl, analysis*, locale, features**, featureLengths, '
                  + 'featureRanges, FLOAT *advances, DWRITE_GLYPH_OFFSET *offsets)',
            name: 'GetGdiCompatibleGlyphPlacements', invoke: (_o, args)=>
                placements(args[6], args[4], args[5], args[7], floatOf(args[8]), args[18],
                    args[19], args[20], pixelsPerEm(floatOf(args[8]), floatOf(args[9]),
                        args[10])) },
        ] }] });

    /**
     * The pixels an em takes: the size times pixels a DIP, times the
     * transform's vertical scale.
     *
     * @param {number} emSize @param {number} pixelsPerDip @param {number} transform
     */
    const pixelsPerEm = (emSize, pixelsPerDip, transform)=>{
        const m21 = (transform >>> 0) === 0 ? 0 : guest.f32(transform + 8);
        const m22 = (transform >>> 0) === 0 ? 1 : guest.f32(transform + 12);
        return emSize * pixelsPerDip * Math.hypot(m21, m22);
    };

    /** OpenType features asked for: not applied here, and said. @param {number} ranges */
    const noFeatures = ranges=>{
        if ((ranges >>> 0) !== 0)
        {
            say('IDWriteTextAnalyzer', 'typographic features are not applied (a glyph a'
                + ' character, no OpenType shaping)');
        }
    };

    /** @param {number[]} args */
    const getGlyphs = args=>{
        const [textAt_, length, facePointer, , isRtl, analysisAt, , , , , featureRanges,
            maxGlyphs, clusterMap, textProperties, glyphsOut, glyphProperties, countOut] = args;
        const n = length >>> 0;
        if ((textAt_ >>> 0) === 0 || (analysisAt >>> 0) === 0 || (clusterMap >>> 0) === 0
            || (textProperties >>> 0) === 0 || (glyphsOut >>> 0) === 0
            || (glyphProperties >>> 0) === 0 || (countOut >>> 0) === 0)
        {
            return E_INVALIDARG;
        }
        const face = faceAt(facePointer);
        if (!face || n === 0)
        {
            return E_INVALIDARG;
        }
        noFeatures(featureRanges);
        const text = textAt(textAt_, n);
        const points = codePoints(text);
        guest.set32s(countOut, [points.length]);
        if (points.length > (maxGlyphs >>> 0))
        {
            return E_NOT_SUFFICIENT_BUFFER;
        }
        const clusters = new Uint8Array(n * 2);
        const glyphs = new Uint8Array(points.length * 2);
        const properties = new Uint8Array(points.length * 2);
        const classes = justification(points.map(point=>point.code),
            (guest.u32(analysisAt) & 0xffff) === SCRIPT.Arab);
        points.forEach(({ code, at, units }, i)=>{
            const shown = isRtl !== 0 ? mirrored(code) : code;
            const glyph = face.cmap.lookup(shown) || face.cmap.lookup(code);
            glyphs[i * 2] = glyph & 0xff;
            glyphs[i * 2 + 1] = glyph >> 8;
            for (let k = 0; k < units; k++)
            {
                clusters[(at + k) * 2] = i & 0xff;
                clusters[(at + k) * 2 + 1] = i >> 8;
            }
            // justification 4 bits, then isClusterStart, isDiacritic, isZeroWidthSpace.
            properties[i * 2] = (classes[i] ?? JUSTIFY.NONE) | 0x10
                | (isZeroWidth(code) ? 0x40 : 0);
        });
        guest.setBytes(clusterMap, clusters);
        guest.setBytes(textProperties, new Uint8Array(n * 2));
        guest.setBytes(glyphsOut, glyphs);
        guest.setBytes(glyphProperties, properties);
        return S_OK;
    };

    /**
     * Glyphs' advances, at a size, and their offsets (none: nothing moves a
     * glyph here); advances rounded to whole pixels for GDI's placements.
     *
     * @param {number} count @param {number} glyphsAt @param {number} propertiesAt
     * @param {number} facePointer @param {number} emSize @param {number} featureRanges
     * @param {number} advancesOut @param {number} offsetsOut @param {number | null} ppem
     */
    const placements = (count, glyphsAt, propertiesAt, facePointer, emSize, featureRanges,
        advancesOut, offsetsOut, ppem)=>
    {
        const n = count >>> 0;
        const face = faceAt(facePointer);
        if (!face || (glyphsAt >>> 0) === 0 || (propertiesAt >>> 0) === 0
            || (advancesOut >>> 0) === 0 || (offsetsOut >>> 0) === 0 || ppem !== null
            && !(ppem > 0))
        {
            return E_INVALIDARG;
        }
        noFeatures(featureRanges);
        const glyphs = u16sAt(glyphsAt, n);
        const properties = u16sAt(propertiesAt, n);
        const units = face.metrics.designUnitsPerEm;
        const advances = new Uint8Array(n * 4);
        const view = new DataView(advances.buffer);
        glyphs.forEach((glyph, i)=>{
            let advance = 0;
            if (!(properties[i] & 0x40))
            {
                const design = a.designMetrics(face, glyph).advanceWidth;
                advance = ppem === null ? design * emSize / units
                    : Math.round(design * ppem / units) * emSize / ppem;
            }
            view.setUint32(i * 4, bitsOf(advance), true);
        });
        guest.setBytes(advancesOut, advances);
        guest.setBytes(offsetsOut, new Uint8Array(n * 8));
        return S_OK;
    };

    /**
     * A glyph run analysis, or the HRESULT that refuses one.
     *
     * @param {number[]} args  run*, FLOAT pixelsPerDip, DWRITE_MATRIX const*,
     *     DWRITE_RENDERING_MODE, DWRITE_MEASURING_MODE, FLOAT originX, FLOAT originY
     * @returns {import('../ole32/objects.js').ComObject | number}
     */
    const glyphRun = args=>{
        const [runAt, ppdBits, transformAt, mode, measuring, xBits, yBits] = args;
        const ppd = floatOf(ppdBits);
        if ((runAt >>> 0) === 0 || !(ppd > 0) || (mode >>> 0) === RENDERING.DEFAULT
            || (mode >>> 0) >= RENDERING.OUTLINE || (measuring >>> 0) > 2)
        {
            return E_INVALIDARG;
        }
        const R = GLYPH_RUN.at(pointer);
        const facePointer = guest.ptr(runAt + R.fontFace);
        const faceObject = facePointer === 0 ? null : host.objectAt(facePointer);
        const face = faceAt(facePointer);
        if (!face || !faceObject)
        {
            return E_INVALIDARG;
        }
        const emSize = guest.f32(runAt + R.fontEmSize);
        const count = guest.u32(runAt + R.glyphCount);
        const glyphs = u16sAt(guest.ptr(runAt + R.glyphIndices), count);
        const advancesAt = guest.ptr(runAt + R.glyphAdvances);
        const offsetsAt = guest.ptr(runAt + R.glyphOffsets);
        const rtl = (guest.u32(runAt + R.bidiLevel) & 1) === 1;
        const matrix = (transformAt >>> 0) === 0 ? [1, 0, 0, 1, 0, 0]
            : Array.from({ length: 6 }, (_, i)=>guest.f32(transformAt + i * 4));
        const units = face.metrics.designUnitsPerEm;
        const scale = emSize * ppd / units;
        // Each glyph's pen position along the baseline, in pixels before the transform.
        /** @type {{ glyph: number, x: number, y: number }[]} */
        const placed = [];
        let pen = 0;
        glyphs.forEach((glyph, i)=>{
            const advance = (advancesAt !== 0 ? guest.f32(advancesAt + i * 4) * ppd
                : a.designMetrics(face, glyph).advanceWidth * scale);
            const dx = offsetsAt !== 0 ? guest.f32(offsetsAt + i * 8) * ppd : 0;
            const dy = offsetsAt !== 0 ? guest.f32(offsetsAt + i * 8 + 4) * ppd : 0;
            if (rtl)
            {
                pen -= advance;
            }
            placed.push({ glyph, x: pen + (rtl ? -dx : dx), y: -dy });
            if (!rtl)
            {
                pen += advance;
            }
        });
        const origin = { x: floatOf(xBits), y: floatOf(yBits) };
        /** A point of the run in the texture's pixels. @param {number} x @param {number} y */
        const toTexture = (x, y)=>({
            x: x * matrix[0] + y * matrix[2] + matrix[4] * ppd + origin.x,
            y: x * matrix[1] + y * matrix[3] + matrix[5] * ppd + origin.y,
        });
        let left = Infinity;
        let top = Infinity;
        let right = -Infinity;
        let bottom = -Infinity;
        for (const { glyph, x, y } of placed)
        {
            const box = inkBox(face, glyph);
            if (!box)
            {
                continue;
            }
            for (const [bx, by] of [[box.xMin, box.yMin], [box.xMin, box.yMax],
                [box.xMax, box.yMin], [box.xMax, box.yMax]])
            {
                const point = toTexture(x + bx * scale, y - by * scale);
                left = Math.min(left, point.x);
                right = Math.max(right, point.x);
                top = Math.min(top, point.y);
                bottom = Math.max(bottom, point.y);
            }
        }
        const bounds = left === Infinity ? { left: 0, top: 0, right: 0, bottom: 0 }
            : { left: Math.floor(left), top: Math.floor(top), right: Math.ceil(right),
                bottom: Math.ceil(bottom) };
        faceObject.addRef();
        return createComObject(IID_GLYPH_RUN_ANALYSIS, { interfaces: [analysisDescriptor],
            state: { face, placed, matrix, ppd, origin, scale, emSize, bounds,
                type: (mode >>> 0) === RENDERING.ALIASED ? TEXTURE.ALIASED_1x1
                    : TEXTURE.CLEARTYPE_3x1, mode: mode >>> 0 },
            destroy: ()=>faceObject.release() });
    };

    /**
     * A glyph's inked box in design units, y up, or null for one with no ink.
     *
     * @param {import('./fonts.js').Face} face @param {number} glyph
     */
    const inkBox = (face, glyph)=>(face.system ? face.system.box(glyph)
        : face.glyphs.box(glyph));

    /**
     * A face loaded from a file draws its own outlines: each glyph drawn once
     * a size, kept with the face for as long as it stands.
     *
     * @type {WeakMap<object, { outline: (glyph: number) => any[],
     *     drawn: Map<string, ReturnType<typeof rasterize>> }>}
     */
    const drawnFaces = new WeakMap();
    /**
     * A glyph of a face from a file at `pixels` to the em, as `rasterize` draws it.
     *
     * @param {import('./fonts.js').Face} face @param {number} glyph @param {number} pixels
     */
    const fileGlyph = (face, glyph, pixels)=>{
        let held = drawnFaces.get(face);
        if (!held)
        {
            held = { outline: outlinesOf(face.tables), drawn: new Map() };
            drawnFaces.set(face, held);
        }
        const key = `${glyph}@${pixels}`;
        let image = held.drawn.get(key);
        if (!image)
        {
            image = rasterize(held.outline(glyph),
                pixels / Math.max(1, face.metrics.designUnitsPerEm));
            held.drawn.set(key, image);
        }
        return image;
    };

    /**
     * The run's coverage over a rectangle, a byte a pixel: each pixel's centre
     * taken back through the transform into the run and read from the glyph
     * the engine drew there.
     *
     * @param {any} state @param {{ left: number, top: number, right: number, bottom: number }} rect
     */
    const coverage = (state, rect)=>{
        const width = rect.right - rect.left;
        const height = rect.bottom - rect.top;
        const out = new Uint8Array(Math.max(0, width) * Math.max(0, height));
        if (out.length === 0)
        {
            return out;
        }
        const { face, matrix, ppd, origin, placed } = state;
        const system = face.system;
        if (!system)
        {
            return fileCoverage(state, rect, out);
        }
        const pixels = state.emSize * ppd;
        const request = { ...system.request, height: -Math.max(1, Math.round(pixels)) };
        const metrics = host.measure.metrics(request);
        // The engine draws at whole pixel heights; the rest of the size is a scale.
        const fit = pixels / Math.max(1, Math.round(pixels));
        const det = matrix[0] * matrix[3] - matrix[1] * matrix[2];
        if (!metrics || det === 0)
        {
            say('IDWriteGlyphRunAnalysis::CreateAlphaTexture', 'no font engine to draw the'
                + ' glyphs with', 'loss');
            return out;
        }
        // Each glyph read where the engine keeps it, its coverage the most of
        // any glyph over a pixel: a pixel's value is the same whichever glyph
        // is read first.
        const run = { out, rect, width, height, origin, matrix, ppd, det, fit,
            ascent: metrics.ascent, x: 0, y: 0 };
        for (const { glyph, x, y } of placed)
        {
            run.x = x;
            run.y = y;
            host.measure.glyph(glyph, request, coverGlyph, run);
        }
        if (state.mode === RENDERING.ALIASED)
        {
            for (let at = 0; at < out.length; at++)
            {
                out[at] = out[at] >= 128 ? 255 : 0;
            }
        }
        return out;
    };

    /**
     * `coverage` for a face loaded from a file: its glyphs drawn from their
     * outlines ('glyf'). A face of PostScript outlines ('CFF ') is not drawn, said.
     *
     * @param {any} state @param {{ left: number, top: number, right: number, bottom: number }} rect
     * @param {Uint8Array} out
     */
    const fileCoverage = (state, rect, out)=>{
        const { face, matrix, ppd, origin, placed } = state;
        const width = rect.right - rect.left;
        const det = matrix[0] * matrix[3] - matrix[1] * matrix[2];
        if (!face.tables.has('glyf') || det === 0)
        {
            say('IDWriteGlyphRunAnalysis::CreateAlphaTexture', 'a face of PostScript (CFF)'
                + ' outlines loaded from a file is not drawn', 'loss');
            return out;
        }
        const pixels = state.emSize * ppd;
        const drawn = placed.map((/** @type {{ glyph: number, x: number, y: number }} */
            { glyph, x, y })=>({ x, y, image: fileGlyph(face, glyph, pixels) }));
        for (let row = 0; row < rect.bottom - rect.top; row++)
        {
            for (let column = 0; column < width; column++)
            {
                const tx = rect.left + column + 0.5 - origin.x - matrix[4] * ppd;
                const ty = rect.top + row + 0.5 - origin.y - matrix[5] * ppd;
                const rx = (tx * matrix[3] - ty * matrix[2]) / det;
                const ry = (ty * matrix[0] - tx * matrix[1]) / det;
                let value = 0;
                for (const { x, y, image } of drawn)
                {
                    const gx = Math.floor(rx - x - image.left);
                    const gy = Math.floor(ry - y - image.top);
                    if (gx >= 0 && gy >= 0 && gx < image.width && gy < image.height)
                    {
                        value = Math.max(value, image.coverage[gy * image.width + gx]);
                    }
                }
                out[row * width + column] = state.mode === RENDERING.ALIASED
                    ? (value >= 128 ? 255 : 0) : value;
            }
        }
        return out;
    };

    /** RECT. @param {number} at */
    const readRect = at=>{
        return { left: guest.i32(at), top: guest.i32(at + 4), right: guest.i32(at + 8),
            bottom: guest.i32(at + 12) };
    };

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const analysisDescriptor = { id: IID_GLYPH_RUN_ANALYSIS, methods: [
        { sig: 'HRESULT GetAlphaTextureBounds(DWRITE_TEXTURE_TYPE, RECT*)',
            name: 'GetAlphaTextureBounds', invoke: (o, [type, out])=>{
                if ((out >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                if ((type >>> 0) > TEXTURE.CLEARTYPE_3x1)
                {
                    guest.set32s(out, [0, 0, 0, 0]);
                    return E_INVALIDARG;
                }
                const b = (type >>> 0) === o.state.type ? o.state.bounds
                    : { left: 0, top: 0, right: 0, bottom: 0 };
                guest.set32s(out, [b.left, b.top, b.right, b.bottom]);
                return S_OK;
            } },
        { sig: 'HRESULT CreateAlphaTexture(DWRITE_TEXTURE_TYPE, RECT const*, BYTE*, UINT32 size)',
            name: 'CreateAlphaTexture', invoke: (o, [type, rectAt, buffer, size])=>{
                if ((type >>> 0) > TEXTURE.CLEARTYPE_3x1 || (rectAt >>> 0) === 0
                || (buffer >>> 0) === 0)
                {
                    return E_INVALIDARG;
                }
                const rect = readRect(rectAt);
                const width = Math.max(0, rect.right - rect.left);
                const height = Math.max(0, rect.bottom - rect.top);
                const bytesPerPixel = (type >>> 0) === TEXTURE.CLEARTYPE_3x1 ? 3 : 1;
                if ((size >>> 0) < width * height * bytesPerPixel)
                {
                    return E_NOT_SUFFICIENT_BUFFER;
                }
                if ((type >>> 0) !== o.state.type)
                {
                    return DWRITE_E_UNSUPPORTEDOPERATION;
                }
                const b = o.state.bounds;
                const inside = { left: Math.max(rect.left, b.left), top: Math.max(rect.top, b.top),
                    right: Math.min(rect.right, b.right), bottom: Math.min(rect.bottom, b.bottom) };
                const out = new Uint8Array(width * height * bytesPerPixel);
                if (inside.right > inside.left && inside.bottom > inside.top)
                {
                    const drawn = coverage(o.state, inside);
                    const w = inside.right - inside.left;
                    for (let row = 0; row < inside.bottom - inside.top; row++)
                    {
                        for (let column = 0; column < w; column++)
                        {
                            const value = drawn[row * w + column];
                            const at = ((inside.top - rect.top + row) * width + inside.left
                            - rect.left + column) * bytesPerPixel;
                            out.fill(value, at, at + bytesPerPixel);
                        }
                    }
                }
                guest.setBytes(buffer, out);
                return S_OK;
            } },
        { sig: 'HRESULT GetAlphaBlendParams(IDWriteRenderingParams*, FLOAT *gamma, '
              + 'FLOAT *contrast, FLOAT *clearTypeLevel)',
        name: 'GetAlphaBlendParams', invoke: (o, args)=>{
            const [params, gammaAt, contrastAt, levelAt] = args;
            const values = (wholeAddress(params)) === 0 ? null
                : host.objectAt(wholeAddress(params))?.state?.values;
            if (!values)
            {
                return E_INVALIDARG;
            }
            const gdi = o.state.mode === RENDERING.GDI_CLASSIC
                || o.state.mode === RENDERING.GDI_NATURAL;
            const [gamma, contrast, level] = gdi ? [GDI_GAMMA, 0, 1] : values;
            for (const [at, value] of [[gammaAt, gamma], [contrastAt, contrast],
                [levelAt, level]])
            {
                if ((at >>> 0) !== 0)
                {
                    guest.set32s(at, [bitsOf(value)]);
                }
            }
            return S_OK;
        } },
    ] };

    return {
        analyzer: ()=>analyzer,
        glyphRun,
        /**
         * A glyph run analysis' coverage over a rectangle, a byte a pixel.
         *
         * @param {import('../ole32/objects.js').ComObject} analysis
         * @param {{ left: number, top: number, right: number, bottom: number }} rect
         */
        coverageOf: (analysis, rect)=>coverage(analysis.state, rect),
    };
}
