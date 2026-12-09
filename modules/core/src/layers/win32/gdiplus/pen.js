/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GDI+'s pens and the custom line caps a pen's ends may wear.
 *
 * A pen is a brush stroked at a width in a unit, with its dashes, its caps
 * and joins, its compound lines and its transform. It keeps a copy of the
 * brush it is given and hands back a copy of its own, as GDI+ does: a
 * program that changes the brush it got changes nothing the pen draws.
 *
 * A custom cap is a path, filled or stroked, at a line's end; an adjustable
 * arrow cap is one whose path is an arrowhead of a height and width, its
 * base inset the height over the width.
 */

import { Status, fn } from './kit.js';
import { IDENTITY, MatrixOrderAppend, combine, invert, rotation } from './matrix.js';
import { BrushTypeSolidColor, copyBrush } from './brush.js';
import { clonePath } from './path.js';
import { signed } from '../../../system/signature.js';

/** GpUnit: a pen's width is in any but Display. */
const UnitDisplay = 1;
const UnitMillimeter = 6;

/** DashStyle. */
const DashStyleSolid = 0;
const DashStyleCustom = 5;

/** LineCap: the base caps a custom cap may stand on. */
const LineCapFlat = 0;
const LineCapSquare = 1;
const LineCapRound = 2;
const LineCapTriangle = 3;
const LineCapCustom = 0xff;
const BASE_CAPS = new Set([LineCapFlat, LineCapSquare, LineCapRound, LineCapTriangle]);

/** LineJoin. */
const LineJoinMiter = 0;
const LineJoinMiterClipped = 3;

/** CustomLineCapType. */
const CustomLineCapTypeDefault = 0;
const CustomLineCapTypeAdjustableArrow = 1;

/**
 * @typedef {Object} Cap
 * @property {number} type  CustomLineCapType
 * @property {import('./path.js').Path | null} fill
 * @property {import('./path.js').Path | null} stroke
 * @property {number} base  LineCap
 * @property {number} inset
 * @property {number} startCap @property {number} endCap
 * @property {number} join
 * @property {number} scale
 * @property {number} [height] @property {number} [width] @property {number} [middle]
 * @property {boolean} [filled]
 */

/**
 * @typedef {Object} Pen
 * @property {number} width
 * @property {number} unit
 * @property {import('./brush.js').Brush} brush
 * @property {number} dashStyle @property {number[]} dashes @property {number} dashOffset
 * @property {number} dashCap
 * @property {number} startCap @property {number} endCap
 * @property {number} join @property {number} miterLimit
 * @property {number} alignment  PenAlignment
 * @property {number[]} compound
 * @property {import('./matrix.js').Elements} transform
 * @property {Cap | null} customStart @property {Cap | null} customEnd
 */

/** @param {Cap} cap @returns {Cap} */
const copyCap = cap=>({ ...cap, fill: cap.fill && clonePath(cap.fill),
    stroke: cap.stroke && clonePath(cap.stroke) });

/**
 * @param {import('./kit.js').Kit} kit
 * @param {Object} deps
 * @param {{ elements: (at: number) => (import('./matrix.js').Elements | undefined),
 *     set: (at: number, m: import('./matrix.js').Elements) => boolean }} deps.matrices
 * @param {{ get: (at: number) => (import('./path.js').Path | undefined) }} deps.paths
 * @param {{ copy: (at: number) => (import('./brush.js').Brush | undefined),
 *     add: (brush: import('./brush.js').Brush) => number }} deps.brushes
 */
export function createPenFunctions(kit, { matrices, paths, brushes }){
    const { guest } = kit;
    const { InvalidParameter, Ok } = Status;
    /** @param {number} at @returns {Pen | undefined} */
    const get = at=>kit.get(at, 'pen');
    /** @param {number} at @returns {Cap | undefined} */
    const getCap = at=>kit.get(at, 'cap');
    /**
     * @param {(pen: Pen, args: number[]) => number} body
     * @returns {(args: number[]) => number}
     */
    const onPen = body=>([at, ...rest])=>{
        const pen = get(at);
        return pen ? body(pen, rest) : InvalidParameter;
    };
    /**
     * @param {(cap: Cap, args: number[]) => number} body @param {boolean} [arrow]
     * @returns {(args: number[]) => number}
     */
    const onCap = (body, arrow = false)=>([at, ...rest])=>{
        const cap = getCap(at);
        return cap && (!arrow || cap.type === CustomLineCapTypeAdjustableArrow)
            ? body(cap, rest) : InvalidParameter;
    };
    /** An out-parameter written by `write`, InvalidParameter when there is none. */
    const out = (/** @type {number} */ at, /** @type {() => void} */ write)=>{
        if (!at)
        {
            return InvalidParameter;
        }
        write();
        return Ok;
    };

    /**
     * @param {import('./brush.js').Brush} brush @param {number} width @param {number} unit
     * @param {number} result
     */
    const makePen = (brush, width, unit, result)=>{
        if (!result || unit === UnitDisplay || unit > UnitMillimeter)
        {
            return InvalidParameter;
        }
        /** @type {Pen} */
        const pen = { width, unit, brush, dashStyle: DashStyleSolid, dashes: [], dashOffset: 0,
            dashCap: LineCapFlat, startCap: LineCapFlat, endCap: LineCapFlat,
            join: LineJoinMiter, miterLimit: 10, alignment: 0, compound: [],
            transform: [...IDENTITY], customStart: null, customEnd: null };
        kit.add('pen', pen, result);
        return Ok;
    };

    /**
     * @param {Pen} pen @param {import('./matrix.js').Elements | number[]} m @param {number} order
     */
    const applyTransform = (pen, m, order)=>{
        if ((order >>> 0) > MatrixOrderAppend)
        {
            return InvalidParameter;
        }
        pen.transform = combine(pen.transform,
            /** @type {import('./matrix.js').Elements} */ (m), order >>> 0);
        return Ok;
    };

    /** An arrowhead of a height and width, its base inset by their ratio. @param {Cap} cap */
    const shapeArrow = cap=>{
        const height = /** @type {number} */ (cap.height);
        const width = /** @type {number} */ (cap.width);
        const middle = /** @type {number} */ (cap.middle);
        cap.inset = width === 0 ? 0 : height / width;
        /** @type {import('./path.js').Path} */
        const head = { points: [[-width / 2, -height], [0, 0], [width / 2, -height],
            [0, middle - height]], types: [0, 1, 1, 0x81], fill: 0, open: false };
        if (cap.filled)
        {
            cap.fill = head;
            cap.stroke = null;
        }
        else
        {
            cap.stroke = head;
            cap.fill = null;
        }
    };

    const functions = {
        GdipCreatePen1: signed(
            'Status GdipCreatePen1(ARGB color, REAL width, GpUnit unit, '
                + 'GpPen **pen)',
            fn(16, ([color, width, unit, result])=>
                makePen({ type: BrushTypeSolidColor, color: color >>> 0 }, kit.real(width),
                    unit >>> 0,
                    result), { floats: { 1: 'f32' } })),
        GdipCreatePen2: signed(
            'Status GdipCreatePen2(GpBrush *brush, REAL width, '
                + 'GpUnit unit, GpPen **pen)',
            fn(16, ([brush, width, unit, result])=>{
                const copy = brushes.copy(brush);
                return copy ? makePen(copy, kit.real(width), unit >>> 0, result) : InvalidParameter;
            }, { floats: { 1: 'f32' } })),
        GdipClonePen: signed(
            'Status GdipClonePen(GpPen *pen, GpPen **clone)',
            fn(8, onPen((pen, [result])=>{
                if (!result)
                {
                    return InvalidParameter;
                }
                kit.add('pen', { ...pen, brush: copyBrush(pen.brush), dashes: [...pen.dashes],
                    compound: [...pen.compound],
                    transform: /** @type {import('./matrix.js').Elements} */ ([...pen.transform]),
                    customStart: pen.customStart && copyCap(pen.customStart),
                    customEnd: pen.customEnd && copyCap(pen.customEnd) }, result);
                return Ok;
            }))),
        GdipDeletePen: signed(
            'Status GdipDeletePen(GpPen *pen)',
            fn(4, ([at])=>(kit.remove(at, 'pen') ? Ok : InvalidParameter))),
        GdipGetPenWidth: signed(
            'Status GdipGetPenWidth(GpPen *pen, REAL *width)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.setF32(at, pen.width))))),
        GdipSetPenWidth: signed(
            'Status GdipSetPenWidth(GpPen *pen, REAL width)',
            fn(8, onPen((pen, [width])=>{
                pen.width = kit.real(width);
                return Ok;
            }), { floats: { 1: 'f32' } })),
        GdipGetPenUnit: signed(
            'Status GdipGetPenUnit(GpPen *pen, GpUnit *unit)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.unit))))),
        /** A solid pen's alone. */
        GdipGetPenColor: signed(
            'Status GdipGetPenColor(GpPen *pen, ARGB *color)',
            fn(8, onPen((pen, [at])=>{
                if (!at || pen.brush.type !== BrushTypeSolidColor)
                {
                    return InvalidParameter;
                }
                guest.set32(at, /** @type {number} */ (pen.brush.color));
                return Ok;
            }))),
        /** The pen becomes solid. */
        GdipSetPenColor: signed(
            'Status GdipSetPenColor(GpPen *pen, ARGB color)',
            fn(8, onPen((pen, [color])=>{
                pen.brush = { type: BrushTypeSolidColor, color: color >>> 0 };
                return Ok;
            }))),
        /** A copy of its brush. */
        GdipGetPenBrushFill: signed(
            'Status GdipGetPenBrushFill(GpPen *pen, GpBrush **brush)',
            fn(8, onPen((pen, [at])=>out(at, ()=>
                guest.setPtr(at, brushes.add(copyBrush(pen.brush))))))),
        /** A copy of the brush. */
        GdipSetPenBrushFill: signed(
            'Status GdipSetPenBrushFill(GpPen *pen, GpBrush *brush)',
            fn(8, onPen((pen, [brush])=>{
                const copy = brushes.copy(brush);
                if (!copy)
                {
                    return InvalidParameter;
                }
                pen.brush = copy;
                return Ok;
            }))),
        /** Its brush's type. */
        GdipGetPenFillType: signed(
            'Status GdipGetPenFillType(GpPen *pen, GpPenType *type)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.brush.type))))),
        GdipGetPenDashStyle: signed(
            'Status GdipGetPenDashStyle(GpPen *pen, '
                + 'GpDashStyle *style)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.dashStyle))))),
        GdipSetPenDashStyle: signed(
            'Status GdipSetPenDashStyle(GpPen *pen, '
                + 'GpDashStyle style)',
            fn(8, onPen((pen, [style])=>{
                if ((style >>> 0) > DashStyleCustom)
                {
                    return InvalidParameter;
                }
                pen.dashStyle = style >>> 0;
                return Ok;
            }))),
        GdipGetPenDashCount: signed(
            'Status GdipGetPenDashCount(GpPen *pen, INT *count)',
            fn(8, onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.dashes.length))))),
        /**
         * A custom pen's dashes, as many as asked and no more than it has;
         * another pen has none to hand out but answers for nothing asked.
         */
        GdipGetPenDashArray: signed(
            'Status GdipGetPenDashArray(GpPen *pen, REAL *dashes, '
                + 'INT count)',
            fn(12, onPen((pen, [at, count])=>{
                if (!at || (count | 0) < 0 || (count | 0) > pen.dashes.length)
                {
                    return InvalidParameter;
                }
                if ((count | 0) === 0)
                {
                    return Ok;
                }
                if (pen.dashStyle !== DashStyleCustom)
                {
                    return InvalidParameter;
                }
                kit.putF32s(at, pen.dashes.slice(0, count | 0));
                return Ok;
            }))),
        /** All positive. */
        GdipSetPenDashArray: signed(
            'Status GdipSetPenDashArray(GpPen *pen, '
                + 'const REAL *dashes, INT count)',
            fn(12, onPen((pen, [at, count])=>{
                if (!at || (count | 0) <= 0)
                {
                    return InvalidParameter;
                }
                const dashes = kit.f32s(at, count | 0);
                if (dashes.some(value=>!(value > 0)))
                {
                    return InvalidParameter;
                }
                pen.dashes = dashes;
                pen.dashStyle = DashStyleCustom;
                return Ok;
            }))),
        GdipGetPenDashOffset: signed(
            'Status GdipGetPenDashOffset(GpPen *pen, REAL *offset)',
            fn(8, onPen((pen, [at])=>
                out(at, ()=>guest.setF32(at, pen.dashOffset))))),
        GdipSetPenDashOffset: signed(
            'Status GdipSetPenDashOffset(GpPen *pen, REAL offset)',
            fn(8, onPen((pen, [offset])=>{
                pen.dashOffset = kit.real(offset);
                return Ok;
            }), { floats: { 1: 'f32' } })),
        GdipGetPenDashCap197819: signed(
            'Status GdipGetPenDashCap197819(GpPen *pen, '
                + 'GpDashCap *cap)',
            fn(8, onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.dashCap))))),
        GdipSetPenDashCap197819: signed(
            'Status GdipSetPenDashCap197819(GpPen *pen, '
                + 'GpDashCap cap)',
            fn(8, onPen((pen, [cap])=>{
                pen.dashCap = cap >>> 0;
                return Ok;
            }))),
        GdipGetPenStartCap: signed(
            'Status GdipGetPenStartCap(GpPen *pen, GpLineCap *cap)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.startCap))))),
        GdipSetPenStartCap: signed(
            'Status GdipSetPenStartCap(GpPen *pen, GpLineCap cap)',
            fn(8, onPen((pen, [cap])=>{
                pen.startCap = cap >>> 0;
                pen.customStart = null;
                return Ok;
            }))),
        GdipGetPenEndCap: signed(
            'Status GdipGetPenEndCap(GpPen *pen, GpLineCap *cap)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.endCap))))),
        GdipSetPenEndCap: signed(
            'Status GdipSetPenEndCap(GpPen *pen, GpLineCap cap)',
            fn(8, onPen((pen, [cap])=>{
                pen.endCap = cap >>> 0;
                pen.customEnd = null;
                return Ok;
            }))),
        GdipSetPenLineCap197819: signed(
            'Status GdipSetPenLineCap197819(GpPen *pen, '
                + 'GpLineCap start, GpLineCap end, GpDashCap dash)',
            fn(16, onPen((pen, [start, end, dash])=>{
                [pen.startCap, pen.endCap, pen.dashCap] = [start >>> 0, end >>> 0, dash >>> 0];
                pen.customStart = null;
                pen.customEnd = null;
                return Ok;
            }))),
        GdipGetPenLineJoin: signed(
            'Status GdipGetPenLineJoin(GpPen *pen, GpLineJoin *join)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.join))))),
        GdipSetPenLineJoin: signed(
            'Status GdipSetPenLineJoin(GpPen *pen, GpLineJoin join)',
            fn(8, onPen((pen, [join])=>{
                pen.join = join >>> 0;
                return Ok;
            }))),
        GdipGetPenMiterLimit: signed(
            'Status GdipGetPenMiterLimit(GpPen *pen, REAL *limit)',
            fn(8, onPen((pen, [at])=>
                out(at, ()=>guest.setF32(at, pen.miterLimit))))),
        GdipSetPenMiterLimit: signed(
            'Status GdipSetPenMiterLimit(GpPen *pen, REAL limit)',
            fn(8, onPen((pen, [limit])=>{
                pen.miterLimit = kit.real(limit);
                return Ok;
            }), { floats: { 1: 'f32' } })),
        GdipGetPenMode: signed(
            'Status GdipGetPenMode(GpPen *pen, GpPenAlignment *mode)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.alignment))))),
        GdipSetPenMode: signed(
            'Status GdipSetPenMode(GpPen *pen, GpPenAlignment mode)',
            fn(8, onPen((pen, [mode])=>{
                pen.alignment = mode >>> 0;
                return Ok;
            }))),
        GdipGetPenCompoundCount: signed(
            'Status GdipGetPenCompoundCount(GpPen *pen, '
                + 'INT *count)',
            fn(8, onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.compound.length))))),
        GdipGetPenCompoundArray: signed(
            'Status GdipGetPenCompoundArray(GpPen *pen, '
                + 'REAL *values, INT count)',
            fn(12, onPen((pen, [at, count])=>{
                if (!at || (count | 0) > pen.compound.length)
                {
                    return InvalidParameter;
                }
                if ((count | 0) > 0)
                {
                    kit.putF32s(at, pen.compound.slice(0, count | 0));
                }
                else if ((count | 0) < 0)
                {
                    kit.putF32s(at, pen.compound);
                }
                return Ok;
            }))),
        /**
         * Pairs of edges across the pen's width, from 0 to 1, each no less
         * than the one before.
         */
        GdipSetPenCompoundArray: signed(
            'Status GdipSetPenCompoundArray(GpPen *pen, '
                + 'const REAL *values, INT count)',
            fn(12, onPen((pen, [at, count])=>{
                if (!at || (count | 0) < 2 || (count | 0) % 2 !== 0)
                {
                    return InvalidParameter;
                }
                const values = kit.f32s(at, count | 0);
                if (values.some((value,
                    i)=>value < 0 || value > 1 || (i > 0 && value < values[i - 1])))
                {
                    return InvalidParameter;
                }
                pen.compound = values;
                return Ok;
            }))),
        GdipGetPenTransform: signed(
            'Status GdipGetPenTransform(GpPen *pen, GpMatrix *matrix)',
            fn(8, onPen((pen, [matrix])=>
                (matrices.set(matrix, pen.transform) ? Ok : InvalidParameter)))),
        /** One with an inverse. */
        GdipSetPenTransform: signed(
            'Status GdipSetPenTransform(GpPen *pen, GpMatrix *matrix)',
            fn(8, onPen((pen, [matrix])=>{
                const m = matrices.elements(matrix);
                if (!m || !invert(m))
                {
                    return InvalidParameter;
                }
                pen.transform = [...m];
                return Ok;
            }))),
        GdipResetPenTransform: signed(
            'Status GdipResetPenTransform(GpPen *pen)',
            fn(4, onPen(pen=>{
                pen.transform = [...IDENTITY];
                return Ok;
            }))),
        GdipMultiplyPenTransform: signed(
            'Status GdipMultiplyPenTransform(GpPen *pen, '
                + 'const GpMatrix *matrix, GpMatrixOrder order)',
            fn(12, onPen((pen, [matrix, order])=>{
                if (!matrix)
                {
                    return Ok;
                }
                const m = matrices.elements(matrix);
                return m ? applyTransform(pen, m, order) : InvalidParameter;
            }))),
        GdipTranslatePenTransform: signed(
            'Status GdipTranslatePenTransform(GpPen *pen, '
                + 'REAL dx, REAL dy, GpMatrixOrder order)',
            fn(16, onPen((pen, [dx, dy, order])=>
                applyTransform(pen, [1, 0, 0, 1, kit.real(dx), kit.real(dy)], order)),
            { floats: { 1: 'f32', 2: 'f32' } })),
        GdipScalePenTransform: signed(
            'Status GdipScalePenTransform(GpPen *pen, REAL sx, '
                + 'REAL sy, GpMatrixOrder order)',
            fn(16, onPen((pen, [sx, sy, order])=>
                applyTransform(pen, [kit.real(sx), 0, 0, kit.real(sy), 0, 0], order)),
            { floats: { 1: 'f32', 2: 'f32' } })),
        GdipRotatePenTransform: signed(
            'Status GdipRotatePenTransform(GpPen *pen, '
                + 'REAL angle, GpMatrixOrder order)',
            fn(12, onPen((pen, [angle, order])=>
                applyTransform(pen, rotation(kit.real(angle)), order)), { floats: { 1: 'f32' } })),
        /** A copy, or none. */
        GdipGetPenCustomStartCap: signed(
            'Status GdipGetPenCustomStartCap(GpPen *pen, '
                + 'GpCustomLineCap **cap)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.setPtr(at,
                pen.customStart ? kit.add('cap', copyCap(pen.customStart)) : 0))))),
        GdipGetPenCustomEndCap: signed(
            'Status GdipGetPenCustomEndCap(GpPen *pen, '
                + 'GpCustomLineCap **cap)',
            fn(8, onPen((pen, [at])=>out(at, ()=>guest.setPtr(at,
                pen.customEnd ? kit.add('cap', copyCap(pen.customEnd)) : 0))))),
        GdipSetPenCustomStartCap: signed(
            'Status GdipSetPenCustomStartCap(GpPen *pen, '
                + 'GpCustomLineCap *cap)',
            fn(8, onPen((pen, [at])=>{
                const cap = getCap(at);
                if (!cap)
                {
                    return InvalidParameter;
                }
                pen.customStart = copyCap(cap);
                pen.startCap = LineCapCustom;
                return Ok;
            }))),
        GdipSetPenCustomEndCap: signed(
            'Status GdipSetPenCustomEndCap(GpPen *pen, '
                + 'GpCustomLineCap *cap)',
            fn(8, onPen((pen, [at])=>{
                const cap = getCap(at);
                if (!cap)
                {
                    return InvalidParameter;
                }
                pen.customEnd = copyCap(cap);
                pen.endCap = LineCapCustom;
                return Ok;
            }))),

        /**
         * A stroke path, when there is one, is the cap and the fill path is
         * not used.
         */
        GdipCreateCustomLineCap: { sig: 'Status GdipCreateCustomLineCap(GpPath *fillPath, '
                                       + 'GpPath *strokePath, GpLineCap baseCap, REAL baseInset, '
                                       + 'GpCustomLineCap **cap)',
        ...fn(20, ([fillAt, strokeAt, base, inset, result])=>{
            const fill = !fillAt ? null : paths.get(fillAt);
            const stroke = !strokeAt ? null : paths.get(strokeAt);
            if (!result || (!fill && !stroke) || fill === undefined
                || stroke === undefined)
            {
                return InvalidParameter;
            }
            kit.add('cap', /** @type {Cap} */ ({ type: CustomLineCapTypeDefault,
                fill: stroke ? null : fill && clonePath(fill),
                stroke: stroke && clonePath(stroke),
                base: BASE_CAPS.has(base >>> 0) ? base >>> 0 : LineCapFlat,
                inset: kit.real(inset),
                startCap: LineCapFlat, endCap: LineCapFlat, join: LineJoinMiter, scale: 1 }),
            result);
            return Ok;
        }) },
        GdipCloneCustomLineCap: signed(
            'Status GdipCloneCustomLineCap(GpCustomLineCap *cap, '
                + 'GpCustomLineCap **clone)',
            fn(8, onCap((cap, [result])=>out(result, ()=>
                kit.add('cap', copyCap(cap), result))))),
        GdipDeleteCustomLineCap: signed(
            'Status GdipDeleteCustomLineCap(GpCustomLineCap *cap)',
            fn(4, ([at])=>(kit.remove(at, 'cap') ? Ok : InvalidParameter))),
        GdipGetCustomLineCapType: signed(
            'Status GdipGetCustomLineCapType(GpCustomLineCap *cap, '
                + 'CustomLineCapType *type)',
            fn(8, onCap((cap, [at])=>out(at, ()=>guest.set32(at, cap.type))))),
        GdipGetCustomLineCapBaseCap: signed(
            'Status GdipGetCustomLineCapBaseCap(GpCustomLineCap *cap, '
                + 'GpLineCap *base)',
            fn(8, onCap((cap, [at])=>
                out(at, ()=>guest.set32(at, cap.base))))),
        /** A plain cap. */
        GdipSetCustomLineCapBaseCap: signed(
            'Status GdipSetCustomLineCapBaseCap(GpCustomLineCap *cap, '
                + 'GpLineCap base)',
            fn(8, onCap((cap, [base])=>{
                if (!BASE_CAPS.has(base >>> 0))
                {
                    return InvalidParameter;
                }
                cap.base = base >>> 0;
                return Ok;
            }))),
        GdipGetCustomLineCapBaseInset: signed(
            'Status GdipGetCustomLineCapBaseInset(GpCustomLineCap *cap, '
                + 'REAL *inset)',
            fn(8, onCap((cap, [at])=>
                out(at, ()=>guest.setF32(at, cap.inset))))),
        GdipSetCustomLineCapBaseInset: signed(
            'Status GdipSetCustomLineCapBaseInset(GpCustomLineCap *cap, '
                + 'REAL inset)',
            fn(8, onCap((cap, [inset])=>{
                cap.inset = kit.real(inset);
                return Ok;
            }), { floats: { 1: 'f32' } })),
        GdipGetCustomLineCapStrokeJoin: signed(
            'Status GdipGetCustomLineCapStrokeJoin(GpCustomLineCap *cap, '
                + 'GpLineJoin *join)',
            fn(8, onCap((cap, [at])=>
                out(at, ()=>guest.set32(at, cap.join))))),
        GdipSetCustomLineCapStrokeJoin: signed(
            'Status GdipSetCustomLineCapStrokeJoin(GpCustomLineCap *cap, '
                + 'GpLineJoin join)',
            fn(8, onCap((cap, [join])=>{
                if ((join >>> 0) > LineJoinMiterClipped)
                {
                    return InvalidParameter;
                }
                cap.join = join >>> 0;
                return Ok;
            }))),
        GdipGetCustomLineCapStrokeCaps: signed(
            'Status GdipGetCustomLineCapStrokeCaps(GpCustomLineCap*, '
                + 'GpLineCap *start, GpLineCap *end)',
            fn(12, onCap((cap, [start, end])=>{
                if (!start || !end)
                {
                    return InvalidParameter;
                }
                guest.set32(start, cap.startCap);
                guest.set32(end, cap.endCap);
                return Ok;
            }))),
        GdipSetCustomLineCapStrokeCaps: signed(
            'Status GdipSetCustomLineCapStrokeCaps(GpCustomLineCap*, '
                + 'GpLineCap start, GpLineCap end)',
            fn(12, onCap((cap, [start, end])=>{
                if (!BASE_CAPS.has(start >>> 0) || !BASE_CAPS.has(end >>> 0))
                {
                    return InvalidParameter;
                }
                [cap.startCap, cap.endCap] = [start >>> 0, end >>> 0];
                return Ok;
            }))),
        GdipGetCustomLineCapWidthScale: signed(
            'Status GdipGetCustomLineCapWidthScale(GpCustomLineCap *cap, '
                + 'REAL *scale)',
            fn(8, onCap((cap, [at])=>
                out(at, ()=>guest.setF32(at, cap.scale))))),
        GdipSetCustomLineCapWidthScale: signed(
            'Status GdipSetCustomLineCapWidthScale(GpCustomLineCap *cap, '
                + 'REAL scale)',
            fn(8, onCap((cap, [scale])=>{
                cap.scale = kit.real(scale);
                return Ok;
            }), { floats: { 1: 'f32' } })),

        GdipCreateAdjustableArrowCap: { sig: 'Status GdipCreateAdjustableArrowCap(REAL height, '
                                            + 'REAL width, BOOL isFilled, '
                                            + 'GpAdjustableArrowCap **cap)',
        ...fn(16, ([height, width, filled, result])=>{
            if (!result)
            {
                return InvalidParameter;
            }
            /** @type {Cap} */
            const cap = { type: CustomLineCapTypeAdjustableArrow, fill: null, stroke: null,
                base: LineCapTriangle, inset: 0, startCap: LineCapFlat, endCap: LineCapFlat,
                join: LineJoinMiter, scale: 1, height: kit.real(height), width: kit.real(width),
                middle: 0, filled: filled !== 0 };
            shapeArrow(cap);
            kit.add('cap', cap, result);
            return Ok;
        }) },
        GdipGetAdjustableArrowCapHeight: signed(
            'Status GdipGetAdjustableArrowCapHeight(GpAdjustableArrowCap *cap, '
                + 'REAL *height)',
            fn(8, onCap((cap, [at])=>out(at, ()=>
                guest.setF32(at, /** @type {number} */ (cap.height))), true))),
        GdipSetAdjustableArrowCapHeight: signed(
            'Status GdipSetAdjustableArrowCapHeight(GpAdjustableArrowCap *cap, '
                + 'REAL height)',
            fn(8, onCap((cap, [height])=>{
                cap.height = kit.real(height);
                shapeArrow(cap);
                return Ok;
            }, true), { floats: { 1: 'f32' } })),
        GdipGetAdjustableArrowCapWidth: signed(
            'Status GdipGetAdjustableArrowCapWidth(GpAdjustableArrowCap *cap, '
                + 'REAL *width)',
            fn(8, onCap((cap, [at])=>out(at, ()=>
                guest.setF32(at, /** @type {number} */ (cap.width))), true))),
        GdipSetAdjustableArrowCapWidth: signed(
            'Status GdipSetAdjustableArrowCapWidth(GpAdjustableArrowCap *cap, '
                + 'REAL width)',
            fn(8, onCap((cap, [width])=>{
                cap.width = kit.real(width);
                shapeArrow(cap);
                return Ok;
            }, true), { floats: { 1: 'f32' } })),
        GdipGetAdjustableArrowCapMiddleInset: signed(
            'Status GdipGetAdjustableArrowCapMiddleInset(GpAdjustableArrowCap *cap, '
                + 'REAL *inset)',
            fn(8, onCap((cap, [at])=>out(at, ()=>
                guest.setF32(at, /** @type {number} */ (cap.middle))), true))),
        GdipSetAdjustableArrowCapMiddleInset: signed(
            'Status GdipSetAdjustableArrowCapMiddleInset(GpAdjustableArrowCap *cap, '
                + 'REAL inset)',
            fn(8, onCap((cap, [inset])=>{
                cap.middle = kit.real(inset);
                shapeArrow(cap);
                return Ok;
            }, true), { floats: { 1: 'f32' } })),
        GdipGetAdjustableArrowCapFillState: signed(
            'Status GdipGetAdjustableArrowCapFillState(GpAdjustableArrowCap *cap, '
                + 'BOOL *filled)',
            fn(8, onCap((cap, [at])=>out(at, ()=>
                guest.set32(at, Number(cap.filled === true))), true))),
        GdipSetAdjustableArrowCapFillState: signed(
            'Status GdipSetAdjustableArrowCapFillState(GpAdjustableArrowCap *cap, '
                + 'BOOL filled)',
            fn(8, onCap((cap, [filled])=>{
                cap.filled = filled !== 0;
                shapeArrow(cap);
                return Ok;
            }, true))),
    };
    return { functions, get };
}
