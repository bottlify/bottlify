/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetOutlineTextMetrics' answer: a TEXTMETRIC, then what a TrueType face's own tables say of it,
 * in the pixels it is drawn at, and its names after the structure. No font file ships, so the
 * design is the one DirectWrite's system faces are written with (`faces.js` DESIGN), and the
 * ascent and descent are those the face is drawn with.
 */

import { DESIGN, designedFace, panoseOf } from './faces.js';
import { OUTLINETEXTMETRIC, writeTextMetrics } from './structs.js';
import { fieldOf, write } from '../../../system/layout.js';

/** The four names, in the structure's order. */
const NAMES = Object.freeze(['otmpFamilyName', 'otmpFaceName', 'otmpStyleName', 'otmpFullName']);

/**
 * The structure and its names at `out`, as far as `room` bytes reach, a name that does not fit
 * NULL; no more than the size where `out` is null.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} out @param {number} room
 * @param {{ metrics: import('./structs.js').TextMetricFields, family: string,
 *     fixed: boolean, roman: boolean }} face
 * @param {import('../common/text.js').Text} text
 * @returns {number} the bytes it takes, or `room` where that is fewer
 */
export function outlineMetrics(guest, out, room, { metrics, family, fixed, roman }, text){
    const O = OUTLINETEXTMETRIC.at(guest.pointerSize, text.unit);
    const named = designedFace(family, metrics.weight >= 700, metrics.italic !== 0);
    const names = [named.family, named.full, named.style, named.unique];
    let whole = O.SIZE;
    for (const name of names)
    {
        whole += (text.length(name) + 1) * text.unit;
    }
    return out === 0 ? whole
        : fill(guest, out, Math.min(room, whole), { metrics, fixed, roman, named, names }, text);
}

/**
 * The structure's first `size` bytes and the names that end in them.
 *
 * @param {import('../common/guest.js').Guest} guest @param {number} out @param {number} size
 * @param {{ metrics: import('./structs.js').TextMetricFields, fixed: boolean, roman: boolean,
 *     named: ReturnType<typeof designedFace>, names: string[] }} face
 * @param {import('../common/text.js').Text} text
 */
function fill(guest, out, size, { metrics, fixed, roman, named, names }, text){
    const O = OUTLINETEXTMETRIC.at(guest.pointerSize, text.unit);
    const bold = metrics.weight >= 700;
    const italic = metrics.italic !== 0;
    const em = metrics.height - metrics.internalLeading;
    /** A field, where the whole of it fits. @param {string} field @param {number} value */
    const put = (field, value)=>{
        const { offset, size: bytes } = /** @type {import('../../../system/layout.js').Field} */ (
            fieldOf(O, field));
        if (offset + bytes <= size)
        {
            write(guest, out, O, field, value);
        }
    };
    /** A share of the em in pixels. @param {number} share */
    const px = share=>Math.round(em * share);
    put('otmSize', size);
    if (size >= O.otmFiller)
    {
        writeTextMetrics(guest, out + O.otmTextMetrics, metrics, text);
    }
    const panose = panoseOf(roman, bold, fixed);
    for (let index = 0; index < panose.length && O.otmPanoseNumber + index < size; index++)
    {
        guest.set8(out + O.otmPanoseNumber + index, panose[index]);
    }
    put('otmfsSelection', named.selection);
    put('otmfsType', 0);
    put('otmsCharSlopeRise', italic ? DESIGN.SLOPE_RISE : 1);
    put('otmsCharSlopeRun', italic ? DESIGN.SLOPE_RUN : 0);
    put('otmItalicAngle', italic ? DESIGN.ITALIC_DEGREES * 10 : 0);
    put('otmEMSquare', DESIGN.UNITS_PER_EM);
    put('otmAscent', metrics.ascent);
    put('otmDescent', -metrics.descent);
    put('otmLineGap', metrics.externalLeading);
    put('otmsCapEmHeight', px(DESIGN.CAP_HEIGHT));
    put('otmsXHeight', px(DESIGN.X_HEIGHT));
    put('otmrcFontBox.left', -px(DESIGN.OVERHANG));
    put('otmrcFontBox.top', metrics.ascent);
    put('otmrcFontBox.right', Math.max(em, metrics.maxCharWidth));
    put('otmrcFontBox.bottom', -metrics.descent);
    put('otmMacAscent', metrics.ascent);
    put('otmMacDescent', -metrics.descent);
    put('otmMacLineGap', metrics.externalLeading);
    put('otmusMinimumPPEM', DESIGN.LEAST_PIXELS);
    for (const script of ['otmptSubscript', 'otmptSuperscript'])
    {
        put(`${script}Size.x`, px(DESIGN.SCRIPT_WIDTH));
        put(`${script}Size.y`, px(DESIGN.SCRIPT_HEIGHT));
        put(`${script}Offset.x`, 0);
    }
    put('otmptSubscriptOffset.y', px(DESIGN.SUBSCRIPT_DOWN));
    put('otmptSuperscriptOffset.y', px(DESIGN.SUPERSCRIPT_UP));
    put('otmsStrikeoutSize', Math.max(1, px(DESIGN.STROKE)));
    put('otmsStrikeoutPosition', px(DESIGN.X_HEIGHT / 2));
    put('otmsUnderscoreSize', Math.max(1, px(DESIGN.STROKE)));
    put('otmsUnderscorePosition', -px(DESIGN.UNDERLINE_DOWN));
    let at = O.SIZE;
    for (let index = 0; index < NAMES.length; index++)
    {
        const length = (text.length(names[index]) + 1) * text.unit;
        const fits = at + length <= size;
        put(NAMES[index], fits ? at : 0);
        if (fits)
        {
            text.write(out + at, names[index], length / text.unit);
        }
        at += length;
    }
    return size;
}
