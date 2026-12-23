/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * ID3DXEffect::CommitChanges, BeginPass and EndPass, and Begin, End,
 * SetTechnique and GetTechnique around them, as code in the guest: a program
 * begins a technique and a pass and commits before almost every draw,
 * thousands of times a second, and each was a crossing into the host that
 * walked the pass's states to set them. Compiled by the build
 * (`scripts/guest-code/`) into `effect-commit.x86.js`, they run in the
 * methods' vtable slots, and `Walk` where the effect's block names it.
 *
 * Each walks the pass's table (`COMMIT` in `effect.js`), which the host
 * compiled from the pass in the order the host's own BeginPass sets things:
 * for each entry -- at BeginPass every one, at a commit those whose
 * parameter's store is dated after the pass was last applied -- it calls the
 * device's setter through the device's vtable -- the setter's command
 * routine, which writes it into the ring -- or the program's state
 * manager's, with the value the host would have set. Then it dates the pass,
 * as the host does. A pass with no table (one with a state the table cannot
 * say), a table's trigger dated after the pass (a sampler the program set
 * whole) at a commit, and a pass the host has not begun once are the host's:
 * the call goes to the host's method as it came.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */
/** @typedef {import('../msvcrt/guest-code.js').f64} f64 */
/**
 * @typedef {Pick<Guest, 'u32' | 'i32' | 'f32' | 'f64' | 'setU32' | 'setF32' | 'setF64'
 *     | 'controlWord' | 'setControlWord' | 'ptr' | 'pointerBytes'>} Evaluating
 */

/**
 * Every record here is slots as wide as a pointer (`recordsAt` in `effect.js`, which says what each
 * holds); these are the slots' numbers. The effect's block:
 */
const BLOCK_CLOCK = 3;
const BLOCK_COMMIT = 4;
const BLOCK_ACTIVE = 5;
const BLOCK_PASSES = 6;
const BLOCK_WALK = 7;
const BLOCK_STARTED = 8;
const BLOCK_FLAGS = 9;
const BLOCK_TECHNIQUE = 10;
const BLOCK_TECHNIQUES = 11;
/** A technique's record: its passes, then its state blocks by what Begin keeps. */
const TECHNIQUE_SAVED = 1;
/** D3DXFX_DONOTSAVESTATE, and the two flags that choose a state block. */
const DONOTSAVESTATE = 1;
const KEEPS = 6;
/** IDirect3DStateBlock9's Capture and Apply. */
const CAPTURE = 4;
const APPLY = 5;
/** A pass's table, its triggers after it, and an entry of it. */
const TABLE_APPLIED = 1;
const TABLE_ENTRIES = 2;
const TABLE_SCRATCH = 3;
const TABLE_TRIGGERS = 4;
const TABLE_STALE = 5;
const TABLE_SLOTS = 6;
const ENTRY_VERSION = 1;
const ENTRY_SETTER = 2;
const ENTRY_FIRST = 3;
const ENTRY_SECOND = 4;
const ENTRY_DATA = 5;
const ENTRY_MODE = 6;
const ENTRY_ARITY = 7;
const ENTRY_SLOTS = 8;
/** An entry whose data is an object's pointer, a texture's or a shader's: in a 64-bit process. */
const OBJECT = 10;
/** An expression's cell: the state's word, the date it was worked out, its program. */
const CELL_DATE = 1;
const CELL_PROGRAM = 2;
/** Its program, and each input and instruction after it. */
const PROGRAM_INSTRUCTIONS = 1;
const PROGRAM_REGISTERS = 2;
const PROGRAM_REGISTER_COUNT = 3;
const PROGRAM_FIRST = 4;
const PROGRAM_RESULT = 5;
const PROGRAM_MODE = 6;
const PROGRAM_SLOTS = 7;
const INPUT_SLOTS = 5;
const INSTRUCTION_SLOTS = 8;
/** The x87 control word an expression is worked out under: doubles, nearest, all masked. */
const DOUBLES = 0x27f;

/**
 * HRESULT CommitChanges()
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function CommitChanges({ u32, i32, f32, f64, setU32, setF32, setF64, controlWord,
    setControlWord, ptr, callStd, host, pointerBytes }, self)
{
    const block = ptr(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    // No pass begun: nothing to commit, D3D_OK, as the host answers it -- a
    // program that commits outside its passes did so ten thousand times a second.
    if (u32(block + BLOCK_ACTIVE * pointerBytes) === 0)
    {
        return 0;
    }
    const table = ptr(block + BLOCK_COMMIT * pointerBytes);
    if (table === 0)
    {
        return host();
    }
    const applied = u32(ptr(table + TABLE_APPLIED * pointerBytes));
    const triggers = u32(table + TABLE_TRIGGERS * pointerBytes);
    for (let t = 0; t < (triggers | 0); t++)
    {
        if (u32(ptr(table + TABLE_SLOTS * pointerBytes + t * pointerBytes)) > applied)
        {
            return host();
        }
    }
    // An expression's input written after its cell was worked out: the cell
    // is worked out again here when the host left it a program, else the call
    // is the host's -- found before anything is written.
    const pairs = table + TABLE_SLOTS * pointerBytes
        + u32(table + TABLE_TRIGGERS * pointerBytes) * pointerBytes;
    const pairsEnd = pairs + u32(table + TABLE_STALE * pointerBytes) * (2 * pointerBytes);
    let pair = pairs;
    while (pair < pairsEnd)
    {
        if (u32(ptr(pair)) > u32(ptr(pair + pointerBytes))
            && u32(ptr(pair + pointerBytes) - CELL_DATE * pointerBytes
                + CELL_PROGRAM * pointerBytes) === 0)
        {
            return host();
        }
        pair += 2 * pointerBytes;
    }
    pair = pairs;
    while (pair < pairsEnd)
    {
        if (u32(ptr(pair)) > u32(ptr(pair + pointerBytes)))
        {
            Evaluate({ u32, i32, f32, f64, setU32, setF32, setF64, controlWord, setControlWord,
                ptr, pointerBytes },
            ptr(pair + pointerBytes) - CELL_DATE * pointerBytes,
            ptr(block + BLOCK_CLOCK * pointerBytes));
        }
        pair += 2 * pointerBytes;
    }
    return callStd(ptr(block + BLOCK_WALK * pointerBytes), block, table, 0) >>> 0;
}

/**
 * HRESULT BeginPass(UINT Pass)
 *
 * The passes of the technique begun are at the block's PASSES, a count and
 * then each pass's table and its number; the block's ACTIVE is the number of
 * the pass begun, 0 for none.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} index
 * @returns {u32}
 */
export function BeginPass({ u32, i32, f32, f64, setU32, setF32, setF64, controlWord,
    setControlWord, ptr, setPtr, callStd, host, pointerBytes }, self, index)
{
    const block = ptr(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    const passes = ptr(block + BLOCK_PASSES * pointerBytes);
    if (passes === 0 || u32(block + BLOCK_ACTIVE * pointerBytes) !== 0 || index >= u32(passes))
    {
        return host();
    }
    const table = ptr(passes + pointerBytes + index * (2 * pointerBytes));
    if (table === 0)
    {
        return host();
    }
    // An expression's input written after its cell was worked out: the cell
    // is worked out again here when the host left it a program, else the call
    // is the host's -- found before anything is written.
    const pairs = table + TABLE_SLOTS * pointerBytes
        + u32(table + TABLE_TRIGGERS * pointerBytes) * pointerBytes;
    const pairsEnd = pairs + u32(table + TABLE_STALE * pointerBytes) * (2 * pointerBytes);
    let pair = pairs;
    while (pair < pairsEnd)
    {
        if (u32(ptr(pair)) > u32(ptr(pair + pointerBytes))
            && u32(ptr(pair + pointerBytes) - CELL_DATE * pointerBytes
                + CELL_PROGRAM * pointerBytes) === 0)
        {
            return host();
        }
        pair += 2 * pointerBytes;
    }
    pair = pairs;
    while (pair < pairsEnd)
    {
        if (u32(ptr(pair)) > u32(ptr(pair + pointerBytes)))
        {
            Evaluate({ u32, i32, f32, f64, setU32, setF32, setF64, controlWord, setControlWord,
                ptr, pointerBytes },
            ptr(pair + pointerBytes) - CELL_DATE * pointerBytes,
            ptr(block + BLOCK_CLOCK * pointerBytes));
        }
        pair += 2 * pointerBytes;
    }
    setU32(block + BLOCK_ACTIVE * pointerBytes,
        u32(passes + 2 * pointerBytes + index * (2 * pointerBytes)));
    setPtr(block + BLOCK_COMMIT * pointerBytes, table);
    const answer = callStd(ptr(block + BLOCK_WALK * pointerBytes), block, table, 1) >>> 0;
    if (answer !== 0)
    {
        setU32(block + BLOCK_ACTIVE * pointerBytes, 0);
        setPtr(block + BLOCK_COMMIT * pointerBytes, 0);
    }
    return answer;
}

/**
 * HRESULT EndPass()
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function EndPass({ u32, setU32, ptr, setPtr, host, pointerBytes }, self){
    const block = ptr(self + pointerBytes);
    if (block === 0 || u32(block + BLOCK_ACTIVE * pointerBytes) === 0)
    {
        return host();
    }
    setU32(block + BLOCK_ACTIVE * pointerBytes, 0);
    setPtr(block + BLOCK_COMMIT * pointerBytes, 0);
    return 0;
}

/**
 * HRESULT Begin(UINT *pPasses, DWORD Flags)
 *
 * A technique whose state the flags keep and has no state block yet, made
 * the first time, is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} passesOut @param {u32} flags
 * @returns {u32}
 */
export function Begin({ u32, setU32, ptr, setPtr, callStd, host, pointerBytes },
    self, passesOut, flags)
{
    const block = ptr(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    const technique = ptr(block + BLOCK_TECHNIQUE * pointerBytes);
    if (technique === 0)
    {
        return host();
    }
    const saved = (flags & DONOTSAVESTATE) !== 0 ? 0
        : ptr(technique + TECHNIQUE_SAVED * pointerBytes + (flags & KEEPS) * (pointerBytes / 2));
    if ((flags & DONOTSAVESTATE) === 0 && saved === 0)
    {
        return host();
    }
    const passes = ptr(technique);
    if (passesOut !== 0)
    {
        setU32(passesOut, u32(passes));
    }
    setU32(block + BLOCK_STARTED * pointerBytes, 1);
    setU32(block + BLOCK_FLAGS * pointerBytes, flags);
    setPtr(block + BLOCK_PASSES * pointerBytes, passes);
    if (saved !== 0)
    {
        callStd(ptr(ptr(saved) + CAPTURE * pointerBytes), saved);
    }
    return 0;
}

/**
 * HRESULT End()
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function End({ u32, setU32, ptr, setPtr, callStd, host, pointerBytes }, self){
    const block = ptr(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    if (u32(block + BLOCK_STARTED * pointerBytes) === 0)
    {
        return 0;
    }
    setU32(block + BLOCK_STARTED * pointerBytes, 0);
    setPtr(block + BLOCK_COMMIT * pointerBytes, 0);
    setPtr(block + BLOCK_PASSES * pointerBytes, 0);
    const flags = u32(block + BLOCK_FLAGS * pointerBytes);
    const technique = ptr(block + BLOCK_TECHNIQUE * pointerBytes);
    if ((flags & DONOTSAVESTATE) !== 0 || technique === 0)
    {
        return 0;
    }
    const saved = ptr(technique + TECHNIQUE_SAVED * pointerBytes
        + (flags & KEEPS) * (pointerBytes / 2));
    if (saved !== 0)
    {
        callStd(ptr(ptr(saved) + APPLY * pointerBytes), saved);
    }
    return 0;
}

/**
 * HRESULT SetTechnique(D3DXHANDLE hTechnique)
 *
 * The techniques are a count, then each one's handle and record; a handle
 * not among them is the host's to refuse.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} handle
 * @returns {u32}
 */
export function SetTechnique({ u32, ptr, setPtr, host, pointerBytes }, self, handle){
    const block = ptr(self + pointerBytes);
    if (block === 0 || handle === 0)
    {
        return host();
    }
    const techniques = ptr(block + BLOCK_TECHNIQUES * pointerBytes);
    if (techniques === 0)
    {
        return host();
    }
    const count = u32(techniques);
    /** @type {u32} */
    let found = 0;
    for (let i = 0; i < (count | 0); i++)
    {
        if (ptr(techniques + pointerBytes + i * (2 * pointerBytes)) === handle)
        {
            found = u32(techniques + 2 * pointerBytes + i * (2 * pointerBytes));
        }
    }
    if (found === 0)
    {
        return host();
    }
    setPtr(block + BLOCK_TECHNIQUE * pointerBytes, found);
    if (u32(block + BLOCK_STARTED * pointerBytes) !== 0)
    {
        setPtr(block + BLOCK_PASSES * pointerBytes, ptr(found));
    }
    return 0;
}

/**
 * D3DXHANDLE GetTechnique(UINT Index)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} index
 * @returns {u32}
 */
export function GetTechnique({ u32, ptr, host, pointerBytes }, self, index){
    const block = ptr(self + pointerBytes);
    if (block === 0)
    {
        return host();
    }
    const techniques = ptr(block + BLOCK_TECHNIQUES * pointerBytes);
    if (techniques === 0)
    {
        return host();
    }
    return index < u32(techniques)
        ? u32(techniques + pointerBytes + index * (2 * pointerBytes)) : 0;
}

/**
 * Sets a pass's states from its table: every entry when `all`, else those
 * whose parameter changed since the pass was last applied; then dates it.
 * The last setter's answer that was not D3D_OK is the answer.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} block @param {ptr} table @param {u32} all
 * @returns {u32}
 */
export function Walk({ u32, setU32, f32, setF32, ptr, callStd, pointerBytes },
    block, table, all)
{
    const applied = u32(ptr(table + TABLE_APPLIED * pointerBytes));
    const triggers = u32(table + TABLE_TRIGGERS * pointerBytes);
    const device = ptr(table);
    const scratch = ptr(table + TABLE_SCRATCH * pointerBytes);
    const clock = ptr(block + BLOCK_CLOCK * pointerBytes);
    const now = u32(clock);
    setU32(clock, (now + 1) | 0);
    let answer = 0;
    let at = table + TABLE_SLOTS * pointerBytes + triggers * pointerBytes
        + u32(table + TABLE_STALE * pointerBytes) * (2 * pointerBytes);
    const end = at + u32(table + TABLE_ENTRIES * pointerBytes) * (ENTRY_SLOTS * pointerBytes);
    while (at < end)
    {
        if (all !== 0 || u32(ptr(at + ENTRY_VERSION * pointerBytes)) > applied)
        {
            const kind = u32(at);
            const fn = ptr(ptr(device) + u32(at + ENTRY_SETTER * pointerBytes) * pointerBytes);
            const data = ptr(at + ENTRY_DATA * pointerBytes);
            if (kind <= 6)
            {
                // Constants: each unit a word of the parameter (the map at `data`), or
                // zero, in the register's type as the host converts it.
                const units = u32(data);
                const words = ptr(data + pointerBytes);
                for (let i = 0; i < (units | 0); i++)
                {
                    const from = u32(data + 2 * pointerBytes + i * 4) | 0;
                    const at4 = scratch + i * 4;
                    const word = from < 0 ? 0 : u32(words + from * 4);
                    if (from >= 0 && kind === 4)
                    {
                        setF32(at4, +(word | 0));
                    }
                    else if (from >= 0 && kind === 6)
                    {
                        setU32(at4, Math.trunc(f32(words + from * 4)) | 0);
                    }
                    else
                    {
                        setU32(at4, from < 0 ? 0 : kind === 2 ? (word !== 0 ? 1 : 0)
                            : kind === 3 ? ((word & 0x7fffffff) !== 0 ? 1 : 0)
                                : kind === 5 ? (word !== 0 ? 0x3f800000 : 0) : word);
                    }
                }
                const result = callStd(fn, device,
                    u32(at + ENTRY_FIRST * pointerBytes), scratch,
                    u32(at + ENTRY_SECOND * pointerBytes));
                if (result !== 0)
                {
                    answer = result;
                }
            }
            else if (pointerBytes === 8 && kind === OBJECT)
            {
                const object = ptr(data);
                const result = u32(at + ENTRY_ARITY * pointerBytes) === 1
                    ? callStd(fn, device, object)
                    : callStd(fn, device, u32(at + ENTRY_FIRST * pointerBytes), object);
                if (result !== 0)
                {
                    answer = result;
                }
            }
            else
            {
                // A state: the parameter's word, or an expression that moves the
                // parameter -- through a float register, then the state's own
                // type, as the host's.
                const mode = u32(at + ENTRY_MODE * pointerBytes);
                const word = u32(data);
                const x = kind === 9 ? Math.fround(f32(data))
                    : Math.fround((mode & 2) !== 0 ? (word !== 0 ? 1 : 0) : +(word | 0));
                const value = kind === 7 ? word | 0
                    : (mode & 1) !== 0 ? (x !== 0 ? 1 : 0) : Math.trunc(x) | 0;
                const arity = u32(at + ENTRY_ARITY * pointerBytes);
                const result = arity === 1 ? callStd(fn, device, value)
                    : arity === 2 ? callStd(fn, device, u32(at + ENTRY_FIRST * pointerBytes), value)
                        : callStd(fn, device, u32(at + ENTRY_FIRST * pointerBytes),
                            u32(at + ENTRY_SECOND * pointerBytes), value);
                if (result !== 0)
                {
                    answer = result;
                }
            }
        }
        at += ENTRY_SLOTS * pointerBytes;
    }
    setU32(ptr(table + TABLE_APPLIED * pointerBytes), now);
    return answer >>> 0;
}

/**
 * Works an expression's cell out again (`CELL`, `EXPRESSION` in `effect.js`):
 * its inputs read out of their parameters as the host reads them -- a float,
 * an int or a bool, each a float register's component -- its instructions run
 * a component at a time in doubles, each result stored as a float, and the
 * first output made the state's word and dated, as the host's preshader
 * (`preshader.js`) and `valueOf` do. The host leaves a program only for what
 * this runs exactly: no relative register, no transcendental of the x87's
 * range, one output; under a double control word the x87 rounds as
 * JavaScript does.
 *
 * @guestCode cdecl
 * @param {Evaluating} guest @param {ptr} cell @param {ptr} clock
 */
export function Evaluate({ u32, i32, f32, f64, setU32, setF32, setF64, controlWord,
    setControlWord, ptr, pointerBytes }, cell, clock)
{
    const program = ptr(cell + CELL_PROGRAM * pointerBytes);
    const inputs = u32(program);
    const count = u32(program + PROGRAM_INSTRUCTIONS * pointerBytes);
    const registers = ptr(program + PROGRAM_REGISTERS * pointerBytes);
    const slots = u32(program + PROGRAM_REGISTER_COUNT * pointerBytes);
    // The x87 rounds as JavaScript does under a double control word; SSE's
    // doubles, a 64-bit process's, are JavaScript's as they are.
    const saved = pointerBytes === 4 ? controlWord() : 0;
    if (pointerBytes === 4)
    {
        setControlWord(DOUBLES);
    }
    // A register no input or instruction wrote reads as zero.
    for (let slot = u32(program + PROGRAM_FIRST * pointerBytes) | 0; slot < (slots | 0); slot++)
    {
        setF64(registers + slot * 8, 0);
    }
    let at = program + PROGRAM_SLOTS * pointerBytes;
    for (let i = 0; i < (inputs | 0); i++)
    {
        const data = ptr(at);
        const type = u32(at + pointerBytes);
        const words = u32(at + 2 * pointerBytes);
        const into = registers + u32(at + 3 * pointerBytes) * 8;
        const step = (u32(at + 4 * pointerBytes) * 8) >>> 0;
        for (let c = 0; c < (words | 0); c++)
        {
            /** @type {f64} */
            let v = 0;
            if (type === 0)
            {
                v = f32(data + c * 4);
            }
            else if (type === 1)
            {
                v = +i32(data + c * 4);
            }
            else if (u32(data + c * 4) !== 0)
            {
                v = +1;
            }
            setF64((into + Math.imul(c, step)) >>> 0, Math.fround(v));
        }
        at += INPUT_SLOTS * pointerBytes;
    }
    for (let k = 0; k < (count | 0); k++)
    {
        const op = u32(at);
        const components = u32(at + 2 * pointerBytes);
        const scalar = u32(at + 3 * pointerBytes);
        const first = registers + u32(at + 4 * pointerBytes) * 8;
        const second = registers + u32(at + 5 * pointerBytes) * 8;
        const third = registers + u32(at + 6 * pointerBytes) * 8;
        const out = registers + u32(at + 7 * pointerBytes) * 8;
        if (op === 1280)
        {
            // A dot product of the components, into the first.
            /** @type {f64} */
            let sum = 0;
            for (let j = 0; j < (components | 0); j++)
            {
                sum = sum + f64(scalar !== 0 ? first : first + j * 8) * f64(second + j * 8);
            }
            setF64(out, Math.fround(sum));
        }
        else
        {
            for (let j = 0; j < (components | 0); j++)
            {
                const a = f64(scalar !== 0 ? first : first + j * 8);
                const b = f64(second + j * 8);
                /** @type {f64} */
                let v = a;
                if (op === 257)
                {
                    v = -a;
                }
                else if (op === 259)
                {
                    v = 1 / a;
                }
                else if (op === 260)
                {
                    v = a - Math.floor(a);
                }
                else if (op === 262)
                {
                    v = a === 0 ? +0 : Math.log2(Math.abs(a));
                }
                else if (op === 263)
                {
                    v = 1 / Math.sqrt(Math.abs(a));
                }
                else if (op === 268)
                {
                    v = Math.atan(a);
                }
                else if (op === 512)
                {
                    // Math.min: NaN either way, and of two zeros the negative.
                    v = Number.isNaN(a) || Number.isNaN(b) ? a + b : a < b ? a : b < a ? b
                        : a === 0 && 1 / a < 0 ? a : b;
                }
                else if (op === 513)
                {
                    v = Number.isNaN(a) || Number.isNaN(b) ? a + b : a > b ? a : b > a ? b
                        : a === 0 && 1 / a > 0 ? a : b;
                }
                else if (op === 514)
                {
                    v = +(a < b ? 1 : 0);
                }
                else if (op === 515)
                {
                    v = +(a >= b ? 1 : 0);
                }
                else if (op === 516)
                {
                    v = a + b;
                }
                else if (op === 517)
                {
                    v = a * b;
                }
                else if (op === 518)
                {
                    v = Math.atan2(a, b);
                }
                else if (op === 520)
                {
                    v = +0;
                }
                else if (op === 768)
                {
                    v = a >= 0 ? b : f64(third + j * 8);
                }
                setF64(out + j * 8, Math.fround(v));
            }
        }
        at += INSTRUCTION_SLOTS * pointerBytes;
    }
    // The first output as the state takes it (`valueOf`, `shaped`).
    const x = f64(registers + u32(program + PROGRAM_RESULT * pointerBytes) * 8);
    const mode = u32(program + PROGRAM_MODE * pointerBytes);
    if (mode === 0)
    {
        setF32(cell, x);
    }
    else if (mode === 1)
    {
        setU32(cell, x !== 0 ? 0x3f800000 : 0);
    }
    else if (mode === 2)
    {
        setF32(cell, +(x | 0));
    }
    else if (mode === 3)
    {
        setU32(cell, x !== 0 ? 1 : 0);
    }
    else if (mode === 4)
    {
        setU32(cell, x | 0);
    }
    else
    {
        setU32(cell, Math.fround(x) >>> 0);
    }
    setU32(cell + CELL_DATE * pointerBytes, (u32(clock) - 1) | 0);
    if (pointerBytes === 4)
    {
        setControlWord(saved);
    }
}
