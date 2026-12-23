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
        GdipCreatePen1: fn('Status GdipCreatePen1(ARGB color, REAL width, GpUnit unit, '
            + 'GpPen **pen)', ([color, width, unit, result])=>
            makePen({ type: BrushTypeSolidColor, color: color >>> 0 }, kit.real(width),
                unit >>> 0,
                result)),
        GdipCreatePen2: fn('Status GdipCreatePen2(GpBrush *brush, REAL width, GpUnit unit, '
            + 'GpPen **pen)', ([brush, width, unit, result])=>{
            const copy = brushes.copy(brush);
            return copy ? makePen(copy, kit.real(width), unit >>> 0, result) : InvalidParameter;
        }),
        GdipClonePen: fn('Status GdipClonePen(GpPen *pen, GpPen **clone)', onPen((pen, [result])=>{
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
        })),
        GdipDeletePen: fn('Status GdipDeletePen(GpPen *pen)',
            ([at])=>(kit.remove(at, 'pen') ? Ok : InvalidParameter)),
        GdipGetPenWidth: fn('Status GdipGetPenWidth(GpPen *pen, REAL *width)',
            onPen((pen, [at])=>out(at, ()=>guest.setF32(at, pen.width)))),
        GdipSetPenWidth: fn('Status GdipSetPenWidth(GpPen *pen, REAL width)',
            onPen((pen, [width])=>{
                pen.width = kit.real(width);
                return Ok;
            })),
        GdipGetPenUnit: fn('Status GdipGetPenUnit(GpPen *pen, GpUnit *unit)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.unit)))),
        /** A solid pen's alone. */
        GdipGetPenColor: fn('Status GdipGetPenColor(GpPen *pen, ARGB *color)', onPen((pen, [at])=>{
            if (!at || pen.brush.type !== BrushTypeSolidColor)
            {
                return InvalidParameter;
            }
            guest.set32(at, /** @type {number} */ (pen.brush.color));
            return Ok;
        })),
        /** The pen becomes solid. */
        GdipSetPenColor: fn('Status GdipSetPenColor(GpPen *pen, ARGB color)',
            onPen((pen, [color])=>{
                pen.brush = { type: BrushTypeSolidColor, color: color >>> 0 };
                return Ok;
            })),
        /** A copy of its brush. */
        GdipGetPenBrushFill: fn('Status GdipGetPenBrushFill(GpPen *pen, GpBrush **brush)',
            onPen((pen, [at])=>out(at, ()=>
                guest.setPtr(at, brushes.add(copyBrush(pen.brush)))))),
        /** A copy of the brush. */
        GdipSetPenBrushFill: fn('Status GdipSetPenBrushFill(GpPen *pen, GpBrush *brush)',
            onPen((pen, [brush])=>{
                const copy = brushes.copy(brush);
                if (!copy)
                {
                    return InvalidParameter;
                }
                pen.brush = copy;
                return Ok;
            })),
        /** Its brush's type. */
        GdipGetPenFillType: fn('Status GdipGetPenFillType(GpPen *pen, GpPenType *type)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.brush.type)))),
        GdipGetPenDashStyle: fn('Status GdipGetPenDashStyle(GpPen *pen, GpDashStyle *style)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.dashStyle)))),
        GdipSetPenDashStyle: fn('Status GdipSetPenDashStyle(GpPen *pen, GpDashStyle style)',
            onPen((pen, [style])=>{
                if ((style >>> 0) > DashStyleCustom)
                {
                    return InvalidParameter;
                }
                pen.dashStyle = style >>> 0;
                return Ok;
            })),
        GdipGetPenDashCount: fn('Status GdipGetPenDashCount(GpPen *pen, INT *count)',
            onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.dashes.length)))),
        /**
         * A custom pen's dashes, as many as asked and no more than it has;
         * another pen has none to hand out but answers for nothing asked.
         */
        GdipGetPenDashArray: fn('Status GdipGetPenDashArray(GpPen *pen, REAL *dashes, INT count)',
            onPen((pen, [at, count])=>{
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
            })),
        /** All positive. */
        GdipSetPenDashArray: fn('Status GdipSetPenDashArray(GpPen *pen, const REAL *dashes, '
            + 'INT count)', onPen((pen, [at, count])=>{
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
        })),
        GdipGetPenDashOffset: fn('Status GdipGetPenDashOffset(GpPen *pen, REAL *offset)',
            onPen((pen, [at])=>
                out(at, ()=>guest.setF32(at, pen.dashOffset)))),
        GdipSetPenDashOffset: fn('Status GdipSetPenDashOffset(GpPen *pen, REAL offset)',
            onPen((pen, [offset])=>{
                pen.dashOffset = kit.real(offset);
                return Ok;
            })),
        GdipGetPenDashCap197819: fn('Status GdipGetPenDashCap197819(GpPen *pen, GpDashCap *cap)',
            onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.dashCap)))),
        GdipSetPenDashCap197819: fn('Status GdipSetPenDashCap197819(GpPen *pen, GpDashCap cap)',
            onPen((pen, [cap])=>{
                pen.dashCap = cap >>> 0;
                return Ok;
            })),
        GdipGetPenStartCap: fn('Status GdipGetPenStartCap(GpPen *pen, GpLineCap *cap)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.startCap)))),
        GdipSetPenStartCap: fn('Status GdipSetPenStartCap(GpPen *pen, GpLineCap cap)',
            onPen((pen, [cap])=>{
                pen.startCap = cap >>> 0;
                pen.customStart = null;
                return Ok;
            })),
        GdipGetPenEndCap: fn('Status GdipGetPenEndCap(GpPen *pen, GpLineCap *cap)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.endCap)))),
        GdipSetPenEndCap: fn('Status GdipSetPenEndCap(GpPen *pen, GpLineCap cap)',
            onPen((pen, [cap])=>{
                pen.endCap = cap >>> 0;
                pen.customEnd = null;
                return Ok;
            })),
        GdipSetPenLineCap197819: fn('Status GdipSetPenLineCap197819(GpPen *pen, GpLineCap start, '
            + 'GpLineCap end, GpDashCap dash)', onPen((pen, [start, end, dash])=>{
            [pen.startCap, pen.endCap, pen.dashCap] = [start >>> 0, end >>> 0, dash >>> 0];
            pen.customStart = null;
            pen.customEnd = null;
            return Ok;
        })),
        GdipGetPenLineJoin: fn('Status GdipGetPenLineJoin(GpPen *pen, GpLineJoin *join)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.join)))),
        GdipSetPenLineJoin: fn('Status GdipSetPenLineJoin(GpPen *pen, GpLineJoin join)',
            onPen((pen, [join])=>{
                pen.join = join >>> 0;
                return Ok;
            })),
        GdipGetPenMiterLimit: fn('Status GdipGetPenMiterLimit(GpPen *pen, REAL *limit)',
            onPen((pen, [at])=>
                out(at, ()=>guest.setF32(at, pen.miterLimit)))),
        GdipSetPenMiterLimit: fn('Status GdipSetPenMiterLimit(GpPen *pen, REAL limit)',
            onPen((pen, [limit])=>{
                pen.miterLimit = kit.real(limit);
                return Ok;
            })),
        GdipGetPenMode: fn('Status GdipGetPenMode(GpPen *pen, GpPenAlignment *mode)',
            onPen((pen, [at])=>out(at, ()=>guest.set32(at, pen.alignment)))),
        GdipSetPenMode: fn('Status GdipSetPenMode(GpPen *pen, GpPenAlignment mode)',
            onPen((pen, [mode])=>{
                pen.alignment = mode >>> 0;
                return Ok;
            })),
        GdipGetPenCompoundCount: fn('Status GdipGetPenCompoundCount(GpPen *pen, INT *count)',
            onPen((pen, [at])=>
                out(at, ()=>guest.set32(at, pen.compound.length)))),
        GdipGetPenCompoundArray: fn('Status GdipGetPenCompoundArray(GpPen *pen, REAL *values, '
            + 'INT count)', onPen((pen, [at, count])=>{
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
        })),
        /**
         * Pairs of edges across the pen's width, from 0 to 1, each no less
         * than the one before.
         */
        GdipSetPenCompoundArray: fn('Status GdipSetPenCompoundArray(GpPen *pen, '
            + 'const REAL *values, INT count)', onPen((pen, [at, count])=>{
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
        })),
        GdipGetPenTransform: fn('Status GdipGetPenTransform(GpPen *pen, GpMatrix *matrix)',
            onPen((pen, [matrix])=>
                (matrices.set(matrix, pen.transform) ? Ok : InvalidParameter))),
        /** One with an inverse. */
        GdipSetPenTransform: fn('Status GdipSetPenTransform(GpPen *pen, GpMatrix *matrix)',
            onPen((pen, [matrix])=>{
                const m = matrices.elements(matrix);
                if (!m || !invert(m))
                {
                    return InvalidParameter;
                }
                pen.transform = [...m];
                return Ok;
            })),
        GdipResetPenTransform: fn('Status GdipResetPenTransform(GpPen *pen)', onPen(pen=>{
            pen.transform = [...IDENTITY];
            return Ok;
        })),
        GdipMultiplyPenTransform: fn('Status GdipMultiplyPenTransform(GpPen *pen, '
            + 'const GpMatrix *matrix, GpMatrixOrder order)', onPen((pen, [matrix, order])=>{
            if (!matrix)
            {
                return Ok;
            }
            const m = matrices.elements(matrix);
            return m ? applyTransform(pen, m, order) : InvalidParameter;
        })),
        GdipTranslatePenTransform: fn('Status GdipTranslatePenTransform(GpPen *pen, REAL dx, '
            + 'REAL dy, GpMatrixOrder order)', onPen((pen, [dx, dy, order])=>
            applyTransform(pen, [1, 0, 0, 1, kit.real(dx), kit.real(dy)], order))),
        GdipScalePenTransform: fn('Status GdipScalePenTransform(GpPen *pen, REAL sx, REAL sy, '
            + 'GpMatrixOrder order)', onPen((pen, [sx, sy, order])=>
            applyTransform(pen, [kit.real(sx), 0, 0, kit.real(sy), 0, 0], order))),
        GdipRotatePenTransform: fn('Status GdipRotatePenTransform(GpPen *pen, REAL angle, '
            + 'GpMatrixOrder order)', onPen((pen, [angle, order])=>
            applyTransform(pen, rotation(kit.real(angle)), order))),
        /** A copy, or none. */
        GdipGetPenCustomStartCap: fn('Status GdipGetPenCustomStartCap(GpPen *pen, '
            + 'GpCustomLineCap **cap)', onPen((pen, [at])=>out(at, ()=>guest.setPtr(at,
            pen.customStart ? kit.add('cap', copyCap(pen.customStart)) : 0)))),
        GdipGetPenCustomEndCap: fn('Status GdipGetPenCustomEndCap(GpPen *pen, '
            + 'GpCustomLineCap **cap)', onPen((pen, [at])=>out(at, ()=>guest.setPtr(at,
            pen.customEnd ? kit.add('cap', copyCap(pen.customEnd)) : 0)))),
        GdipSetPenCustomStartCap: fn('Status GdipSetPenCustomStartCap(GpPen *pen, '
            + 'GpCustomLineCap *cap)', onPen((pen, [at])=>{
            const cap = getCap(at);
            if (!cap)
            {
                return InvalidParameter;
            }
            pen.customStart = copyCap(cap);
            pen.startCap = LineCapCustom;
            return Ok;
        })),
        GdipSetPenCustomEndCap: fn('Status GdipSetPenCustomEndCap(GpPen *pen, '
            + 'GpCustomLineCap *cap)', onPen((pen, [at])=>{
            const cap = getCap(at);
            if (!cap)
            {
                return InvalidParameter;
            }
            pen.customEnd = copyCap(cap);
            pen.endCap = LineCapCustom;
            return Ok;
        })),

        /**
         * A stroke path, when there is one, is the cap and the fill path is
         * not used.
         */
        GdipCreateCustomLineCap: fn('Status GdipCreateCustomLineCap(GpPath *fillPath, '
            + 'GpPath *strokePath, GpLineCap baseCap, REAL baseInset, GpCustomLineCap **cap)',
        ([fillAt, strokeAt, base, inset, result])=>{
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
        }),
        GdipCloneCustomLineCap: fn('Status GdipCloneCustomLineCap(GpCustomLineCap *cap, '
            + 'GpCustomLineCap **clone)', onCap((cap, [result])=>out(result, ()=>
            kit.add('cap', copyCap(cap), result)))),
        GdipDeleteCustomLineCap: fn('Status GdipDeleteCustomLineCap(GpCustomLineCap *cap)',
            ([at])=>(kit.remove(at, 'cap') ? Ok : InvalidParameter)),
        GdipGetCustomLineCapType: fn('Status GdipGetCustomLineCapType(GpCustomLineCap *cap, '
            + 'CustomLineCapType *type)',
        onCap((cap, [at])=>out(at, ()=>guest.set32(at, cap.type)))),
        GdipGetCustomLineCapBaseCap: fn('Status GdipGetCustomLineCapBaseCap(GpCustomLineCap *cap, '
            + 'GpLineCap *base)', onCap((cap, [at])=>
            out(at, ()=>guest.set32(at, cap.base)))),
        /** A plain cap. */
        GdipSetCustomLineCapBaseCap: fn('Status GdipSetCustomLineCapBaseCap(GpCustomLineCap *cap, '
            + 'GpLineCap base)', onCap((cap, [base])=>{
            if (!BASE_CAPS.has(base >>> 0))
            {
                return InvalidParameter;
            }
            cap.base = base >>> 0;
            return Ok;
        })),
        GdipGetCustomLineCapBaseInset: fn('Status GdipGetCustomLineCapBaseInset('
            + 'GpCustomLineCap *cap, REAL *inset)', onCap((cap, [at])=>
            out(at, ()=>guest.setF32(at, cap.inset)))),
        GdipSetCustomLineCapBaseInset: fn('Status GdipSetCustomLineCapBaseInset('
            + 'GpCustomLineCap *cap, REAL inset)', onCap((cap, [inset])=>{
            cap.inset = kit.real(inset);
            return Ok;
        })),
        GdipGetCustomLineCapStrokeJoin: fn('Status GdipGetCustomLineCapStrokeJoin('
            + 'GpCustomLineCap *cap, GpLineJoin *join)', onCap((cap, [at])=>
            out(at, ()=>guest.set32(at, cap.join)))),
        GdipSetCustomLineCapStrokeJoin: fn('Status GdipSetCustomLineCapStrokeJoin('
            + 'GpCustomLineCap *cap, GpLineJoin join)', onCap((cap, [join])=>{
            if ((join >>> 0) > LineJoinMiterClipped)
            {
                return InvalidParameter;
            }
            cap.join = join >>> 0;
            return Ok;
        })),
        GdipGetCustomLineCapStrokeCaps: fn('Status GdipGetCustomLineCapStrokeCaps('
            + 'GpCustomLineCap*, GpLineCap *start, GpLineCap *end)', onCap((cap, [start, end])=>{
            if (!start || !end)
            {
                return InvalidParameter;
            }
            guest.set32(start, cap.startCap);
            guest.set32(end, cap.endCap);
            return Ok;
        })),
        GdipSetCustomLineCapStrokeCaps: fn('Status GdipSetCustomLineCapStrokeCaps('
            + 'GpCustomLineCap*, GpLineCap start, GpLineCap end)', onCap((cap, [start, end])=>{
            if (!BASE_CAPS.has(start >>> 0) || !BASE_CAPS.has(end >>> 0))
            {
                return InvalidParameter;
            }
            [cap.startCap, cap.endCap] = [start >>> 0, end >>> 0];
            return Ok;
        })),
        GdipGetCustomLineCapWidthScale: fn('Status GdipGetCustomLineCapWidthScale('
            + 'GpCustomLineCap *cap, REAL *scale)', onCap((cap, [at])=>
            out(at, ()=>guest.setF32(at, cap.scale)))),
        GdipSetCustomLineCapWidthScale: fn('Status GdipSetCustomLineCapWidthScale('
            + 'GpCustomLineCap *cap, REAL scale)', onCap((cap, [scale])=>{
            cap.scale = kit.real(scale);
            return Ok;
        })),

        GdipCreateAdjustableArrowCap: fn('Status GdipCreateAdjustableArrowCap(REAL height, '
            + 'REAL width, BOOL isFilled, GpAdjustableArrowCap **cap)',
        ([height, width, filled, result])=>{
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
        }),
        GdipGetAdjustableArrowCapHeight: fn('Status GdipGetAdjustableArrowCapHeight('
            + 'GpAdjustableArrowCap *cap, REAL *height)', onCap((cap, [at])=>out(at, ()=>
            guest.setF32(at, /** @type {number} */ (cap.height))), true)),
        GdipSetAdjustableArrowCapHeight: fn('Status GdipSetAdjustableArrowCapHeight('
            + 'GpAdjustableArrowCap *cap, REAL height)', onCap((cap, [height])=>{
            cap.height = kit.real(height);
            shapeArrow(cap);
            return Ok;
        }, true)),
        GdipGetAdjustableArrowCapWidth: fn('Status GdipGetAdjustableArrowCapWidth('
            + 'GpAdjustableArrowCap *cap, REAL *width)', onCap((cap, [at])=>out(at, ()=>
            guest.setF32(at, /** @type {number} */ (cap.width))), true)),
        GdipSetAdjustableArrowCapWidth: fn('Status GdipSetAdjustableArrowCapWidth('
            + 'GpAdjustableArrowCap *cap, REAL width)', onCap((cap, [width])=>{
            cap.width = kit.real(width);
            shapeArrow(cap);
            return Ok;
        }, true)),
        GdipGetAdjustableArrowCapMiddleInset: fn('Status GdipGetAdjustableArrowCapMiddleInset('
            + 'GpAdjustableArrowCap *cap, REAL *inset)', onCap((cap, [at])=>out(at, ()=>
            guest.setF32(at, /** @type {number} */ (cap.middle))), true)),
        GdipSetAdjustableArrowCapMiddleInset: fn('Status GdipSetAdjustableArrowCapMiddleInset('
            + 'GpAdjustableArrowCap *cap, REAL inset)', onCap((cap, [inset])=>{
            cap.middle = kit.real(inset);
            shapeArrow(cap);
            return Ok;
        }, true)),
        GdipGetAdjustableArrowCapFillState: fn('Status GdipGetAdjustableArrowCapFillState('
            + 'GpAdjustableArrowCap *cap, BOOL *filled)', onCap((cap, [at])=>out(at, ()=>
            guest.set32(at, Number(cap.filled === true))), true)),
        GdipSetAdjustableArrowCapFillState: fn('Status GdipSetAdjustableArrowCapFillState('
            + 'GpAdjustableArrowCap *cap, BOOL filled)', onCap((cap, [filled])=>{
            cap.filled = filled !== 0;
            shapeArrow(cap);
            return Ok;
        }, true)),
    };
    return { functions, get };
}
