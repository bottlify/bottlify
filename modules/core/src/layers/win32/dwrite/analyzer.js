/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { writeRecords } from '../../../system/records.js';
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
 * GDI's text is), sampled through the run's transform. TrueType faces
 * loaded from files use their own outlines.
 */

import { createComObject } from '../ole32/objects.js';
import { outlinesOf, rasterize } from './outline.js';
import {
    SCRIPT, bidiLevels, breakpointWriter, itemize, justificationOf, mirrored,
} from './text.js';
import { ByteRange, roomDenied } from '../../../system/byte-range.js';
import { verifyGuestRange } from '../../../system/port.js';
import { struct } from '../../../system/layout.js';
import { wholeAddress } from '../common/pointers.js';

const S_OK = 0;
const E_OUTOFMEMORY = 0x8007000e | 0;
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
    // Project the glyph's four edges once. The inverse sample below still
    // decides coverage, including fractional and mirrored transforms.
    const left = x + fit * image.left;
    const top = y + fit * (image.top - ascent);
    const x0 = left * matrix[0] + top * matrix[2] + matrix[4] * ppd + origin.x - rect.left;
    const y0 = left * matrix[1] + top * matrix[3] + matrix[5] * ppd + origin.y - rect.top;
    const dx = fit * image.width * matrix[0];
    const dy = fit * image.width * matrix[1];
    const sx = fit * image.height * matrix[2];
    const sy = fit * image.height * matrix[3];
    const first = Math.max(0, Math.floor(x0 + Math.min(0, dx) + Math.min(0, sx)));
    const last = Math.min(width, Math.ceil(x0 + Math.max(0, dx) + Math.max(0, sx)));
    const start = Math.max(0, Math.floor(y0 + Math.min(0, dy) + Math.min(0, sy)));
    const end = Math.min(height, Math.ceil(y0 + Math.max(0, dy) + Math.max(0, sy)));
    for (let row = start; row < end; row++)
    {
        for (let column = first; column < last; column++)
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
    const { host, method, scratch, say, floatOf, bitsOf, faceAt } = a;
    const { guest } = host;
    const pointer = guest.pointerSize;

    /** UTF-16 text in guest memory. @param {number} at @param {number} length */
    const textAt = (at, length)=>guest.text(at, true, length * 2, true);

    /**
     * The source's text from `position` for `length` units, as far as the
     * source has it.
     *
     * @param {any} thread @param {number} source @param {number} position @param {number} length
     */
    const sourceText = async(thread, source, position, length)=>{
        const cell = scratch(2 * pointer);
        if (!cell)
        {
            return null;
        }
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
                    if (text === null)
                    {
                        return E_OUTOFMEMORY;
                    }
                    const cell = host.heap.allocate(8);
                    if (!cell)
                    {
                        return E_OUTOFMEMORY;
                    }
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
                    if (text === null)
                    {
                        return E_OUTOFMEMORY;
                    }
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
                if (!cell)
                {
                    return E_OUTOFMEMORY;
                }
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
                    if (text === null)
                    {
                        return E_OUTOFMEMORY;
                    }
                    if (!text.length)
                    {
                        return S_OK;
                    }
                    const at = host.heap.allocate(text.length);
                    if (!at)
                    {
                        return E_OUTOFMEMORY;
                    }
                    try
                    {
                        writeRecords(guest, at, text.length, breakpointWriter(text));
                        // IDWriteTextAnalysisSink::SetLineBreakpoints(position, length,
                        // breakpoints).
                        const hr = await method(thread, sink, 4, [position >>> 0, text.length,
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
        // The text stays valid even when one of the outputs aliases its units.
        let count = 0;
        for (let at = 0; at < n; count++)
        {
            at += (text.codePointAt(at) ?? 0) > 0xffff ? 2 : 1;
        }
        guest.set32(countOut, count);
        if (count > (maxGlyphs >>> 0))
        {
            return E_NOT_SUFFICIENT_BUFFER;
        }
        const arabic = (guest.u32(analysisAt) & 0xffff) === SCRIPT.Arab;
        let next = 0;
        let cluster = -1;
        writeRecords(guest, clusterMap, n * 2, (clusters, offset)=>{
            for (let i = 0; i < clusters.length; i += 2)
            {
                if ((offset + i) / 2 === next)
                {
                    next += (text.codePointAt(next) ?? 0) > 0xffff ? 2 : 1;
                    cluster++;
                }
                clusters[i] = cluster & 0xff;
                clusters[i + 1] = cluster >> 8;
            }
        }, 2);
        guest.fill(textProperties, 0, n * 2);
        let unit = 0;
        writeRecords(guest, glyphsOut, count * 2, glyphs=>{
            for (let i = 0; i < glyphs.length; i += 2)
            {
                const code = text.codePointAt(unit) ?? 0;
                unit += code > 0xffff ? 2 : 1;
                const shown = isRtl !== 0 ? mirrored(code) : code;
                const glyph = face.cmap.lookup(shown) || face.cmap.lookup(code);
                glyphs[i] = glyph & 0xff;
                glyphs[i + 1] = glyph >> 8;
            }
        }, 2);
        unit = 0;
        let previous = 0;
        writeRecords(guest, glyphProperties, count * 2, properties=>{
            for (let i = 0; i < properties.length; i += 2)
            {
                const code = text.codePointAt(unit) ?? 0;
                unit += code > 0xffff ? 2 : 1;
                const kind = justificationOf(code, previous, text.codePointAt(unit) ?? 0, arabic);
                // Justification, isClusterStart and isZeroWidthSpace.
                properties[i] = kind | 0x10 | (isZeroWidth(code) ? 0x40 : 0);
                properties[i + 1] = 0;
                previous = code;
            }
        }, 2);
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
        if (!n)
        {
            return S_OK;
        }
        const indices = wholeAddress(glyphsAt);
        const properties = wholeAddress(propertiesAt);
        const target = wholeAddress(advancesOut);
        const units = face.metrics.designUnitsPerEm;
        const overlaps = (/** @type {number} */ at)=>at < target + 4 * n && target < at + 2 * n;
        const primary = overlaps(indices) ? indices : properties;
        verifyGuestRange(guest, indices, 2 * n);
        verifyGuestRange(guest, properties, 2 * n);
        verifyGuestRange(guest, target, 4 * n, 'write');
        verifyGuestRange(guest, offsetsOut, 8 * n, 'write');
        // If both inputs overlap the expansion, one ordering
        // cannot protect both. Keep just the one property bit per glyph.
        let flags;
        try
        {
            if (primary !== properties && overlaps(properties))
            {
                flags = new ByteRange(guest.run);
                flags.reserve(Math.ceil(n / 8));
                flags.bytes.fill(0);
                for (let i = 0; i < n; i++)
                {
                    if (guest.u8(properties + i * 2) & 0x40)
                    {
                        flags.bytes[i >>> 3] |= 1 << (i & 7);
                    }
                }
            }
            const mask = flags?.bytes;
            /** @param {number} i */
            const write = i=>{
                const zero = mask ? mask[i >>> 3] & (1 << (i & 7))
                    : guest.u8(properties + i * 2) & 0x40;
                let advance = 0;
                if (!zero)
                {
                    const glyph = guest.u16(indices + i * 2);
                    const design = a.designMetrics(face, glyph).advanceWidth;
                    advance = ppem === null ? design * emSize / units
                        : Math.round(design * ppem / units) * emSize / ppem;
                }
                guest.setF32(target + i * 4, advance);
            };
            // Expanded records ending before the next unread input go
            // forward. Above the crossing, consume the input backwards.
            const split = overlaps(primary)
                ? Math.min(n, Math.max(0, Math.floor((primary - target) / 2))) : n;
            for (let i = 0; i < split; i++)
            {
                write(i);
            }
            for (let i = n - 1; i >= split; i--)
            {
                write(i);
            }
        }
        catch (e){
            if (roomDenied(e))
            {
                return E_OUTOFMEMORY;
            }
            throw e;
        }
        finally
        {
            flags?.dispose();
        }
        guest.fill(offsetsOut, 0, n * 8);
        return S_OK;
    };

    /**
     * A glyph run analysis, or the HRESULT that refuses one.
     *
     * @param {number[]} args  run*, FLOAT pixelsPerDip, DWRITE_MATRIX const*,
     *     DWRITE_RENDERING_MODE, DWRITE_MEASURING_MODE, FLOAT originX, FLOAT originY
     * @param {number[]} [target]  the bitmap target replaces its matrix on every change
     * @returns {import('../ole32/objects.js').ComObject | number}
     */
    const glyphRun = (args, target)=>{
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
        const indicesAt = guest.ptr(runAt + R.glyphIndices);
        verifyGuestRange(guest, indicesAt, count * 2);
        const advancesAt = guest.ptr(runAt + R.glyphAdvances);
        const offsetsAt = guest.ptr(runAt + R.glyphOffsets);
        const rtl = (guest.u32(runAt + R.bidiLevel) & 1) === 1;
        const matrix = target ?? ((transformAt >>> 0) === 0 ? [1, 0, 0, 1, 0, 0]
            : Array.from({ length: 6 }, (_, i)=>guest.f32(transformAt + i * 4)));
        const units = face.metrics.designUnitsPerEm;
        const scale = emSize * ppd / units;
        // Each glyph's pen position along the baseline, in pixels before the transform.
        /** @type {{ glyph: number, x: number, y: number }[]} */
        const placed = [];
        let pen = 0;
        for (let i = 0; i < count; i++)
        {
            const glyph = guest.u16(indicesAt + i * 2);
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
        }
        // Coverage is the maximum of the glyphs. Once positions are final we
        // can draw equal file glyphs together and reuse one raster block.
        if (!face.system)
        {
            placed.sort((p, q)=>p.glyph - q.glyph);
        }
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
     * Coverage overlaps glyphs by maximum alpha. Keep one byte per covered
     * pixel until the synchronous DIB or texture writer has consumed it.
     * @param {import('../ole32/objects.js').ComObject} analysis
     * @param {{ left: number, top: number, right: number, bottom: number }} rect
     * @param {(bytes: Uint8Array) => void} read
     */
    const withCoverage = (analysis, rect, read)=>{
        const work = new ByteRange(guest.run);
        try
        {
            const size = (rect.right - rect.left) * (rect.bottom - rect.top);
            if (!Number.isSafeInteger(size) || size > 0xffffffff)
            {
                return E_OUTOFMEMORY;
            }
            work.reserve(size);
            work.bytes.fill(0);
            coverage(analysis.state, rect, work.bytes);
            if (analysis.state.mode === RENDERING.ALIASED)
            {
                for (let at = 0; at < size; at++)
                {
                    work.bytes[at] = work.bytes[at] >= 128 ? 255 : 0;
                }
            }
            read(work.bytes);
            return S_OK;
        }
        catch (e){
            if (roomDenied(e))
            {
                return E_OUTOFMEMORY;
            }
            throw e;
        }
        finally
        {
            work.dispose();
        }
    };

    /**
     * @param {any} state @param {{ left: number, top: number, right: number, bottom: number }} rect
     * @param {Uint8Array} out
     */
    const coverage = (state, rect, out)=>{
        const width = rect.right - rect.left;
        const height = rect.bottom - rect.top;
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
            return;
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
            return;
        }
        const pixels = state.emSize * ppd;
        const outline = outlinesOf(face.tables);
        const scale = pixels / Math.max(1, face.metrics.designUnitsPerEm);
        const run = { out, rect, width, height: rect.bottom - rect.top, origin, matrix, ppd,
            det, fit: 1, ascent: 0, x: 0, y: 0 };
        const work = new ByteRange(guest.run);
        try
        {
            let previous = -1;
            let image;
            for (const { glyph, x, y } of placed)
            {
                if (!image || glyph !== previous)
                {
                    const drawn = rasterize(outline(glyph), scale, work);
                    image = { left: drawn.left, top: drawn.top, width: drawn.width,
                        height: drawn.height, bytes: drawn.coverage, offset: 0, advance: 0 };
                    previous = glyph;
                }
                run.x = x;
                run.y = y;
                coverGlyph(image, run);
            }
        }
        finally
        {
            work.dispose();
        }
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
                const length = width * height * bytesPerPixel;
                if (!length)
                {
                    return S_OK;
                }
                verifyGuestRange(guest, buffer, length, 'write');
                if (inside.right <= inside.left || inside.bottom <= inside.top)
                {
                    guest.fill(buffer, 0, length);
                    return S_OK;
                }
                return withCoverage(o, inside, drawn=>{
                    const w = inside.right - inside.left;
                    if (bytesPerPixel === 1 && drawn.length === length)
                    {
                        guest.setBytes(buffer, drawn);
                        return;
                    }
                    // Expand ClearType only in the output block, including all
                    // transparent margins requested outside the ink bounds.
                    writeRecords(guest, buffer, length, (chunk, offset)=>{
                        chunk.fill(0);
                        const start = offset / bytesPerPixel;
                        const end = start + chunk.length / bytesPerPixel;
                        for (let first = start; first < end;)
                        {
                            const row = Math.floor(first / width);
                            const next = Math.min(end, (row + 1) * width);
                            const y = row + rect.top;
                            if (y >= inside.top && y < inside.bottom)
                            {
                                const left = row * width + inside.left - rect.left;
                                const last = Math.min(next, left + w);
                                for (let i = Math.max(first, left); i < last; i++)
                                {
                                    const value = drawn[(y - inside.top) * w + i - left];
                                    const at = (i - start) * bytesPerPixel;
                                    chunk[at] = value;
                                    if (bytesPerPixel === 3)
                                    {
                                        chunk[at + 1] = chunk[at + 2] = value;
                                    }
                                }
                            }
                            first = next;
                        }
                    }, bytesPerPixel);
                });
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
        withCoverage,
    };
}
