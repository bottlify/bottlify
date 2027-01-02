/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DXConstantTable's hot methods as code in the guest: a program sets a
 * matrix or a vector by handle before almost every draw, and asks for a
 * constant's description and an element's handle as often, thousands of
 * times a frame, each a crossing into the host. Each `@guestCode` function
 * here is compiled by the build (`scripts/guest-code/`) into
 * `constants-setters.x86.js` and runs in the method's vtable slot.
 *
 * A handle the table hands out is a record in guest memory (`HANDLE_*`,
 * written by `constants.js`): the table's block and its complement, as a
 * mark that it is one, then the D3DXCONSTANT_DESC the table answers for it,
 * whether a twin of it in another register set is set beside it, and the
 * handles of its elements. A float constant of a vector or matrix shape is
 * set here, through the device's own setter, its registers laid out in the
 * table's scratch; anything else -- a name for a handle, a twin, integer or
 * boolean registers, an element not yet asked for -- is handed to the host's
 * method unchanged (`return host()`), nothing written before it goes.
 *
 * The interface's state word (`[this + 4]`, `[this + 8]` in a 64-bit process:
 * `pointerBytes`) is the table's block: whether its shader is a pixel shader,
 * then the scratch the registers go out in. The device's setters are a
 * pointer apart in its method table, eight bytes in a 64-bit process.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').f32bits} f32bits */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/**
 * The table's block: whether the shader is a pixel shader, the scratch,
 * the list SetDefaults goes through and its length, and the handles of the
 * constants the table lists and how many.
 */
export const BLOCK_PIXEL = 0;
export const BLOCK_SCRATCH = 4;
export const BLOCK_DEFAULTS = 68;
export const BLOCK_DEFAULT_COUNT = 72;
export const BLOCK_CONSTANTS = 76;
export const BLOCK_CONSTANT_COUNT = 80;
export const BLOCK_BYTES = 84;

/**
 * An entry of SetDefaults' list: the device's setter (its vtable slot, with
 * `DEFAULT_TWIN` where it sets the twin of the entry before), the first
 * register, the registers' values as the setter takes them and how many;
 * no values for a constant whose set the host answers without a call.
 */
export const DEFAULT_BYTES = 16;
export const DEFAULT_TWIN = 0x10000;

/** A handle's record. */
export const HANDLE_TAG = 0;
export const HANDLE_CHECK = 4;
/** D3DXCONSTANT_DESC: Name, RegisterSet, RegisterIndex, RegisterCount, Class, Type, Rows,
 * Columns, Elements, StructMembers, Bytes, DefaultValue. */
export const HANDLE_DESC = 8;
export const HANDLE_TWIN = 56;
export const HANDLE_ELEMENTS = 60;
/** A structure's members' handles, each 0 until it is asked for. */
export const HANDLE_MEMBERS = 64;
export const HANDLE_BYTES = 68;

const SET = 12;
const INDEX = 16;
const COUNT = 20;
const CLASS = 24;
const ROWS = 32;
const COLUMNS = 36;
const ELEMENTS = 40;
const MEMBERS = 44;

const SET_FLOAT4 = 2;
const PC_SCALAR = 0;
const PC_VECTOR = 1;
const PC_MATRIX_ROWS = 2;
const PC_MATRIX_COLUMNS = 3;
/** IDirect3DDevice9's SetVertexShaderConstantF and SetPixelShaderConstantF. */
const SET_VS_F = 94;
const SET_PS_F = 109;

/**
 * A matrix's registers: `count` of them, each of `lanes` floats `across` bytes apart and zeros
 * past them, the next register's `down` bytes on. A program sets thousands of matrices a frame,
 * so the whole register has a way of its own.
 *
 * @guestCode cdecl
 * @param {Pick<Guest, 'u32' | 'setU32'>} guest @param {ptr} out @param {ptr} m
 * @param {u32} count @param {u32} lanes @param {u32} across @param {u32} down
 */
export function LayRegisters({ u32, setU32 }, out, m, count, lanes, across, down){
    const end = out + count * 16;
    while (out < end)
    {
        const second = m + across;
        const third = second + across;
        if (lanes === 4)
        {
            setU32(out, u32(m));
            setU32(out + 4, u32(second));
            setU32(out + 8, u32(third));
            setU32(out + 12, u32(third + across));
        }
        else
        {
            setU32(out, u32(m));
            setU32(out + 4, lanes > 1 ? u32(second) : 0);
            setU32(out + 8, lanes > 2 ? u32(third) : 0);
            setU32(out + 12, 0);
        }
        out += 16;
        m += down;
    }
}

/**
 * HRESULT SetMatrix(LPDIRECT3DDEVICE9, D3DXHANDLE, const D3DXMATRIX *pMatrix):
 * a register a row, or a column where the shader packs the matrix by columns,
 * lanes past its shape zero, as many registers as it has up to its rows or columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} device @param {ptr} h @param {ptr} m
 * @returns {u32}
 */
export function SetMatrix({ u32, setU32, callStd, host, pointerBytes }, self, device, h, m){
    const block = u32(self + pointerBytes);
    if (block === 0 || device === 0 || m === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    const cls = u32(h + CLASS);
    const rows = u32(h + ROWS);
    const columns = u32(h + COLUMNS);
    if (u32(h + SET) !== SET_FLOAT4 || u32(h + HANDLE_TWIN) !== 0
        || (cls !== PC_MATRIX_ROWS && cls !== PC_MATRIX_COLUMNS)
        || rows === 0 || columns === 0 || rows > 4 || columns > 4)
    {
        return host();
    }
    let count = u32(h + COUNT);
    const span = cls === PC_MATRIX_ROWS ? rows : columns;
    if (count > span)
    {
        count = span;
    }
    if (count === 0)
    {
        return host();
    }
    const out = (block + BLOCK_SCRATCH) >>> 0;
    if (cls === PC_MATRIX_ROWS)
    {
        LayRegisters({ u32, setU32 }, out, m, count, columns, 4, 16);
    }
    else
    {
        LayRegisters({ u32, setU32 }, out, m, count, rows, 16, 4);
    }
    const slot = u32(block + BLOCK_PIXEL) !== 0 ? SET_PS_F : SET_VS_F;
    return callStd(u32(u32(device) + slot * pointerBytes), device, u32(h + INDEX), out,
        count) >>> 0;
}

/**
 * HRESULT SetMatrixTranspose(LPDIRECT3DDEVICE9, D3DXHANDLE, const D3DXMATRIX *):
 * as SetMatrix, the matrix read by its columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} device @param {ptr} h @param {ptr} m
 * @returns {u32}
 */
export function SetMatrixTranspose({ u32, setU32, callStd, host, pointerBytes }, self, device, h,
    m)
{
    const block = u32(self + pointerBytes);
    if (block === 0 || device === 0 || m === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    const cls = u32(h + CLASS);
    const rows = u32(h + ROWS);
    const columns = u32(h + COLUMNS);
    if (u32(h + SET) !== SET_FLOAT4 || u32(h + HANDLE_TWIN) !== 0
        || (cls !== PC_MATRIX_ROWS && cls !== PC_MATRIX_COLUMNS)
        || rows === 0 || columns === 0 || rows > 4 || columns > 4)
    {
        return host();
    }
    let count = u32(h + COUNT);
    const span = cls === PC_MATRIX_ROWS ? rows : columns;
    if (count > span)
    {
        count = span;
    }
    if (count === 0)
    {
        return host();
    }
    const out = (block + BLOCK_SCRATCH) >>> 0;
    if (cls === PC_MATRIX_ROWS)
    {
        LayRegisters({ u32, setU32 }, out, m, count, columns, 16, 4);
    }
    else
    {
        LayRegisters({ u32, setU32 }, out, m, count, rows, 4, 16);
    }
    const slot = u32(block + BLOCK_PIXEL) !== 0 ? SET_PS_F : SET_VS_F;
    return callStd(u32(u32(device) + slot * pointerBytes), device, u32(h + INDEX), out,
        count) >>> 0;
}

/**
 * HRESULT SetVector(LPDIRECT3DDEVICE9, D3DXHANDLE, const D3DXVECTOR4 *pVector):
 * one register, the lanes past the constant's columns zero.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} device @param {ptr} h @param {ptr} v
 * @returns {u32}
 */
export function SetVector({ u32, setU32, callStd, host, pointerBytes }, self, device, h, v){
    const block = u32(self + pointerBytes);
    if (block === 0 || device === 0 || v === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    const cls = u32(h + CLASS);
    let lanes = cls === PC_SCALAR ? 1 : u32(h + COLUMNS);
    if (lanes === 0)
    {
        lanes = 1;
    }
    if (u32(h + SET) !== SET_FLOAT4 || u32(h + HANDLE_TWIN) !== 0
        || (cls !== PC_SCALAR && cls !== PC_VECTOR) || lanes > 4 || u32(h + COUNT) === 0)
    {
        return host();
    }
    const out = (block + BLOCK_SCRATCH) >>> 0;
    for (let lane = 0; lane < 4; lane++)
    {
        if (lane < (lanes | 0))
        {
            setU32(out + lane * 4, u32(v + lane * 4));
        }
        else
        {
            setU32(out + lane * 4, 0);
        }
    }
    const slot = u32(block + BLOCK_PIXEL) !== 0 ? SET_PS_F : SET_VS_F;
    return callStd(u32(u32(device) + slot * pointerBytes), device, u32(h + INDEX), out, 1) >>> 0;
}

/**
 * HRESULT SetFloat(LPDIRECT3DDEVICE9, D3DXHANDLE, FLOAT f), by the float's bits:
 * the first lane of one register.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} device @param {ptr} h @param {f32bits} f
 * @returns {u32}
 */
export function SetFloat({ u32, setU32, callStd, host, pointerBytes }, self, device, h, f){
    const block = u32(self + pointerBytes);
    if (block === 0 || device === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    const cls = u32(h + CLASS);
    let lanes = cls === PC_SCALAR ? 1 : u32(h + COLUMNS);
    if (lanes === 0)
    {
        lanes = 1;
    }
    if (u32(h + SET) !== SET_FLOAT4 || u32(h + HANDLE_TWIN) !== 0
        || (cls !== PC_SCALAR && cls !== PC_VECTOR) || lanes > 4 || u32(h + COUNT) === 0)
    {
        return host();
    }
    const out = (block + BLOCK_SCRATCH) >>> 0;
    for (let lane = 0; lane < 4; lane++)
    {
        setU32(out + lane * 4, 0);
    }
    setU32(out, f);
    const slot = u32(block + BLOCK_PIXEL) !== 0 ? SET_PS_F : SET_VS_F;
    return callStd(u32(u32(device) + slot * pointerBytes), device, u32(h + INDEX), out, 1) >>> 0;
}

/**
 * HRESULT SetDefaults(LPDIRECT3DDEVICE9): each float constant with a default,
 * and its twins, through the device's setters in the table's order; the
 * answer the last one's, a twin skipped once the set before it failed.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} device
 * @returns {u32}
 */
export function SetDefaults({ u32, callStd, host, pointerBytes }, self, device){
    const block = u32(self + pointerBytes);
    if (block === 0 || device === 0)
    {
        return host();
    }
    const list = u32(block + BLOCK_DEFAULTS);
    const count = u32(block + BLOCK_DEFAULT_COUNT);
    let answer = 0;
    for (let i = 0; i < (count | 0); i++)
    {
        const entry = (list + i * DEFAULT_BYTES) >>> 0;
        const slot = u32(entry);
        if ((slot & DEFAULT_TWIN) === 0 || answer === 0)
        {
            const data = u32(entry + 8);
            if (data === 0)
            {
                answer = 0;
            }
            else
            {
                answer = callStd(u32(u32(device) + (slot & 0xffff) * pointerBytes), device,
                    u32(entry + 4),
                    data, u32(entry + 12)) | 0;
            }
        }
    }
    return answer >>> 0;
}

/**
 * HRESULT GetConstantDesc(D3DXHANDLE, D3DXCONSTANT_DESC *pDesc, UINT *pCount):
 * the description the record carries, one of it, laid out as the caller's
 * width has it (56 bytes at 64 bits, where its two pointers are quadwords).
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} out @param {ptr} countAt
 * @returns {u32}
 */
export function GetConstantDesc({ u32, setU32, host, pointerBytes }, self, h, out, countAt){
    const block = u32(self + pointerBytes);
    if (block === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    if (out !== 0)
    {
        if (pointerBytes === 8)
        {
            // Name and DefaultValue quadwords, the ten counts between them.
            setU32(out, u32(h + HANDLE_DESC));
            setU32(out + 4, 0);
            for (let i = 1; i < 11; i++)
            {
                setU32(out + 4 + i * 4, u32(h + HANDLE_DESC + i * 4));
            }
            setU32(out + 48, u32(h + HANDLE_DESC + 44));
            setU32(out + 52, 0);
        }
        else
        {
            // Asked before almost every set, so written out rather than looped over.
            setU32(out, u32(h + HANDLE_DESC));
            setU32(out + 4, u32(h + HANDLE_DESC + 4));
            setU32(out + 8, u32(h + HANDLE_DESC + 8));
            setU32(out + 12, u32(h + HANDLE_DESC + 12));
            setU32(out + 16, u32(h + HANDLE_DESC + 16));
            setU32(out + 20, u32(h + HANDLE_DESC + 20));
            setU32(out + 24, u32(h + HANDLE_DESC + 24));
            setU32(out + 28, u32(h + HANDLE_DESC + 28));
            setU32(out + 32, u32(h + HANDLE_DESC + 32));
            setU32(out + 36, u32(h + HANDLE_DESC + 36));
            setU32(out + 40, u32(h + HANDLE_DESC + 40));
            setU32(out + 44, u32(h + HANDLE_DESC + 44));
        }
    }
    if (countAt !== 0)
    {
        setU32(countAt, 1);
    }
    return 0;
}

/**
 * D3DXHANDLE GetConstant(D3DXHANDLE hConstant, UINT Index): of the table's constants, or of a
 * structure's members, and none past the last.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {u32} index
 * @returns {u32}
 */
export function GetConstant({ u32, host, pointerBytes }, self, h, index){
    const block = u32(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    if (h === 0)
    {
        if (index >= u32(block + BLOCK_CONSTANT_COUNT))
        {
            return 0;
        }
        const constant = u32(u32(block + BLOCK_CONSTANTS) + index * 4);
        if (constant === 0)
        {
            return host();
        }
        return constant;
    }
    if (u32(h + HANDLE_TAG) !== block || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    if (index >= u32(h + MEMBERS))
    {
        return 0;
    }
    const members = u32(h + HANDLE_MEMBERS);
    if (members === 0)
    {
        return host();
    }
    const member = u32(members + index * 4);
    if (member === 0)
    {
        return host();
    }
    return member;
}

/**
 * D3DXHANDLE GetConstantElement(D3DXHANDLE hConstant, UINT Index): the handle
 * the host made for that element the first time it was asked for.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {u32} index
 * @returns {u32}
 */
export function GetConstantElement({ u32, host, pointerBytes }, self, h, index){
    const block = u32(self + pointerBytes);
    if (block === 0 || h === 0 || u32(h + HANDLE_TAG) !== block
        || u32(h + HANDLE_CHECK) !== (~block >>> 0))
    {
        return host();
    }
    const elements = u32(h + HANDLE_ELEMENTS);
    if (elements === 0 || index >= u32(h + ELEMENTS))
    {
        return host();
    }
    const element = u32(elements + index * 4);
    if (element === 0)
    {
        return host();
    }
    return element;
}

