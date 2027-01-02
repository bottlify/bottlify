/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DXConstantTable: the constants a compiled shader declares, read from the
 * CTAB comment its compiler wrote into the bytecode, and the setters that put
 * values into the device's constant registers the way the table lays them out.
 *
 * A program that keeps its shaders compiled -- a cache of bytecode it loads
 * at start -- asks for the table to learn which register holds which name,
 * and then sets them by handle. The table is a copy of the CTAB block in the
 * guest's heap, so the names and defaults it hands out by pointer stay valid
 * for as long as the table does.
 *
 * A handle is a record in the guest's heap that says what the table answers
 * for it (`constants-setters.js`), so that the setters and getters a program
 * calls for every draw run in the guest with no host call.
 *
 * The layout is the one the shader model documents: a comment token (0xFFFE,
 * its length in DWORDs in bits 16-30) whose first DWORD is 'CTAB', followed by
 * a D3DXSHADER_CONSTANTTABLE -- size, creator, version, the constants' count
 * and the offset of their D3DXSHADER_CONSTANTINFO records, flags, target --
 * every offset counted from the start of that block.
 */

import { guestFields } from '../../../system/port.js';
import { createComObject } from '../ole32/objects.js';
import { BLOCK_BYTES, BLOCK_CONSTANTS, BLOCK_DEFAULTS, BLOCK_PIXEL, DEFAULT_BYTES,
    DEFAULT_TWIN, HANDLE_BYTES, HANDLE_DESC, HANDLE_ELEMENTS, HANDLE_MEMBERS, HANDLE_TAG,
    HANDLE_TWIN } from './constants-setters.js';
import { placeCompiled } from '../../../system/guest-code.js';
import { COMPILED } from './constants-setters.calls.js';
import { wholeAddress } from '../common/pointers.js';

/** @typedef {import('../../../system/guest-code.js').GuestFunction} GuestFunction */

const IID_ID3DXCONSTANTTABLE = '{AB3C758F-093E-4356-B762-4DB18F1B3A01}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const E_OUTOFMEMORY = 0x8007000e;
const CTAB = 0x42415443;

/** D3DXREGISTER_SET, D3DXPARAMETER_CLASS. */
const SET = { BOOL: 0, INT4: 1, FLOAT4: 2, SAMPLER: 3 };
const CLASS = { SCALAR: 0, VECTOR: 1, MATRIX_ROWS: 2, MATRIX_COLUMNS: 3, OBJECT: 4, STRUCT: 5 };

/**
 * IDirect3DDevice9's slots for the constant setters, by register set, vertex
 * shader then pixel shader: SetVertexShaderConstantF/I/B and
 * SetPixelShaderConstantF/I/B.
 */
const SETTERS = {
    [SET.FLOAT4]: [94, 109],
    [SET.INT4]: [96, 111],
    [SET.BOOL]: [98, 113],
};

/**
 * @typedef {Object} Constant
 * @property {string} name
 * @property {number} nameAt   The guest address of its name, in the table's copy.
 * @property {number} set      D3DXREGISTER_SET.
 * @property {number} index    The first register.
 * @property {number} count    How many registers.
 * @property {number} cls      D3DXPARAMETER_CLASS.
 * @property {number} type     D3DXPARAMETER_TYPE.
 * @property {number} rows
 * @property {number} columns
 * @property {number} elements
 * @property {Constant[]} members
 * @property {number} defaultAt  The guest address of its default, or 0.
 */

/**
 * Where the CTAB block of a shader's bytecode is, and how long: found among
 * the comments that follow the version token, which is where a compiler puts
 * it. Null when there is none.
 *
 * @param {(address: number) => number} u32
 * @param {number} code
 * @returns {{ at: number, size: number, version: number } | null}
 */
export function findConstantTable(u32, code){
    const version = u32(code);
    if (((version & 0xfffe0000) >>> 0) !== 0xfffe0000)
    {
        return null;
    }
    for (let at = code + 4; ;)
    {
        const token = u32(at);
        if ((token & 0xffff) !== 0xfffe)
        {
            return null;
        }
        const length = (token >>> 16) & 0x7fff;
        if (length >= 1 && u32(at + 4) === CTAB)
        {
            return { at: at + 8, size: (length - 1) * 4, version };
        }
        at += 4 + length * 4;
    }
}

/**
 * The constants of a CTAB block, as its records describe them.
 *
 * @param {import('../../../system/port.js').GuestFields} view   The block.
 * @param {number} base     Where the table's copy of it is in guest memory.
 * @returns {{ creatorAt: number, version: number, constants: Constant[] }}
 */
export function parseConstantTable(view, base){
    const at16 = (/** @type {number} */ at)=>view.getUint16(at, true);
    const at32 = (/** @type {number} */ at)=>view.getUint32(at, true);
    const nameAt = (/** @type {number} */ at)=>{
        let name = '';
        for (let i = at; i < view.byteLength; i++)
        {
            const byte = view.getUint8(i);
            if (!byte)
            {
                break;
            }
            name += String.fromCharCode(byte);
        }
        return name;
    };
    /**
     * A type and what it is laid out over: its registers counted from `index`.
     *
     * @param {string} name @param {number} nameOffset @param {number} typeOffset
     * @param {number} set @param {number} index @param {number} count @param {number} defaultAt
     * @returns {Constant}
     */
    const constant = (name, nameOffset, typeOffset, set, index, count, defaultAt)=>{
        const elements = Math.max(1, at16(typeOffset + 8));
        const memberCount = at16(typeOffset + 10);
        const membersAt = at32(typeOffset + 12);
        /** @type {Constant[]} */
        const members = [];
        let next = index;
        for (let m = 0; m < memberCount; m++)
        {
            const record = membersAt + m * 8;
            const memberType = at32(record + 4);
            const span = registersOf(memberType);
            members.push(constant(nameAt(at32(record)), at32(record), memberType, set, next,
                span, 0));
            next += span;
        }
        return {
            name, nameAt: base + nameOffset, set, index, count,
            cls: at16(typeOffset), type: at16(typeOffset + 2),
            rows: at16(typeOffset + 4), columns: at16(typeOffset + 6), elements, members,
            defaultAt,
        };
    };
    /** The registers one instance of a type takes. @param {number} typeOffset @returns {number} */
    const registersOf = typeOffset=>{
        const cls = at16(typeOffset);
        const elements = Math.max(1, at16(typeOffset + 8));
        if (cls === CLASS.STRUCT)
        {
            let total = 0;
            for (let m = 0; m < at16(typeOffset + 10); m++)
            {
                total += registersOf(at32(at32(typeOffset + 12) + m * 8 + 4));
            }
            return total * elements;
        }
        const rows = at16(typeOffset + 4);
        const columns = at16(typeOffset + 6);
        return (cls === CLASS.MATRIX_COLUMNS ? columns : cls === CLASS.MATRIX_ROWS ? rows : 1)
            * elements;
    };

    const count = at32(12);
    const infos = at32(16);
    const constants = [];
    for (let c = 0; c < count; c++)
    {
        const record = infos + c * 20;
        const defaultOffset = at32(record + 16);
        constants.push(constant(nameAt(at32(record)), at32(record), at32(record + 12),
            at16(record + 4),
            at16(record + 6), at16(record + 8), defaultOffset === 0 ? 0 : base + defaultOffset));
    }
    return { creatorAt: base + at32(4), version: at32(8), constants };
}

/**
 * The registers a constant takes from numbers in its own order: a scalar or a vector one
 * an element, a matrix one a row, or a column where its class says so, as many as the
 * numbers fill up to the constant's own; a boolean register holds one number.
 *
 * @param {Constant} constant @param {number[]} values
 * @returns {{ registers: number[], count: number }}  Four numbers a register.
 */
export function registerValues(constant, values){
    const { cls, rows, columns } = constant;
    if (constant.set === SET.BOOL)
    {
        const size = Math.max(1, rows) * Math.max(1, columns);
        const count = Math.min(constant.count, values.length);
        const registers = new Array(count * 4).fill(0);
        for (let i = 0; i < count; i++)
        {
            const e = i - i % size;
            const from = cls === CLASS.MATRIX_COLUMNS
                ? e + (i - e) % rows * columns + Math.floor((i - e) / rows) : i;
            registers[i * 4] = values[from] ?? 0;
        }
        return { registers, count };
    }
    const perElement = cls === CLASS.SCALAR ? 1 : cls === CLASS.VECTOR ? columns : rows * columns;
    const registersPerElement = cls === CLASS.MATRIX_COLUMNS ? columns
        : cls === CLASS.MATRIX_ROWS ? rows : 1;
    const elements = Math.min(Math.ceil(values.length / Math.max(perElement, 1)),
        Math.floor(constant.count / Math.max(registersPerElement, 1)) || 1);
    const count = Math.min(constant.count, elements * registersPerElement);
    const registers = new Array(count * 4).fill(0);
    for (let e = 0; e < elements; e++)
    {
        for (let r = 0; r < Math.max(rows, 1); r++)
        {
            for (let c = 0; c < Math.max(columns, 1); c++)
            {
                const from = e * perElement + (cls === CLASS.SCALAR ? 0 : r * columns + c);
                if (from >= values.length || (cls === CLASS.SCALAR && c > 0))
                {
                    continue;
                }
                const register = e * registersPerElement
                    + (cls === CLASS.MATRIX_COLUMNS ? c : cls === CLASS.MATRIX_ROWS ? r : 0);
                const lane = cls === CLASS.MATRIX_COLUMNS ? r : c;
                if (register < count)
                {
                    registers[register * 4 + lane] = values[from];
                }
            }
            if (cls === CLASS.SCALAR || cls === CLASS.VECTOR)
            {
                break;
            }
        }
    }
    return { registers, count };
}

/**
 * @typedef {Object} ConstantTableHost
 * @property {import('../common/guest.js').Guest} guest  the guest's memory at the process's width
 * @property {{ publish: (object: any, interfaceId: string) => number }} [vtables]
 * @property {{ allocate: (bytes: number) => number, free: (address: number) => any }} [heap]
 * @property {(call: { entry: number, args: number[], thread?: any })
 *     => Promise<number>} [callGuest]
 * @property {() => any} [currentThread]
 * @property {(steps: Generator<{ entry: number, args: number[] }, number, number>) => any} [drive]
 *     Steps run by the bridge in the slice the call came in: a setter's call
 *     of the device's own setter, made with no turn of the run loop for it.
 */

/**
 * D3DXGetShaderConstantTable, and the table it hands out; `publish` makes a
 * table over a CTAB block for whoever has just compiled the shader.
 *
 * @param {ConstantTableHost} host
 */
export function createConstantTableObjects(host){
    const { guest } = host;
    /** A pointer's bytes in the calling process. */
    const POINTER = guest.pointerSize;
    let scratch = new DataView(new ArrayBuffer(256));
    /** A scratch of at least this many bytes. @param {number} length */
    const scratchOf = length=>{
        // Keep at most one page between calls. Larger tables still get their full span.
        if (length > 4096)
        {
            return new DataView(new ArrayBuffer(length));
        }
        if (scratch.byteLength < length)
        {
            scratch = new DataView(new ArrayBuffer(Math.min(4096,
                Math.max(length, scratch.byteLength * 2))));
        }
        return scratch;
    };
    /** Each constant's twins in its table, found once. @type {WeakMap<Constant, Constant[]>} */
    const twinsOf = new WeakMap();

    /**
     * @typedef {Object} TableState
     * @property {number} base  The copy of the block.
     * @property {number} size
     * @property {number} creatorAt
     * @property {number} version
     * @property {boolean} pixel
     * @property {Constant[]} constants
     * @property {Map<number, Constant>} handles
     * @property {Map<Constant, number>} handleOf
     * @property {number[]} owned  Blocks that go back to the heap with the table.
     * @property {number} block  The interface's state word (`BLOCK_*`).
     */

    /**
     * Room for so many handles, none in it yet: 0 for none, or with no memory for it.
     *
     * @param {TableState} table @param {number} count
     */
    const handleList = (table, count)=>{
        const list = count > 0 ? host.heap?.allocate(count * 4) ?? 0 : 0;
        if (list !== 0)
        {
            table.owned.push(list);
            guest.fill(list, 0, count * 4);
        }
        return list;
    };

    /**
     * A constant's handle: the address of its record in the table's copy for
     * a constant the table lists, a block of its own for a member or element.
     *
     * @param {TableState} table @param {Constant} constant
     */
    const handleFor = (table, constant)=>{
        const known = table.handleOf.get(constant);
        if (known !== undefined)
        {
            return known;
        }
        const handle = host.heap?.allocate(HANDLE_BYTES) ?? 0;
        if (handle === 0)
        {
            return 0;
        }
        table.owned.push(handle);
        table.handles.set(handle, constant);
        table.handleOf.set(constant, handle);
        const elements = constant.elements > 1 ? handleList(table, constant.elements) : 0;
        const members = handleList(table, constant.members.length);
        guest.set32s(handle + HANDLE_DESC, descOf(constant));
        guest.set32s(handle + HANDLE_TAG, [table.block, ~table.block >>> 0]);
        guest.set32s(handle + HANDLE_TWIN, [twinsFor(table, constant).length > 0 ? 1 : 0,
            elements, members]);
        return handle;
    };

    /**
     * What GetConstantDesc answers for a constant: D3DXCONSTANT_DESC's words.
     *
     * @param {Constant} constant @returns {number[]}
     */
    const descOf = constant=>[constant.nameAt, constant.set, constant.index, constant.count,
        constant.cls, constant.type, constant.rows, constant.columns, constant.elements,
        constant.members.length, constant.set === SET.SAMPLER || constant.cls === CLASS.OBJECT
            ? 4 * constant.elements
            : 4 * Math.max(constant.rows, 1) * Math.max(constant.columns, 1) * constant.elements,
        constant.defaultAt];

    /**
     * D3DXCONSTANT_DESC as the caller lays it out: in a 64-bit process the name
     * and the default value are quadword pointers, the ten counts between them
     * where they were.
     *
     * @param {Constant} constant @returns {number[]}
     */
    const descOut = constant=>{
        const desc = descOf(constant);
        return POINTER === 8 ? [desc[0], 0, ...desc.slice(1, 11), desc[11], 0] : desc;
    };
    /** A pointer's words in the calling process. @param {number} value */
    const pointerWords = value=>(POINTER === 8 ? [value, 0] : [value]);

    /**
     * An element's handle, kept in its array's record as well, where the
     * guest's GetConstantElement finds it the next time.
     *
     * @param {TableState} table @param {Constant} constant @param {number} index
     */
    const elementHandle = (table, constant, index)=>{
        const element = elementOf(constant, index);
        return element ? listed(table, constant, HANDLE_ELEMENTS, index, element) : 0;
    };
    /**
     * The handle of a constant inside another, put into that one's list for the guest to find.
     *
     * @param {TableState} table @param {Constant} outer
     * @param {number} list  `HANDLE_ELEMENTS` or `HANDLE_MEMBERS`
     * @param {number} index @param {Constant} inner
     */
    const listed = (table, outer, list, index, inner)=>{
        const handle = handleFor(table, inner);
        const record = table.handleOf.get(outer);
        const at = handle !== 0 && record !== undefined ? guest.u32(record + list) : 0;
        if (at !== 0)
        {
            guest.set32(at + index * 4, handle);
        }
        return handle;
    };

    /**
     * What a D3DXHANDLE names: one this table handed out, or -- as D3DX takes
     * either -- a name, with `.member` and `[index]` along the way.
     *
     * @param {TableState} table @param {number} handle
     * @returns {Constant | null}
     */
    const resolve = (table, handle)=>{
        if (handle === 0)
        {
            return null;
        }
        const known = table.handles.get(handle);
        if (known)
        {
            return known;
        }
        /** @type {Constant | null} */
        let found = null;
        for (const part of guest.cstr(handle, 256).split('.'))
        {
            const [, name, index] = /^([^[]*)(?:\[(\d+)\])?$/.exec(part) ?? [];
            /** @type {Constant[]} */
            const scope = found ? found.members : table.constants;
            found = scope.find(one=>one.name === name) ?? null;
            if (found && index !== undefined)
            {
                found = elementOf(found, Number(index));
            }
            if (!found)
            {
                return null;
            }
        }
        return found;
    };

    /** @type {WeakMap<Constant, Constant[]>} */
    const elementsOf = new WeakMap();
    /**
     * One element of an array constant, made once: its handle is found by
     * the element, and a program asks for the same elements every frame.
     *
     * @param {Constant} constant @param {number} index @returns {Constant | null}
     */
    const elementOf = (constant, index)=>{
        if (index >= constant.elements)
        {
            return null;
        }
        let made = elementsOf.get(constant);
        if (!made)
        {
            made = [];
            elementsOf.set(constant, made);
        }
        const per = Math.max(1, Math.floor(constant.count / constant.elements));
        made[index] ??= { ...constant, elements: 1, index: constant.index + index * per,
            count: per, defaultAt: 0 };
        return made[index];
    };

    /**
     * Puts a constant's values into the device's registers through its own
     * setter: SetVertexShaderConstantF or the pixel shader's, I or B by the
     * constant's register set.
     *
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {number[]} values  In the constant's own order.
     * @param {any} [thread]  Whose call it is, when it comes after an await.
     */
    const store = (table, device, constant, values, thread)=>{
        // A program sets constants for every draw, thousands a frame: through
        // the bridge's steps the device's setter is called in the slice the
        // call came in, where a promise parked the thread for a turn each.
        if (host.drive)
        {
            return host.drive(storeSteps(table, device, constant, values));
        }
        const twins = twinsFor(table, constant);
        if (twins.length === 0)
        {
            return storeSet(table, device, constant, values, thread);
        }
        const who = thread ?? host.currentThread?.();
        return twins.reduce((chain, twin)=>Promise.resolve(chain).then(answer=>(answer !== D3D_OK
            ? answer : storeSet(table, device, twin, values, who))),
        storeSet(table, device, constant, values, thread));
    };

    /**
     * fxc gives a model 3 loop's int count a second entry of the same name in
     * the integer registers, which rep reads, beside the float one arithmetic
     * reads: both are set. Found once a constant.
     *
     * @param {TableState} table @param {Constant | null} constant @returns {Constant[]}
     */
    const twinsFor = (table, constant)=>{
        if (!constant)
        {
            return [];
        }
        let twins = twinsOf.get(constant);
        if (!twins)
        {
            twins = table.constants.includes(constant)
                ? table.constants.filter(one=>one !== constant && one.name === constant.name
                    && one.set !== constant.set) : [];
            twinsOf.set(constant, twins);
        }
        return twins;
    };

    /**
     * The device's setter call that puts a constant's values, ready to make,
     * with the block of values it reads; or the answer where there is no call
     * to make.
     *
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {number[]} values
     * @returns {number | { call: { entry: number, args: number[] }, data: number }}
     */
    const prepareSet = (table, device, constant, values)=>{
        if (!constant || (device >>> 0) === 0 || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        if (constant.set === SET.SAMPLER || constant.cls === CLASS.STRUCT)
        {
            return D3D_OK;
        }
        const bytes = registerBytes(constant, values);
        const count = bytes.length / 16;
        if (count === 0)
        {
            return D3D_OK;
        }
        const data = host.heap.allocate(count * 16);
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setBytes(data, bytes);
        const slot = SETTERS[constant.set][table.pixel ? 1 : 0];
        return { call: { entry: guest.u32(guest.u32(device) + slot * POINTER),
            args: [device >>> 0, constant.index, data, count] }, data };
    };

    /**
     * A constant's registers as its setter takes them, into the scratch:
     * floats for the float registers, integers four to a register for the
     * integer ones, one BOOL a register for the boolean ones.
     *
     * @param {Constant} constant @param {number[]} values
     * @returns {Uint8Array}  Sixteen bytes per register, consumed before the next setter.
     */
    const registerBytes = (constant, values)=>{
        const { registers, count } = registerValues(constant, values);
        const bytes = scratchOf(count * 16);
        const units = constant.set === SET.BOOL ? count : count * 4;
        for (let i = 0; i < units; i++)
        {
            const value = registers[constant.set === SET.BOOL ? i * 4 : i];
            if (constant.set === SET.FLOAT4)
            {
                bytes.setFloat32(i * 4, value, true);
            }
            else
            {
                bytes.setInt32(i * 4, constant.set === SET.BOOL ? (value !== 0 ? 1 : 0)
                    : Math.trunc(value), true);
            }
        }
        return new Uint8Array(bytes.buffer, 0, count * 16);
    };

    /** The constants SetDefaults sets. @param {TableState} table */
    const defaultsOf = table=>table.constants.filter(one=>one.defaultAt !== 0
        && one.set === SET.FLOAT4);
    /** A default's values. @param {Constant} constant */
    const defaultValues = constant=>floats(constant.defaultAt, constant.count * 4)
        .filter((_, i)=>i % 4 < Math.max(constant.columns, 1));

    /**
     * SetDefaults' list for the guest (`DEFAULT_*`), made once: a program
     * sets a table's defaults before every draw, and they are the table's.
     *
     * @param {TableState} table @returns {boolean}  False when the heap had no room.
     */
    const writeDefaults = table=>{
        const heap = /** @type {NonNullable<ConstantTableHost['heap']>} */ (host.heap);
        const defaults = defaultsOf(table);
        let length = 0;
        for (const constant of defaults)
        {
            length += 1 + twinsFor(table, constant).length;
        }
        const list = length === 0 ? 0 : heap.allocate(length * DEFAULT_BYTES);
        if (list === 0)
        {
            guest.set32s(table.block + BLOCK_DEFAULTS, [0, 0]);
            return length === 0;
        }
        table.owned.push(list);
        let at = list;
        let room = true;
        for (const constant of defaults)
        {
            const twins = twinsFor(table, constant);
            for (let i = 0; i <= twins.length; i++)
            {
                const one = i === 0 ? constant : twins[i - 1];
                const plain = one.set === SET.SAMPLER || one.cls === CLASS.STRUCT;
                const bytes = plain ? null : registerBytes(one, defaultValues(constant));
                const count = bytes ? bytes.length / 16 : 0;
                let data = 0;
                if (bytes && count !== 0)
                {
                    data = heap.allocate(count * 16);
                    room &&= data !== 0;
                    if (data !== 0)
                    {
                        table.owned.push(data);
                        guest.setBytes(data, bytes);
                    }
                }
                guest.set32(at, plain ? 0 : SETTERS[one.set][table.pixel ? 1 : 0]
                    | (i > 0 ? DEFAULT_TWIN : 0));
                guest.set32(at + 4, one.index);
                guest.set32(at + 8, data);
                guest.set32(at + 12, count);
                at += DEFAULT_BYTES;
            }
        }
        guest.set32s(table.block + BLOCK_DEFAULTS, [list, length]);
        return room;
    };

    /**
     * A constant's values, and its twins', set through the bridge's steps.
     *
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {number[]} values
     * @returns {Generator<{ entry: number, args: number[] }, number, number>}
     */
    function* storeSteps(table, device, constant, values){
        let answer = D3D_OK;
        for (const one of constant ? [constant, ...twinsFor(table, constant)] : [constant])
        {
            const made = prepareSet(table, device, one, values);
            if (typeof made === 'number')
            {
                answer = made;
            }
            else
            {
                try
                {
                    answer = (yield made.call) >>> 0;
                }
                finally
                {
                    host.heap?.free(made.data);
                }
            }
            if (answer !== D3D_OK)
            {
                return answer;
            }
        }
        return answer;
    }

    /**
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {number[]} values @param {any} [thread]
     */
    const storeSet = (table, device, constant, values, thread)=>{
        if (!constant || (device >>> 0) === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        if (constant.set === SET.SAMPLER || constant.cls === CLASS.STRUCT)
        {
            return D3D_OK;
        }
        const bytes = registerBytes(constant, values);
        const count = bytes.length / 16;
        if (count === 0)
        {
            return D3D_OK;
        }
        const data = host.heap.allocate(count * 16);
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.setBytes(data, bytes);
        const slot = SETTERS[constant.set][table.pixel ? 1 : 0];
        const entry = guest.u32(guest.u32(device) + slot * POINTER);
        const free = ()=>host.heap?.free(data);
        return host.callGuest({ entry, args: [device >>> 0, constant.index, data, count],
            ...(thread === undefined ? {} : { thread }) })
            .then(answer=>{
                free();
                return answer >>> 0;
            }, failure=>{
                free();
                throw failure;
            });
    };

    /** Floats from guest memory. @param {number} at @param {number} count */
    const floats = (at, count)=>Array.from({ length: count }, (_, i)=>guest.f32(at + i * 4));
    /** Integers from guest memory. @param {number} at @param {number} count */
    const ints = (at, count)=>Array.from({ length: count }, (_, i)=>guest.u32(at + i * 4) | 0);
    /**
     * A D3DXMATRIX's sixteen floats, transposed if asked, cut to the
     * constant's rows and columns.
     *
     * @param {Constant} constant @param {number} at @param {boolean} transpose
     */
    const matrix = (constant, at, transpose)=>{
        const m = floats(at, 16);
        const rows = Math.max(constant.rows, 1);
        const columns = Math.max(constant.columns, 1);
        const out = [];
        for (let r = 0; r < rows; r++)
        {
            for (let c = 0; c < columns; c++)
            {
                out.push(transpose ? m[c * 4 + r] : m[r * 4 + c]);
            }
        }
        return out;
    };
    /** A vector's four floats, cut to the constant's columns. */
    const vector = (/** @type {Constant} */ constant, /** @type {number} */ at)=>
        floats(at, 4).slice(0, constant.cls === CLASS.SCALAR ? 1 : Math.max(constant.columns, 1));
    /** @param {number} value */
    const asFloat = value=>new DataView(Uint32Array.of(value >>> 0).buffer).getFloat32(0, true);

    /** @param {any} object @returns {TableState} */
    const tableOf = object=>object.state;

    /**
     * The setters of one shape: a value, an array of them, or an array of
     * pointers to them -- every one taking the device and the handle first.
     *
     * @param {string} name @param {number} argBytes
     * @param {(table: TableState, constant: Constant, args: number[]) => number[]} read
     * @param {{ floats?: Record<number, 'f32'> }} [marshal]  A FLOAT by value, by dword
     *     counting `this`: the bridge's `floats`.
     * @returns {import('../ole32/objects.js').ComMethod}
     */
    const setter = (name, argBytes, read, marshal = {})=>({
        name, argBytes, ...marshal,
        invoke: (object, [device, handle, ...rest])=>{
            const table = tableOf(object);
            const constant = resolve(table, handle);
            return constant ? store(table, device, constant, read(table, constant, rest))
                : D3DERR_INVALIDCALL;
        },
    });

    /** @type {Map<string, Map<number, number>>} Where each method's code is, by its trap. */
    const placed = new Map();
    /**
     * The methods `constants-setters.js` has guest code for take it through
     * their `guest` slot: placed once for each trap, its `return host()`
     * going to that trap. A 64-bit process places the x86-64 the build made
     * from the same source (`wide`), and a method it made none for is a trap
     * there (`REFUSED`).
     *
     * @param {import('../ole32/objects.js').ComMethod[]} methods
     * @returns {import('../ole32/objects.js').ComMethod[]}
     */
    function inGuest(methods){
        const records = /** @type {Record<string, GuestFunction | undefined>} */ (COMPILED);
        return methods.map(method=>{
            const built = records[method.name];
            if (!built || (POINTER === 8 && !built.wide))
            {
                return method;
            }
            return /** @type {any} */ ({ ...method, guest: Object.assign((
                /** @type {{ trap: number }} */ { trap })=>{
                const known = placed.get(method.name)?.get(trap);
                if (known !== undefined)
                {
                    return known;
                }
                const heap = /** @type {any} */ (host.heap);
                const at = !heap ? trap : placeCompiled(built.at(POINTER === 8 ? 64 : 32), trap,
                    { allocateCode: heap.allocateCode ?? heap.allocate, guest });
                if (at !== trap)
                {
                    placed.set(method.name, (placed.get(method.name) ?? new Map()).set(trap, at));
                }
                return at;
            }, { wide: true }) });
        });
    }

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const constantTable = {
        id: IID_ID3DXCONSTANTTABLE,
        methods: inGuest([
            { sig: 'LPVOID GetBufferPointer()',
                name: 'GetBufferPointer', invoke: object=>tableOf(object).base },
            { sig: 'DWORD GetBufferSize()', name: 'GetBufferSize',
                invoke: object=>tableOf(object).size },
            { sig: 'HRESULT GetDesc(D3DXCONSTANTTABLE_DESC *pDesc)',
                name: 'GetDesc', invoke: (object, [out])=>{
                    if ((out >>> 0) === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const table = tableOf(object);
                    guest.set32s(out, [...pointerWords(table.creatorAt),
                        table.version, table.constants.length]);
                    return D3D_OK;
                } },
            { sig: 'HRESULT GetConstantDesc(D3DXHANDLE, D3DXCONSTANT_DESC *pDesc, UINT *pCount)',
                name: 'GetConstantDesc', invoke: (object, [handle, out, countAt])=>{
                    const constant = resolve(tableOf(object), handle);
                    if (!constant)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    if (out !== 0)
                    {
                        guest.set32s(out, descOut(constant));
                    }
                    if (countAt !== 0)
                    {
                        guest.set32(countAt, 1);
                    }
                    return D3D_OK;
                } },
            /** The sampler, or -1 for none. */
            { sig: 'UINT GetSamplerIndex(D3DXHANDLE)',
                name: 'GetSamplerIndex', invoke: (object, [handle])=>{
                    const constant = resolve(tableOf(object), handle);
                    return constant?.set === SET.SAMPLER ? constant.index : 0xffffffff;
                } },
            { sig: 'D3DXHANDLE GetConstant(D3DXHANDLE hConstant, UINT Index)',
                name: 'GetConstant', invoke: (object, [parent, index])=>{
                    const table = tableOf(object);
                    const at = index >>> 0;
                    if (parent === 0)
                    {
                        const constant = table.constants[at];
                        return constant ? handleFor(table, constant) : 0;
                    }
                    const outer = resolve(table, parent);
                    const member = outer?.members[at];
                    return outer && member ? listed(table, outer, HANDLE_MEMBERS, at, member) : 0;
                } },
            { sig: 'D3DXHANDLE GetConstantByName(D3DXHANDLE hConstant, LPCSTR pName)',
                name: 'GetConstantByName', invoke: (object, [parent, name])=>{
                    const table = tableOf(object);
                    if (name === 0)
                    {
                        return 0;
                    }
                    /** @type {Constant | null} */
                    const scope = parent === 0 ? null : resolve(table, parent);
                    const wanted = guest.cstr(name, 256);
                    const constant = scope ? scope.members.find(one=>one.name === wanted) ?? null
                        : resolve(table, name);
                    return constant ? handleFor(table, constant) : 0;
                } },
            { sig: 'D3DXHANDLE GetConstantElement(D3DXHANDLE hConstant, UINT Index)',
                name: 'GetConstantElement', invoke: (object, [parent, index])=>{
                    const table = tableOf(object);
                    const constant = resolve(table, parent);
                    return constant ? elementHandle(table, constant, index >>> 0) : 0;
                } },
            { sig: 'HRESULT SetDefaults(LPDIRECT3DDEVICE9)',
                name: 'SetDefaults', invoke: (object, [device])=>{
                    const table = tableOf(object);
                    const defaults = defaultsOf(table);
                    const valuesOf = defaultValues;
                    if (host.drive)
                    {
                    // Each set in turn, the answer the last one's, as below.
                        return host.drive((function* (){
                            let answer = D3D_OK;
                            for (const constant of defaults)
                            {
                                answer = yield* storeSteps(table, device, constant,
                                    valuesOf(constant));
                            }
                            return answer;
                        })());
                    }
                    // Every store after the first comes after an await.
                    const thread = host.currentThread?.();
                    let chain = Promise.resolve(D3D_OK);
                    for (const constant of defaults)
                    {
                        chain = chain.then(()=>store(table, device, constant, valuesOf(constant),
                            thread));
                    }
                    return chain;
                } },
            /** HRESULT SetValue(LPDIRECT3DDEVICE9, D3DXHANDLE, LPCVOID pData, UINT Bytes) */
            setter('SetValue', 20, (_, constant, [data, bytes])=>(constant.set === SET.FLOAT4
                ? floats(data, (bytes >>> 0) >>> 2) : ints(data, (bytes >>> 0) >>> 2))),
            /** HRESULT SetBool(device, handle, BOOL b) */
            setter('SetBool', 16, (_, __, [value])=>[value !== 0 ? 1 : 0]),
            /** HRESULT SetBoolArray(device, handle, const BOOL *pb, UINT Count) */
            setter('SetBoolArray', 20, (_, __, [at, count])=>ints(at, count >>> 0)
                .map(value=>(value !== 0 ? 1 : 0))),
            /** HRESULT SetInt(device, handle, INT n) */
            setter('SetInt', 16, (_, __, [value])=>[value | 0]),
            /** HRESULT SetIntArray(device, handle, const INT *pn, UINT Count) */
            setter('SetIntArray', 20, (_, __, [at, count])=>ints(at, count >>> 0)),
            /** HRESULT SetFloat(device, handle, FLOAT f) */
            // SetFloat(device, handle, FLOAT): the value in the fourth slot, XMM3 at 64 bits.
            setter('SetFloat', 16, (_, __, [value])=>[asFloat(value)], { floats: { 3: 'f32' } }),
            /** HRESULT SetFloatArray(device, handle, const FLOAT *pf, UINT Count) */
            setter('SetFloatArray', 20, (_, __, [at, count])=>floats(at, count >>> 0)),
            /** HRESULT SetVector(device, handle, const D3DXVECTOR4 *pVector) */
            setter('SetVector', 16, (_, constant, [at])=>vector(constant, at)),
            /** HRESULT SetVectorArray(device, handle, const D3DXVECTOR4 *pVector, UINT Count) */
            setter('SetVectorArray', 20, (_, constant, [at, count])=>Array.from(
                { length: count >>> 0 }, (__, i)=>vector(constant, at + i * 16)).flat()),
            /** HRESULT SetMatrix(device, handle, const D3DXMATRIX *pMatrix) */
            setter('SetMatrix', 16, (_, constant, [at])=>matrix(constant, at, false)),
            /** HRESULT SetMatrixArray(device, handle, const D3DXMATRIX *, UINT Count) */
            setter('SetMatrixArray', 20, (_, constant, [at, count])=>Array.from(
                { length: count >>> 0 }, (__, i)=>matrix(constant, at + i * 64, false)).flat()),
            /** HRESULT SetMatrixPointerArray(device, handle, const D3DXMATRIX **, UINT Count) */
            setter('SetMatrixPointerArray', 20, (_, constant, [at, count])=>Array.from(
                { length: count >>> 0 }, (__, i)=>matrix(constant, guest.u32(at + i * POINTER),
                    false)).flat()),
            /** HRESULT SetMatrixTranspose(device, handle, const D3DXMATRIX *pMatrix) */
            setter('SetMatrixTranspose', 16, (_, constant, [at])=>matrix(constant, at, true)),
            /** HRESULT SetMatrixTransposeArray(device, handle, const D3DXMATRIX *, UINT Count) */
            setter('SetMatrixTransposeArray', 20, (_, constant, [at, count])=>Array.from(
                { length: count >>> 0 }, (__, i)=>matrix(constant, at + i * 64, true)).flat()),
            /** HRESULT SetMatrixTransposePointerArray(device, handle, const D3DXMATRIX **, UINT Count) */
            setter('SetMatrixTransposePointerArray', 20, (_, constant, [at, count])=>Array.from(
                { length: count >>> 0 }, (__, i)=>matrix(constant, guest.u32(at + i * POINTER),
                    true)).flat()),
        ]),
    };

    /**
     * An ID3DXConstantTable over a CTAB block, its pointer written to `out`.
     *
     * @param {Uint8Array | { at: number, size: number }} block  A block compiled here, or
     *     where `findConstantTable` located one in a program's shader.
     * @param {number} version     The version token of the shader the block came from.
     * @param {number} out
     * @returns {number}  An HRESULT.
     */
    const publish = (block, version, out)=>{
        const { heap, vtables } = host;
        if (!heap || !vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const size = block instanceof Uint8Array ? block.length : block.size;
        const base = heap.allocate(Math.max(size, 4));
        if (base === 0)
        {
            return E_OUTOFMEMORY;
        }
        // The table's own copy, made in guest memory and parsed where it lies.
        if (block instanceof Uint8Array)
        {
            guest.setBytes(base, block);
        }
        else
        {
            guest.copy(base, block.at, size);
        }
        const parsed = parseConstantTable(guestFields(guest, base, size), base);
        const pixel = ((version & 0xffff0000) >>> 0) === 0xffff0000;
        const state = heap.allocate(BLOCK_BYTES);
        if (state === 0)
        {
            heap.free(base);
            return E_OUTOFMEMORY;
        }
        guest.set32(state + BLOCK_PIXEL, pixel ? 1 : 0);
        /** @type {TableState} */
        const table = { base, size, creatorAt: parsed.creatorAt, version: parsed.version, pixel,
            constants: parsed.constants, handles: new Map(), handleOf: new Map(),
            owned: [base, state], block: state };
        // The constants the table lists have their handles from the start.
        const { length } = parsed.constants;
        const list = handleList(table, length);
        parsed.constants.forEach((constant, k)=>{
            const handle = handleFor(table, constant);
            list === 0 || guest.set32(list + k * 4, handle);
        });
        guest.set32s(state + BLOCK_CONSTANTS, [list, length]);
        if ((list === 0 && length > 0) || !writeDefaults(table))
        {
            table.owned.forEach(address=>heap.free(address));
            return E_OUTOFMEMORY;
        }
        // Its count in a word of the guest's: a program takes and gives back a
        // reference to the table around every constant it sets, and the
        // guest's AddRef and Release count there with no host call.
        const cellAt = heap.allocate(4);
        if (cellAt !== 0)
        {
            table.owned.push(cellAt);
        }
        const object = createComObject(IID_ID3DXCONSTANTTABLE, {
            interfaces: [constantTable], state: table,
            destroy: ()=>table.owned.forEach(address=>heap.free(address)),
            ...cellAt === 0 ? {} : { count: { address: cellAt, read: ()=>guest.u32(cellAt),
                write: (/** @type {number} */ value)=>guest.set32(cellAt, value) } },
        });
        /** @type {any} */ (object).guestState = ()=>table.block;
        const pointer = vtables.publish(object, IID_ID3DXCONSTANTTABLE);
        if (pointer === 0)
        {
            object.release();
            return E_OUTOFMEMORY;
        }
        guest.setPtr(out, pointer);
        return D3D_OK;
    };

    const exports = {
        /**
         * The table of a shader whose bytecode carries one; a shader compiled
         * without it is refused with D3DXERR_INVALIDDATA's neighbour, as
         * D3DX refuses it.
         */
        D3DXGetShaderConstantTable: {
            sig: 'HRESULT D3DXGetShaderConstantTable(const DWORD *pFunction, '
                + 'LPD3DXCONSTANTTABLE *ppConstantTable)',
            /** @param {number[]} args */
            handler: ([code, out])=>{
                if (wholeAddress(code) === 0 || wholeAddress(out) === 0)
                {
                    return D3DERR_INVALIDCALL;
                }
                guest.fill(out, 0, POINTER);
                if (!host.heap || !host.vtables)
                {
                    return D3DERR_INVALIDCALL;
                }
                const found = findConstantTable(guest.u32, code);
                if (!found)
                {
                    return D3DERR_INVALIDCALL;
                }
                return publish(found, found.version, out);
            },
        },
    };

    return { exports, publish };
}

/**
 * D3DXGetShaderConstantTable, and the table it hands out.
 *
 * @param {ConstantTableHost} host
 */
export function createConstantTables(host){
    return createConstantTableObjects(host).exports;
}
