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
import { createDeviceCalls } from './device.js';
import { createComObject } from '../ole32/objects.js';
import { BLOCK_BYTES, BLOCK_CONSTANTS, BLOCK_DEFAULTS, BLOCK_PIXEL, DEFAULT_BYTES,
    HANDLE_BYTES, HANDLE_DESC, HANDLE_ELEMENTS, HANDLE_MEMBERS, HANDLE_TAG,
    HANDLE_TWIN } from './constants-setters.js';
import { placeCompiled } from '../../../system/guest-code.js';
import { COMPILED } from './constants-setters.calls.js';
import { CLASS, SET, TYPE, elementOf, laidOut, registerWords } from './constant-layout.js';
import { findComment, isFunction } from '../common/shader-tokens.js';

/** @typedef {import('../../../system/guest-code.js').GuestFunction} GuestFunction */
/** @typedef {import('./constant-layout.js').Given} Given */

const IID_ID3DXCONSTANTTABLE = '{AB3C758F-093E-4356-B762-4DB18F1B3A01}';

const D3D_OK = 0;
const D3DERR_INVALIDCALL = 0x8876086c;
const D3DXERR_INVALIDDATA = 0x88760b59;
const E_OUTOFMEMORY = 0x8007000e;
const CTAB = 0x42415443;
/** D3DXSHADER_CONSTANTTABLE and D3DXSHADER_CONSTANTINFO. */
const CTAB_HEADER_BYTES = 28;
const CTAB_INFO_BYTES = 20;

/**
 * IDirect3DDevice9's slots for the constant setters, by register set, vertex
 * shader then pixel shader: SetVertexShaderConstantF/I/B and
 * SetPixelShaderConstantF/I/B.
 */
const SETTERS = /** @type {Record<number, number[]>} */ ({
    [SET.FLOAT4]: [94, 109],
    [SET.INT4]: [96, 111],
    [SET.BOOL]: [98, 113],
});

/** @typedef {import('./constant-layout.js').Constant} Constant */

/**
 * Where the CTAB block of a shader's bytecode is, and how long; null when it has none, or one
 * that is shorter than its header or does not hold what the header says it does.
 *
 * @param {(address: number) => number} u32
 * @param {number} code
 * @returns {{ at: number, size: number, version: number } | null}
 */
export function findConstantTable(u32, code){
    const version = u32(code);
    const found = isFunction(version) ? findComment(index=>u32(code + index * 4), CTAB) : null;
    if (!found || found.length < CTAB_HEADER_BYTES / 4)
    {
        return null;
    }
    const at = code + found.at * 4;
    const size = found.length * 4;
    const [header, creator, , count, infos] = Array.from({ length: 5 }, (_, i)=>u32(at + i * 4));
    return header !== CTAB_HEADER_BYTES || creator >= size
        || count > 0 && infos + count * CTAB_INFO_BYTES > size ? null : { at, size, version };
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
     * A type under a name, and its members', before they are laid out over registers.
     *
     * @param {number} nameOffset @param {number} typeOffset @param {number} set
     * @returns {Constant}
     */
    const typed = (nameOffset, typeOffset, set)=>({
        name: nameAt(nameOffset), nameAt: base + nameOffset, set, index: 0, count: 0,
        cls: at16(typeOffset), type: at16(typeOffset + 2), rows: at16(typeOffset + 4),
        columns: at16(typeOffset + 6), elements: Math.max(1, at16(typeOffset + 8)),
        members: Array.from({ length: at16(typeOffset + 10) }, (_, m)=>{
            const record = at32(typeOffset + 12) + m * 8;
            return typed(at32(record), at32(record + 4), set);
        }), defaultAt: 0,
    });

    const count = at32(12);
    const infos = at32(16);
    const constants = [];
    for (let c = 0; c < count; c++)
    {
        const record = infos + c * CTAB_INFO_BYTES;
        const defaultOffset = at32(record + 16);
        const [index, registers] = [at16(record + 6), at16(record + 8)];
        constants.push({ ...laidOut(typed(at32(record), at32(record + 12), at16(record + 4)),
            index, index + registers, defaultOffset && base + defaultOffset), count: registers });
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
    const { answerWith, methodStep } = createDeviceCalls(host);
    /** A pointer's bytes in the calling process. */
    const POINTER = guest.pointerSize;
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
        return element ? handleIn(table, constant, HANDLE_ELEMENTS, index, element) : 0;
    };
    /**
     * The handle of a constant inside another, put into that one's list for the guest to find.
     *
     * @param {TableState} table @param {Constant} outer
     * @param {number} list  `HANDLE_ELEMENTS` or `HANDLE_MEMBERS`
     * @param {number} index @param {Constant} inner
     */
    const handleIn = (table, outer, list, index, inner)=>{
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
     * What a name says, with `.member` and `[index]` along the way.
     *
     * @param {Constant[]} within @param {number} name
     * @returns {Constant | null}
     */
    const named = (within, name)=>{
        /** @type {Constant | null} */
        let found = null;
        for (const part of guest.cstr(name, 256).split('.'))
        {
            const [, own, indices = ''] = /^([^[]*)((?:\[\d+\])*)$/.exec(part) ?? [];
            /** @type {Constant[]} */
            const scope = found ? found.members : within;
            found = scope.find(one=>one.name === own) ?? null;
            for (const [index] of indices.matchAll(/\d+/g))
            {
                found = found && elementOf(found, Number(index));
            }
            if (!found)
            {
                return null;
            }
        }
        return found;
    };
    /**
     * What a D3DXHANDLE names: one this table handed out or, as D3DX takes either, a name.
     *
     * @param {TableState} table @param {number} handle
     * @returns {Constant | null}
     */
    const resolve = (table, handle)=>(handle === 0 ? null
        : table.handles.get(handle) ?? named(table.constants, handle));

    /**
     * Puts a constant's values into the device's registers through its own
     * setter: SetVertexShaderConstantF or the pixel shader's, I or B by the
     * constant's register set.
     *
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {Given} given
     * @param {any} [thread]  Whose call it is, when it comes after an await.
     */
    const store = (table, device, constant, given, thread)=>{
        // A program sets constants for every draw, thousands a frame: through
        // the bridge's steps the device's setter is called in the slice the
        // call came in, where a promise parked the thread for a turn each.
        if (host.drive)
        {
            return host.drive(storeSteps(table, device, constant, given,
                thread ?? host.currentThread?.()));
        }
        const twins = twinsFor(table, constant);
        if (twins.length === 0)
        {
            return storeSet(table, device, constant, given, thread);
        }
        const who = thread ?? host.currentThread?.();
        return twins.reduce((chain, twin)=>Promise.resolve(chain).then(answer=>(answer !== D3D_OK
            ? answer : storeSet(table, device, twin, given, who))),
        storeSet(table, device, constant, given, thread));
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
     * @param {Given} given
     * @returns {number | { call: { entry: number, args: number[] }, data: number }}
     */
    const prepareSet = (table, device, constant, given)=>{
        if (!constant || device === 0 || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const words = registerWords(constant, given);
        if (!words)
        {
            return D3D_OK;
        }
        const count = words.length / (constant.set === SET.BOOL ? 1 : 4);
        const data = host.heap.allocate(words.length * 4);
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.set32s(data, words);
        const slot = SETTERS[constant.set][table.pixel ? 1 : 0];
        return { call: { entry: guest.method(device, slot),
            args: [device, constant.index, data, count] }, data };
    };

    /**
     * The constants SetDefaults sets, each from its default as the table holds it, which is
     * already in registers: where it lies, and how many lie inside the table.
     *
     * @param {TableState} table
     */
    const defaultsOf = table=>table.constants.filter(one=>one.defaultAt !== 0
        && one.set !== SET.SAMPLER).map(one=>({ constant: one, count: Math.min(one.count,
        Math.floor((table.base + table.size - one.defaultAt)
            / (one.set === SET.BOOL ? 4 : 16))) })).filter(({ count })=>count > 0);

    /**
     * SetDefaults' list for the guest (`DEFAULT_*`), made once: a program
     * sets a table's defaults before every draw, and they are the table's.
     *
     * @param {TableState} table @returns {boolean}  False when the heap had no room.
     */
    const writeDefaults = table=>{
        const heap = /** @type {NonNullable<ConstantTableHost['heap']>} */ (host.heap);
        const defaults = defaultsOf(table);
        const list = defaults.length === 0 ? 0 : heap.allocate(defaults.length * DEFAULT_BYTES);
        guest.set32s(table.block + BLOCK_DEFAULTS, [list, list === 0 ? 0 : defaults.length]);
        if (list === 0)
        {
            return defaults.length === 0;
        }
        table.owned.push(list);
        defaults.forEach(({ constant, count }, i)=>guest.set32s(list + i * DEFAULT_BYTES,
            [SETTERS[constant.set][table.pixel ? 1 : 0], constant.index, constant.defaultAt,
                count]));
        return true;
    };

    /**
     * A constant's values, and its twins', set through the bridge's steps.
     *
     * @param {TableState} table @param {number} device @param {Constant | null} constant
     * @param {Given} given @param {any} thread
     * @returns {Generator<{ entry: number, args: number[], thread?: any }, number, number>}
     */
    function* storeSteps(table, device, constant, given, thread){
        let answer = D3D_OK;
        for (const one of constant ? [constant, ...twinsFor(table, constant)] : [constant])
        {
            const made = prepareSet(table, device, one, given);
            if (typeof made === 'number')
            {
                answer = made;
            }
            else
            {
                try
                {
                    answer = (yield { ...made.call, thread }) >>> 0;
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
     * @param {Given} given @param {any} [thread]
     */
    const storeSet = (table, device, constant, given, thread)=>{
        if (!constant || device === 0 || !host.callGuest || !host.heap)
        {
            return D3DERR_INVALIDCALL;
        }
        const words = registerWords(constant, given);
        if (!words)
        {
            return D3D_OK;
        }
        const count = words.length / (constant.set === SET.BOOL ? 1 : 4);
        const data = host.heap.allocate(words.length * 4);
        if (data === 0)
        {
            return E_OUTOFMEMORY;
        }
        guest.set32s(data, words);
        const slot = SETTERS[constant.set][table.pixel ? 1 : 0];
        const entry = guest.method(device, slot);
        const free = ()=>host.heap?.free(data);
        return host.callGuest({ entry, args: [device, constant.index, data, count],
            ...(thread === undefined ? {} : { thread }) })
            .then(answer=>{
                free();
                return answer >>> 0;
            }, failure=>{
                free();
                throw failure;
            });
    };

    /**
     * Numbers one after another, `count` of a shape.
     *
     * @param {Given['shape']} shape @param {number | null} kind @param {number} at
     * @param {number} count @returns {Given}
     */
    const listed = (shape, kind, at, count)=>({ shape, kind, count,
        word: (row, column)=>guest.u32(at + row * 16 + column * 4) });
    /** One number, given by value. @param {number} kind @param {number} word @returns {Given} */
    const single = (kind, word)=>({ shape: 'numbers', kind, count: 1, word: ()=>word });
    /**
     * Matrices of four rows of four floats.
     *
     * @param {(index: number) => number} at  Where one lies.
     * @param {number} count @param {boolean} transposed @param {boolean} firstOnly
     * @returns {Given}
     */
    const matrices = (at, count, transposed, firstOnly)=>({ shape: 'matrices', kind: TYPE.FLOAT,
        count, firstOnly, word: (row, column)=>guest.u32(at(row >> 2) + (transposed
            ? column * 16 + (row & 3) * 4 : (row & 3) * 16 + column * 4)) });

    /** @param {any} object @returns {TableState} */
    const tableOf = object=>object.state;

    /**
     * Every setter, by what it is given: a value, an array of them, or an array of pointers to
     * them. A constant table's take the device first; a texture shader's have none.
     *
     * @param {(table: TableState, device: number, constant: Constant, given: Given) => any} sink
     * @param {boolean} onDevice
     * @returns {import('../ole32/objects.js').ComMethod[]}
     */
    const settersInto = (sink, onDevice)=>{
        /**
         * @param {string} name @param {string} params  What it is given, after the handle.
         * @param {(args: number[]) => Given} read
         * @returns {import('../ole32/objects.js').ComMethod}
         */
        const setter = (name, params, read)=>({ name,
            sig: `HRESULT ${name}(${onDevice ? 'LPDIRECT3DDEVICE9 pDevice, ' : ''}D3DXHANDLE `
                + `hConstant, ${params})`,
            invoke: (object, args)=>{
                const [device, handle, ...rest] = onDevice ? args : [0, ...args];
                const table = tableOf(object);
                const constant = resolve(table, handle);
                return constant ? sink(table, device, constant, read(rest)) : D3DERR_INVALIDCALL;
            },
        });
        /** Numbers by value and an array of them. @param {string} type @param {number} kind */
        const numbers = (type, kind)=>{
            const name = `Set${type[0]}${type.slice(1).toLowerCase()}`;
            return [
                setter(name, `${type} Value`, ([value])=>single(kind, value >>> 0)),
                setter(`${name}Array`, `const ${type} *pValues, UINT Count`, ([at, count])=>
                    listed('numbers', kind, at, count)),
            ];
        };
        /** Matrices one, in an array and pointed to. @param {boolean} transposed */
        const ofMatrices = transposed=>{
            const name = transposed ? 'SetMatrixTranspose' : 'SetMatrix';
            return [
                setter(name, 'const D3DXMATRIX *pMatrix', ([at])=>
                    matrices(()=>at, 1, transposed, transposed)),
                setter(`${name}Array`, 'const D3DXMATRIX *pMatrix, UINT Count', ([at, count])=>
                    matrices(i=>at + i * 64, count, transposed, transposed)),
                setter(`${name}PointerArray`, 'const D3DXMATRIX **ppMatrix, UINT Count',
                    ([at, count])=>matrices(i=>guest.ptr(at + i * POINTER), count, transposed,
                        true)),
            ];
        };
        return [
            setter('SetValue', 'LPCVOID pData, UINT Bytes', ([at, bytes])=>
                listed('numbers', null, at, bytes >>> 2)),
            ...numbers('BOOL', TYPE.BOOL),
            ...numbers('INT', TYPE.INT),
            ...numbers('FLOAT', TYPE.FLOAT),
            setter('SetVector', 'const D3DXVECTOR4 *pVector', ([at])=>
                listed('vectors', TYPE.FLOAT, at, 1)),
            setter('SetVectorArray', 'const D3DXVECTOR4 *pVector, UINT Count', ([at, count])=>
                listed('vectors', TYPE.FLOAT, at, count)),
            ...ofMatrices(false),
            ...ofMatrices(true),
        ];
    };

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

    /** What describes a table: its own description, its constants' and their handles. */
    const describing = /** @type {import('../ole32/objects.js').ComMethod[]} */ ([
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
                return outer && member ? handleIn(table, outer, HANDLE_MEMBERS, at, member) : 0;
            } },
        { sig: 'D3DXHANDLE GetConstantByName(D3DXHANDLE hConstant, LPCSTR pName)',
            name: 'GetConstantByName', invoke: (object, [parent, name])=>{
                const table = tableOf(object);
                if (name === 0)
                {
                    return 0;
                }
                const constant = named(parent === 0 ? table.constants
                    : resolve(table, parent)?.members ?? [], name);
                return constant ? handleFor(table, constant) : 0;
            } },
        { sig: 'D3DXHANDLE GetConstantElement(D3DXHANDLE hConstant, UINT Index)',
            name: 'GetConstantElement', invoke: (object, [parent, index])=>{
                const table = tableOf(object);
                const constant = resolve(table, parent);
                return constant ? elementHandle(table, constant, index >>> 0) : 0;
            } },
    ]);

    /** @type {import('../ole32/objects.js').ComInterfaceDescriptor} */
    const constantTable = {
        id: IID_ID3DXCONSTANTTABLE,
        methods: inGuest([
            { sig: 'LPVOID GetBufferPointer()',
                name: 'GetBufferPointer', invoke: object=>tableOf(object).base },
            { sig: 'DWORD GetBufferSize()', name: 'GetBufferSize',
                invoke: object=>tableOf(object).size },
            ...describing,
            { sig: 'HRESULT SetDefaults(LPDIRECT3DDEVICE9)',
                name: 'SetDefaults', invoke: (object, [device])=>{
                    if (device === 0)
                    {
                        return D3DERR_INVALIDCALL;
                    }
                    const table = tableOf(object);
                    const thread = host.currentThread?.();
                    // Each set in turn, the answer the last one's.
                    return answerWith((function* (){
                        let answer = D3D_OK;
                        for (const { constant, count } of defaultsOf(table))
                        {
                            answer = yield* methodStep(thread, device,
                                SETTERS[constant.set][table.pixel ? 1 : 0],
                                [constant.index, constant.defaultAt, count]);
                        }
                        return answer;
                    })());
                } },
            ...settersInto(store, true),
        ]),
    };

    /**
     * What a table answers from, over its own copy of a CTAB block, or why there is none.
     *
     * @param {Uint8Array | { at: number, size: number }} block  A block compiled here, or
     *     where `findConstantTable` located one in a program's shader.
     * @param {number} version     The version token of the shader the block came from.
     * @returns {TableState | number}
     */
    const tableFrom = (block, version)=>{
        const heap = /** @type {NonNullable<ConstantTableHost['heap']>} */ (host.heap);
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
        return table;
    };

    /**
     * An ID3DXConstantTable over a CTAB block, its pointer written to `out`.
     *
     * @param {Parameters<typeof tableFrom>[0]} block @param {number} version @param {number} out
     * @returns {number}  An HRESULT.
     */
    const publish = (block, version, out)=>{
        const { heap, vtables } = host;
        if (!heap || !vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        const table = tableFrom(block, version);
        if (typeof table === 'number')
        {
            return table;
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

    /**
     * The table of a shader whose bytecode carries one. A function that is no vertex or pixel
     * shader has none, which is no error.
     *
     * @param {number} code @param {number} out
     */
    const tableOfShader = (code, out)=>{
        if (out !== 0)
        {
            guest.setPtr(out, 0);
        }
        if (code === 0 || out === 0 || !host.heap || !host.vtables)
        {
            return D3DERR_INVALIDCALL;
        }
        if (guest.u32(code) >>> 17 !== 0x7fff)
        {
            return D3D_OK;
        }
        const found = findConstantTable(guest.u32, code);
        return found ? publish(found, found.version, out) : D3DXERR_INVALIDDATA;
    };

    const exports = {
        D3DXGetShaderConstantTable: {
            sig: 'HRESULT D3DXGetShaderConstantTable(const DWORD *pFunction, '
                + 'LPD3DXCONSTANTTABLE *ppConstantTable)',
            handler: (/** @type {number[]} */ [code, out])=>tableOfShader(code, out),
        },
        /**
         * D3DXCONSTTABLE_LARGEADDRESSAWARE, the one flag, says the program hands over no names
         * where a handle is asked for; they are taken all the same.
         */
        D3DXGetShaderConstantTableEx: {
            sig: 'HRESULT D3DXGetShaderConstantTableEx(const DWORD *pFunction, DWORD Flags, '
                + 'LPD3DXCONSTANTTABLE *ppConstantTable)',
            handler: (/** @type {number[]} */ [code, , out])=>tableOfShader(code, out),
        },
    };

    return { exports, publish, tableFrom, describing, settersInto, defaultsOf };
}

/**
 * D3DXGetShaderConstantTable, and the table it hands out.
 *
 * @param {ConstantTableHost} host
 */
export function createConstantTables(host){
    return createConstantTableObjects(host).exports;
}
