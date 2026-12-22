/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which locals of a finished wasm function may still be read, at places its emitter marked:
 * the module decoded, and a backward flow over every way its control takes (blocks, loops
 * to a fixed point, `br_table`, both arms of an `if`; a call comes back to the next
 * instruction). An instruction it does not know is an error, never skipped.
 */

/** @typedef {{ op: number, value?: number, targets?: number[] }} Op */

/** @param {Uint8Array} wasm @returns {{ locals: number, ops: Op[] }[]} */
export function decodeFunctions(wasm){
    let at = 8;
    const unsigned = ()=>{
        let value = 0;
        for (let scale = 1; ; scale *= 128)
        {
            const byte = wasm[at++];
            value += (byte & 127) * scale;
            if (byte < 128)
            {
                return value;
            }
        }
    };
    /** An i32 constant's value, or an i64's low half. */
    const signed = ()=>{
        let value = 0;
        let shift = 0;
        for (;;)
        {
            const byte = wasm[at++];
            if (shift < 32)
            {
                value |= (byte & 127) << shift;
            }
            shift += 7;
            if (byte < 128)
            {
                return shift < 32 && byte & 64 ? value | -1 << shift : value;
            }
        }
    };
    const memarg = ()=>{
        if (unsigned() & 64)
        {
            unsigned();
        }
        unsigned();
    };
    /** @returns {Op} */
    const next = ()=>{
        const op = wasm[at++];
        if (op >= 0x02 && op <= 0x04)
        {
            signed();
            return { op };
        }
        if (op === 0x0e)
        {
            return { op, targets: Array.from({ length: unsigned() + 1 }, unsigned) };
        }
        if (op === 0x0c || op === 0x0d || op === 0x10 || op === 0x12
            || op >= 0x20 && op <= 0x24)
        {
            return { op, value: unsigned() };
        }
        if (op === 0x41 || op === 0x42)
        {
            return { op, value: signed() };
        }
        if (op === 0x11 || op === 0x13)
        {
            unsigned();
            unsigned();
        }
        else if (op >= 0x28 && op <= 0x3e)
        {
            memarg();
        }
        else if (op === 0x43 || op === 0x44)
        {
            at += op === 0x43 ? 4 : 8;
        }
        else if (op === 0xfc)
        {
            const sub = unsigned();
            if (sub > 7 && sub !== 10 && sub !== 11)
            {
                throw new Error(`wasm-liveness: 0xfc ${sub}`);
            }
            at += sub === 10 ? 2 : sub === 11 ? 1 : 0;
        }
        else if (op === 0xfd)
        {
            const sub = unsigned();
            if (sub <= 11 || sub >= 84 && sub <= 93)
            {
                memarg();
                at += sub >= 84 && sub <= 91 ? 1 : 0;
            }
            at += sub === 12 || sub === 13 ? 16 : sub >= 21 && sub <= 34 ? 1 : 0;
        }
        else if (op === 0xfe)
        {
            if (unsigned() === 3)
            {
                at++;
            }
            else
            {
                memarg();
            }
        }
        else if (!(op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a
            || op === 0x1b || op >= 0x45 && op <= 0xc4))
        {
            throw new Error(`wasm-liveness: opcode ${op.toString(16)} at ${at - 1}`);
        }
        return { op };
    };
    /** @type {number[]} */
    const parameters = [];
    /** @type {number[]} */
    const typeOf = [];
    const functions = [];
    while (at < wasm.length)
    {
        const id = wasm[at++];
        const size = unsigned();
        const end = at + size;
        if (id === 1)
        {
            for (let left = unsigned(); left > 0; left--)
            {
                at++;
                const count = unsigned();
                parameters.push(count);
                at += count;
                const results = unsigned();
                at += results;
            }
        }
        else if (id === 3)
        {
            for (let left = unsigned(); left > 0; left--)
            {
                typeOf.push(unsigned());
            }
        }
        else if (id === 10)
        {
            const count = unsigned();
            for (let f = 0; f < count; f++)
            {
                unsigned();
                let locals = parameters[typeOf[f]];
                for (let runs = unsigned(); runs > 0; runs--)
                {
                    locals += unsigned();
                    at++;
                }
                const ops = [];
                for (let depth = 1; depth > 0;)
                {
                    const one = next();
                    ops.push(one);
                    depth += one.op >= 0x02 && one.op <= 0x04 ? 1 : one.op === 0x0b ? -1 : 0;
                }
                functions.push({ locals, ops });
            }
        }
        at = end;
    }
    return functions;
}

/**
 * The marks (`i32.const mark; drop; i32.const local; drop`) of one function, and those
 * whose local some way on from there reads before writing it.
 *
 * @param {{ locals: number, ops: Op[] }} code @param {number} mark
 * @returns {{ marks: number, read: { at: number, local: number }[] }}
 */
export function readAfterMarks({ locals, ops }, mark){
    /** By a control's start its `else` or -1; by an `end` its control's start. */
    const elseOf = new Int32Array(ops.length).fill(-1);
    const startOf = new Int32Array(ops.length).fill(-1);
    /** @type {number[]} */
    const open = [];
    const marks = new Map();
    ops.forEach(({ op, value }, i)=>{
        if (op >= 0x02 && op <= 0x04)
        {
            open.push(i);
        }
        else if (op === 0x05)
        {
            elseOf[open[open.length - 1]] = i;
        }
        else if (op === 0x0b && open.length > 0)
        {
            startOf[i] = /** @type {number} */ (open.pop());
        }
        else if (op === 0x41 && value === mark)
        {
            marks.set(i, ops[i + 2].value);
        }
    });
    if (marks.size === 0)
    {
        return { marks: 0, read: [] };
    }
    const words = locals + 31 >>> 5;
    const empty = new Uint32Array(words);
    /** What is live at each loop's head, grown until nothing changes. */
    const heads = new Map();
    /** @type {{ at: number, local: number }[]} */
    let read = [];
    for (let changed = true; changed;)
    {
        changed = false;
        read = [];
        const live = new Uint32Array(words);
        const add = (/** @type {Uint32Array} */ more)=>more.forEach((bits, w)=>{
            live[w] |= bits;
        });
        /** Innermost last: what is live where a branch to each control goes, and past it. */
        const labels = [{ target: empty, after: empty, other: empty }];
        const to = (/** @type {number} */ depth)=>labels[labels.length - 1 - depth].target;
        for (let i = ops.length - 1; i >= 0; i--)
        {
            const { op, value = 0, targets } = ops[i];
            const word = value >>> 5;
            const bit = 1 << (value & 31);
            switch (op)
            {
                case 0x0b:
                    if (startOf[i] >= 0)
                    {
                        const after = live.slice();
                        labels.push({ target: ops[startOf[i]].op === 0x03
                            ? heads.get(startOf[i]) ?? empty : after, after, other: after });
                    }
                    break;
                case 0x05:
                {
                    const control = labels[labels.length - 1];
                    control.other = live.slice();
                    live.set(control.after);
                    break;
                }
                case 0x04:
                    add(/** @type {{ other: Uint32Array }} */ (labels.pop()).other);
                    break;
                case 0x03:
                {
                    labels.pop();
                    const head = heads.get(i) ?? empty;
                    if (live.some((bits, w)=>(bits & ~head[w]) !== 0))
                    {
                        add(head);
                        heads.set(i, live.slice());
                        changed = true;
                    }
                    break;
                }
                case 0x02:
                    labels.pop();
                    break;
                case 0x0c:
                    live.set(to(value));
                    break;
                case 0x0d:
                    add(to(value));
                    break;
                case 0x0e:
                    live.fill(0);
                    /** @type {number[]} */ (targets).forEach(depth=>add(to(depth)));
                    break;
                case 0x00: case 0x0f: case 0x12: case 0x13:
                    live.fill(0);
                    break;
                case 0x20:
                    live[word] |= bit;
                    break;
                case 0x21: case 0x22:
                    live[word] &= ~bit;
                    break;
                default:
                    if (marks.has(i))
                    {
                        const local = marks.get(i);
                        if (live[local >>> 5] & 1 << (local & 31))
                        {
                            read.push({ at: i, local });
                        }
                    }
            }
        }
    }
    return { marks: marks.size, read };
}

/**
 * `readAfterMarks` over every function of a module.
 * @param {Uint8Array} wasm @param {number} mark
 */
export function readAfterMarksIn(wasm, mark){
    const each = decodeFunctions(wasm).map(code=>readAfterMarks(code, mark));
    return { marks: each.reduce((sum, one)=>sum + one.marks, 0),
        read: each.flatMap(one=>one.read) };
}
