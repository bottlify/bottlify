/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DXEffect's setters as code in the guest: a program sets a world matrix,
 * a colour or a texture before almost every draw, thousands of times a
 * frame, and each was a crossing into the host. Each `@guestCode` function
 * here is compiled by the build (`scripts/guest-code/`) into
 * `effect-setters.x86.js` and runs in the method's vtable slot.
 *
 * Each takes the case a program makes almost always -- a handle the effect
 * handed out, a parameter of the setter's own type and shape, no parameter
 * block being recorded -- reads the handle's record (`HANDLE` in
 * `effect.js`), writes the data into the parameter's store and dates it by
 * the clock, as the host's setter does. A name given for a handle, as D3DX
 * takes one, is looked up in the effect's table of names (`Resolve`). Any other
 * case -- a name not there, a type to convert, a colour packed into an int, an invalid call --
 * is handed to the host's setter unchanged (`return host()`), which answers
 * it as before; nothing is written before it goes.
 *
 * The interface's state word (`[this + 4]`, `[this + 8]` in a 64-bit process:
 * `pointerBytes`, as an array of matrix pointers steps) is the effect's block
 * (`EFFECT_BLOCK`): whether a parameter block is being recorded, the bounds
 * of the arena the handles are in, and the clock. A handle is taken as one
 * only within those bounds and on a record's boundary, so a name the program
 * passes for a handle is never read here.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').f32bits} f32bits */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/**
 * The effect's block, a handle's record and the table of names are slots as wide as a pointer
 * (`EFFECT_BLOCK`, `HANDLE` and `nameTable` in `effect.js`); these are the slots' numbers. The
 * names are a mask, then for each slot of the table the name's hash, where the name is and its
 * record, an empty slot's record 0. A record is in the process's heap, below 4 GiB at either
 * width (A288), so a handle past it is a name.
 */
const BLOCK_ARENA = 1;
const BLOCK_ARENA_BYTES = 2;
const BLOCK_CLOCK = 3;
const BLOCK_NAMES = 12;
const BLOCK_RESOLVE = 13;
const HANDLE_CLASS = 1;
const HANDLE_ROWS = 2;
const HANDLE_COLUMNS = 3;
const HANDLE_ELEMENTS = 4;
const HANDLE_BYTES = 5;
const HANDLE_DATA = 6;
const HANDLE_VERSION = 7;
const HANDLE_SLOTS = 8;

/** D3DXPARAMETER_TYPE. */
const PT_BOOL = 1;
const PT_INT = 2;
const PT_FLOAT = 3;
const PT_TEXTURE = 5;
const PT_TEXTURECUBE = 9;
/** D3DXPARAMETER_CLASS. */
const PC_SCALAR = 0;
const PC_VECTOR = 1;
const PC_MATRIX_ROWS = 2;
const PC_MATRIX_COLUMNS = 3;
const PC_OBJECT = 4;
const PC_STRUCT = 5;

/**
 * HRESULT SetMatrix(D3DXHANDLE hParameter, CONST D3DXMATRIX *pMatrix): a float
 * matrix's rows and columns from the matrix's top left, row by row.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m
 * @returns {u32}
 */
export function SetMatrix({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, m){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0)
    {
        return host();
    }
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0)
    {
        return host();
    }
    const cls = u32(p + HANDLE_CLASS * pointerBytes);
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if ((cls !== PC_MATRIX_ROWS && cls !== PC_MATRIX_COLUMNS) || rows > 4 || columns > 4)
    {
        return host();
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let r = 0; r < (rows | 0); r++)
    {
        for (let c = 0; c < (columns | 0); c++)
        {
            setU32(to, u32(m + r * 16 + c * 4));
            to += 4;
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetMatrixTranspose(D3DXHANDLE hParameter, CONST D3DXMATRIX *pMatrix):
 * as SetMatrix, the matrix read by its columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m
 * @returns {u32}
 */
export function SetMatrixTranspose({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, m){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0)
    {
        return host();
    }
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0)
    {
        return host();
    }
    const cls = u32(p + HANDLE_CLASS * pointerBytes);
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if ((cls !== PC_MATRIX_ROWS && cls !== PC_MATRIX_COLUMNS) || rows > 4 || columns > 4)
    {
        return host();
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let r = 0; r < (rows | 0); r++)
    {
        for (let c = 0; c < (columns | 0); c++)
        {
            setU32(to, u32(m + c * 16 + r * 4));
            to += 4;
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetVector(D3DXHANDLE hParameter, CONST D3DXVECTOR4 *pVector): a float
 * scalar's or vector's columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} v
 * @returns {u32}
 */
export function SetVector({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, v){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (v === 0)
    {
        return host();
    }
    const cls = u32(p + HANDLE_CLASS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0
        || (cls !== PC_SCALAR && cls !== PC_VECTOR)
        || columns > 4)
    {
        return host();
    }
    const data = ptr(p + HANDLE_DATA * pointerBytes);
    for (let i = 0; i < (columns | 0); i++)
    {
        setU32(data + i * 4, u32(v + i * 4));
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetVectorArray(D3DXHANDLE hParameter, CONST D3DXVECTOR4 *pVector,
 * UINT Count): the first Count elements of a float vector array, each its
 * columns of a vector.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} v @param {u32} count
 * @returns {u32}
 */
export function SetVectorArray({ u32, setU32, ptr, callStd, host, pointerBytes },
    self, h, v, count)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    const elements = u32(p + HANDLE_ELEMENTS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) !== PC_VECTOR
        || elements === 0 || count > elements
        || columns > 4 || (count !== 0 && v === 0))
    {
        return host();
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    let from = v;
    for (let e = 0; e < (count | 0); e++)
    {
        for (let i = 0; i < (columns | 0); i++)
        {
            setU32(to, u32(from + i * 4));
            to += 4;
        }
        from += 16;
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetFloat(D3DXHANDLE hParameter, FLOAT f): a float scalar.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {f32bits} f
 * @returns {u32}
 */
export function SetFloat({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, f){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0
        || u32(p + HANDLE_ROWS * pointerBytes) !== 1
        || u32(p + HANDLE_COLUMNS * pointerBytes) !== 1)
    {
        return host();
    }
    setU32(ptr(p + HANDLE_DATA * pointerBytes), f);
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetInt(D3DXHANDLE hParameter, INT n): an int scalar.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {u32} n
 * @returns {u32}
 */
export function SetInt({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, n){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (u32(p) !== PT_INT || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0
        || u32(p + HANDLE_ROWS * pointerBytes) !== 1
        || u32(p + HANDLE_COLUMNS * pointerBytes) !== 1)
    {
        return host();
    }
    setU32(ptr(p + HANDLE_DATA * pointerBytes), n);
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetBool(D3DXHANDLE hParameter, BOOL b): a bool scalar, the word as given.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {u32} b
 * @returns {u32}
 */
export function SetBool({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, b){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (u32(p) !== PT_BOOL || u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0
        || u32(p + HANDLE_ROWS * pointerBytes) !== 1
        || u32(p + HANDLE_COLUMNS * pointerBytes) !== 1)
    {
        return host();
    }
    setU32(ptr(p + HANDLE_DATA * pointerBytes), b);
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetTexture(D3DXHANDLE hParameter, LPDIRECT3DBASETEXTURE9 pTexture): a
 * texture parameter's pointer; the host's setter takes no reference either.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} texture
 * @returns {u32}
 */
export function SetTexture({ u32, setU32, ptr, setPtr, callStd, host, pointerBytes },
    self, h, texture)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    const type = u32(p);
    if (u32(p + HANDLE_ELEMENTS * pointerBytes) !== 0 || type < PT_TEXTURE || type > PT_TEXTURECUBE)
    {
        return host();
    }
    setPtr(ptr(p + HANDLE_DATA * pointerBytes), texture);
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetValue(D3DXHANDLE hParameter, LPCVOID pData, UINT Bytes): a numeric
 * parameter's words, a structure's, or a texture's pointers, as given.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} data @param {u32} bytes
 * @returns {u32}
 */
export function SetValue({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, data, bytes){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (data === 0)
    {
        return host();
    }
    const cls = u32(p + HANDLE_CLASS * pointerBytes);
    const size = u32(p + HANDLE_BYTES * pointerBytes);
    // A texture's pointers are copied as a number's words are, two each at 64 bits; a sampler
    // or a string is the host's.
    const type = u32(p);
    if ((cls > PC_MATRIX_COLUMNS && cls !== PC_STRUCT
        && (cls !== PC_OBJECT || type < PT_TEXTURE || type > PT_TEXTURECUBE))
        || size > bytes || (size & 3) !== 0)
    {
        return host();
    }
    const to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let i = 0; i < (size | 0); i += 4)
    {
        setU32(to + i, u32(data + i));
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetIntArray(D3DXHANDLE hParameter, CONST INT *pn, UINT Count): as
 * many ints as an int parameter -- a scalar, a vector, a matrix of rows or an
 * array of them -- holds, from its start.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} n @param {u32} count
 * @returns {u32}
 */
export function SetIntArray({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, n, count){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    const most = u32(p + HANDLE_BYTES * pointerBytes) >>> 2;
    const size = count < most ? count : most;
    if (u32(p) !== PT_INT || u32(p + HANDLE_CLASS * pointerBytes) > PC_MATRIX_ROWS
        || (size !== 0 && n === 0))
    {
        return host();
    }
    const data = ptr(p + HANDLE_DATA * pointerBytes);
    for (let i = 0; i < (size | 0); i++)
    {
        setU32(data + i * 4, u32(n + i * 4));
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetFloatArray(D3DXHANDLE hParameter, CONST FLOAT *pf, UINT Count): as
 * SetIntArray, for a float parameter.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} f @param {u32} count
 * @returns {u32}
 */
export function SetFloatArray({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, f, count){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    const most = u32(p + HANDLE_BYTES * pointerBytes) >>> 2;
    const size = count < most ? count : most;
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) > PC_MATRIX_ROWS
        || (size !== 0 && f === 0))
    {
        return host();
    }
    const data = ptr(p + HANDLE_DATA * pointerBytes);
    for (let i = 0; i < (size | 0); i++)
    {
        setU32(data + i * 4, u32(f + i * 4));
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetBoolArray(D3DXHANDLE hParameter, CONST BOOL *pb, UINT Count): as
 * SetIntArray, for a bool parameter, each word one when it is not zero.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} b @param {u32} count
 * @returns {u32}
 */
export function SetBoolArray({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, b, count){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    const most = u32(p + HANDLE_BYTES * pointerBytes) >>> 2;
    const size = count < most ? count : most;
    if (u32(p) !== PT_BOOL || u32(p + HANDLE_CLASS * pointerBytes) > PC_MATRIX_ROWS
        || (size !== 0 && b === 0))
    {
        return host();
    }
    const data = ptr(p + HANDLE_DATA * pointerBytes);
    for (let i = 0; i < (size | 0); i++)
    {
        setU32(data + i * 4, u32(b + i * 4) !== 0 ? 1 : 0);
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetMatrixArray(D3DXHANDLE hParameter, CONST D3DXMATRIX *pMatrix, UINT
 * Count): the first Count elements of an array of float matrices of rows,
 * each as SetMatrix sets one, from matrices one after another.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m @param {u32} count
 * @returns {u32}
 */
export function SetMatrixArray({ u32, setU32, ptr, callStd, host, pointerBytes },
    self, h, m, count)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0 || count === 0)
    {
        return host();
    }
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) !== PC_MATRIX_ROWS
        || count > u32(p + HANDLE_ELEMENTS * pointerBytes)
        || rows > 4 || columns > 4)
    {
        return host();
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let e = 0; e < (count | 0); e++)
    {
        const from = m + e * 64;
        for (let r = 0; r < (rows | 0); r++)
        {
            for (let c = 0; c < (columns | 0); c++)
            {
                setU32(to, u32(from + r * 16 + c * 4));
                to += 4;
            }
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetMatrixTransposeArray(D3DXHANDLE hParameter, CONST D3DXMATRIX
 * *pMatrix, UINT Count): as SetMatrixArray, each matrix read by its columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m @param {u32} count
 * @returns {u32}
 */
export function SetMatrixTransposeArray({ u32, setU32, ptr, callStd, host, pointerBytes },
    self, h, m,
    count)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0 || count === 0)
    {
        return host();
    }
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) !== PC_MATRIX_ROWS
        || count > u32(p + HANDLE_ELEMENTS * pointerBytes)
        || rows > 4 || columns > 4)
    {
        return host();
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let e = 0; e < (count | 0); e++)
    {
        const from = m + e * 64;
        for (let r = 0; r < (rows | 0); r++)
        {
            for (let c = 0; c < (columns | 0); c++)
            {
                setU32(to, u32(from + c * 16 + r * 4));
                to += 4;
            }
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetMatrixPointerArray(D3DXHANDLE hParameter, CONST D3DXMATRIX
 * **ppMatrix, UINT Count): as SetMatrixArray, each matrix where its pointer
 * says; a null pointer among them is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m @param {u32} count
 * @returns {u32}
 */
export function SetMatrixPointerArray({ u32, setU32, ptr, callStd, host, pointerBytes }, self, h, m,
    count)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0 || count === 0)
    {
        return host();
    }
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) !== PC_MATRIX_ROWS
        || count > u32(p + HANDLE_ELEMENTS * pointerBytes)
        || rows > 4 || columns > 4)
    {
        return host();
    }
    for (let e = 0; e < (count | 0); e++)
    {
        if (u32(m + e * pointerBytes) === 0)
        {
            return host();
        }
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let e = 0; e < (count | 0); e++)
    {
        const from = ptr(m + e * pointerBytes);
        for (let r = 0; r < (rows | 0); r++)
        {
            for (let c = 0; c < (columns | 0); c++)
            {
                setU32(to, u32(from + r * 16 + c * 4));
                to += 4;
            }
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * HRESULT SetMatrixTransposePointerArray(D3DXHANDLE hParameter, CONST D3DXMATRIX
 * **ppMatrix, UINT Count): as SetMatrixPointerArray, each matrix read by its columns.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {ptr} m @param {u32} count
 * @returns {u32}
 */
export function SetMatrixTransposePointerArray({ u32, setU32, ptr, callStd, host, pointerBytes },
    self, h, m, count)
{
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block) !== 0)
    {
        return host();
    }
    let p = h;
    const offset = pointerBytes === 8
        ? (h - u32(block + BLOCK_ARENA * pointerBytes) < 0x7fffffff
            ? (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0 : 0xffffffff)
        : (h - u32(block + BLOCK_ARENA * pointerBytes)) >>> 0;
    if (offset >= u32(block + BLOCK_ARENA_BYTES * pointerBytes)
        || (offset & (HANDLE_SLOTS * pointerBytes - 1)) !== 0)
    {
        // A name for a handle: the effect's table of names says whose record it is.
        p = callStd(ptr(block + BLOCK_RESOLVE * pointerBytes), block, h) >>> 0;
        if (p === 0)
        {
            return host();
        }
    }
    if (m === 0 || count === 0)
    {
        return host();
    }
    const rows = u32(p + HANDLE_ROWS * pointerBytes);
    const columns = u32(p + HANDLE_COLUMNS * pointerBytes);
    if (u32(p) !== PT_FLOAT || u32(p + HANDLE_CLASS * pointerBytes) !== PC_MATRIX_ROWS
        || count > u32(p + HANDLE_ELEMENTS * pointerBytes)
        || rows > 4 || columns > 4)
    {
        return host();
    }
    for (let e = 0; e < (count | 0); e++)
    {
        if (u32(m + e * pointerBytes) === 0)
        {
            return host();
        }
    }
    let to = ptr(p + HANDLE_DATA * pointerBytes);
    for (let e = 0; e < (count | 0); e++)
    {
        const from = ptr(m + e * pointerBytes);
        for (let r = 0; r < (rows | 0); r++)
        {
            for (let c = 0; c < (columns | 0); c++)
            {
                setU32(to, u32(from + c * 16 + r * 4));
                to += 4;
            }
        }
    }
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(ptr(p + HANDLE_VERSION * pointerBytes), now);
    setU32(clock, (now + 1) | 0);
    return 0;
}

/**
 * The record of the parameter a name given for a handle names, or 0 for none:
 * the name hashed (FNV-1a over its bytes, as `fnv1aLowBytes` in `system/hash.js`) and
 * looked up in the effect's table of names, its bytes compared whole. A name
 * longer than any parameter's is none. Called by the setters through the
 * block's RESOLVE.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} block @param {ptr} name
 * @returns {u32}
 */
export function Resolve({ u8, u32, ptr, pointerBytes }, block, name){
    const table = ptr(block + BLOCK_NAMES * pointerBytes);
    if (table === 0 || name < 0x10000)
    {
        return 0;
    }
    let hash = -2128831035;
    let length = 0;
    while (length < 256 && u8(name + length) !== 0)
    {
        hash = Math.imul(hash ^ u8(name + length), 16777619);
        length++;
    }
    if (length >= 256)
    {
        return 0;
    }
    const mask = u32(table);
    let slot = hash & mask;
    for (let probe = 0; probe <= (mask | 0); probe++)
    {
        const entry = table + pointerBytes + slot * (3 * pointerBytes);
        const record = u32(entry + 2 * pointerBytes);
        if (record === 0)
        {
            return 0;
        }
        if (u32(entry) === (hash >>> 0))
        {
            const known = ptr(entry + pointerBytes);
            let i = 0;
            while (i <= length && u8(name + i) === u8(known + i))
            {
                i++;
            }
            if (i > length)
            {
                return record;
            }
        }
        slot = (slot + 1) & mask;
    }
    return 0;
}

/**
 * HRESULT SetArrayRange(D3DXHANDLE hParameter, UINT uStart, UINT uEnd): a hint
 * the host takes for any parameter, setting every array whole anyway.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} h @param {u32} start @param {u32} end
 * @returns {u32}
 */
export function SetArrayRange({ host }, self, h, start, end){ // eslint-disable-line no-unused-vars
    // Every argument named, unread: a stdcall's arguments are what its return takes off the stack.
    if (self === 0)
    {
        return host();
    }
    return 0;
}
