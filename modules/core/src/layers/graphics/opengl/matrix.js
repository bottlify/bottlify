/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The matrix stacks, and the arithmetic on them.
 *
 * **Storage is column-major**, which is the specification and also the single
 * most common place to be wrong: `m[12]`, `m[13]`, `m[14]` are the translation,
 * not the bottom row. Every function here is written against that indexing, and
 * the tests check a multiplication result numerically rather than checking that
 * a multiply was called - a transposed implementation passes every structural
 * test ever written and produces a scene that is subtly, unfixably wrong.
 *
 * The stacks are per mode and are **not the same size**. A program that pushes
 * the projection matrix twice is relying on a depth the specification does not
 * guarantee, and the overflow it gets is the contract, not a bug in it.
 *
 * A context's matrices lie in one place of the run's memory (`placeMatrices`)
 * and are changed where they lie: every function here writes into an `out` it
 * is given and makes nothing. So a matrix is not its value - what a draw's
 * caches compare is the context's version (`settle`).
 */

import { bufferReaching } from '@bottlify/cellar';

/**
 * The minimum depths the specification requires. They are minima in the
 * specification and exact here: reporting more would let a program push past
 * what a conforming implementation supports and never find out.
 */
export const STACK_LIMITS = Object.freeze({
    modelview: 32,
    projection: 2,
    texture: 2,
});

/** What a matrix is when there is none to read; never written. */
export const IDENTITY = Float64Array.of(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1);

/** The bytes of one matrix: sixteen doubles. */
const CELL = 16 * 8;

/**
 * The cells a context's operations work in, past its stacks: `operand` (a
 * translation, rotation or projection before it is multiplied in), `product`,
 * `mvp`, and `inverse` and `transposed` for a draw's state matrices.
 */
const SPARE_CELLS = 5;

/**
 * Where a context's matrices are placed: the run's memory as this thread opened it.
 *
 * @typedef {{ memory: WebAssembly.Memory,
 *     place: (bytes: number, options?: { name?: string }) => number,
 *     give: (at: number) => void,
 *     renewed?: (at: number, lay: (buffer: ArrayBufferLike) => void) => void }} MatrixRun
 *     `renewed`: told how a place's views are made on another of the memory's buffers
 */

/**
 * One mode's stack, `limit` cells: the current matrix first for the context's
 * life, the saved ones after it. The depth reported counts the current one.
 *
 * @typedef {Object} MatrixStack
 * @property {Float64Array} current
 * @property {Float64Array} cells  all `limit` cells, the current one first
 * @property {number} depth  how many are saved
 * @property {number} limit
 */

/**
 * A context's matrices, in one place of the run's memory.
 *
 * @typedef {Object} Matrices
 * @property {number} version  moved where any stack's current matrix changed value
 * @property {MatrixStack} modelview
 * @property {MatrixStack} projection
 * @property {MatrixStack[]} texture  a stack a texture unit
 * @property {Float64Array[]} textureCurrents  each unit's current matrix, in unit order
 * @property {Float64Array} operand
 * @property {Float64Array} product
 * @property {Float64Array} mvp  projection times modelview, as of `mvpVersion`
 * @property {number} mvpVersion  the version `mvp` was multiplied out at, -1 before
 * @property {Float64Array} inverse
 * @property {Float64Array} transposed
 * @property {() => void} give  the place given back to the run; once
 */

/**
 * The matrices of a context with `units` texture units, placed in the run's
 * memory and each stack's current matrix the identity.
 *
 * @param {MatrixRun} run
 * @param {number} units
 * @returns {Matrices}
 */
export function placeMatrices(run, units){
    const count = STACK_LIMITS.modelview + STACK_LIMITS.projection
        + units * STACK_LIMITS.texture + SPARE_CELLS;
    const at = run.place(count * CELL, { name: 'gl' });
    /** @param {number} limit @returns {MatrixStack} */
    const stack = limit=>({ current: IDENTITY, cells: IDENTITY, depth: 0, limit });
    let given = false;
    /** @type {Matrices} */
    const matrices = {
        version: 0,
        modelview: stack(STACK_LIMITS.modelview),
        projection: stack(STACK_LIMITS.projection),
        texture: Array.from({ length: units }, ()=>stack(STACK_LIMITS.texture)),
        textureCurrents: [],
        operand: IDENTITY,
        product: IDENTITY,
        mvp: IDENTITY,
        mvpVersion: -1,
        inverse: IDENTITY,
        transposed: IDENTITY,
        give(){
            if (!given)
            {
                given = true;
                run.give(at);
            }
        },
    };
    lay(matrices, new Float64Array(bufferReaching(run.memory, at + count * CELL), at, count * 16));
    for (const { current } of [matrices.modelview, matrices.projection, ...matrices.texture])
    {
        identity(current);
    }
    run.renewed?.(at, buffer=>{
        lay(matrices, new Float64Array(buffer, at, count * 16));
        // What a scene took of them is taken again.
        matrices.version++;
    });
    return matrices;
}

/** The matrices as views of their cells, one after another. @param {Matrices} matrices
 * @param {Float64Array} all */
function lay(matrices, all){
    let next = 0;
    /** @param {number} count */
    const cut = count=>all.subarray(next * 16, (next += count) * 16);
    for (const stack of [matrices.modelview, matrices.projection, ...matrices.texture])
    {
        stack.cells = cut(stack.limit);
        stack.current = stack.cells.subarray(0, 16);
    }
    matrices.texture.forEach(({ current }, unit)=>{
        matrices.textureCurrents[unit] = current;
    });
    matrices.operand = cut(1);
    matrices.product = cut(1);
    matrices.mvp = cut(1);
    matrices.inverse = cut(1);
    matrices.transposed = cut(1);
}

/**
 * `from` made the stack's current matrix. The version moves only where a value
 * did: a program that loads the same sixteen numbers again changes nothing a
 * draw reads, and the caches keyed by the version keep what they built.
 *
 * @param {Matrices} matrices @param {MatrixStack} stack
 * @param {ArrayLike<number>} from  sixteen elements, column major
 */
export function settle(matrices, stack, from){
    const current = stack.current;
    let changed = false;
    // A loop rather than `set`, which converts a Float32Array - what a
    // program's glLoadMatrixf arrives as - at twice the cost.
    for (let i = 0; i < 16; i++)
    {
        const value = from[i];
        if (current[i] !== value)
        {
            changed = true;
        }
        current[i] = value;
    }
    if (changed)
    {
        matrices.version++;
    }
}

/**
 * The current matrix saved under it, or false where the stack is full.
 *
 * @param {MatrixStack} stack @returns {boolean}
 */
export function push(stack){
    if (stack.depth + 1 >= stack.limit)
    {
        return false;
    }
    stack.depth++;
    stack.cells.copyWithin(stack.depth * 16, 0, 16);
    return true;
}

/**
 * The saved matrix on top made current again, or false where none is saved.
 *
 * @param {Matrices} matrices @param {MatrixStack} stack @returns {boolean}
 */
export function pop(matrices, stack){
    if (stack.depth === 0)
    {
        return false;
    }
    const top = stack.depth * 16;
    const current = stack.current;
    const cells = stack.cells;
    let changed = false;
    for (let i = 0; i < 16; i++)
    {
        if (current[i] !== cells[top + i])
        {
            changed = true;
        }
        current[i] = cells[top + i];
    }
    stack.depth--;
    if (changed)
    {
        matrices.version++;
    }
    return true;
}

/**
 * @param {Float64Array} out @returns {Float64Array} `out`
 */
export function identity(out){
    out.fill(0);
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
    return out;
}

/**
 * Column-major product `a * b` into `out`, in the order the fixed-function
 * pipeline reads it: a column vector is transformed by `a * b * v`, so `b`
 * applies first. `out` may be `a` or `b`.
 *
 * @param {ArrayLike<number>} a
 * @param {ArrayLike<number>} b
 * @param {Float64Array} out
 * @returns {Float64Array} `out`
 */
export function multiply(a, b, out){
    const a0 = a[0], a1 = a[1], a2 = a[2], a3 = a[3];
    const a4 = a[4], a5 = a[5], a6 = a[6], a7 = a[7];
    const a8 = a[8], a9 = a[9], a10 = a[10], a11 = a[11];
    const a12 = a[12], a13 = a[13], a14 = a[14], a15 = a[15];
    for (let column = 0; column < 16; column += 4)
    {
        const b0 = b[column], b1 = b[column + 1], b2 = b[column + 2], b3 = b[column + 3];
        // Summed from zero, as a loop would: 0 + -0 is 0.
        out[column] = 0 + a0 * b0 + a4 * b1 + a8 * b2 + a12 * b3;
        out[column + 1] = 0 + a1 * b0 + a5 * b1 + a9 * b2 + a13 * b3;
        out[column + 2] = 0 + a2 * b0 + a6 * b1 + a10 * b2 + a14 * b3;
        out[column + 3] = 0 + a3 * b0 + a7 * b1 + a11 * b2 + a15 * b3;
    }
    return out;
}

/**
 * A column vector through a column-major matrix: `m * v`.
 *
 * @param {ArrayLike<number>} m
 * @param {ArrayLike<number>} v  four components
 * @param {number[]} [out]  filled and answered, a list of its own without it
 * @returns {number[]} four components
 */
export function transform(m, v, out = [0, 0, 0, 0]){
    const [x, y, z, w] = [v[0], v[1], v[2], v[3]];
    for (let row = 0; row < 4; row++)
    {
        out[row] = m[row] * x + m[4 + row] * y + m[8 + row] * z + m[12 + row] * w;
    }
    return out;
}

/**
 * The transpose of a column-major matrix into `out`, which may be `m`.
 *
 * @param {ArrayLike<number>} m
 * @param {Float64Array} out
 * @returns {Float64Array} `out`
 */
export function transpose(m, out){
    for (let column = 0; column < 4; column++)
    {
        out[column * 5] = m[column * 5];
        for (let row = column + 1; row < 4; row++)
        {
            const below = m[column * 4 + row];
            out[column * 4 + row] = m[row * 4 + column];
            out[row * 4 + column] = below;
        }
    }
    return out;
}

/**
 * The 3x3 determinant of the rows and columns named, in order, of a
 * column-major matrix.
 *
 * @param {ArrayLike<number>} m
 * @param {number} r0 @param {number} r1 @param {number} r2
 * @param {number} c0 @param {number} c1 @param {number} c2
 */
const minor = (m, r0, r1, r2, c0, c1, c2)=>
    m[c0 * 4 + r0] * (m[c1 * 4 + r1] * m[c2 * 4 + r2] - m[c2 * 4 + r1] * m[c1 * 4 + r2])
    - m[c1 * 4 + r0] * (m[c0 * 4 + r1] * m[c2 * 4 + r2] - m[c2 * 4 + r1] * m[c0 * 4 + r2])
    + m[c2 * 4 + r0] * (m[c0 * 4 + r1] * m[c1 * 4 + r2] - m[c1 * 4 + r1] * m[c0 * 4 + r2]);

/**
 * The inverse of a column-major matrix by its cofactors into `out`, which is
 * not `m`; zeros where the determinant is zero and there is no inverse to
 * give. A program that binds `state.matrix.*.inverse` of a singular matrix
 * reads undefined values, and zeros are as good an undefined as any.
 *
 * @param {ArrayLike<number>} m
 * @param {Float64Array} out
 * @returns {Float64Array} `out`
 */
export function invert(m, out){
    // The inverse is the cofactor matrix transposed over the determinant:
    // C(row, column) goes to out[row * 4 + column].
    for (let row = 0; row < 4; row++)
    {
        const r0 = row === 0 ? 1 : 0;
        const r1 = row <= 1 ? 2 : 1;
        const r2 = row <= 2 ? 3 : 2;
        for (let column = 0; column < 4; column++)
        {
            const c0 = column === 0 ? 1 : 0;
            const c1 = column <= 1 ? 2 : 1;
            const c2 = column <= 2 ? 3 : 2;
            const sign = (row + column) % 2 === 0 ? 1 : -1;
            out[row * 4 + column] = sign * minor(m, r0, r1, r2, c0, c1, c2);
        }
    }
    // Expansion along the first column, whose cofactors C(row, 0) are
    // out[row * 4].
    const determinant = 0 + m[0] * out[0] + m[1] * out[4] + m[2] * out[8] + m[3] * out[12];
    if (determinant === 0 || !Number.isFinite(determinant))
    {
        return out.fill(0);
    }
    for (let i = 0; i < 16; i++)
    {
        out[i] /= determinant;
    }
    return out;
}

/**
 * @param {Float64Array} out @param {number} x @param {number} y @param {number} z
 * @returns {Float64Array} `out`
 */
export function translation(out, x, y, z){
    identity(out);
    out[12] = x;
    out[13] = y;
    out[14] = z;
    return out;
}

/**
 * @param {Float64Array} out @param {number} x @param {number} y @param {number} z
 * @returns {Float64Array} `out`
 */
export function scaling(out, x, y, z){
    identity(out);
    out[0] = x;
    out[5] = y;
    out[10] = z;
    return out;
}

/**
 * Rotation by `angle` degrees about an arbitrary axis. The axis is normalised
 * first; a zero-length axis has no rotation to describe and yields the
 * identity rather than a matrix full of NaN.
 *
 * @param {Float64Array} out
 * @param {ArrayLike<number>} v  the angle in degrees, as the entry point takes it, then the
 *     axis: a list, since four fractions handed over one by one are made on the heap
 * @returns {Float64Array} `out`
 */
export function rotation(out, v){
    const angle = v[0];
    const x = v[1];
    const y = v[2];
    const z = v[3];
    identity(out);
    // A root of its own: `Math.hypot` makes its answer on the heap.
    const length = Math.sqrt(x * x + y * y + z * z);
    if (length === 0)
    {
        return out;
    }
    const nx = x / length;
    const ny = y / length;
    const nz = z / length;
    const radians = angle * Math.PI / 180;
    const c = Math.cos(radians);
    const s = Math.sin(radians);
    const t = 1 - c;
    out[0] = t * nx * nx + c;
    out[1] = t * nx * ny + s * nz;
    out[2] = t * nx * nz - s * ny;
    out[4] = t * nx * ny - s * nz;
    out[5] = t * ny * ny + c;
    out[6] = t * ny * nz + s * nx;
    out[8] = t * nx * nz + s * ny;
    out[9] = t * ny * nz - s * nx;
    out[10] = t * nz * nz + c;
    return out;
}

/**
 * @param {Float64Array} out
 * @param {number} left @param {number} right @param {number} bottom @param {number} top
 * @param {number} near @param {number} far
 * @returns {boolean} false, and `out` untouched, where an extent is degenerate
 */
export function ortho(out, left, right, bottom, top, near, far){
    if (left === right || bottom === top || near === far)
    {
        return false;
    }
    identity(out);
    out[0] = 2 / (right - left);
    out[5] = 2 / (top - bottom);
    out[10] = -2 / (far - near);
    out[12] = -(right + left) / (right - left);
    out[13] = -(top + bottom) / (top - bottom);
    out[14] = -(far + near) / (far - near);
    return true;
}

/**
 * @param {Float64Array} out
 * @param {number} left @param {number} right @param {number} bottom @param {number} top
 * @param {number} near @param {number} far
 * @returns {boolean} false, and `out` untouched, where the arguments do not describe a frustum
 */
export function frustum(out, left, right, bottom, top, near, far){
    if (near <= 0 || far <= 0 || left === right || bottom === top || near === far)
    {
        return false;
    }
    out.fill(0);
    out[0] = 2 * near / (right - left);
    out[5] = 2 * near / (top - bottom);
    out[8] = (right + left) / (right - left);
    out[9] = (top + bottom) / (top - bottom);
    out[10] = -(far + near) / (far - near);
    out[11] = -1;
    out[14] = -2 * far * near / (far - near);
    return true;
}
