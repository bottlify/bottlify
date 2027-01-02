/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bitsFloat, floatBits } from '../../../system/floats.js';

/**
 * Where a shader constant's elements, members and numbers lie in its registers, and what
 * ID3DXConstantTable's setters put there: each setter hands over numbers of its own kind in
 * its own order, and the constant takes as many whole elements as they make.
 *
 * A constant may be given fewer registers than its type takes: whatever lies past the last of
 * them is there with none.
 */

/**
 * @typedef {Object} Constant
 * @property {string} name @property {number} nameAt  The guest address of its name, in the table's copy.
 * @property {number} set      D3DXREGISTER_SET.
 * @property {number} index @property {number} count  Its registers: the first and how many.
 * @property {number} cls @property {number} type
 * @property {number} rows @property {number} columns @property {number} elements
 * @property {Constant[]} members
 * @property {number} defaultAt  The guest address of its default, or 0.
 */

/** D3DXREGISTER_SET, D3DXPARAMETER_CLASS and the D3DXPARAMETER_TYPE of numbers. */
export const SET = Object.freeze({ BOOL: 0, INT4: 1, FLOAT4: 2, SAMPLER: 3 });
export const CLASS = Object.freeze({ SCALAR: 0, VECTOR: 1, MATRIX_ROWS: 2, MATRIX_COLUMNS: 3,
    OBJECT: 4, STRUCT: 5 });
export const TYPE = Object.freeze({ BOOL: 1, INT: 2, FLOAT: 3 });

/** The numbers a register of a set holds. @param {number} set */
const lanesOf = set=>(set === SET.BOOL ? 1 : 4);

/**
 * The registers an element of a constant's type takes, given them all or not.
 *
 * @param {Constant} constant @returns {number}
 */
export function registersOf({ cls, rows, columns, set, members }){
    if (members.length > 0)
    {
        return members.reduce((sum, member)=>sum + registersOf(member) * member.elements, 0);
    }
    return set === SET.BOOL ? Math.max(1, rows) * Math.max(1, columns)
        : cls === CLASS.MATRIX_COLUMNS ? columns : cls === CLASS.MATRIX_ROWS ? rows : 1;
}

/**
 * The constant laid out from a register on, as far as `end`, its members with it; its default,
 * which lies in registers too, from `defaultAt`.
 *
 * @param {Constant} constant @param {number} from @param {number} end @param {number} defaultAt
 * @returns {Constant}
 */
export function laidOut(constant, from, end, defaultAt){
    const index = Math.min(from, end);
    const count = Math.min(registersOf(constant) * constant.elements, end - index);
    let next = from;
    return { ...constant, index, count, defaultAt, members: constant.members.map(member=>{
        const at = next;
        next += registersOf(member) * member.elements;
        return laidOut(member, at, end,
            defaultAt && defaultAt + (at - from) * lanesOf(constant.set) * 4);
    }) };
}

/**
 * An array's elements, made once: a handle is found by the element.
 *
 * @type {WeakMap<Constant, Constant[]>}
 */
const elementsOf = new WeakMap();

/**
 * One element of a constant, itself where it is no array; null past the last.
 *
 * @param {Constant} constant @param {number} index @returns {Constant | null}
 */
export function elementOf(constant, index){
    if (index >= constant.elements)
    {
        return null;
    }
    if (constant.elements === 1)
    {
        return constant;
    }
    const made = elementsOf.get(constant) ?? [];
    elementsOf.set(constant, made);
    const offset = index * registersOf(constant);
    made[index] ??= laidOut({ ...constant, elements: 1 }, constant.index + offset,
        constant.index + constant.count,
        constant.defaultAt && constant.defaultAt + offset * lanesOf(constant.set) * 4);
    return made[index];
}

/**
 * The numbers a setter was given.
 *
 * @typedef {Object} Given
 * @property {'numbers' | 'vectors' | 'matrices'} shape
 * @property {number} count  Of that shape.
 * @property {number | null} kind  TYPE: what each is; null for the constant's own.
 * @property {(row: number, column: number) => number} word  One's bits, in rows of four; the
 *     matrices' one after another.
 * @property {boolean} [firstOnly]  Said of a transposed matrix and of one pointed to.
 */

/**
 * How many whole elements the numbers make. A vector fills a register of a vector or a matrix
 * and a matrix four vectors; scalars and structures take the numbers as they come.
 *
 * @param {Constant} constant @param {Given} given
 */
function elementsMade(constant, { shape, count }){
    const { cls, rows, columns } = constant;
    const isMatrix = cls === CLASS.MATRIX_ROWS || cls === CLASS.MATRIX_COLUMNS;
    if (shape === 'numbers' || cls === CLASS.SCALAR || cls === CLASS.STRUCT)
    {
        const numbers = count * (shape === 'numbers' ? 1 : shape === 'vectors' ? 4 : 16);
        return Math.floor(numbers / Math.max(1, rows * columns));
    }
    return shape === 'vectors'
        ? Math.floor(count / (!isMatrix ? 1 : cls === CLASS.MATRIX_ROWS ? rows : columns))
        : isMatrix ? count : count * 4;
}

/**
 * A number's bits as a register of a set holds one of a type.
 *
 * @param {number} word @param {number} kind  TYPE: what it is given as.
 * @param {number} type @param {number} set
 */
function converted(word, kind, type, set){
    const isSet = kind === TYPE.FLOAT ? bitsFloat(word) !== 0 : word !== 0;
    if (set === SET.BOOL)
    {
        return kind === TYPE.BOOL ? word : Number(isSet);
    }
    const whole = kind === TYPE.BOOL || type === TYPE.BOOL ? Number(isSet)
        : kind === TYPE.FLOAT ? Math.trunc(bitsFloat(word)) : word | 0;
    return set === SET.INT4 ? whole >>> 0
        : kind === TYPE.FLOAT && type === TYPE.FLOAT ? word : floatBits(whole);
}

/**
 * The registers a setter writes from the constant's first on, four words each, one for a
 * boolean; null where it writes none. Of an array of structures each goes where the first is,
 * the last staying, as Windows' D3DX leaves them.
 *
 * @param {Constant} constant @param {Given} given
 * @returns {Uint32Array | null}
 */
export function registerWords(constant, given){
    const { set, cls } = constant;
    const per = registersOf(constant);
    const lanes = lanesOf(set);
    const isStruct = cls === CLASS.STRUCT;
    const made = Math.min(constant.elements, elementsMade(constant, given));
    const count = Math.min(constant.count, (isStruct ? Math.min(made, 1) : made) * per);
    if (count <= 0 || set === SET.SAMPLER)
    {
        return null;
    }
    const words = new Uint32Array(count * lanes);
    if (set === SET.INT4)
    {
        // A loop's counter: a step of one where the constant says none.
        for (let at = 2; at < words.length; at += 4)
        {
            words[at] = 1;
        }
    }
    const inRows = given.shape !== 'numbers' && !isStruct && cls !== CLASS.SCALAR;
    let taken = isStruct ? (made - 1) * constant.columns : 0;
    /** @param {Constant} leaf @param {number} from  Its first register. */
    const fill = (leaf, from)=>{
        const { rows, columns, type } = leaf;
        const isColumns = leaf.cls === CLASS.MATRIX_COLUMNS;
        for (let number = 0; number < rows * columns; number++, taken++)
        {
            const [row, column] = [Math.floor(number / columns), number % columns];
            // In a transposed matrix or one pointed to, a structure finds its first number and
            // zero for the rest, unless its registers are boolean.
            const word = inRows ? given.word(from / per * (rows === 1 || given.shape === 'vectors'
                ? rows : 4) + row, column)
                : isStruct && given.firstOnly && set !== SET.BOOL && taken > 0 ? 0
                    : given.word(Math.floor(taken / 4), taken % 4);
            const [register, lane] = isColumns ? [column, row]
                : leaf.cls === CLASS.MATRIX_ROWS ? [row, column] : [0, column];
            const at = set === SET.BOOL ? from + register * (isColumns ? rows : columns) + lane
                : (from + register) * 4 + lane;
            if (at < words.length)
            {
                words[at] = converted(word, given.kind ?? type, type, set);
            }
        }
    };
    /** @param {Constant} one @param {number} from @param {number} elements */
    const walk = (one, from, elements)=>{
        for (let element = 0; element < elements; element++)
        {
            let next = from + element * registersOf(one);
            if (one.members.length === 0)
            {
                fill(one, next);
            }
            for (const member of one.members)
            {
                walk(member, next, member.elements);
                next += registersOf(member) * member.elements;
            }
        }
    };
    walk(constant, 0, isStruct ? 1 : made);
    return words;
}
