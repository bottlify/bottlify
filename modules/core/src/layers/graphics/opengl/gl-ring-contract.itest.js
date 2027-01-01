/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The OpenGL command ring's contract, as a gate: a call a routine takes into
 * the calling thread's context's ring in the guest must leave the context
 * exactly as the same call made through its export at once would. A GL call
 * that is an error does not fail, it sets the error flag, so the flag
 * `glGetError` answers next is part of what the call leaves -- and so is a
 * call inside glBegin/glEnd that is an error there, and one made with no
 * context current, which does nothing.
 *
 * Every case is made twice, on two libraries over the same guest memory: on
 * one through the export's handler, as a program gets it with no routine in
 * front of it; on the other by the routine the seam places, run by the real
 * processor with the calling thread's TEB behind `fs:` -- and, where the
 * routine leaves the call to its trap, through the handler with the words
 * the trap finds on the stack. Then the error flag is read through the
 * export on each, and every piece of state a getter reaches is read off each
 * context and compared.
 *
 * The table names every call the ring carries, so a call added to it without
 * its cases here fails too.
 * A new road to a program's parameters needs a case of its own in `BETWEEN`: seeded programs
 * alone let four broken rules of `routines/repeat.js` pass.
 */

import { glGetError } from '../seam/gl-inguest.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { createCorkHost } from '../../cpu/internal/cork-host.js';
import { runToHalt } from '../../cpu/internal/halt.fixture.js';
import * as cork from '../../../../../cork/src/index.js';
import { TEB64_GL_CONTEXT, TEB_GL_CONTEXT } from '../seam/routines/assemble.js';
import { glCommandCode } from '../seam/routines/gl-command.js';
import { GL_SIGNATURES } from './registry.js';
import { FLAG_SLOW_PATH, GL_BLOCK, GL_DOUBT, GL_RECORD_BYTES as MOST, SHADOW }
    from '../seam/block.js';
import { pointThread } from '../seam/shadow.js';
import { isDraw, whyLeft } from './draws-left.js';
import { GL_CALLS, GL_COMMANDS } from './commands.js';
import { OTHER_NAMES, PROOFS } from './proofs.js';
import { createOpengl } from './exports.js';
import { GL } from './constants.js';
import { roomy } from '../../cache/testing.fixture.js';
import { testAccount } from '../../cpu/testing.fixture.js';
import { portOver, portThrough } from '../../memory/pointers.fixture.js';
import { glRun } from './run.fixture.js';
import { loadGuestCode } from '../../../system/guest-code.js';

const PROGRAM = 0x8000;
const TRAP = 0x8e00;
const ROUTINE = 0x9000;
/** Each thread's TEB: the slot its routines find their block in is TEB_GL_CONTEXT on. */
const TEBS = [0x20000, 0x22000];
/** What the call under test points at, and what a setup step does. */
const DATA = 0x30000;
const SETUP = 0x38000;
/** Where a getter answers, one place per library so the two answers can be compared. */
const OUT = [0x3c000, 0x3e000];
/** Where each library makes its rings, a megabyte a context, frames and strings: up to the next. */
const SCRATCH = { direct: 0x100000, ring: 0x600000, end: 0xf00000 };
const STACK = 0x0f0000;
const HDC = 0x900d;
const SIDE = 8;
/** A double-buffered format with depth and stencil, so a clear of either has a buffer to reach. */
const FORMAT = 9;

/** What the callee keeps for its caller, each with a value the routine must give back. */
const KEPT = /** @type {const} */ ([['ebx', 0x0b0b0b0b], ['esi', 0x05050505],
    ['edi', 0x0d0d0d0d], ['ebp', 0x0e0e0e0e]]);

/** The calls a routine knows for no error by its block, the first time as any other. */
const KNOWN_GOOD = new Set(['glActiveTexture', 'glActiveTextureARB']);

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** @param {bigint} value */
const u64 = value=>new Uint8Array(new BigUint64Array([value]).buffer);

const bits = new DataView(new ArrayBuffer(8));
/** A float's dword. @param {number} value */
const f = value=>{
    bits.setFloat32(0, value, true);
    return bits.getUint32(0, true);
};
/** A double's two dwords, low first. @param {number} value @returns {[number, number]} */
const d = value=>{
    bits.setFloat64(0, value, true);
    return [bits.getUint32(0, true), bits.getUint32(4, true)];
};
/** @param {number[]} values  floats as their dwords */
const floats = values=>values.map(f);

/**
 * One call under test: its arguments -- 'data' is the address of `data`,
 * dwords or bytes -- the steps made through the exports first, on both
 * libraries alike, and what the error flag must then answer. `inside` makes
 * it between glBegin and glEnd, `current: false` with no context current; `judged`: a value
 * its routine does not keep decides, so it is in doubt each time.
 *
 * @typedef {{ label: string, args: (number | 'data')[], data?: number[] | Uint8Array,
 *     before?: (gl: Gl) => void, error?: number, inside?: boolean, current?: boolean,
 *     judged?: boolean }} Case
 */

/**
 * A setup step, made through an export's handler: the words it pops, and
 * `put` the address of bytes or dwords it is given.
 *
 * @typedef {{ (name: string, ...args: number[]): number,
 *     put: (data: number[] | Uint8Array) => number }} Gl
 */

/** @typedef {Record<string, { argBytes?: number, sig?: string, handler: (args: number[]) => any }>} Table */

/** The width of the process whose routines are run: `gl-ring-contract-64.itest.js` asks for 64. */
const BITS = process.env.BOTTLIFY_GL_RING_BITS === '64' ? 64 : 32;
await loadGuestCode(BITS);
/** What the upper half of an argument of 32 bits holds: anything, as a compiler leaves it. */
const JUNK = 0xdeadbeefn << 32n;
/** The first four arguments' registers in a 64-bit process, and what a callee keeps there. */
const PASSED = /** @type {const} */ (['rcx', 'rdx', 'r8', 'r9']);
const KEPT64 = /** @type {const} */ (['rbx', 'rsi', 'rdi', 'rbp', 'r12', 'r13', 'r14', 'r15']);

/**
 * A call's arguments as a 64-bit program passes them: a slot each, of the dwords a 32-bit one
 * pushes.
 *
 * @param {string} name @param {number[]} args
 * @param {number} [wide]  the one that is past 4 GiB
 * @returns {{ letter: string, value: bigint }[]}
 */
const slotsOf = (name, args, wide = -1)=>{
    let word = 0;
    return [...GL_SIGNATURES[name].split(':')[1]].map((letter, slot)=>{
        const low = BigInt(args[word++] >>> 0);
        return { letter, value: letter === 'd' || letter === 'l' ? low | BigInt(args[word++] >>> 0)
            << 32n : slot === wide ? low | 1n << 32n
            : letter === 'p' || letter === 'z' ? low : low | JUNK };
    });
};

/**
 * The processor, with every unbroken routine's trap a `hlt`, and the two
 * threads' TEBs.
 */
const machine = ()=>{
    const host = createCorkHost({ memoryBudget: testAccount(),
        memorySize: 16 * 1024 * 1024, trapPort: 0xb077, entryVector: 0x7000,
        initialStack: STACK, engine: cork, cork: { sliceMs: Infinity },
        ...BITS === 64 ? { bits: /** @type {64} */ (64) } : {},
    });
    host.writePhysical(TRAP, new Uint8Array([0xf4]));
    host.writePhysical(0x7000, new Uint8Array(u32(PROGRAM)));
    const layout = host.blockLayout();
    const block = host.block();
    const state = new DataView(block.buffer, block.byteOffset, block.byteLength);
    /** @param {number} at */
    const read = at=>{
        const bytes = host.readPhysical(at, 4);
        return (bytes[0] | bytes[1] << 8 | bytes[2] << 16 | bytes[3] << 24) >>> 0;
    };
    /** @type {Map<string, Uint8Array>} */
    const routines = new Map();
    /**
     * The same of a 64-bit process's: four arguments in registers, a float's an XMM's, the rest
     * past the home space, the thread's TEB behind GS.
     *
     * @param {string} name @param {number[]} args @param {number} thread
     * @param {number} [wide]  as `slotsOf`'s
     * @returns {number[] | null}
     */
    const run64 = (name, args, thread, wide)=>{
        const slots = slotsOf(name, args, wide);
        const top = STACK - 0x100;
        host.writePhysical(PROGRAM, new Uint8Array([0xe8, ...u32(ROUTINE - (PROGRAM + 5) | 0),
            0xf4]));
        host.writePhysical(top - 0x40, new Uint8Array(0x100).fill(0xcc));
        // The word a routine reads there is the one the libraries write where a 32-bit TEB has it.
        state.setUint32(layout.gsBase, TEBS[thread] - TEB64_GL_CONTEXT + TEB_GL_CONTEXT, true);
        state.setUint32(layout.gsBase + 4, 0, true);
        PASSED.forEach(register=>host.writeReg64(register, 0x1111111122222222n));
        slots.forEach(({ letter, value }, slot)=>{
            const halves = u64(value);
            if (slot >= PASSED.length)
            {
                host.writePhysical(top + 8 * slot, halves);
            }
            else if (letter === 'f' || letter === 'd')
            {
                host.writeXmm(slot, [...new Uint32Array(halves.buffer), 0x33333333, 0x44444444]);
            }
            else
            {
                host.writeReg64(PASSED[slot], value);
            }
        });
        KEPT64.forEach((register, k)=>host.writeReg64(register, 0x0b0b0b0b00000000n + BigInt(k)));
        host.writeReg64('rip', BigInt(PROGRAM));
        host.writeReg64('rsp', BigInt(top));
        runToHalt(host);
        KEPT64.forEach((register, k)=>assert.equal(host.readReg64(register),
            0x0b0b0b0b00000000n + BigInt(k), `${name} keeps ${register}`));
        if (Number(host.readReg64('rip')) === TRAP + 1)
        {
            assert.equal(Number(host.readReg64('rsp')), top - 8,
                `${name} leaves its trap the frame it was called with`);
            // As it came: a register each, whole.
            slots.forEach(({ letter, value }, slot)=>{
                const found = slot >= PASSED.length
                    ? new BigUint64Array(host.readPhysical(top + 8 * slot, 8).slice().buffer)[0]
                    : letter === 'f' || letter === 'd'
                        ? new BigUint64Array(new Uint32Array(host.readXmm(slot)).buffer)[0]
                        : host.readReg64(PASSED[slot]);
                assert.equal(found, value, `${name} leaves its trap argument ${slot}`);
            });
            return args;
        }
        assert.equal(Number(host.readReg64('rip')), PROGRAM + 6, `${name} returned`);
        assert.equal(Number(host.readReg64('rsp')), top, `${name} gave the stack back`);
        return null;
    };
    /**
     * Runs the routine the seam places for `name` on `thread`, with `args`
     * pushed as a program pushes them: the words the trap found on the stack
     * when the routine left the call to it, or null when it took the call.
     *
     * @param {string} name @param {number[]} args @param {number} thread
     * @param {number} [wide]  a 64-bit process's argument past 4 GiB
     * @returns {number[] | null}
     */
    const run = (name, args, thread, wide = -1)=>{
        let routine = routines.get(name);
        if (!routine)
        {
            routine = glCommandCode(ROUTINE, TRAP, name, BITS);
            routines.set(name, routine);
        }
        host.writePhysical(ROUTINE, routine);
        if (BITS === 64)
        {
            return run64(name, args, thread, wide);
        }
        /** @type {number[]} */
        const code = [];
        for (const value of [...args].reverse())
        {
            code.push(0x68, ...u32(value));
        }
        code.push(0xe8, ...u32((ROUTINE - (PROGRAM + code.length + 5)) | 0), 0xf4);
        host.writePhysical(PROGRAM, new Uint8Array(code));
        state.setUint32(layout.fsBase, TEBS[thread], true);
        for (const [register, value] of KEPT)
        {
            host.writeReg32(register, value);
        }
        host.writeReg32('eip', PROGRAM);
        host.writeReg32('esp', STACK);
        runToHalt(host);
        for (const [register, value] of KEPT)
        {
            assert.equal(host.readReg32(register) >>> 0, value, `${name} keeps ${register}`);
        }
        if (host.readReg32('eip') === TRAP + 1)
        {
            const esp = host.readReg32('esp') >>> 0;
            assert.equal(esp, STACK - 4 * args.length - 4,
                `${name} leaves its trap the frame it was called with`);
            return args.map((unused, i)=>read(esp + 4 + 4 * i));
        }
        assert.equal(host.readReg32('eip'), PROGRAM + code.length, `${name} returned`);
        assert.equal(host.readReg32('esp') >>> 0, STACK, `${name} popped what its export pops`);
        return null;
    };
    return { host, run };
};

/**
 * The two libraries over one machine's memory: `direct` with no TEB, so
 * nothing places a block for a routine and every call is its handler's, and
 * `ring` whose contexts the routines write -- the TEB the calling thread
 * runs on, as the bridge reports it. `thread` is the calling thread on both.
 *
 * @param {ReturnType<typeof machine>} processor
 */
const pair = processor=>{
    const { host } = processor;
    /** @type {{ thread: number }} */
    const calling = { thread: 0 };
    /**
     * @param {number} from  where its scratch starts
     * @param {boolean} routines
     */
    const library = (from, routines)=>{
        let next = from;
        /** The spans made, by where, and those given back, by size. @type {Map<number, number>} */
        const sizes = new Map();
        /** @type {Map<number, number[]>} */
        const freed = new Map();
        /** @type {string[]} */
        const divergences = [];
        const opengl = createOpengl({
            run: glRun,
            verifyBlock: true,
            guest: portThrough((at, length)=>host.readPhysical(at >>> 0, length),
                (at, bytes)=>host.writePhysical(at >>> 0, bytes)),
            holds: roomy.api.hold,
            screen: ()=>({ width: SIDE, height: SIDE }),
            currentThread: ()=>calling.thread + 1,
            currentTeb: routines ? ()=>TEBS[calling.thread] : undefined,
            scratch: {
                allocate: bytes=>{
                    const size = (bytes + 0xfff) & ~0xfff;
                    const again = freed.get(size)?.pop();
                    if (again !== undefined)
                    {
                        return again;
                    }
                    const at = next;
                    next += size;
                    sizes.set(at, size);
                    assert.ok(next <= (routines ? SCRATCH.end : SCRATCH.ring),
                        'the scratch holds what is made');
                    return at;
                },
                free: at=>{
                    const size = /** @type {number} */ (sizes.get(at));
                    freed.set(size, [...freed.get(size) ?? [], at]);
                },
            },
            divergence: (api, detail)=>divergences.push(detail),
        });
        const table = /** @type {Table} */ (/** @type {unknown} */ (opengl.table));
        let putAt = SETUP;
        /** @type {Gl} */
        const gl = Object.assign((/** @type {string} */ name, /** @type {number[]} */ ...args)=>
            table[name].handler(args.map(arg=>arg >>> 0)), {
            /** @param {number[] | Uint8Array} data */
            put: (/** @type {number[] | Uint8Array} */ data)=>{
                const bytes = data instanceof Uint8Array ? data
                    : new Uint8Array(new Uint32Array(data).buffer);
                const at = putAt;
                host.writePhysical(at, bytes);
                putAt += (bytes.length + 15) & ~15;
                return at;
            },
        });
        return { opengl, table, gl, divergences, reset: ()=>{
            putAt = SETUP;
        } };
    };
    const direct = library(SCRATCH.direct, false);
    const ring = library(SCRATCH.ring, true);
    host.writePhysical(TEBS[0] + TEB_GL_CONTEXT, new Uint8Array(4));
    for (const teb of TEBS)
    {
        // Each block names itself, where its width has it.
        const wide = teb - TEB64_GL_CONTEXT + TEB_GL_CONTEXT;
        host.writePhysical(BITS === 64 ? wide + 0x30 : teb + 0x18,
            BITS === 64 ? u64(BigInt(wide)) : Uint8Array.from(u32(teb)));
    }
    /** Each library's context, current on the first thread. @type {number[]} */
    const handles = [];
    for (const side of [direct, ring])
    {
        assert.equal(side.gl('wglSetPixelFormat', HDC, FORMAT, 0), 1);
        const handle = side.gl('wglCreateContext', HDC);
        assert.notEqual(handle, 0);
        assert.equal(side.gl('wglMakeCurrent', HDC, handle), 1);
        handles.push(handle);
        // Only the ring's side places a block where the routines look for one.
        const slot = /** @type {Uint8Array} */ (host.readPhysical(TEBS[0] + TEB_GL_CONTEXT, 4));
        assert.equal(slot.some(byte=>byte !== 0), side === ring);
    }
    return { direct, ring, calling, handles };
};

/** Every GL enumerant there is, each once: what a getter is asked over. */
const ENUMS = [...new Set(Object.values(GL).map(value=>value >>> 0))].sort((a, b)=>a - b);

/**
 * Everything of a context a program can read, read through its getters -- an
 * error a query raises cleared and kept as part of it -- in an order both
 * contexts are read in alike: the queries, the capabilities and the pointers;
 * per texture unit the environment, generation and the bound texture's
 * parameters; the generic attributes, the program parameters, the bound
 * buffers' bytes, the picture, and the matrix stacks popped to the bottom.
 *
 * @param {any} context
 * @returns {unknown[]}
 */
function snapshot(context){
    /** @type {unknown[]} */
    const out = [];
    /** @param {string} what @param {unknown} value */
    const keep = (what, value)=>{
        const error = context.glGetError();
        out.push([what, ArrayBuffer.isView(value) ? [.../** @type {any} */ (value)] : value,
            error]);
    };
    for (const query of ENUMS)
    {
        keep(`float ${query}`, context.glGetFloatv(query));
        keep(`enabled ${query}`, context.glIsEnabled(query));
        keep(`pointer ${query}`, context.glGetPointerv(query));
    }
    for (let unit = 0; unit < 4; unit++)
    {
        context.glActiveTextureARB(GL.TEXTURE0 + unit);
        context.glClientActiveTextureARB(GL.TEXTURE0 + unit);
        for (const query of ENUMS)
        {
            keep(`unit ${unit} ${query}`, context.glGetFloatv(query));
            keep(`unit ${unit} pointer ${query}`, context.glGetPointerv(query));
            keep(`env ${unit} ${query}`, context.glGetTexEnvfv(GL.TEXTURE_ENV, query));
            keep(`parameter ${unit} ${query}`, context.glGetTexParameterfv(GL.TEXTURE_2D, query));
        }
        for (const coord of [GL.S, GL.T, GL.R, GL.Q])
        {
            for (const parameter of [GL.TEXTURE_GEN_MODE, GL.OBJECT_PLANE, GL.EYE_PLANE])
            {
                keep(`gen ${unit} ${coord} ${parameter}`, context.glGetTexGenfv(coord, parameter));
            }
        }
    }
    const attributes = [GL.VERTEX_ATTRIB_ARRAY_ENABLED_ARB, GL.VERTEX_ATTRIB_ARRAY_SIZE_ARB,
        GL.VERTEX_ATTRIB_ARRAY_STRIDE_ARB, GL.VERTEX_ATTRIB_ARRAY_TYPE_ARB,
        GL.VERTEX_ATTRIB_ARRAY_NORMALIZED_ARB, GL.CURRENT_VERTEX_ATTRIB_ARB];
    for (let index = 0; index < 17; index++)
    {
        for (const parameter of attributes)
        {
            keep(`attribute ${index} ${parameter}`,
                context.glGetVertexAttribfvARB(index, parameter));
        }
        keep(`attribute ${index} pointer`, context.glGetVertexAttribPointervARB(index,
            GL.VERTEX_ATTRIB_ARRAY_POINTER_ARB));
    }
    for (const target of [GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB])
    {
        for (let index = 0; index < 257; index++)
        {
            keep(`env ${target} ${index}`, context.glGetProgramEnvParameterfvARB(target, index));
            keep(`local ${target} ${index}`,
                context.glGetProgramLocalParameterfvARB(target, index));
        }
    }
    for (const target of [GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER])
    {
        for (const parameter of [GL.BUFFER_SIZE, GL.BUFFER_USAGE, GL.BUFFER_MAPPED])
        {
            keep(`buffer ${target} ${parameter}`,
                context.glGetBufferParameterivARB(target, parameter));
        }
        const size = context.glGetBufferParameterivARB(target, GL.BUFFER_SIZE)?.[0] ?? 0;
        context.glGetError();
        keep(`buffer ${target} bytes`, context.glGetBufferSubDataARB(target, 0, size));
    }
    // The program in use's uniforms, location by location.
    const program = context.glGetIntegerv(GL.CURRENT_PROGRAM)?.[0] ?? 0;
    if (program !== 0)
    {
        for (let location = 0; location < 32; location++)
        {
            keep(`uniform ${location}`, context.getUniform(program, location));
        }
    }
    keep('debug groups open', context.glGetIntegerv(0x826d));
    keep('a buffer\'s label', context.glGetObjectLabel(0x82e0, 1));
    keep('messages logged', JSON.stringify(context.glGetDebugMessageLog(64, null)));
    keep('colour', context.glReadPixels(0, 0, SIDE, SIDE, GL.RGBA, GL.UNSIGNED_BYTE));
    keep('depth', context.glReadPixels(0, 0, SIDE, SIDE, GL.DEPTH_COMPONENT, GL.FLOAT));
    keep('stencil', context.glReadPixels(0, 0, SIDE, SIDE, GL.STENCIL_INDEX, GL.UNSIGNED_BYTE));
    keep('surface', context.framebuffer.bytes);
    keep('surface depth', context.framebuffer.depth);
    context.glActiveTextureARB(GL.TEXTURE0);
    for (const [mode, query] of [[GL.MODELVIEW, GL.MODELVIEW_MATRIX],
        [GL.PROJECTION, GL.PROJECTION_MATRIX], [GL.TEXTURE, GL.TEXTURE_MATRIX]])
    {
        context.glMatrixMode(mode);
        for (let depth = 0; depth < 40; depth++)
        {
            keep(`stack ${mode} ${depth}`, context.glGetFloatv(query));
            context.glPopMatrix();
            if (context.glGetError() !== GL.NO_ERROR)
            {
                break;
            }
        }
    }
    return out;
}

/**
 * The calls GL takes between glBegin and glEnd, of the ones the ring carries:
 * any other there is GL_INVALID_OPERATION. The client side's -- arrays,
 * buffers -- are only compared: the specification leaves it open whether one
 * made there is an error.
 */
const INSIDE_TAKEN = new RegExp('^gl(Materialfv|Vertex[234]f|Color[34]u?[bf]|TexCoord2f'
    + '|MultiTexCoord[234]f|Normal3f|End$)');
const CLIENT_SIDE =
    /^gl(.*Pointer|.*ClientState|ClientActiveTexture|.*VertexAttribArray|Buffer|BindBuffer)/;

/**
 * Makes every case of every call on a fresh pair of contexts, and says which
 * left the two contexts different.
 *
 * @param {Record<string, Case[]>} table
 * @returns {{ wrong: string[], taken: Set<string> }}
 */
function gate(table){
    const processor = machine();
    /** @type {string[]} */
    const wrong = [];
    /** @type {Set<string>} */
    const taken = new Set();
    for (const [name, cases] of Object.entries(table))
    {
        const first = cases[0];
        const all = [
            ...cases,
            // Every call between glBegin and glEnd, and with no context current.
            { ...first, label: `${first.label}, inside glBegin/glEnd`, inside: true,
                error: name === 'glEnd' ? GL.NO_ERROR : INSIDE_TAKEN.test(name)
                    ? first.error : CLIENT_SIDE.test(name) ? undefined : GL.INVALID_OPERATION },
            { ...first, label: `${first.label}, with no context current`, current: false,
                error: GL.INVALID_OPERATION },
        ];
        for (const one of all)
        {
            const outcome = once(processor, name, one);
            if (outcome.taken)
            {
                taken.add(name);
            }
            wrong.push(...outcome.wrong);
        }
    }
    return { wrong, taken };
}

/**
 * One case on a fresh pair: what differed, and whether the routine took the
 * call into the ring.
 *
 * @param {ReturnType<typeof machine>} processor @param {string} name @param {Case} one
 * @returns {{ wrong: string[], taken: boolean }}
 */
function once(processor, name, one){
    const { direct, ring, handles } = pair(processor);
    const { label, args, data = [], before, error, inside = false, current = true } = one;
    /** @type {string[]} */
    const wrong = [];
    const where = `${name} (${label})`;
    for (const side of [direct, ring])
    {
        side.reset();
        before?.(side.gl);
        if (inside)
        {
            side.gl('glBegin', GL.TRIANGLES);
        }
        side.gl('glGetError');
        if (!current)
        {
            assert.equal(side.gl('wglMakeCurrent', HDC, 0), 1);
        }
    }
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(new Uint32Array(data).buffer);
    processor.host.writePhysical(DATA, bytes);
    const values = args.map(arg=>(arg === 'data' ? DATA : arg >>> 0));

    direct.table[name].handler(values);
    poison();
    const guest = wordsAt(processor);
    const reason = isDraw(name) ? whyLeft(name, values,
        blockWords(guest, guest.u32(TEBS[0] + TEB_GL_CONTEXT))) : null;
    const trapped = processor.run(name, values, 0);
    if (reason !== null && (reason === 'not known') !== (trapped === null))
    {
        wrong.push(`${where}: ${trapped ? 'left' : 'taken'}, and the reason is ${reason}`);
    }
    if (trapped)
    {
        ring.table[name].handler(trapped);
    }
    // The error flag, read through the export: a host entry, which plays the ring first
    // and writes what a draw's routine checks, which the routines kept as the call left it.
    const kept = drawWords(processor);
    const doubted = doubt(processor);
    const inGuest = errorInGuest(processor);
    const errors = [direct.gl('glGetError'), ring.gl('glGetError')];
    if (inGuest !== null && inGuest !== errors[0])
    {
        wrong.push(`${where}: glGetError ${hex(errors[0])}, and none in the guest`);
    }
    if (trapped === null && errors[1] !== GL.NO_ERROR && doubted === 0)
    {
        wrong.push(`${where}: raised ${hex(errors[1])} and its routine had no doubt`);
    }
    if (trapped === null && errors[1] === GL.NO_ERROR && PROOFS[name].key && !inside
        && !PAIRED.has(name) && !one.judged)
    {
        // Seen, and proved by the answer: made again it is in no doubt.
        const again = processor.run(name, values, 0) === null && doubt(processor);
        if ((doubted === 0 && !KNOWN_GOOD.has(name)) || again !== 0)
        {
            wrong.push(`${where}: in doubt ${doubted !== 0} the first time, ${again !== 0} again`);
        }
        direct.table[name].handler(values);
    }
    if (errors[1] === GL.NO_ERROR && !equal(kept, drawWords(processor)))
    {
        wrong.push(`${where}: the routines kept ${JSON.stringify(kept)} for a draw to check,`
            + ` the host ${JSON.stringify(drawWords(processor))}`);
    }
    if (errors[0] !== errors[1])
    {
        wrong.push(`${where}: glGetError ${hex(errors[0])} made at once, ${hex(errors[1])} `
            + 'through the ring');
    }
    if (error !== undefined && errors[0] !== error)
    {
        wrong.push(`${where}: glGetError ${hex(errors[0])}, not ${hex(error)}`);
    }
    for (const [index, side] of [direct, ring].entries())
    {
        if (inside)
        {
            side.gl('glEnd');
        }
        if (!current)
        {
            assert.equal(side.gl('wglMakeCurrent', HDC, handles[index]), 1);
        }
    }
    const states = [direct, ring].map(side=>side.opengl.withContext(snapshot));
    const differs = states[0]?.findIndex((entry, i)=>!equal(entry, states[1]?.[i])) ?? -1;
    if (differs >= 0)
    {
        wrong.push(`${where}: the contexts differ at ${JSON.stringify(states[0]?.[differs])}`
            + ` against ${JSON.stringify(states[1]?.[differs])}`);
    }
    if (!equal(direct.divergences, ring.divergences))
    {
        wrong.push(`${where}: reported ${JSON.stringify(direct.divergences)} made at once,`
            + ` ${JSON.stringify(ring.divergences)} through the ring`);
    }
    // The pair's contexts go, and the places of their matrices with them.
    for (const [index, side] of [direct, ring].entries())
    {
        side.gl('wglMakeCurrent', HDC, 0);
        side.gl('wglDeleteContext', handles[index]);
    }
    return { wrong, taken: trapped === null };
}

/** The program's memory by its words. @param {ReturnType<typeof machine>} processor */
const wordsAt = processor=>({ u32: (/** @type {number} */ at)=>new DataView(
    processor.host.readPhysical(at, 4).slice().buffer).getUint32(0, true) });

/** A context's block as `whyLeft` takes it. @param {ReturnType<typeof wordsAt>} guest
 * @param {number} block  zero with none */
const blockWords = (guest, block)=>(block === 0 ? null : { at: 0,
    words: Uint32Array.from({ length: SHADOW.SIZE >> 2 }, (_, k)=>guest.u32(block + k * 4)) });

/**
 * What a draw's routine checks in the first thread's block (`GL_BLOCK`), or
 * null with no context current there.
 *
 * @param {ReturnType<typeof machine>} processor
 */
const drawWords = processor=>{
    const word = (/** @type {number} */ at)=>new DataView(processor.host.readPhysical(at, 4)
        .slice().buffer).getUint32(0, true);
    const block = word(TEBS[0] + TEB_GL_CONTEXT);
    return block === 0 ? null : Object.entries(GL_BLOCK).map(([name, at])=>[name,
        word(block + at)]);
};

/**
 * Fills what a run decodes a record's copy through with values no case
 * passes: the scratch outlives a record, and a routine that copied less than
 * its call reads would otherwise be read the rest of an earlier case's data
 * -- which, cases sharing their vectors, is often the very data it left out.
 */
const poison = ()=>{
    const record = new Uint32Array(2 + 1 + 16);
    record.set([GL_COMMANDS.commandSlot('glLoadMatrixf'), record.byteLength, 0]);
    record.fill(f(-1234.5), 3);
    GL_COMMANDS.runCommands({ glLoadMatrixf: ()=>{} }, new Uint8Array(record.buffer), [],
        ()=>{});
};

const equal = isDeepStrictEqual;
/** The calls that made again are errors. */
const PAIRED = new Set(['glBegin', 'glEnd']);

/** The slot of the call in doubt in the first thread's block. @param {ReturnType<typeof machine>} processor */
const doubt = processor=>{
    const word = (/** @type {number} */ at)=>new DataView(processor.host.readPhysical(at, 4)
        .slice().buffer).getUint32(0, true);
    const block = word(TEBS[0] + TEB_GL_CONTEXT);
    return block === 0 ? 0 : word(block + GL_DOUBT.CALL);
};

/** How often the guest answered glGetError itself. */
let answeredInGuest = 0;
/**
 * glGetError as the guest answers it on a thread, or null where it leaves it to the host.
 *
 * @param {ReturnType<typeof machine>} processor @param {number} [on]
 */
const errorInGuest = (processor, on = 0)=>{
    let left = false;
    const answer = glGetError(/** @type {any} */ ({ ...wordsAt(processor), pointerBytes: BITS / 8,
        teb: ()=>TEBS[on] - (BITS === 64 ? TEB64_GL_CONTEXT - TEB_GL_CONTEXT : 0),
        host: ()=>{
            left = true;
            return 0;
        } }));
    answeredInGuest += left ? 0 : 1;
    return left ? null : answer;
};

/** @param {number} value */
const hex = value=>`0x${(value >>> 0).toString(16)}`;

const BAD = 0x1234;
const MATRIX = floats([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]);
const VECTOR = floats([0.25, -0.5, 2, 1]);

/** A buffer object bound to `target` with `size` bytes of its own. @param {number} size */
const buffer = (size = 32, target = GL.ARRAY_BUFFER)=>(/** @type {Gl} */ gl)=>{
    gl('glBindBufferARB', target, 1);
    gl('glBufferDataARB', target, size,
        gl.put(Uint8Array.from({ length: size }, (unused, i)=>i + 100)), GL.STATIC_DRAW);
};

/** A triangle over the whole picture, three positions of three floats. */
const COVER = floats([-1, -1, 0, 3, -1, 0, -1, 3, 0]);

/** Where the case of five names has its priorities. */
const PRIORITIES_AT = DATA + 20;
/** Textures 1 to 3, the first left bound to be read back. @param {Gl} gl */
const prioritized = gl=>{
    for (const name of [3, 2, 1])
    {
        gl('glBindTexture', GL.TEXTURE_2D, name);
    }
};

/**
 * A draw's state: the triangle's positions in a buffer object (`client`: in
 * the program's memory), the vertex array on, a colour, and with `elements`
 * its indices in an element buffer, as shorts.
 *
 * @param {{ client?: boolean, elements?: boolean }} [how]
 */
const drawable = ({ client = false, elements = false } = {})=>(/** @type {Gl} */ gl)=>{
    if (client)
    {
        gl('glVertexPointer', 3, GL.FLOAT, 0, gl.put(COVER));
    }
    else
    {
        gl('glBindBufferARB', GL.ARRAY_BUFFER, 1);
        gl('glBufferDataARB', GL.ARRAY_BUFFER, 36, gl.put(COVER), GL.STATIC_DRAW);
        gl('glVertexPointer', 3, GL.FLOAT, 0, 0);
    }
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glColor4f', ...floats([1, 0.5, 0.25, 1]));
    if (elements)
    {
        gl('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, 2);
        gl('glBufferDataARB', GL.ELEMENT_ARRAY_BUFFER, 6, gl.put(Uint8Array.of(0, 0, 1, 0, 2, 0)),
            GL.STATIC_DRAW);
    }
};

/**
 * Positions `stride` bytes apart in the program's memory, and colours as far apart that begin
 * `colours` bytes past the first.
 *
 * @param {number} stride @param {number} colours
 */
const apart = (stride, colours)=>(/** @type {Gl} */ gl)=>{
    const bytes = new Uint8Array(colours + 304 * stride);
    const view = new DataView(bytes.buffer);
    for (let vertex = 0; vertex < 304; vertex++)
    {
        [[-1, -1, 0], [3, -1, 0], [-1, 3, 0]][vertex % 3].forEach((value, k)=>
            view.setFloat32(vertex * stride + k * 4, value, true));
        view.setUint32(colours + vertex * stride, 0x9e3779b1 * (vertex + 1), true);
    }
    const at = gl.put(bytes);
    gl('glVertexPointer', 3, GL.FLOAT, stride, at);
    gl('glColorPointer', 4, GL.UNSIGNED_BYTE, stride, at + colours);
    gl('glEnableClientState', GL.VERTEX_ARRAY);
    gl('glEnableClientState', GL.COLOR_ARRAY);
};

/** Three indices as shorts, bytes and ints. */
/** Bytes of an image, no two alike. */
const TEXELS = Uint8Array.from({ length: 64 }, (_, k)=>k * 37 & 255);
/** A texture of 4 by 4, bound, and a colour to copy into it. @param {Gl} gl */
const COPIED = gl=>{
    gl('glBindTexture', GL.TEXTURE_2D, 5);
    gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0);
    gl('glClearColor', ...floats([1, 0.5, 0.25, 1]));
    gl('glClear', GL.COLOR_BUFFER_BIT);
};

const SHORTS = Uint8Array.of(0, 0, 1, 0, 2, 0);
const BYTES = Uint8Array.of(0, 1, 2);
/** So many bytes of shorts that name the three vertices in turn. @param {number} bytes */
const cornersOf = bytes=>Uint8Array.from({ length: bytes }, (unused, i)=>SHORTS[i % 6]);
const INTS = [0, 1, 2];

/** @param {number} count */
const pushes = count=>(/** @type {Gl} */ gl)=>{
    for (let i = 0; i < count; i++)
    {
        gl('glPushMatrix');
    }
};

/** A string and its terminator, a letter past it. @param {string} text */
const said = text=>Uint8Array.from([...text].map(letter=>letter.charCodeAt(0)).concat(0, 90));
/** Debug output on: a message goes to the log. @param {Gl} gl */
const heard = gl=>gl('glEnable', 0x92e0);

/** @type {Record<string, Case[]>} */
const CASES = {
    glEnable: [
        { label: 'BLEND', args: [GL.BLEND], error: GL.NO_ERROR },
        { label: 'TEXTURE_2D on the second unit', args: [GL.TEXTURE_2D],
            before: gl=>gl('glActiveTextureARB', GL.TEXTURE1) },
        { label: 'two-sided stencil', args: [GL.STENCIL_TEST_TWO_SIDE_EXT] },
        { label: 'texture generation', args: [GL.TEXTURE_GEN_S] },
        { label: 'a capability there is not', args: [BAD], error: GL.INVALID_ENUM },
        { label: 'an array, which is client state', args: [GL.VERTEX_ARRAY] },
    ],
    glDisable: [
        { label: 'DITHER', args: [GL.DITHER], error: GL.NO_ERROR },
        { label: 'BLEND after it was enabled', args: [GL.BLEND],
            before: gl=>gl('glEnable', GL.BLEND) },
        { label: 'a capability there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glEnableClientState: [
        { label: 'VERTEX_ARRAY', args: [GL.VERTEX_ARRAY], error: GL.NO_ERROR },
        { label: 'TEXTURE_COORD_ARRAY of the second unit', args: [GL.TEXTURE_COORD_ARRAY],
            before: gl=>gl('glClientActiveTextureARB', GL.TEXTURE1) },
        { label: 'a server capability', args: [GL.BLEND], error: GL.INVALID_ENUM },
    ],
    glDisableClientState: [
        { label: 'COLOR_ARRAY after it was enabled', args: [GL.COLOR_ARRAY],
            before: gl=>gl('glEnableClientState', GL.COLOR_ARRAY), error: GL.NO_ERROR },
        { label: 'a server capability', args: [GL.BLEND], error: GL.INVALID_ENUM },
    ],
    glBindTexture: [
        { label: 'a new name', args: [GL.TEXTURE_2D, 5], error: GL.NO_ERROR },
        { label: 'none', args: [GL.TEXTURE_2D, 0], before: gl=>gl('glBindTexture',
            GL.TEXTURE_2D, 5) },
        { label: 'a target there is not', args: [BAD, 5], error: GL.INVALID_ENUM },
        { label: 'a name of another target', args: [GL.TEXTURE_1D, 5],
            before: gl=>gl('glBindTexture', GL.TEXTURE_2D, 5), error: GL.INVALID_OPERATION },
    ],
    glActiveTextureARB: [
        { label: 'the second unit', args: [GL.TEXTURE1], error: GL.NO_ERROR },
        { label: 'the last unit', args: [GL.TEXTURE0 + 3] },
        { label: 'the last image unit', args: [GL.TEXTURE0 + 15] },
        { label: 'past the last image unit', args: [GL.TEXTURE0 + 16], error: GL.INVALID_ENUM },
        { label: 'no unit', args: [0], error: GL.INVALID_ENUM },
    ],
    glClientActiveTextureARB: [
        { label: 'the second unit', args: [GL.TEXTURE1], error: GL.NO_ERROR },
        { label: 'the last coordinate set', args: [GL.TEXTURE0 + 7] },
        { label: 'past the last coordinate set', args: [GL.TEXTURE0 + 8],
            error: GL.INVALID_ENUM },
    ],
    glBindBufferARB: [
        { label: 'an array buffer', args: [GL.ARRAY_BUFFER, 3], error: GL.NO_ERROR },
        { label: 'an index buffer', args: [GL.ELEMENT_ARRAY_BUFFER, 3] },
        { label: 'none', args: [GL.ARRAY_BUFFER, 0], before: buffer() },
        { label: 'a target there is not', args: [BAD, 3], error: GL.INVALID_ENUM },
    ],
    glBindProgramARB: [
        { label: 'a vertex program', args: [GL.VERTEX_PROGRAM_ARB, 1], error: GL.NO_ERROR },
        { label: 'a fragment program', args: [GL.FRAGMENT_PROGRAM_ARB, 2] },
        { label: 'a target there is not', args: [BAD, 1], error: GL.INVALID_ENUM },
        { label: 'a name of the other target', args: [GL.VERTEX_PROGRAM_ARB, 2],
            before: gl=>gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 2),
            error: GL.INVALID_OPERATION },
    ],
    glMatrixMode: [
        { label: 'PROJECTION', args: [GL.PROJECTION], error: GL.NO_ERROR },
        { label: 'TEXTURE', args: [GL.TEXTURE] },
        { label: 'a mode there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glEnableVertexAttribArrayARB: [
        { label: 'the first', args: [0], error: GL.NO_ERROR },
        { label: 'the last', args: [15] },
        { label: 'past the last', args: [16], error: GL.INVALID_VALUE },
    ],
    glDisableVertexAttribArrayARB: [
        { label: 'one enabled', args: [3], before: gl=>gl('glEnableVertexAttribArrayARB', 3),
            error: GL.NO_ERROR },
        { label: 'past the last', args: [16], error: GL.INVALID_VALUE },
    ],
    glActiveStencilFaceEXT: [
        { label: 'BACK', args: [GL.BACK], error: GL.NO_ERROR },
        { label: 'FRONT', args: [GL.FRONT] },
        { label: 'both, which is no face', args: [GL.FRONT_AND_BACK], error: GL.INVALID_ENUM },
    ],
    glPushDebugGroup: [
        { label: 'a name to its end', args: [0x824a, 7, -1, 'data'], data: said('opaque\xe9'),
            before: heard, error: GL.NO_ERROR },
        { label: 'as much of it as told', args: [0x8249, 7, 3, 'data'], data: said('opaque'),
            before: heard, error: GL.NO_ERROR },
        { label: 'an empty one', args: [0x824a, 7, -1, 'data'], data: said(''), before: heard },
        { label: 'none of it', args: [0x824a, 7, 0, 'data'], data: said('opaque'), before: heard },
        { label: 'no debug output', args: [0x824a, 7, -1, 'data'], data: said('opaque') },
        { label: 'a source that is not the program\'s', args: [0x8246, 7, -1, 'data'],
            data: said('opaque'), before: heard, error: GL.INVALID_ENUM },
        { label: 'the longest of a record', args: [0x824a, 7, -1, 'data'],
            data: said('x'.repeat(255)), before: heard },
        { label: 'longer than a record\'s', args: [0x824a, 7, -1, 'data'],
            data: said('x'.repeat(256)), before: heard },
        { label: 'one group too many', args: [0x824a, 7, -1, 'data'], data: said('opaque'),
            before: gl=>{
                for (let open = 1; open < 64; open++)
                {
                    gl('glPushDebugGroup', 0x824a, open, 1, gl.put(said('g')));
                }
            }, error: GL.STACK_OVERFLOW },
    ],
    glPopDebugGroup: [
        { label: 'the one open', args: [], before: gl=>{
            heard(gl);
            gl('glPushDebugGroup', 0x824a, 3, -1, gl.put(said('opaque')));
        }, error: GL.NO_ERROR },
        { label: 'none open', args: [], before: heard, error: GL.STACK_UNDERFLOW },
    ],
    glDebugMessageInsert: [
        { label: 'a marker', args: [0x824a, 0x8268, 9, 0x826b, -1, 'data'], data: said('here'),
            before: heard, error: GL.NO_ERROR },
        { label: 'a severity there is not', args: [0x824a, 0x8268, 9, BAD, 4, 'data'],
            data: said('here'), before: heard, error: GL.INVALID_ENUM },
    ],
    glObjectLabel: [
        { label: 'a buffer\'s', args: [0x82e0, 1, -1, 'data'], data: said('quad'),
            before: buffer(), error: GL.NO_ERROR },
        { label: 'of a name that is none', args: [0x82e0, 77, 4, 'data'], data: said('quad'),
            error: GL.INVALID_VALUE },
        { label: 'of nothing that has one', args: [BAD, 1, -1, 'data'], data: said('quad'),
            error: GL.INVALID_ENUM },
    ],
    glCullFace: [
        { label: 'FRONT', args: [GL.FRONT], error: GL.NO_ERROR },
        { label: 'FRONT_AND_BACK', args: [GL.FRONT_AND_BACK] },
        { label: 'a face there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glFrontFace: [
        { label: 'CW', args: [GL.CW], error: GL.NO_ERROR },
        { label: 'a winding there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glDepthFunc: [
        { label: 'LEQUAL', args: [GL.LEQUAL], error: GL.NO_ERROR },
        { label: 'a function there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glDepthMask: [
        { label: 'off', args: [0], error: GL.NO_ERROR },
        { label: 'on after off', args: [1], before: gl=>gl('glDepthMask', 0) },
        { label: 'a word whose low byte is zero', args: [0x100] },
        { label: 'every bit', args: [0xffffffff] },
    ],
    glColorMask: [
        { label: 'red and blue', args: [1, 0, 1, 0], error: GL.NO_ERROR },
        { label: 'words wider than a byte', args: [0x100, 2, 0xff00, 0xffffffff] },
    ],
    glBlendFunc: [
        { label: 'alpha blending', args: [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA],
            error: GL.NO_ERROR },
        { label: 'a source there is not', args: [BAD, GL.ONE], error: GL.INVALID_ENUM },
        { label: 'a destination there is not', args: [GL.ONE, BAD], error: GL.INVALID_ENUM },
    ],
    glAlphaFunc: [
        { label: 'GREATER a half', args: [GL.GREATER, f(0.5)], error: GL.NO_ERROR },
        { label: 'a reference past one', args: [GL.LESS, f(2)] },
        { label: 'a reference that is no number', args: [GL.LESS, 0x7fc00000] },
        { label: 'a function there is not', args: [BAD, f(0)], error: GL.INVALID_ENUM },
    ],
    glStencilOp: [
        { label: 'keep, replace, incr', args: [GL.KEEP, GL.REPLACE, GL.INCR],
            error: GL.NO_ERROR },
        { label: 'an operation there is not', args: [GL.KEEP, BAD, GL.KEEP],
            error: GL.INVALID_ENUM },
    ],
    glStencilFunc: [
        { label: 'ALWAYS one', args: [GL.ALWAYS, 1, 0xff], error: GL.NO_ERROR },
        { label: 'a negative reference', args: [GL.EQUAL, -1, 0xffffffff] },
        { label: 'a function there is not', args: [BAD, 0, 0], error: GL.INVALID_ENUM },
    ],
    glStencilMask: [
        { label: 'a byte', args: [0xff], error: GL.NO_ERROR },
        { label: 'none', args: [0] },
    ],
    glClearStencil: [
        { label: 'seven', args: [7], error: GL.NO_ERROR },
        { label: 'minus one', args: [-1] },
    ],
    glClearColor: [
        { label: 'a colour', args: floats([0.1, 0.2, 0.3, 0.4]), error: GL.NO_ERROR },
        { label: 'out of range and no number', args: [f(-1), f(2), 0x7fc00000, f(Infinity)] },
    ],
    glClearDepth: [
        { label: 'a half', args: d(0.5), error: GL.NO_ERROR },
        { label: 'past one', args: d(2) },
        { label: 'below zero', args: d(-1) },
    ],
    glDepthRange: [
        { label: 'a quarter to three', args: [...d(0.25), ...d(0.75)], error: GL.NO_ERROR },
        { label: 'out of range', args: [...d(-1), ...d(2)] },
    ],
    glPolygonMode: [
        { label: 'lines on both', args: [GL.FRONT_AND_BACK, GL.LINE], error: GL.NO_ERROR },
        { label: 'points on the back', args: [GL.BACK, GL.POINT] },
        { label: 'a face there is not', args: [BAD, GL.FILL], error: GL.INVALID_ENUM },
        { label: 'a mode there is not', args: [GL.FRONT, BAD], error: GL.INVALID_ENUM },
    ],
    glPolygonOffset: [
        { label: 'one and two', args: floats([1, 2]), error: GL.NO_ERROR },
        { label: 'negative', args: floats([-1, -0]) },
    ],
    glPolygonOffsetClamp: [
        { label: 'clamped above', args: floats([1, 2, 0.5]), error: GL.NO_ERROR },
        { label: 'clamped below', args: floats([-1, -2, -0.25]) },
    ],
    glShadeModel: [
        { label: 'FLAT', args: [GL.FLAT], error: GL.NO_ERROR },
        { label: 'a model there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glScissor: [
        { label: 'a box', args: [1, 2, 3, 4], error: GL.NO_ERROR },
        { label: 'a negative corner', args: [-5, -5, 10, 10] },
        { label: 'a negative width', args: [0, 0, -1, 4], error: GL.INVALID_VALUE },
    ],
    glViewport: [
        { label: 'a box', args: [1, 2, 3, 4], error: GL.NO_ERROR },
        { label: 'past the largest', args: [0, 0, 100000, 100000] },
        { label: 'a negative height', args: [0, 0, 4, -1], error: GL.INVALID_VALUE },
    ],
    glDrawBuffer: [
        { label: 'FRONT', args: [GL.FRONT], error: GL.NO_ERROR },
        { label: 'BACK after FRONT', args: [GL.BACK], before: gl=>gl('glDrawBuffer', GL.FRONT) },
        { label: 'an auxiliary buffer there is not', args: [GL.AUX0],
            error: GL.INVALID_OPERATION },
        { label: 'a buffer there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glReadBuffer: [
        { label: 'FRONT', args: [GL.FRONT], error: GL.NO_ERROR },
        { label: 'a buffer there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glLineWidth: [
        { label: 'two', args: [f(2)], error: GL.NO_ERROR },
        { label: 'zero', args: [f(0)], error: GL.INVALID_VALUE },
        { label: 'negative', args: [f(-1)], error: GL.INVALID_VALUE },
    ],
    glPointSize: [
        { label: 'three', args: [f(3)], error: GL.NO_ERROR },
        { label: 'zero', args: [f(0)], error: GL.INVALID_VALUE },
    ],
    glTexSubImage2D: [
        { label: 'a part of the level', args: [GL.TEXTURE_2D, 0, 1, 1, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: COPIED, error: GL.NO_ERROR },
        { label: 'rows of three bytes, apart as they are said', args: [GL.TEXTURE_2D, 0, 0, 0, 3, 3,
            GL.RGB, GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: gl=>{
            COPIED(gl);
            gl('glPixelStorei', GL.UNPACK_ALIGNMENT, 1);
            gl('glPixelStorei', GL.UNPACK_ROW_LENGTH, 5);
        }, error: GL.NO_ERROR },
        { label: 'rows begun further on', args: [GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: gl=>{
            COPIED(gl);
            gl('glPixelStorei', GL.UNPACK_SKIP_PIXELS, 1);
        }, error: GL.NO_ERROR },
        { label: 'from a buffer', args: [GL.TEXTURE_2D, 0, 0, 0, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 16], before: gl=>{
            COPIED(gl);
            gl('glBindBufferARB', GL.PIXEL_UNPACK_BUFFER, 1);
            gl('glBufferDataARB', GL.PIXEL_UNPACK_BUFFER, 64, gl.put(TEXELS), GL.STATIC_DRAW);
        }, error: GL.NO_ERROR },
        { label: 'past the level', args: [GL.TEXTURE_2D, 0, 3, 0, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: COPIED, error: GL.INVALID_VALUE },
        { label: 'a level there is not', args: [GL.TEXTURE_2D, 1, 0, 0, 2, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: COPIED,
        error: GL.INVALID_OPERATION },
        { label: 'less than none', args: [GL.TEXTURE_2D, 0, 0, 0, -1, 2, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], data: TEXELS, before: COPIED, error: GL.INVALID_VALUE },
        { label: 'a target there is not', args: [BAD, 0, 0, 0, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
            'data'], data: TEXELS, before: COPIED, error: GL.INVALID_ENUM },
    ],
    glCopyTexSubImage2D: [
        { label: 'a part of the level', args: [GL.TEXTURE_2D, 0, 1, 1, 0, 0, 2, 2],
            before: COPIED, error: GL.NO_ERROR },
        { label: 'past the level', args: [GL.TEXTURE_2D, 0, 3, 0, 0, 0, 2, 2],
            before: COPIED, error: GL.INVALID_VALUE },
        { label: 'before the level', args: [GL.TEXTURE_2D, 0, -1, 0, 0, 0, 2, 2],
            before: COPIED, error: GL.INVALID_VALUE },
        { label: 'a level there is not', args: [GL.TEXTURE_2D, 1, 0, 0, 0, 0, 2, 2],
            before: COPIED, error: GL.INVALID_OPERATION },
        { label: 'a target there is not', args: [BAD, 0, 0, 0, 0, 0, 2, 2],
            before: COPIED, error: GL.INVALID_ENUM },
    ],
    glClear: [
        { label: 'colour and depth', args: [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT],
            before: gl=>{
                gl('glClearColor', ...floats([0.25, 0.5, 0.75, 1]));
                gl('glClearDepth', ...d(0.5));
            }, error: GL.NO_ERROR },
        { label: 'stencil, scissored', args: [GL.STENCIL_BUFFER_BIT], before: gl=>{
            gl('glClearStencil', 5);
            gl('glScissor', 1, 1, 2, 2);
            gl('glEnable', GL.SCISSOR_TEST);
        } },
        { label: 'nothing', args: [0], error: GL.NO_ERROR },
        { label: 'a bit there is not', args: [1], error: GL.INVALID_VALUE },
    ],
    glVertexPointer: [
        { label: 'three floats', args: [3, GL.FLOAT, 0, DATA], error: GL.NO_ERROR },
        { label: 'into a buffer', args: [4, GL.DOUBLE, 32, 16], before: buffer() },
        { label: 'one component', args: [1, GL.FLOAT, 0, DATA], error: GL.INVALID_VALUE },
        { label: 'a type there is not', args: [3, GL.UNSIGNED_BYTE, 0, DATA],
            error: GL.INVALID_ENUM },
        { label: 'a negative stride', args: [3, GL.FLOAT, -4, DATA], error: GL.INVALID_VALUE },
    ],
    glTexCoordPointer: [
        { label: 'two floats', args: [2, GL.FLOAT, 8, DATA], error: GL.NO_ERROR },
        { label: 'of the second set', args: [4, GL.SHORT, 0, DATA],
            before: gl=>gl('glClientActiveTextureARB', GL.TEXTURE1) },
        { label: 'five components', args: [5, GL.FLOAT, 0, DATA], error: GL.INVALID_VALUE },
        { label: 'a type there is not', args: [2, BAD, 0, DATA], error: GL.INVALID_ENUM },
    ],
    glColorPointer: [
        { label: 'four bytes', args: [4, GL.UNSIGNED_BYTE, 4, DATA], error: GL.NO_ERROR },
        { label: 'two components', args: [2, GL.FLOAT, 0, DATA], error: GL.INVALID_VALUE },
        { label: 'a type there is not', args: [3, BAD, 0, DATA], error: GL.INVALID_ENUM },
    ],
    glNormalPointer: [
        { label: 'floats', args: [GL.FLOAT, 12, DATA], error: GL.NO_ERROR },
        { label: 'a type there is not', args: [GL.UNSIGNED_BYTE, 0, DATA],
            error: GL.INVALID_ENUM },
        { label: 'a negative stride', args: [GL.FLOAT, -1, DATA], error: GL.INVALID_VALUE },
    ],
    glVertexAttribPointerARB: [
        { label: 'four floats', args: [0, 4, GL.FLOAT, 0, 16, DATA], error: GL.NO_ERROR },
        { label: 'normalised bytes', args: [1, 4, GL.UNSIGNED_BYTE, 1, 0, DATA] },
        { label: 'normalised by a word whose low byte is zero',
            args: [2, 4, GL.UNSIGNED_BYTE, 0x100, 0, DATA] },
        { label: 'past the last attribute', args: [16, 4, GL.FLOAT, 0, 0, DATA],
            error: GL.INVALID_VALUE },
        { label: 'five components', args: [0, 5, GL.FLOAT, 0, 0, DATA],
            error: GL.INVALID_VALUE },
        { label: 'a type there is not', args: [0, 4, BAD, 0, 0, DATA], error: GL.INVALID_ENUM },
    ],
    // --- draws: their indices copied from the program's memory, or an offset ---
    glDrawElements: [
        { label: 'shorts of the program\'s memory', args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
            'data'], data: SHORTS, before: drawable(), error: GL.NO_ERROR },
        { label: 'bytes, a copy not whole dwords', args: [GL.TRIANGLES, 3, GL.UNSIGNED_BYTE,
            'data'], data: BYTES, before: drawable(), error: GL.NO_ERROR },
        { label: 'ints', args: [GL.TRIANGLES, 3, GL.UNSIGNED_INT, 'data'], data: INTS,
            before: drawable(), error: GL.NO_ERROR },
        { label: 'from the element buffer', args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0],
            before: drawable({ elements: true }), error: GL.NO_ERROR },
        { label: 'from the element buffer, a mode there is not', args: [BAD, 3,
            GL.UNSIGNED_SHORT, 0], before: drawable({ elements: true }), error: GL.INVALID_ENUM },
        { label: 'positions of the program\'s memory', args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
            'data'], data: SHORTS, before: drawable({ client: true }), error: GL.NO_ERROR },
        { label: 'positions of the program\'s memory, the array off', args: [GL.TRIANGLES, 3,
            GL.UNSIGNED_SHORT, 'data'], data: SHORTS, before: gl=>{
            drawable({ client: true })(gl);
            gl('glDisableClientState', GL.VERTEX_ARRAY);
        }, error: GL.NO_ERROR },
        { label: 'texture coordinates of the program\'s memory on the second unit',
            args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data'], data: SHORTS, before: gl=>{
                drawable()(gl);
                gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
                gl('glClientActiveTextureARB', GL.TEXTURE1);
                gl('glTexCoordPointer', 2, GL.FLOAT, 0, gl.put(COVER));
                gl('glEnableClientState', GL.TEXTURE_COORD_ARRAY);
            }, error: GL.NO_ERROR },
        { label: 'a generic attribute of the program\'s memory', args: [GL.TRIANGLES, 3,
            GL.UNSIGNED_SHORT, 'data'], data: SHORTS, before: gl=>{
            drawable()(gl);
            gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
            gl('glVertexAttribPointerARB', 6, 3, GL.FLOAT, 0, 0, gl.put(COVER));
            gl('glEnableVertexAttribArrayARB', 6);
        }, error: GL.NO_ERROR },
        { label: 'no indices and no element buffer', args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT,
            0], before: drawable() },
        { label: 'none', args: [GL.TRIANGLES, 0, GL.UNSIGNED_SHORT, 'data'], data: SHORTS,
            before: drawable(), error: GL.NO_ERROR },
        { label: 'a negative count', args: [GL.TRIANGLES, -3, GL.UNSIGNED_SHORT, 'data'],
            data: SHORTS, before: drawable(), error: GL.INVALID_VALUE },
        { label: 'a type there is not', args: [GL.TRIANGLES, 3, GL.FLOAT, 'data'],
            data: SHORTS, before: drawable(), error: GL.INVALID_ENUM },
        { label: 'the most a record copies', args: [GL.TRIANGLES, MOST / 2, GL.UNSIGNED_SHORT,
            'data'], data: cornersOf(MOST), before: drawable(), error: GL.NO_ERROR },
        { label: 'an index past it', args: [GL.TRIANGLES, MOST / 2 + 1, GL.UNSIGNED_SHORT,
            'data'], data: cornersOf(MOST + 2), before: drawable(), error: GL.NO_ERROR },
        // Vertices of the program's memory too: the record has both.
        { label: 'shorts over the program\'s vertices',
            args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data'],
            data: SHORTS, before: drawable({ client: true }), error: GL.NO_ERROR },
        { label: 'bytes over them', args: [GL.TRIANGLES, 3, GL.UNSIGNED_BYTE, 'data'],
            data: Uint8Array.of(2, 0, 1), before: drawable({ client: true }), error: GL.NO_ERROR },
        { label: 'ints over them', args: [GL.TRIANGLES, 3, GL.UNSIGNED_INT, 'data'],
            data: [0, 2, 1], before: drawable({ client: true }), error: GL.NO_ERROR },
        { label: 'vertices far in, with a colour each between them',
            args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data'],
            data: Uint8Array.of(200, 0, 199, 0, 201, 0),
            before: apart(16, 12), error: GL.NO_ERROR },
        { label: 'over arrays past a page of each other',
            args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data'],
            data: SHORTS, before: apart(12, 5000), error: GL.NO_ERROR },
        { label: 'over the program\'s vertices, its indices in a buffer',
            args: [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0],
            data: [0], before: drawable({ client: true, elements: true }), error: GL.NO_ERROR },
        { label: 'over them in a mode there is not', args: [BAD, 3, GL.UNSIGNED_SHORT, 'data'],
            data: SHORTS, before: drawable({ client: true }), error: GL.INVALID_ENUM },
        { label: 'over them, less than none', args: [GL.TRIANGLES, -3, GL.UNSIGNED_SHORT, 'data'],
            data: SHORTS, before: drawable({ client: true }), error: GL.INVALID_VALUE },
    ],
    glDrawRangeElementsEXT: [
        { label: 'shorts of the program\'s memory', args: [GL.TRIANGLES, 0, 2, 3,
            GL.UNSIGNED_SHORT, 'data'], data: SHORTS, before: drawable(), error: GL.NO_ERROR },
        { label: 'from the element buffer', args: [GL.TRIANGLES, 0, 2, 3, GL.UNSIGNED_SHORT, 0],
            before: drawable({ elements: true }), error: GL.NO_ERROR },
        { label: 'an end before the start', args: [GL.TRIANGLES, 2, 0, 3, GL.UNSIGNED_SHORT,
            'data'], data: SHORTS, before: drawable(), error: GL.INVALID_VALUE },
    ],
    glDrawArrays: [
        { label: 'from a buffer object', args: [GL.TRIANGLES, 0, 3], before: drawable(),
            error: GL.NO_ERROR },
        { label: 'from the program\'s memory', args: [GL.TRIANGLES, 0, 3],
            before: drawable({ client: true }), error: GL.NO_ERROR },
        { label: 'vertices with a colour each between them, the second one on',
            args: [GL.TRIANGLES, 1, 3], before: apart(16, 12), error: GL.NO_ERROR },
        { label: 'arrays past a page of each other', args: [GL.TRIANGLES, 0, 3],
            before: apart(12, 5000), error: GL.NO_ERROR },
        { label: 'more than a page', args: [GL.TRIANGLES, 0, 300], before: apart(16, 12),
            error: GL.NO_ERROR },
        { label: 'none', args: [GL.TRIANGLES, 0, 0], before: drawable({ client: true }),
            error: GL.NO_ERROR },
        { label: 'less than none from the program\'s memory', args: [GL.TRIANGLES, 0, -1],
            before: drawable({ client: true }), error: GL.INVALID_VALUE },
        { label: 'from before the first', args: [GL.TRIANGLES, -1, 3],
            before: drawable({ client: true }), error: GL.INVALID_VALUE },
        { label: 'from the program\'s memory in a mode there is not', args: [BAD, 0, 3],
            before: drawable({ client: true }), error: GL.INVALID_ENUM },
        { label: 'a negative count', args: [GL.TRIANGLES, 0, -1], before: drawable(),
            error: GL.INVALID_VALUE },
        { label: 'a mode there is not', args: [BAD, 0, 3], before: drawable(),
            error: GL.INVALID_ENUM },
    ],
    glBufferDataARB: [
        { label: 'ten bytes', args: [GL.ARRAY_BUFFER, 10, 'data', GL.STATIC_DRAW],
            data: Uint8Array.from({ length: 10 }, (unused, i)=>i + 1),
            before: gl=>gl('glBindBufferARB', GL.ARRAY_BUFFER, 1), error: GL.NO_ERROR },
        { label: 'five, over a store', args: [GL.ARRAY_BUFFER, 5, 'data', GL.DYNAMIC_DRAW],
            data: Uint8Array.of(9, 8, 7, 6, 5), before: buffer() },
        { label: 'a store with no data', args: [GL.ARRAY_BUFFER, 6, 0, GL.STATIC_DRAW],
            before: buffer() },
        { label: 'no store and no data', args: [GL.ARRAY_BUFFER, 0, 0, GL.STATIC_DRAW],
            before: buffer() },
        { label: 'no store, with data', args: [GL.ARRAY_BUFFER, 0, 'data', GL.STATIC_DRAW],
            data: [1], before: buffer() },
        { label: 'the most a record holds', args: [GL.ARRAY_BUFFER, MOST, 'data',
            GL.STREAM_DRAW], data: Uint8Array.from({ length: MOST }, (unused, i)=>i * 7),
        before: buffer() },
        { label: 'a byte past it', args: [GL.ARRAY_BUFFER, MOST + 1, 'data', GL.STREAM_DRAW],
            data: Uint8Array.from({ length: MOST + 1 }, (unused, i)=>i * 3), before: buffer() },
        { label: 'a store past it with no data',
            args: [GL.ARRAY_BUFFER, 100000, 0, GL.STATIC_DRAW], before: buffer() },
        { label: 'a negative size', args: [GL.ARRAY_BUFFER, -1, 0, GL.STATIC_DRAW],
            before: buffer(), error: GL.INVALID_VALUE },
        { label: 'a negative size with data', args: [GL.ARRAY_BUFFER, -4, 'data',
            GL.STATIC_DRAW], data: [1], before: buffer(), error: GL.INVALID_VALUE },
        { label: 'a usage there is not', args: [GL.ARRAY_BUFFER, 4, 'data', BAD], data: [1],
            before: buffer(), error: GL.INVALID_ENUM },
        { label: 'no buffer bound', args: [GL.ELEMENT_ARRAY_BUFFER, 4, 'data', GL.STATIC_DRAW],
            data: [1], error: GL.INVALID_OPERATION },
        { label: 'a target there is not', args: [BAD, 4, 'data', GL.STATIC_DRAW], data: [1],
            error: GL.INVALID_ENUM },
        { label: 'a mapped buffer', args: [GL.ARRAY_BUFFER, 4, 'data', GL.STATIC_DRAW],
            data: [1], before: gl=>{
                buffer()(gl);
                gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
            }, error: GL.INVALID_OPERATION },
    ],
    glBufferSubDataARB: [
        { label: 'five bytes in', args: [GL.ARRAY_BUFFER, 3, 5, 'data'],
            data: Uint8Array.of(1, 2, 3, 4, 5), before: buffer(), error: GL.NO_ERROR },
        { label: 'the whole store', args: [GL.ARRAY_BUFFER, 0, 32, 'data'],
            data: Uint8Array.from({ length: 32 }, (unused, i)=>255 - i), before: buffer() },
        { label: 'the whole of the largest store a record holds',
            args: [GL.ARRAY_BUFFER, 0, MOST, 'data'],
            data: Uint8Array.from({ length: MOST }, (unused, i)=>i * 5),
            before: buffer(MOST) },
        { label: 'nothing', args: [GL.ARRAY_BUFFER, 4, 0, 'data'], data: [1],
            before: buffer() },
        { label: 'past the end', args: [GL.ARRAY_BUFFER, 30, 5, 'data'], data: [1, 2],
            before: buffer(), error: GL.INVALID_VALUE },
        { label: 'a negative offset', args: [GL.ARRAY_BUFFER, -1, 4, 'data'], data: [1],
            before: buffer(), error: GL.INVALID_VALUE },
        { label: 'a negative size', args: [GL.ARRAY_BUFFER, 0, -4, 'data'], data: [1],
            before: buffer(), error: GL.INVALID_VALUE },
        { label: 'no data', args: [GL.ARRAY_BUFFER, 0, 4, 0], before: buffer() },
        { label: 'no buffer bound', args: [GL.ARRAY_BUFFER, 0, 4, 'data'], data: [1],
            error: GL.INVALID_OPERATION },
        { label: 'a mapped buffer', args: [GL.ARRAY_BUFFER, 0, 4, 'data'], data: [1],
            before: gl=>{
                buffer()(gl);
                gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY);
            }, error: GL.INVALID_OPERATION },
    ],
    glLoadIdentity: [
        { label: 'after a translation', args: [], error: GL.NO_ERROR,
            before: gl=>gl('glTranslatef', ...floats([1, 2, 3])) },
    ],
    glPushMatrix: [
        { label: 'one', args: [], error: GL.NO_ERROR,
            before: gl=>gl('glTranslatef', ...floats([1, 2, 3])) },
        { label: 'one past the deepest', args: [], before: pushes(31),
            error: GL.STACK_OVERFLOW },
        { label: 'of the projection, one past its deepest', args: [], before: gl=>{
            gl('glMatrixMode', GL.PROJECTION);
            pushes(1)(gl);
        }, error: GL.STACK_OVERFLOW },
    ],
    glPopMatrix: [
        { label: 'one pushed', args: [], before: gl=>{
            gl('glPushMatrix');
            gl('glScalef', ...floats([2, 2, 2]));
        }, error: GL.NO_ERROR },
        { label: 'none pushed', args: [], error: GL.STACK_UNDERFLOW },
    ],
    glLockArraysEXT: [
        { label: 'a range', args: [0, 3], error: GL.NO_ERROR },
        { label: 'one past the first', args: [2, 1], error: GL.NO_ERROR },
        { label: 'none of them', args: [0, 0], error: GL.INVALID_VALUE },
        { label: 'from below the first', args: [-1, 3], error: GL.INVALID_VALUE },
        { label: 'fewer than none', args: [0, -2], error: GL.INVALID_VALUE },
        { label: 'locked already', args: [0, 3], before: gl=>gl('glLockArraysEXT', 1, 2),
            error: GL.INVALID_OPERATION },
        { label: 'let go of before', args: [0, 3], before: gl=>{
            gl('glLockArraysEXT', 1, 2);
            gl('glUnlockArraysEXT');
        }, error: GL.NO_ERROR },
        { label: 'inside a primitive', args: [0, 3], inside: true },
    ],
    glUnlockArraysEXT: [
        { label: 'locked', args: [], before: gl=>gl('glLockArraysEXT', 0, 3),
            error: GL.NO_ERROR },
        { label: 'not locked', args: [], error: GL.INVALID_OPERATION },
    ],
    glLoadMatrixf: [
        { label: 'a matrix', args: ['data'], data: MATRIX, error: GL.NO_ERROR },
        { label: 'one that is no numbers', args: ['data'],
            data: [0x7fc00000, ...MATRIX.slice(1, 15), f(-Infinity)] },
        { label: 'no matrix', args: [0] },
    ],
    glMultMatrixf: [
        { label: 'after a translation', args: ['data'], data: MATRIX, error: GL.NO_ERROR,
            before: gl=>gl('glTranslatef', ...floats([1, 2, 3])) },
        { label: 'no matrix', args: [0] },
    ],
    glTranslatef: [
        { label: 'a step', args: floats([1, -2, 3.5]), error: GL.NO_ERROR },
        { label: 'no number', args: [0x7fc00000, 0, 0] },
    ],
    glRotatef: [
        { label: 'about an axis', args: floats([30, 0, 0, 1]), error: GL.NO_ERROR },
        { label: 'about no axis', args: floats([30, 0, 0, 0]) },
    ],
    glScalef: [
        { label: 'a scale', args: floats([2, 3, 4]), error: GL.NO_ERROR },
        { label: 'to nothing', args: floats([0, 0, 0]) },
    ],
    glOrtho: [
        { label: 'a box', args: [...d(-1), ...d(1), ...d(-2), ...d(2), ...d(-3), ...d(3)],
            error: GL.NO_ERROR },
        { label: 'no width', args: [...d(1), ...d(1), ...d(-2), ...d(2), ...d(-3), ...d(3)],
            error: GL.INVALID_VALUE },
    ],
    glFrustum: [
        { label: 'a frustum', args: [...d(-1), ...d(1), ...d(-1), ...d(1), ...d(1), ...d(10)],
            error: GL.NO_ERROR },
        { label: 'a near plane at zero',
            args: [...d(-1), ...d(1), ...d(-1), ...d(1), ...d(0), ...d(10)],
            error: GL.INVALID_VALUE },
        { label: 'far before near',
            args: [...d(-1), ...d(1), ...d(-1), ...d(1), ...d(10), ...d(1)] },
        { label: 'far at near',
            args: [...d(-1), ...d(1), ...d(-1), ...d(1), ...d(2), ...d(2)],
            error: GL.INVALID_VALUE },
    ],
    glPrioritizeTextures: [
        { label: 'textures, one out of range each way, a name of none and 0 among them',
            args: [5, 'data', PRIORITIES_AT], data: [1, 0, 9, 2, 3, ...floats([0.25, 0.5, 0.75, 7,
                -1])], before: prioritized, error: GL.NO_ERROR },
        { label: 'one', args: [1, 'data', DATA + 4], data: [1, f(0.5)], before: prioritized },
        { label: 'one twice, the last counts', args: [2, 'data', DATA + 8],
            data: [1, 1, ...floats([0.5, 0.125])], before: prioritized },
        { label: 'none', args: [0, 'data', DATA], error: GL.NO_ERROR },
        { label: 'fewer than none', args: [-1, 'data', DATA], error: GL.INVALID_VALUE },
        { label: 'as many as a record takes', args: [512, 'data', DATA + 2048],
            data: [...new Array(511).fill(9), 1, ...floats(new Array(512).fill(0.5))],
            before: prioritized },
        { label: 'more than it takes', args: [513, 'data', DATA + 2052],
            data: [...new Array(512).fill(9), 1, ...floats(new Array(513).fill(0.5))],
            before: prioritized },
    ],
    glProgramEnvParameter4fvARB: [
        { label: 'a vertex parameter', args: [GL.VERTEX_PROGRAM_ARB, 3, 'data'], data: VECTOR,
            error: GL.NO_ERROR },
        { label: 'the last fragment parameter', args: [GL.FRAGMENT_PROGRAM_ARB, 95, 'data'],
            data: VECTOR },
        { label: 'past the last', args: [GL.VERTEX_PROGRAM_ARB, 96, 'data'], data: VECTOR,
            error: GL.INVALID_VALUE },
        { label: 'a target there is not', args: [BAD, 0, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
        { label: 'no vector', args: [GL.VERTEX_PROGRAM_ARB, 0, 0] },
    ],
    glProgramLocalParameter4fvARB: [
        { label: 'of the bound program', args: [GL.VERTEX_PROGRAM_ARB, 3, 'data'],
            data: VECTOR, before: gl=>gl('glBindProgramARB', GL.VERTEX_PROGRAM_ARB, 1),
            error: GL.NO_ERROR },
        { label: 'the last', args: [GL.FRAGMENT_PROGRAM_ARB, 255, 'data'], data: VECTOR,
            before: gl=>gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 1) },
        { label: 'past the last', args: [GL.FRAGMENT_PROGRAM_ARB, 256, 'data'], data: VECTOR,
            before: gl=>gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 1),
            error: GL.INVALID_VALUE },
        { label: 'a target there is not', args: [BAD, 0, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
    ],
    glProgramEnvParameter4fARB: [
        { label: 'a vertex parameter', args: [GL.VERTEX_PROGRAM_ARB, 7, ...VECTOR],
            error: GL.NO_ERROR },
        { label: 'past the last', args: [GL.FRAGMENT_PROGRAM_ARB, 96, ...VECTOR],
            error: GL.INVALID_VALUE },
    ],
    glProgramLocalParameter4fARB: [
        { label: 'of the bound program', args: [GL.FRAGMENT_PROGRAM_ARB, 2, ...VECTOR],
            before: gl=>gl('glBindProgramARB', GL.FRAGMENT_PROGRAM_ARB, 4),
            error: GL.NO_ERROR },
        { label: 'a target there is not', args: [BAD, 0, ...VECTOR], error: GL.INVALID_ENUM },
    ],
    glTexEnvf: [
        { label: 'the mode', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, f(GL.DECAL)],
            error: GL.NO_ERROR },
        { label: 'a mode there is not', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, f(BAD)],
            error: GL.INVALID_ENUM },
        { label: 'the colour, which is a vector', args: [GL.TEXTURE_ENV,
            GL.TEXTURE_ENV_COLOR, f(0.5)] },
        { label: 'a target there is not', args: [BAD, GL.TEXTURE_ENV_MODE, f(GL.DECAL)],
            error: GL.INVALID_ENUM },
    ],
    glTexEnvi: [
        { label: 'the mode', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, GL.REPLACE],
            error: GL.NO_ERROR },
        { label: 'the colour as an integer', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR,
            0x7fffffff] },
        { label: 'a mode there is not', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, BAD],
            error: GL.INVALID_ENUM },
    ],
    glLightfv: [
        { label: 'a colour', args: [GL.LIGHT0, GL.DIFFUSE, 'data'], data: VECTOR,
            error: GL.NO_ERROR },
        { label: 'a position', args: [GL.LIGHT0 + 2, GL.POSITION, 'data'], data: VECTOR },
        { label: 'a direction, three long', args: [GL.LIGHT0, GL.SPOT_DIRECTION, 'data'],
            data: VECTOR },
        { label: 'a scalar', judged: true, args: [GL.LIGHT0, GL.SPOT_EXPONENT, 'data'],
            data: [f(2)] },
        { label: 'a light there is not', args: [GL.LIGHT0 + 8, GL.DIFFUSE, 'data'],
            data: VECTOR },
        { label: 'a parameter there is not', args: [GL.LIGHT0, BAD, 'data'], data: VECTOR },
        { label: 'no vector', args: [GL.LIGHT0, GL.DIFFUSE, 0] },
    ],
    glMaterialfv: [
        { label: 'a colour', args: [GL.FRONT, GL.DIFFUSE, 'data'], data: VECTOR,
            error: GL.NO_ERROR },
        { label: 'two at once, of both faces', args: [GL.FRONT_AND_BACK,
            GL.AMBIENT_AND_DIFFUSE, 'data'], data: VECTOR, error: GL.NO_ERROR },
        { label: 'the light it gives', args: [GL.BACK, GL.EMISSION, 'data'], data: VECTOR },
        { label: 'a shininess', judged: true, args: [GL.FRONT, GL.SHININESS, 'data'],
            data: [f(20)], error: GL.NO_ERROR },
        { label: 'a shininess past the most', args: [GL.FRONT, GL.SHININESS, 'data'],
            data: [f(129)], error: GL.INVALID_VALUE },
        { label: 'the indices', judged: true, args: [GL.FRONT, GL.COLOR_INDEXES, 'data'],
            data: VECTOR, error: GL.NO_ERROR },
        { label: 'a face there is not', args: [BAD, GL.DIFFUSE, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
        { label: 'a parameter there is not', args: [GL.FRONT, BAD, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
        { label: 'no vector', args: [GL.FRONT, GL.DIFFUSE, 0] },
    ],
    glPixelStorei: [
        { label: 'rows with no padding', args: [GL.UNPACK_ALIGNMENT, 1], error: GL.NO_ERROR },
        { label: 'a row\'s length', args: [GL.UNPACK_ROW_LENGTH, 64], error: GL.NO_ERROR },
        { label: 'an alignment there is not', args: [GL.UNPACK_ALIGNMENT, 3],
            error: GL.INVALID_VALUE },
        { label: 'a length under none', args: [GL.UNPACK_ROW_LENGTH, -1],
            error: GL.INVALID_VALUE },
        { label: 'a parameter there is not', args: [BAD, 1], error: GL.INVALID_ENUM },
    ],
    glLightf: [
        { label: 'the cut-off', args: [GL.LIGHT0, GL.SPOT_CUTOFF, f(45)], error: GL.NO_ERROR },
        { label: 'a cut-off out of range', args: [GL.LIGHT0, GL.SPOT_CUTOFF, f(91)] },
        { label: 'a vector parameter', args: [GL.LIGHT0, GL.POSITION, f(1)] },
    ],
    glFogfv: [
        { label: 'the colour', args: [GL.FOG_COLOR, 'data'], data: VECTOR, error: GL.NO_ERROR },
        { label: 'the start', judged: true, args: [GL.FOG_START, 'data'], data: [f(10)] },
        { label: 'a parameter there is not', args: [BAD, 'data'], data: VECTOR },
    ],
    glFogf: [
        { label: 'the mode', args: [GL.FOG_MODE, f(GL.LINEAR)], error: GL.NO_ERROR },
        { label: 'a mode there is not', args: [GL.FOG_MODE, f(BAD)] },
        { label: 'a vector parameter', args: [GL.FOG_COLOR, f(0.5)] },
    ],
    glLightModelfv: [
        { label: 'the ambient light', args: [GL.LIGHT_MODEL_AMBIENT, 'data'], data: VECTOR,
            error: GL.NO_ERROR },
        { label: 'two-sided', judged: true, args: [GL.LIGHT_MODEL_TWO_SIDE, 'data'], data: [f(1)] },
        { label: 'a parameter there is not', args: [BAD, 'data'], data: VECTOR },
    ],
    glTexEnvfv: [
        { label: 'the colour', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, 'data'],
            data: VECTOR, error: GL.NO_ERROR },
        { label: 'the mode', judged: true, args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_MODE, 'data'],
            data: [f(GL.MODULATE)] },
        { label: 'a parameter there is not', args: [GL.TEXTURE_ENV, BAD, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
        { label: 'no vector', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, 0] },
    ],
    glTexGenf: [
        { label: 'sphere mapping', args: [GL.S, GL.TEXTURE_GEN_MODE, f(GL.SPHERE_MAP)],
            error: GL.NO_ERROR },
        { label: 'sphere mapping of R', args: [GL.R, GL.TEXTURE_GEN_MODE, f(GL.SPHERE_MAP)],
            error: GL.INVALID_ENUM },
        { label: 'a plane, which is a vector', args: [GL.S, GL.OBJECT_PLANE, f(1)] },
    ],
    glTexGeni: [
        { label: 'object linear', args: [GL.T, GL.TEXTURE_GEN_MODE, GL.OBJECT_LINEAR],
            error: GL.NO_ERROR },
        { label: 'a coordinate there is not', args: [BAD, GL.TEXTURE_GEN_MODE, GL.EYE_LINEAR],
            error: GL.INVALID_ENUM },
    ],
    glTexGenfv: [
        { label: 'an object plane', args: [GL.S, GL.OBJECT_PLANE, 'data'], data: VECTOR,
            error: GL.NO_ERROR },
        { label: 'an eye plane', args: [GL.Q, GL.EYE_PLANE, 'data'], data: VECTOR },
        { label: 'the mode', judged: true, args: [GL.R, GL.TEXTURE_GEN_MODE, 'data'],
            data: [f(GL.EYE_LINEAR)] },
        { label: 'a parameter there is not', args: [GL.S, BAD, 'data'], data: VECTOR,
            error: GL.INVALID_ENUM },
    ],
    glTexParameterf: [
        { label: 'the minifying filter', args: [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER,
            f(GL.LINEAR)], before: gl=>gl('glBindTexture', GL.TEXTURE_2D, 1),
        error: GL.NO_ERROR },
        { label: 'a filter there is not', args: [GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, f(BAD)],
            error: GL.INVALID_ENUM },
        { label: 'the border colour, which is a vector', args: [GL.TEXTURE_2D,
            GL.TEXTURE_BORDER_COLOR, f(0.5)] },
    ],
    glTexParameteri: [
        { label: 'clamping', args: [GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP],
            error: GL.NO_ERROR },
        { label: 'a target there is not', args: [BAD, GL.TEXTURE_WRAP_S, GL.CLAMP],
            error: GL.INVALID_ENUM },
        { label: 'the border colour as an integer', args: [GL.TEXTURE_2D,
            GL.TEXTURE_BORDER_COLOR, 0x7fffffff] },
    ],
    glBegin: [
        { label: 'triangles', args: [GL.TRIANGLES], error: GL.NO_ERROR },
        { label: 'a polygon', args: [GL.POLYGON] },
        { label: 'a mode there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glEnd: [
        { label: 'a triangle drawn', args: [], before: gl=>{
            gl('glBegin', GL.TRIANGLES);
            gl('glColor3f', ...floats([1, 0, 0]));
            gl('glVertex2f', ...floats([-1, -1]));
            gl('glVertex2f', ...floats([1, -1]));
            gl('glVertex2f', ...floats([0, 1]));
        }, error: GL.NO_ERROR },
        { label: 'with no glBegin', args: [], error: GL.INVALID_OPERATION },
    ],
    glVertex2f: [{ label: 'a vertex', args: floats([0.5, -0.5]), error: GL.NO_ERROR }],
    glVertex3f: [{ label: 'a vertex', args: floats([0.5, -0.5, 0.25]), error: GL.NO_ERROR }],
    glVertex2fv: [
        { label: 'a vertex', args: ['data'], data: floats([0.5, -0.5]), error: GL.NO_ERROR },
        { label: 'none', args: [0] },
    ],
    glVertex3fv: [
        { label: 'a vertex', args: ['data'], data: floats([0.5, -0.5, 2]), error: GL.NO_ERROR },
    ],
    glColor3f: [
        { label: 'a colour', args: floats([0.25, 0.5, 0.75]), error: GL.NO_ERROR },
        { label: 'out of range', args: floats([-1, 2, 0]) },
    ],
    glColor4f: [{ label: 'a colour', args: floats([0.25, 0.5, 0.75, 0.125]),
        error: GL.NO_ERROR }],
    glColor3ub: [
        { label: 'a colour', args: [0x40, 0x80, 0xff], error: GL.NO_ERROR },
        { label: 'words wider than a byte', args: [0x1ff, 0xffffff00, 0x1234] },
    ],
    glColor4ub: [{ label: 'a colour', args: [0x40, 0x80, 0xff, 0x10], error: GL.NO_ERROR }],
    glColor4ubv: [{ label: 'a colour', args: ['data'], data: [0xc0a08040 | 0],
        error: GL.NO_ERROR }],
    glColor3fv: [{ label: 'a colour', args: ['data'], data: floats([0.25, 0.5, 0.75]),
        error: GL.NO_ERROR }],
    glColor4fv: [{ label: 'a colour', args: ['data'], data: VECTOR, error: GL.NO_ERROR }],
    glTexCoord2f: [{ label: 'a coordinate', args: floats([0.25, 4]), error: GL.NO_ERROR }],
    glTexCoord2fv: [{ label: 'a coordinate', args: ['data'], data: floats([0.25, 4]),
        error: GL.NO_ERROR }],
    glNormal3f: [{ label: 'a normal', args: floats([0, 0, -1]), error: GL.NO_ERROR }],
    glNormal3fv: [{ label: 'a normal', args: ['data'], data: floats([0, 1, 0]),
        error: GL.NO_ERROR }],
};

// A unit's coordinates, every width and both names: the second unit, the last
// one there is, one past it (an error), and through a null pointer.
for (const count of [2, 3, 4])
{
    const values = [0.25, 4, -0.5, 2].slice(0, count);
    for (const suffix of ['ARB', ''])
    {
        CASES[`glMultiTexCoord${count}f${suffix}`] = [
            { label: 'the second unit', args: [GL.TEXTURE1, ...floats(values)],
                error: GL.NO_ERROR },
            { label: 'the last unit', args: [GL.TEXTURE0 + 7, ...floats(values)] },
            { label: 'past the units', args: [GL.TEXTURE0 + 32, ...floats(values)] },
        ];
        CASES[`glMultiTexCoord${count}fv${suffix}`] = [
            { label: 'the second unit', args: [GL.TEXTURE1, 'data'], data: floats(values),
                error: GL.NO_ERROR },
            { label: 'past the units', args: [GL.TEXTURE0 + 32, 'data'], data: floats(values) },
            { label: 'none', args: [GL.TEXTURE1, 0] },
        ];
    }
}

/**
 * A fragment shader with a uniform of every kind the ring's uniform calls
 * write, at the locations its declarations give them: f1 0, f2 1, f3 2, f4 3,
 * i1 4, i2 5, i3 6, i4 7, fa 8-11, f2a 12-13, f4a 14-15, ia 16-18, i2a 19-20,
 * i4a 21-22, m2 23-24, m4 25, m24 26, m42 27, s 28, b 29, f3a 30-31, i3a 32-33, m3 34-35,
 * m23 36, m32 37, m34 38, m43 39.
 */
const UNIFORMS = `uniform float f1; uniform vec2 f2; uniform vec3 f3; uniform vec4 f4;
uniform int i1; uniform ivec2 i2; uniform ivec3 i3; uniform ivec4 i4;
uniform float fa[4]; uniform vec2 f2a[2]; uniform vec4 f4a[2];
uniform int ia[3]; uniform ivec2 i2a[2]; uniform ivec4 i4a[2];
uniform mat2 m2[2]; uniform mat4 m4; uniform mat2x4 m24; uniform mat4x2 m42;
uniform sampler2D s; uniform bool b;
uniform vec3 f3a[2]; uniform ivec3 i3a[2]; uniform mat3 m3[2];
uniform mat2x3 m23; uniform mat3x2 m32; uniform mat3x4 m34; uniform mat4x3 m43;
void main()
{
    vec4 v = vec4(f1) + vec4(f2, f3.xy) + f4 + vec4(float(i1)) + vec4(vec2(i2), vec2(i3.xy))
        + vec4(i4) + vec4(fa[0] + fa[3]) + vec4(f2a[1], f2a[0]) + f4a[1]
        + vec4(float(ia[2])) + vec4(vec2(i2a[1]), vec2(i2a[0])) + vec4(i4a[1])
        + vec4(m2[1][0], m2[0][1]) + m4[2] + m24[1] + vec4(m42[3], m42[0])
        + texture2D(s, vec2(0.5)) + vec4(f3a[1] + f3a[0] + vec3(i3a[1] + i3a[0]), 1.0)
        + vec4(m3[1][2] + m3[0][0] + m23[1] + m43[3], 1.0) + m34[2] + vec4(m32[2], m32[0]);
    gl_FragColor = b ? v : -v;
}
`;

/** The program of `UNIFORMS` made, linked and put in use. @param {Gl} gl */
const uniforms = gl=>{
    const shader = gl('glCreateShader', GL.FRAGMENT_SHADER);
    const text = gl.put(new TextEncoder().encode(`${UNIFORMS}\0`));
    gl('glShaderSource', shader, 1, gl.put([text]), 0);
    gl('glCompileShader', shader);
    const program = gl('glCreateProgram');
    gl('glAttachShader', program, shader);
    gl('glLinkProgram', program);
    gl('glUseProgram', program);
};

/**
 * A uniform call's cases: its own uniform, one of another type, location -1,
 * and no program in use.
 *
 * @param {number} location @param {(number | 'data')[]} rest
 * @param {number} wrong  a uniform of another type
 * @param {Partial<Case>} [extra]
 * @returns {Case[]}
 */
const uniformCases = (location, rest, wrong, extra = {})=>[
    { label: 'its uniform', args: [location, ...rest], before: uniforms, error: GL.NO_ERROR,
        ...extra },
    { label: 'a uniform of another type', args: [wrong, ...rest], before: uniforms,
        error: GL.INVALID_OPERATION, ...extra },
    { label: 'location -1', args: [-1, ...rest], before: uniforms, error: GL.NO_ERROR,
        ...extra },
    { label: 'no program in use', args: [location, ...rest], error: GL.INVALID_OPERATION,
        ...extra },
];

const GENERATED_FRAMEBUFFER = (/** @type {Gl} */ gl)=>{
    gl('glGenFramebuffers', 1, gl.put([0]));
};

Object.assign(CASES, {
    glBlendFuncSeparate: [
        { label: 'separate factors', args: [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA, GL.ONE,
            GL.CONSTANT_ALPHA], error: GL.NO_ERROR },
        { label: 'saturate as a destination', args: [GL.ONE, GL.SRC_ALPHA_SATURATE, GL.ONE,
            GL.ONE], error: GL.INVALID_ENUM },
    ],
    glBlendEquation: [
        { label: 'MAX', args: [GL.MAX], error: GL.NO_ERROR },
        { label: 'an equation there is not', args: [BAD], error: GL.INVALID_ENUM },
    ],
    glBlendEquationSeparate: [
        { label: 'subtract and min', args: [GL.FUNC_SUBTRACT, GL.MIN], error: GL.NO_ERROR },
        { label: 'an alpha equation there is not', args: [GL.FUNC_ADD, BAD],
            error: GL.INVALID_ENUM },
    ],
    glBlendColor: [
        { label: 'a colour, clamped', args: floats([2, 0.5, -1, 0.25]), error: GL.NO_ERROR },
    ],
    glStencilFuncSeparate: [
        { label: 'the back face', args: [GL.BACK, GL.LESS, -3, 0xf0f0], error: GL.NO_ERROR },
        { label: 'both faces', args: [GL.FRONT_AND_BACK, GL.EQUAL, 7, 0xff] },
        { label: 'a face there is not', args: [BAD, GL.LESS, 0, 0], error: GL.INVALID_ENUM },
    ],
    glStencilOpSeparate: [
        { label: 'the front face', args: [GL.FRONT, GL.KEEP, GL.INCR_WRAP, GL.REPLACE],
            error: GL.NO_ERROR },
        { label: 'an operation there is not', args: [GL.BACK, GL.KEEP, BAD, GL.KEEP],
            error: GL.INVALID_ENUM },
    ],
    glStencilMaskSeparate: [
        { label: 'the back face', args: [GL.BACK, 0x3c], error: GL.NO_ERROR },
        { label: 'a face there is not', args: [BAD, 0], error: GL.INVALID_ENUM },
    ],
    glUseProgram: [
        { label: 'none, after one', args: [0], before: uniforms, error: GL.NO_ERROR },
        { label: 'a linked program', args: [2], before: gl=>{
            uniforms(gl);
            gl('glUseProgram', 0);
        }, error: GL.NO_ERROR },
        { label: 'a shader', args: [1], before: uniforms, error: GL.INVALID_OPERATION },
        { label: 'a name that is none', args: [9], error: GL.INVALID_VALUE },
        { label: 'a program not linked', args: [1], before: gl=>gl('glCreateProgram'),
            error: GL.INVALID_OPERATION },
    ],
    glBindFramebuffer: [
        { label: 'a generated name', args: [GL.FRAMEBUFFER, 1], before: GENERATED_FRAMEBUFFER,
            error: GL.NO_ERROR },
        { label: 'for drawing alone', args: [GL.DRAW_FRAMEBUFFER, 1],
            before: GENERATED_FRAMEBUFFER },
        { label: 'none', args: [GL.FRAMEBUFFER, 0] },
        { label: 'a name not generated', args: [GL.FRAMEBUFFER, 5],
            error: GL.INVALID_OPERATION },
        { label: 'a target there is not', args: [BAD, 1], before: GENERATED_FRAMEBUFFER,
            error: GL.INVALID_ENUM },
    ],
    glBindFramebufferEXT: [
        { label: 'a name made on the bind', args: [GL.FRAMEBUFFER, 5], error: GL.NO_ERROR },
        // GL_EXT_framebuffer_blit makes the read and draw targets the EXT bind's too.
        { label: 'the read target of the blit extension', args: [GL.READ_FRAMEBUFFER, 5],
            error: GL.NO_ERROR },
        { label: 'a target there is not', args: [BAD, 5], error: GL.INVALID_ENUM },
    ],
    glUniform1f: uniformCases(0, floats([0.5]), 4),
    glUniform2f: uniformCases(1, floats([0.5, -2]), 5),
    glUniform3f: uniformCases(2, floats([0.5, -2, 8]), 6),
    glUniform4f: [...uniformCases(3, floats([0.5, -2, 8, 1]), 7),
        { label: 'a float into a bool', args: [29, ...floats([0.25, 0, 0, 0])],
            before: uniforms, error: GL.INVALID_OPERATION }],
    glUniform1i: [...uniformCases(4, [-7], 0),
        { label: 'a sampler\'s unit', args: [28, 3], before: uniforms, error: GL.NO_ERROR },
        { label: 'a unit past the last', args: [28, 16], before: uniforms,
            error: GL.INVALID_VALUE },
        { label: 'a bool', args: [29, 5], before: uniforms, error: GL.NO_ERROR }],
    glUniform2i: uniformCases(5, [3, -4], 1),
    glUniform3i: uniformCases(6, [3, -4, 5], 2),
    glUniform4i: uniformCases(7, [3, -4, 5, -6], 3),
    glUniform1fv: [...uniformCases(9, [2, 'data'], 16, { data: floats([1.5, -2.5]) }),
        { label: 'past the array\'s end, cut', args: [10, 4, 'data'], before: uniforms,
            data: floats([1, 2, 3, 4]), error: GL.NO_ERROR },
        { label: 'two into a non-array', args: [0, 2, 'data'], before: uniforms,
            data: floats([1, 2]), error: GL.INVALID_OPERATION },
        { label: 'none', args: [8, 0, 'data'], before: uniforms, data: [0],
            error: GL.NO_ERROR },
        { label: 'a negative count', args: [8, -1, 'data'], before: uniforms, data: [0],
            error: GL.INVALID_VALUE }],
    glUniform2fv: uniformCases(12, [2, 'data'], 19, { data: floats([1, 2, 3, 4]) }),
    glUniform3fv: uniformCases(30, [2, 'data'], 21, { data: floats([1, 2, 3, 4, 5, 6]) }),
    glUniform3iv: uniformCases(32, [2, 'data'], 14, { data: [1, -2, 3, -4, 5, -6] }),
    glUniform4fv: uniformCases(14, [2, 'data'], 21,
        { data: floats([1, 2, 3, 4, 5, 6, 7, 8]) }),
    glUniform1iv: [...uniformCases(16, [3, 'data'], 8, { data: [1, -2, 3] }),
        { label: 'a sampler', args: [28, 1, 'data'], before: uniforms, data: [2],
            error: GL.NO_ERROR }],
    glUniform2iv: uniformCases(19, [2, 'data'], 12, { data: [1, -2, 3, -4] }),
    glUniform4iv: uniformCases(21, [1, 'data'], 14, { data: [1, -2, 3, -4] }),
    glUniformMatrix2fv: [...uniformCases(23, [2, 0, 'data'], 26,
        { data: floats([1, 2, 3, 4, 5, 6, 7, 8]) }),
    { label: 'transposed', args: [23, 1, 1, 'data'], before: uniforms,
        data: floats([1, 2, 3, 4]), error: GL.NO_ERROR }],
    glUniformMatrix4fv: [...uniformCases(25, [1, 0, 'data'], 23,
        { data: MATRIX }),
    { label: 'transposed by a word whose low byte is set', args: [25, 1, 0x101, 'data'],
        before: uniforms, data: MATRIX, error: GL.NO_ERROR }],
    glUniformMatrix2x4fv: uniformCases(26, [1, 0, 'data'], 27,
        { data: floats([1, 2, 3, 4, 5, 6, 7, 8]) }),
    glUniformMatrix4x2fv: uniformCases(27, [1, 1, 'data'], 26,
        { data: floats([1, 2, 3, 4, 5, 6, 7, 8]) }),
    glUniformMatrix3fv: uniformCases(34, [2, 0, 'data'], 25,
        { data: floats(Array.from({ length: 18 }, (unused, k)=>k + 0.5)) }),
    ...Object.fromEntries(/** @type {const} */ ([['2x3', 36, 37], ['3x2', 37, 36], ['3x4', 38, 39],
        ['4x3', 39, 38]]).map(([size, at, wrong])=>[`glUniformMatrix${size}fv`,
        uniformCases(at, [1, 1, 'data'], wrong,
            { data: floats(Array.from({ length: 12 }, (unused, k)=>k - 0.5)) })])),
});
for (const [name, call] of Object.entries(OTHER_NAMES))
{
    CASES[name] = CASES[call];
}

test('every call the ring carries has its cases, and only those', ()=>{
    assert.deepEqual(Object.keys(CASES).sort(), GL_CALLS.sort());
});

/** Tests the calls are made in, each those of its own index. */
const PARTS = 4;
for (let part = 0; part < PARTS; part++)
{
    test('every OpenGL call the ring takes leaves the context as the same call made at once'
        + ` (${part + 1} of ${PARTS})`, { timeout: 300000 }, ()=>{
        const cases = Object.fromEntries(Object.entries(CASES)
            .filter((_, index)=>index % PARTS === part));
        const { wrong, taken } = gate(cases);
        assert.deepEqual(wrong, [], 'the ring leaves every context as the calls made at once');
        assert.deepEqual(Object.keys(cases).filter(name=>!taken.has(name)), [],
            'each call has a case the routine takes, so the routine is exercised');
    });
}

/**
 * A step of a sequence, on the calling thread `on`: a call the routine is
 * given (`ring`) -- which it must take, or leave to its trap, as `expect`
 * says -- or one through the export (`host`), whose answer, and the `out`
 * bytes it wrote, are compared and kept, under `keep` for a later step's
 * argument; or a setup step of a case's (`make`). An argument may be 'data', 'out' or a
 * name kept before.
 *
 * @typedef {{ ring?: string, host?: string, args?: (number | string)[],
 *     data?: number[] | Uint8Array, on?: number, expect?: 'taken' | 'trap',
 *     out?: number, keep?: string, make?: (gl: Gl) => void }} Step
 */

/**
 * Makes `steps` on both libraries, one step on each in turn, with no host
 * entry on the ring's side but the steps': what differed, and each step's
 * answer as the ring's side got it.
 *
 * The words a draw's routine checks are compared at each glGetError that
 * answers no error: what the routines kept against what the host writes.
 *
 * @param {Step[]} steps
 * @returns {{ wrong: string[], answers: unknown[], trapped: number, taken: Set<string>,
 *     doubts: any, repeats: { left: number, forgotten: number }, drawsLeft: any }}
 */
function sequence(steps){
    const processor = machine();
    const { direct, ring, calling } = pair(processor);
    /** @type {Map<string, number>[]} */
    const named = [new Map(), new Map()];
    /** @type {unknown[][]} */
    const answers = [[], []];
    /** @type {string[]} */
    const wrong = [];
    let trapped = 0;
    /** Whether a list may be open: its calls change the routines' words and not the context. */
    let compiling = false;
    /** @type {Set<string>} */
    const taken = new Set();
    steps.forEach((step, at)=>{
        const { ring: routine, host, args = [], data = [], on = 0, expect, out = 0, keep } = step;
        calling.thread = on;
        if (step.make)
        {
            step.make(direct.gl);
            step.make(ring.gl);
            return;
        }
        const where = `step ${at}, ${routine ?? host}`;
        [direct, ring].forEach((side, index)=>{
            processor.host.writePhysical(DATA, data instanceof Uint8Array ? data
                : new Uint8Array(new Uint32Array(data).buffer));
            const values = args.map(arg=>(typeof arg === 'number' ? arg >>> 0
                : arg === 'data' ? DATA : arg === 'out' ? OUT[index]
                    : /** @type {number} */ (named[index].get(arg))));
            if (routine && index === 0)
            {
                side.table[routine].handler(values);
            }
            else if (routine)
            {
                poison();
                const left = processor.run(routine, values, on);
                if (left)
                {
                    trapped++;
                    side.table[routine].handler(left);
                }
                else
                {
                    taken.add(routine);
                }
                if (expect && expect !== (left ? 'trap' : 'taken'))
                {
                    wrong.push(`${where}: ${left ? 'left to the trap' : 'taken'}, not ${expect}`);
                }
            }
            else if (host)
            {
                processor.host.writePhysical(OUT[index], new Uint8Array(out));
                const kept = index === 1 && on === 0 ? drawWords(processor) : null;
                const inGuest = index === 1 && host === 'glGetError'
                    ? errorInGuest(processor, on) : null;
                const answer = side.table[host].handler(values);
                if (inGuest !== null && inGuest !== answers[0].at(-1))
                {
                    wrong.push(`${where}: ${hex(Number(answers[0].at(-1)))}, and none`
                        + ' in the guest');
                }
                // glGetError may leave the ring unread, and the words with it; glFinish reads it.
                if (kept && (host === 'glFinish' || host === 'glGetError'
                    && answer === GL.NO_ERROR) && !compiling && !equal(kept, drawWords(processor)))
                {
                    wrong.push(`${where}: the routines kept ${JSON.stringify(kept)} for a draw`
                        + ` to check, the host ${JSON.stringify(drawWords(processor))}`);
                }
                answers[index].push(out ? [answer, [...processor.host.readPhysical(OUT[index],
                    out)]] : answer);
                if (keep)
                {
                    named[index].set(keep, answer);
                }
            }
        });
        compiling = host === 'glNewList' || (compiling && host !== 'glEndList');
        if (host && !equal(answers[0].at(-1), answers[1].at(-1)))
        {
            wrong.push(`${where}: ${JSON.stringify(answers[0].at(-1))} made at once, `
                + `${JSON.stringify(answers[1].at(-1))} through the ring`);
        }
    });
    calling.thread = 0;
    const states = [direct, ring].map(side=>side.opengl.withContext(snapshot));
    const differs = states[0]?.findIndex((entry, i)=>!equal(entry, states[1]?.[i])) ?? -1;
    if (differs >= 0 || (states[0] === null) !== (states[1] === null))
    {
        wrong.push(`the contexts differ at ${JSON.stringify(states[0]?.[differs])} against `
            + `${JSON.stringify(states[1]?.[differs])}`);
    }
    if (!equal(direct.divergences, ring.divergences))
    {
        wrong.push(`reported ${JSON.stringify(direct.divergences)} made at once, `
            + `${JSON.stringify(ring.divergences)} through the ring`);
    }
    return { wrong, answers: answers[1], trapped, taken,
        doubts: ring.opengl.diagnostics().doubts,
        repeats: ring.opengl.diagnostics().repeats,
        drawsLeft: ring.opengl.diagnostics().drawsLeft };
}

/** A float's bytes, as a getter writes it. @param {number[]} values */
const floatBytes = values=>[...new Uint8Array(new Float32Array(values).buffer)];

test('a pointer or a size past 4 GiB is the host\'s, and one a record copies from may be anywhere',
    { skip: BITS === 32 }, ()=>{
        const processor = machine();
        pair(processor);
        for (const [name, args, wide] of /** @type {[string, number[], number][]} */ ([
            ['glVertexAttribPointerARB', [0, 4, GL.FLOAT, 0, 0, 0x40], 5],
            ['glVertexPointer', [3, GL.FLOAT, 0, 0x40], 3],
            ['glBufferDataARB', [GL.ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW], 1],
            ['glBufferSubDataARB', [GL.ARRAY_BUFFER, 0, 16, DATA], 1],
            ['glDrawElements', [GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 0], 3]]))
        {
            assert.deepEqual(processor.run(name, args, 0, wide), args, `${name}, argument ${wide}`);
        }
        assert.equal(processor.run('glVertexAttribPointerARB', [0, 4, GL.FLOAT, 0, 0, 0x40], 0),
            null, 'below them, the ring\'s');
    });

test('a draw from the program\'s memory is the ring\'s and draws what lay there at its call, the'
    + ' arrays set by a routine, once by the host, or as an attribute', ()=>{
    const corners = new Uint8Array(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]).buffer);
    /** @param {number} colour */
    const vertices = colour=>Uint8Array.from([...corners,
        ...new Array(3).fill([colour, 255 - colour, 7, 255]).flat()]);
    const colours = DATA + corners.length;
    const drawn = [40, 90, 160].map(colour=>/** @type {Step} */ ({ ring: 'glDrawArrays',
        args: [GL.TRIANGLES, 0, 3], data: vertices(colour), expect: 'taken' }));
    for (const from of /** @type {const} */ (['ring', 'host']))
    {
        /** @param {string} name @param {number[]} args @returns {Step} */
        const set = (name, args)=>(from === 'ring' ? { ring: name, args, expect: 'taken' }
            : { host: name, args });
        for (const pointed of [set('glVertexPointer', [3, GL.FLOAT, 0, DATA]),
            set('glVertexAttribPointerARB', [0, 3, GL.FLOAT, 0, 0, DATA])])
        {
            const { wrong, answers } = sequence([pointed,
                set('glColorPointer', [4, GL.UNSIGNED_BYTE, 0, colours]),
                set('glEnableClientState', [GL.VERTEX_ARRAY]),
                set('glEnableClientState', [GL.COLOR_ARRAY]),
                ...drawn, { host: 'glFlush', data: vertices(255) }, drawn[0],
                { host: 'glGetError', data: vertices(255) }]);
            assert.deepEqual(wrong, [], `set by the ${from}`);
            assert.equal(answers.at(-1), GL.NO_ERROR);
        }
    }
});

test('small images given again each frame are the ring\'s, in no doubt once known', ()=>{
    const image = (/** @type {number} */ k, /** @type {number} */ frame)=>/** @type {Step} */ ({
        ring: 'glTexSubImage2D', args: [GL.TEXTURE_2D, 0, k % 4, k >> 2, 1, 1, GL.RGBA,
            GL.UNSIGNED_BYTE, 'data'], expect: 'taken',
        data: Uint8Array.of(k * 16 + frame, k, frame, 255) });
    const frame = (/** @type {number} */ n)=>[
        ...Array.from({ length: 16 }, (_, k)=>image(k, n)), atHost('glFlush')];
    // What the level is then, `copiedImages` holds both renderers to.
    const { wrong, doubts } = sequence([{ make: COPIED }, atHost('glFlush'),
        ...frame(1), ...frame(2), ...frame(3)]);
    assert.deepEqual(wrong, []);
    assert.equal(doubts.runs.doubtful, 1, JSON.stringify(doubts.by));
});

test('a getter after calls the ring took sees them, and the first error is the one kept', ()=>{
    const colour = [0.25, 0.5, 0.75, 1];
    const { wrong, answers } = sequence([
        { ring: 'glColor4f', args: floats(colour), expect: 'taken' },
        { host: 'glGetFloatv', args: [GL.CURRENT_COLOR, 'out'], out: 16 },
        { ring: 'glEnable', args: [BAD], expect: 'taken' },
        { ring: 'glLineWidth', args: [f(0)], expect: 'taken' },
        { ring: 'glEnable', args: [GL.BLEND], expect: 'taken' },
        { host: 'glGetError' },
        { host: 'glGetError' },
        { host: 'glIsEnabled', args: [GL.BLEND] },
        // Inside glBegin/glEnd: a vertex is taken there, a matrix mode is an error and
        // the host's, as the block keeps the mode.
        { ring: 'glBegin', args: [GL.TRIANGLES], expect: 'taken' },
        { ring: 'glVertex2f', args: floats([0, 0]), expect: 'taken' },
        { ring: 'glMatrixMode', args: [GL.PROJECTION], expect: 'trap' },
        { ring: 'glColor3ub', args: [0xff, 0, 0x80], expect: 'taken' },
        { ring: 'glEnd', args: [], expect: 'taken' },
        { host: 'glGetError' },
        { host: 'glGetIntegerv', args: [GL.MATRIX_MODE, 'out'], out: 4 },
        { host: 'glGetFloatv', args: [GL.CURRENT_COLOR, 'out'], out: 16 },
    ]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(answers, [
        [0, floatBytes(colour)], GL.INVALID_ENUM, GL.NO_ERROR, GL.TRUE, GL.INVALID_OPERATION,
        [0, u32(GL.MODELVIEW)], [0, floatBytes([1, 0, 0x80 / 255, 1])],
    ]);
});

test('a display list compiled from calls the ring took holds what they held when made', ()=>{
    const first = floats([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0, 1, 2, 3, 1]);
    const second = floats([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 5, 6, 7, 1]);
    const { wrong, answers } = sequence([
        { host: 'glNewList', args: [1, GL.COMPILE] },
        { ring: 'glLoadMatrixf', args: ['data'], data: first, expect: 'taken' },
        { ring: 'glMultMatrixf', args: ['data'], data: second, expect: 'taken' },
        { ring: 'glProgramEnvParameter4fvARB', args: [GL.VERTEX_PROGRAM_ARB, 0, 'data'],
            data: floats([1, 2, 3, 4]), expect: 'taken' },
        { ring: 'glProgramEnvParameter4fvARB', args: [GL.VERTEX_PROGRAM_ARB, 1, 'data'],
            data: floats([5, 6, 7, 8]), expect: 'taken' },
        { ring: 'glColor3fv', args: ['data'], data: floats([0.5, 0.25, 1]), expect: 'taken' },
        { host: 'glEndList' },
        { host: 'glGetFloatv', args: [GL.MODELVIEW_MATRIX, 'out'], out: 64 },
        { ring: 'glLoadIdentity', args: [], expect: 'taken' },
        { host: 'glCallList', args: [1] },
        { host: 'glGetFloatv', args: [GL.MODELVIEW_MATRIX, 'out'], out: 64 },
        { host: 'glGetProgramEnvParameterfvARB', args: [GL.VERTEX_PROGRAM_ARB, 0, 'out'],
            out: 16 },
        { host: 'glGetError' },
    ]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(answers.at(-3), [0, floatBytes([2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 2, 0,
        11, 14, 17, 1])], 'the product of the two matrices, not the second twice');
    assert.deepEqual(answers.at(-2), [0, floatBytes([1, 2, 3, 4])]);
});

test('a ring that fills leaves the call to the host after the ones before it, and starts over',
    ()=>{
        /** @type {Step[]} */
        const steps = [
            { ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1], expect: 'taken' },
            { ring: 'glBufferDataARB', args: [GL.ARRAY_BUFFER, 16384, 0, GL.DYNAMIC_DRAW],
                expect: 'taken' },
        ];
        // A record of twelve kilobytes a step: the ring's megabyte fills three times.
        for (let i = 0; i < 300; i++)
        {
            steps.push({ ring: 'glBufferSubDataARB', args: [GL.ARRAY_BUFFER, (i * 37) % 4000,
                12001, 'data'], data: Uint8Array.from({ length: 12001 }, (unused, k)=>k + i) });
            if (i % 50 === 7)
            {
                steps.push({ ring: 'glEnable', args: [BAD] });
            }
        }
        steps.push(
            { host: 'glGetBufferSubDataARB', args: [GL.ARRAY_BUFFER, 0, 4096, 'out'], out: 4096 },
            { host: 'glGetError' }, { host: 'glGetError' });
        const { wrong, answers, trapped } = sequence(steps);
        assert.deepEqual(wrong, []);
        assert.ok(trapped > 0, 'the ring filled, and the routine left a call to the host');
        assert.ok(trapped < 30, `${trapped} of 306 calls left to the host: the ring started over`);
        assert.deepEqual(answers.slice(1), [GL.INVALID_ENUM, GL.NO_ERROR]);
    });

test('a ring of the longest records starts over too, though none of them fits its end', ()=>{
    // Fourteen fill it but for 67 KiB, where a record of a shorter kind would still go.
    const steps = /** @type {Step[]} */ ([
        { ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1], expect: 'taken' },
        { ring: 'glBufferDataARB', args: [GL.ARRAY_BUFFER, MOST, 0, GL.DYNAMIC_DRAW],
            expect: 'taken' },
        ...Array.from({ length: 100 }, (unused, i)=>({ ring: 'glBufferSubDataARB',
            args: [GL.ARRAY_BUFFER, i, 70_001, 'data'],
            data: Uint8Array.from({ length: 70_001 }, (none, k)=>k * 3 + i) })),
        { host: 'glGetBufferSubDataARB', args: [GL.ARRAY_BUFFER, 0, 4096, 'out'], out: 4096 }]);
    const { wrong, trapped } = sequence(steps);
    assert.deepEqual(wrong, []);
    assert.ok(trapped > 1 && trapped < 9, `${trapped} of 100 left to the host`);
});

test('with no context current the routine leaves the call to the host, which does nothing, '
    + 'and a context is its own thread\'s', ()=>{
    const { wrong, answers } = sequence([
        { ring: 'glClearColor', args: floats([1, 0, 0, 1]), expect: 'taken' },
        { host: 'wglGetCurrentContext', keep: 'first' },
        { host: 'wglDeleteContext', args: ['first'] },
        // The context is gone and the TEB's slot with it.
        { ring: 'glClearColor', args: floats([0, 1, 0, 1]), expect: 'trap' },
        { ring: 'glEnable', args: [BAD], expect: 'trap' },
        { host: 'glGetError' },
        { host: 'wglCreateContext', args: [HDC], keep: 'second' },
        { host: 'wglMakeCurrent', args: [HDC, 'second'] },
        { host: 'glGetFloatv', args: [GL.COLOR_CLEAR_VALUE, 'out'], out: 16 },
        // The second thread has none.
        { ring: 'glEnable', args: [GL.BLEND], on: 1, expect: 'trap' },
        { host: 'glGetError', on: 1 },
        { host: 'wglCreateContext', args: [HDC], on: 1, keep: 'third' },
        { host: 'wglMakeCurrent', args: [HDC, 'third'], on: 1 },
        { ring: 'glEnable', args: [BAD], on: 1, expect: 'taken' },
        { ring: 'glClearColor', args: floats([0, 0, 1, 1]), on: 1, expect: 'taken' },
        // Not the first thread's error, nor its colour.
        { host: 'glGetError' },
        { host: 'glGetFloatv', args: [GL.COLOR_CLEAR_VALUE, 'out'], out: 16 },
        { host: 'wglDeleteContext', args: ['third'] },
        { host: 'glGetError', on: 1 },
        { host: 'glGetFloatv', args: [GL.COLOR_CLEAR_VALUE, 'out'], on: 1, out: 16 },
        { host: 'wglMakeCurrent', args: [HDC, 0], on: 1 },
        { ring: 'glEnable', args: [GL.BLEND], on: 1, expect: 'trap' },
        { host: 'wglMakeCurrent', args: [HDC, 'third'], on: 1 },
        { host: 'glIsEnabled', args: [GL.BLEND], on: 1 },
        { ring: 'glDisable', args: [GL.DITHER], expect: 'taken' },
        { host: 'glIsEnabled', args: [GL.DITHER] },
    ]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(answers.filter(answer=>typeof answer !== 'number' || answer < 0x10000), [
        1, GL.INVALID_OPERATION, 1, [0, floatBytes([0, 0, 0, 0])], GL.INVALID_OPERATION, 1,
        GL.NO_ERROR, [0, floatBytes([0, 0, 0, 0])], 0, GL.INVALID_ENUM,
        [0, floatBytes([0, 0, 1, 1])], 1, 1, GL.FALSE, GL.FALSE,
    ]);
});

test('a scalar form given a parameter only the vector form takes is GL_INVALID_ENUM',
    ()=>{
        const { wrong, answers } = sequence([
            { ring: 'glTexGenf', args: [GL.S, GL.OBJECT_PLANE, f(7)], expect: 'taken' },
            { host: 'glGetError' },
            { ring: 'glTexEnvf', args: [GL.TEXTURE_ENV, GL.TEXTURE_ENV_COLOR, f(0.5)],
                expect: 'taken' },
            { host: 'glGetError' },
            { ring: 'glTexParameteri', args: [GL.TEXTURE_2D, GL.TEXTURE_BORDER_COLOR, 0x7fffffff],
                expect: 'taken' },
            { host: 'glGetError' },
        ]);
        assert.deepEqual(wrong, []);
        assert.deepEqual(answers, [GL.INVALID_ENUM, GL.INVALID_ENUM, GL.INVALID_ENUM]);
    });

/** A seeded generator of numbers in [0, 1) (mulberry32). @param {number} seed */
const seeded = seed=>()=>{
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/**
 * Where a step's data holds what a pointer of the program's memory reads: the
 * same positions, colours and coordinates each step, past 64 bytes of the
 * step's own (indices, a buffer's bytes) that the next step writes over.
 */
const VERTICES = 64;
const COLOURS = VERTICES + 36;
const COORDS = COLOURS + 12;
/** The array buffer's store: the same three arrays, from 0. */
const STORE = 72;

/**
 * A program of client-array state, buffer data and draws, `length` steps long,
 * every call one the context takes: the indices a draw copies and the bytes a
 * buffer takes change step by step, so a record read late draws otherwise.
 *
 * @param {() => number} random @param {number} length
 * @returns {Step[]}
 */
function arraysProgram(random, length){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const arrays = new Uint8Array(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]).buffer);
    const fixed = new Uint8Array(STORE);
    fixed.set(arrays, 0);
    fixed.set([255, 0, 0, 64, 0, 255, 0, 64, 0, 0, 255, 64], 36);
    fixed.set(new Uint8Array(new Float32Array([0, 0, 1, 0, 0, 1]).buffer), 48);
    /** A step's data: its own bytes, then the arrays. @param {number[]} own */
    const data = (own = [])=>{
        const bytes = new Uint8Array(VERTICES + STORE);
        bytes.set(Uint8Array.from({ length: VERTICES }, ()=>Math.floor(random() * 256)));
        bytes.set(own.slice(0, VERTICES));
        bytes.set(fixed, VERTICES);
        return bytes;
    };
    /** @param {number} offset @param {number} client */
    const where = (offset, client)=>(bound.array ? offset : client);
    const bound = { array: 0, element: 0 };
    /** @type {Step[]} */
    const steps = [
        { host: 'glEnable', args: [GL.BLEND] },
        { host: 'glBlendFunc', args: [GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA] },
        { host: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 1] },
        { host: 'glBufferDataARB', args: [GL.ARRAY_BUFFER, STORE, 'data', GL.STREAM_DRAW],
            data: fixed },
        { host: 'glBindBufferARB', args: [GL.ELEMENT_ARRAY_BUFFER, 2] },
        { host: 'glBufferDataARB', args: [GL.ELEMENT_ARRAY_BUFFER, 6, 'data', GL.STATIC_DRAW],
            data: SHORTS },
        { host: 'glBindBufferARB', args: [GL.ELEMENT_ARRAY_BUFFER, 0] },
        { host: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 0] },
        { host: 'glColor4f', args: floats([0.1, 0.2, 0.3, 0.4]) },
    ];
    /** @type {Record<string, () => Step>} */
    const makers = {
        bindArray: ()=>{
            bound.array = pick([0, 1]);
            return { ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, bound.array] };
        },
        bindElements: ()=>{
            bound.element = pick([0, 2]);
            return { ring: pick(['glBindBufferARB', 'glBindBuffer']),
                args: [GL.ELEMENT_ARRAY_BUFFER, bound.element] };
        },
        vertex: ()=>({ ring: 'glVertexPointer',
            args: [3, GL.FLOAT, 0, where(0, DATA + VERTICES)] }),
        colour: ()=>({ ring: 'glColorPointer',
            args: [4, GL.UNSIGNED_BYTE, 0, where(36, DATA + COLOURS)] }),
        coords: ()=>({ ring: 'glTexCoordPointer',
            args: [2, GL.FLOAT, 0, where(48, DATA + COORDS)] }),
        attribute: ()=>({ ring: pick(['glVertexAttribPointerARB', 'glVertexAttribPointer']),
            args: [pick([1, 6, 7, 9]), 2, GL.FLOAT, 0, 0, where(48, DATA + COORDS)] }),
        enable: ()=>({ ring: pick(['glEnableClientState', 'glDisableClientState']),
            args: [pick([GL.VERTEX_ARRAY, GL.VERTEX_ARRAY, GL.COLOR_ARRAY, GL.TEXTURE_COORD_ARRAY,
                GL.NORMAL_ARRAY])] }),
        enableAttribute: ()=>({ ring: pick(['glEnableVertexAttribArrayARB',
            'glDisableVertexAttribArrayARB', 'glDisableVertexAttribArray']),
        args: [pick([1, 6, 7, 9])] }),
        unit: ()=>({ ring: 'glClientActiveTextureARB', args: [GL.TEXTURE0 + pick([0, 1, 2])] }),
        elements: ()=>{
            const order = pick([[0, 1, 2], [2, 1, 0], [1, 2, 0]]);
            const type = bound.element ? GL.UNSIGNED_SHORT
                : pick([GL.UNSIGNED_BYTE, GL.UNSIGNED_SHORT, GL.UNSIGNED_INT]);
            const size = type === GL.UNSIGNED_BYTE ? 1 : type === GL.UNSIGNED_SHORT ? 2 : 4;
            const own = order.flatMap((/** @type {number} */ index)=>[index, 0, 0, 0].slice(0, size));
            return pick([
                { ring: 'glDrawElements', args: [GL.TRIANGLES, 3, type,
                    bound.element ? 0 : 'data'], data: data(own) },
                { ring: 'glDrawRangeElementsEXT', args: [GL.TRIANGLES, 0, 2, 3, type,
                    bound.element ? 0 : 'data'], data: data(own) },
            ]);
        },
        // Of colours the next step writes over.
        arrays: ()=>{
            const bytes = data();
            bytes.subarray(COLOURS, COORDS).forEach((unused, i, colours)=>{
                colours[i] = Math.floor(random() * 256);
            });
            return { ring: 'glDrawArrays', args: [GL.TRIANGLES, 0, 3], data: bytes };
        },
        store: ()=>(bound.array
            ? { ring: 'glBufferSubDataARB', args: [GL.ARRAY_BUFFER, 0, 36, 'data'],
                data: data([...new Uint8Array(new Float32Array(Array.from({ length: 9 },
                    ()=>random() * 2 - 1)).buffer)]) }
            : { ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 0] }),
        check: ()=>({ host: 'glGetError' }),
    };
    const kinds = Object.keys(makers);
    for (let i = 0; i < length; i++)
    {
        const step = makers[pick(kinds)]();
        steps.push({ data: data(), ...step });
    }
    steps.push({ host: 'glGetError' });
    return steps;
}

test('seeded programs of arrays, bindings and draws leave the contexts and their pictures '
    + 'as made at once', { timeout: 300000 }, ()=>{
    /** @type {Set<string>} */
    const taken = new Set();
    for (let seed = 1; seed <= 12; seed++)
    {
        const outcome = sequence(arraysProgram(seeded(seed), 150));
        assert.deepEqual(outcome.wrong, [], `seed ${seed}`);
        assert.ok(outcome.answers.at(-1) === GL.NO_ERROR, `seed ${seed}: every call was taken`);
        outcome.taken.forEach(name=>taken.add(name));
    }
    for (const name of ['glDrawElements', 'glDrawRangeElementsEXT', 'glDrawArrays',
        'glVertexPointer', 'glColorPointer', 'glTexCoordPointer', 'glVertexAttribPointerARB',
        'glEnableClientState', 'glDisableClientState', 'glEnableVertexAttribArrayARB',
        'glClientActiveTextureARB', 'glBindBufferARB', 'glBufferSubDataARB'])
    {
        assert.ok(taken.has(name), `the routine of ${name} took some of its calls`);
    }
});

/** Each pointer call as a program makes it, and the same with one word of it other: a good one, or
 * one that is an error. The address is the last. @type {[string, number[], number[][]][]} */
const POINTED = [
    ['glVertexPointer', [3, GL.FLOAT, 0, 16], [[4, GL.FLOAT, 0, 16], [1, GL.FLOAT, 0, 16],
        [3, GL.DOUBLE, 0, 16], [3, BAD, 0, 16], [3, GL.FLOAT, 12, 16], [3, GL.FLOAT, -4, 16]]],
    ['glColorPointer', [4, GL.UNSIGNED_BYTE, 0, 16], [[3, GL.UNSIGNED_BYTE, 0, 16],
        [2, GL.UNSIGNED_BYTE, 0, 16], [4, BAD, 0, 16], [4, GL.UNSIGNED_BYTE, -4, 16]]],
    ['glNormalPointer', [GL.FLOAT, 12, 16], [[GL.UNSIGNED_BYTE, 12, 16], [GL.FLOAT, -1, 16],
        [GL.SHORT, 12, 16]]],
    ['glTexCoordPointer', [2, GL.FLOAT, 0, 16], [[5, GL.FLOAT, 0, 16], [2, BAD, 0, 16],
        [2, GL.FLOAT, -8, 16], [4, GL.FLOAT, 0, 16]]],
    ['glVertexAttribPointerARB', [6, 2, GL.FLOAT, 0, 0, 16], [[16, 2, GL.FLOAT, 0, 0, 16],
        [7, 2, GL.FLOAT, 0, 0, 16], [6, 5, GL.FLOAT, 0, 0, 16], [6, 2, BAD, 0, 0, 16],
        [6, 2, GL.FLOAT, 1, 0, 16], [6, 2, GL.FLOAT, 0, -4, 16]]],
];

test('a pointer call like the array\'s last but for one word is taken, refused and kept as one'
    + ' made at once', ()=>{
    for (const [name, good, others] of POINTED)
    {
        // A place that holds nothing is no pointer of zeroes.
        const steps = [atHost('glGetError'), step(name, ...good.map(()=>0)), atHost('glGetError')];
        for (const other of others)
        {
            steps.push(step(name, ...good), step(name, ...other), step('glDepthFunc', GL.LESS),
                atHost('glGetError'), step(name, ...good), step(name, ...good),
                atHost('glGetError'));
        }
        const { wrong, answers } = sequence(steps);
        assert.deepEqual(wrong, [], name);
        assert.ok(answers.some(answer=>answer !== GL.NO_ERROR), `${name}: some are errors`);
    }
});

test('a pointer set again over another buffer, or over the program\'s memory, is of that', ()=>{
    for (const [name, good] of POINTED)
    {
        /** @type {Step[]} */
        const steps = [];
        for (const from of [0, 1, 2])
        {
            for (const to of [0, 1, 2])
            {
                steps.push(step('glBindBufferARB', GL.ARRAY_BUFFER, from), step(name, ...good),
                    step('glBindBufferARB', GL.ARRAY_BUFFER, to), step(name, ...good),
                    atHost('glFinish'));
            }
        }
        // What the routines kept is held against the context at each glFinish.
        assert.deepEqual(sequence(steps).wrong, [], name);
    }
});

/**
 * A program of calls an error hangs on, of few arguments, so that each comes again after what
 * it hangs on has changed: names of one target asked for another and deleted, framebuffers
 * with and without an image, their buffers chosen, primitives left open, lists compiled of
 * calls that are errors, a buffer's store made for good, programs that are not there.
 *
 * @param {() => number} random @param {number} length
 * @param {boolean} calm  fewer errors, and none of the calls that are in doubt each time, so
 *     that questions with no doubt come often
 * @returns {Step[]}
 */
function doubtfulProgram(random, length, calm){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const name = ()=>pick([0, 1, 2, 3]);
    /** Mostly what there is, now and then what there is not. @param {readonly number[]} list */
    const some = list=>(random() < (calm ? 0.01 : 0.06) ? BAD : pick(list));
    const texture = ()=>some([GL.TEXTURE_2D, GL.TEXTURE_2D, GL.TEXTURE_CUBE_MAP]);
    const bound = ()=>some([GL.ARRAY_BUFFER, GL.ELEMENT_ARRAY_BUFFER]);
    const size = ()=>(random() < 0.05 ? -1 : 4);
    const mode = ()=>some([GL.TRIANGLES, GL.TRIANGLES, GL.LINES]);
    /** @param {string} call @param {(() => any)[]} args @returns {() => Step} */
    const ring = (call, ...args)=>()=>({ ring: call, args: args.map(arg=>arg()) });
    /** @param {string} call @param {(() => any)[]} args @returns {() => Step} */
    const host = (call, ...args)=>()=>({ host: call, args: args.map(arg=>arg()) });
    const is = (/** @type {any} */ value)=>()=>value;
    /** @type {(() => Step)[]} */
    const makers = [
        ring('glEnable', ()=>some([GL.BLEND, GL.DEPTH_TEST, GL.CULL_FACE])),
        ring('glDisable', ()=>some([GL.BLEND, GL.DEPTH_TEST, GL.CULL_FACE])),
        ring('glBindTexture', texture, name),
        ring('glBindBufferARB', bound, name),
        ring('glBindProgramARB', ()=>some([GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB]), name),
        ring('glBindFramebufferEXT', ()=>some([GL.FRAMEBUFFER, GL.DRAW_FRAMEBUFFER,
            GL.READ_FRAMEBUFFER]), ()=>pick([0, 1, 2])),
        ring('glDrawBuffer', ()=>some([GL.NONE, GL.BACK, GL.COLOR_ATTACHMENT0])),
        ring('glReadBuffer', ()=>some([GL.NONE, GL.BACK, GL.COLOR_ATTACHMENT0])),
        ring('glClear', ()=>pick([GL.COLOR_BUFFER_BIT, GL.COLOR_BUFFER_BIT, 0x10000000])),
        ring('glDrawArrays', mode, is(0), size),
        ring('glDrawElements', mode, ()=>(random() < 0.1 ? -1 : 3),
            ()=>some([GL.UNSIGNED_SHORT]), is('data')),
        ring('glDrawRangeElementsEXT', mode, is(1), ()=>pick([0, 2, 2]), is(3),
            is(GL.UNSIGNED_SHORT), is('data')),
        ring('glBegin', mode),
        ring('glVertex3f', is(0), is(0), is(0)),
        ring('glEnd'),
        ring('glEnd'),
        ring('glLoadIdentity'),
        ring('glPushMatrix'),
        ring('glPopMatrix'),
        ring('glLockArraysEXT', ()=>pick([0, 0, 0, -1]), ()=>pick([3, 3, 3, 0])),
        ring('glUnlockArraysEXT'),
        ring('glPixelStorei', ()=>some([GL.UNPACK_ALIGNMENT, GL.PACK_ROW_LENGTH]),
            ()=>pick([1, 4, 4, -1])),
        ring('glMaterialfv', ()=>some([GL.FRONT, GL.BACK]), ()=>some([GL.DIFFUSE, GL.EMISSION,
            GL.SHININESS]), is('data')),
        ring('glViewport', is(0), is(0), size, size),
        ring('glLineWidth', ()=>pick([f(1), f(2), f(1), f(0)])),
        ring('glTexParameteri', texture, is(GL.TEXTURE_MIN_FILTER),
            ()=>some([GL.NEAREST, GL.LINEAR])),
        ring('glTexEnvfv', is(GL.TEXTURE_ENV), ()=>pick([GL.TEXTURE_ENV_COLOR,
            GL.TEXTURE_ENV_MODE]), is('data')),
        ring('glBufferDataARB', bound, is(16), is(0), ()=>some([GL.STATIC_DRAW])),
        ring('glBufferSubDataARB', bound, is(0), ()=>pick([4, 32]), is('data')),
        ring('glUseProgram', ()=>pick([0, 2, 2, 7])),
        ring('glUniform1f', ()=>pick([0, 1]), is(f(1))),
        ring('glTexSubImage2D', is(GL.TEXTURE_2D), is(0), ()=>pick([0, 1]), is(0), ()=>pick([1, 8]),
            is(1), is(GL.RGBA), is(GL.UNSIGNED_BYTE), is('data')),
        ring('glCopyTexSubImage2D', is(GL.TEXTURE_2D), is(0), is(0), is(0), is(0), is(0),
            ()=>pick([1, 8]), is(1)),
        host('glNewList', is(1), ()=>pick([GL.COMPILE, GL.COMPILE_AND_EXECUTE])),
        host('glEndList'),
        host('glEndList'),
        host('glCallList', is(1)),
        host('glPushAttrib', is(0xfffff)),
        host('glPopAttrib'),
        host('glBufferStorage', bound, is(16), is(0), is(0)),
        host('glTexImage2D', is(GL.TEXTURE_2D), is(0), is(GL.RGBA), ()=>pick([0, 4, 4]),
            is(4), is(0), is(GL.RGBA), is(GL.UNSIGNED_BYTE), is(0)),
        host('glFramebufferTexture2DEXT', is(GL.FRAMEBUFFER), is(GL.COLOR_ATTACHMENT0),
            is(GL.TEXTURE_2D), name, is(0)),
        ()=>({ host: pick(['glDeleteTextures', 'glDeleteBuffersARB', 'glDeleteProgramsARB',
            'glDeleteFramebuffersEXT']), args: [1, 'data'], data: [name()] }),
    ];
    /** @type {Step[]} */
    const steps = [{ make: uniforms }, { host: 'glGetError' }];
    for (let i = 0; i < length; i++)
    {
        const step = pick(makers)();
        if (calm && (step.ring && !PROOFS[step.ring].key || PAIRED.has(step.ring ?? '')))
        {
            continue;
        }
        if (step.host === 'glCallList')
        {
            // Never into itself: such a list is made as many times as its nesting allows.
            steps.push({ host: 'glEnd' }, { host: 'glEndList' });
        }
        steps.push({ data: [0x00010000, 2, 0, 0], ...step });
        if (random() < 0.4)
        {
            steps.push({ host: 'glGetError' });
        }
    }
    return steps;
}

test('a run whose calls its routines have all seen raises no error, whatever became of what '
    + 'they name', { timeout: 300000 }, ()=>{
    let sure = 0;
    let raised = 0;
    for (let seed = 1; seed <= 40; seed++)
    {
        const { wrong, answers, doubts } = sequence(doubtfulProgram(seeded(seed), 400,
            seed % 2 === 0));
        assert.deepEqual(wrong, [], `seed ${seed}`);
        sure += doubts.errors.sure;
        raised += answers.filter(answer=>typeof answer === 'number' && answer >= 0x500
            && answer <= 0x506).length;
    }
    assert.ok(sure > 300, `${sure} questions with no doubt`);
    assert.ok(raised > 500, `${raised} errors`);
});

/** Words that are four numbers' and four others: zeros of both signs, NaNs of two kinds. */
const WORDS = [0, 0x80000000, 0x3f800000, 0x7fc00000, 0x7fc00123, 0xffc00000];

/**
 * A program that writes its programs' parameters by every road there is, most of them with what
 * they hold, and reads them back: `length` steps, on two contexts that come to share their
 * programs, current on two threads at once and one after the other on one.
 *
 * @param {() => number} random @param {number} length
 * @param {boolean} calm  few errors, and most values the same, so that most calls may be left out
 * @returns {Step[]}
 */
function parametersProgram(random, length, calm){
    const pick = (/** @type {readonly any[]} */ list)=>list[Math.floor(random() * list.length)];
    const target = ()=>(random() < (calm ? 0.002 : 0.03) ? BAD
        : pick([GL.VERTEX_PROGRAM_ARB, GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB]));
    const index = ()=>(random() < (calm ? 0.004 : 0.05) ? pick([95, 96, 255, 256, 0xffffffff])
        : pick([0, 1, 61]));
    // Few values, or a parameter would seldom be given what it holds.
    const values = ()=>(calm && random() < 0.9 ? [0x3f800000, 0, 0x7fc00123, 0x80000000]
        : pick([[0, 0, 0, 0], [0x80000000, 0, 0, 0],
            [0, 0, 0, 0x3f800000], [0x3f800000, 0x7fc00000, 0, 0],
            [0x3f800000, 0x7fc00123, 0, 0],
            [pick(WORDS), pick(WORDS), pick(WORDS), pick(WORDS)]]));
    const kind = ()=>pick(['Env', 'Local']);
    let on = 0;
    let [begun, second, beside] = [false, false, false];
    /** @type {Step[]} */
    const steps = [{ host: 'wglGetCurrentContext', keep: 'first' },
        { host: 'wglCreateContext', args: [HDC], keep: 'second' }];
    /** @param {Step} step */
    const add = step=>steps.push({ ...step, on });
    /** Each parameter there may be, read on both. @param {number} thread */
    const readAll = thread=>{
        for (const at of [GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB])
        {
            for (const which of [0, 1, 61, 95])
            {
                for (const of of ['Env', 'Local'])
                {
                    steps.push({ host: `glGetProgram${of}ParameterfvARB`, args: [at, which, 'out'],
                        out: 16, on: thread });
                }
            }
        }
    };
    for (let i = 0; i < length; i++)
    {
        // Calm, the calls that make all unknown come seldom.
        const chance = calm && random() < 0.85 ? random() * 0.7 : random();
        if (chance < 0.7)
        {
            const words = values();
            const [at, which] = [target(), index()];
            add(random() < 0.7 ? { ring: `glProgram${kind()}Parameter4fvARB`,
                args: [at, which, 'data'], data: words }
                : { ring: `glProgram${kind()}Parameter4fARB`, args: [at, which, ...words] });
        }
        else if (chance < 0.82)
        {
            // A name bound to both targets is refused at one of them.
            add({ ring: 'glBindProgramARB', args: [target(), pick([0, 1, 2, 3])] });
        }
        else if (chance < 0.86)
        {
            add({ host: `glProgram${kind()}Parameter4dvARB`, args: [target(), index(), 'data'],
                data: pick([0, 1, -0]) === 1 ? [0, 0x3ff00000, 0, 0, 0, 0, 0, 0]
                    : [0, 0x80000000, 0, 0, 0, 0, 0, 0] });
        }
        else if (chance < 0.88)
        {
            add({ host: 'glDeleteProgramsARB', args: [1, 'data'], data: [pick([1, 2, 3])] });
        }
        else if (chance < 0.91)
        {
            // Never into itself, as an end refused inside glBegin would leave it.
            steps.push({ host: 'glEnd', on }, { host: 'glEndList', on },
                { host: 'glCallList', args: [1], on });
            begun = false;
        }
        else if (chance < 0.93)
        {
            add({ host: 'glNewList', args: [1, pick([GL.COMPILE, GL.COMPILE_AND_EXECUTE])] });
        }
        else if (chance < 0.955)
        {
            begun = !begun;
            add(begun ? { ring: 'glBegin', args: [GL.TRIANGLES] } : { ring: 'glEnd' });
        }
        else if (chance < 0.97)
        {
            // The other context: on a thread of its own beside this one, or in its place.
            steps.push({ host: 'glEnd', on }, { host: 'glEndList', on });
            begun = false;
            if (!second)
            {
                steps.push({ host: 'wglShareLists', args: ['first', 'second'], on: 0 });
            }
            second = true;
            beside = random() < 0.5;
            steps.push({ host: 'wglMakeCurrent', args: [HDC, 0], on: 0 },
                { host: 'wglMakeCurrent', args: [HDC, 0], on: 1 },
                { host: 'wglMakeCurrent', args: [HDC, beside || random() < 0.5 ? 'first'
                    : 'second'], on: 0 });
            if (beside)
            {
                steps.push({ host: 'wglMakeCurrent', args: [HDC, 'second'], on: 1 });
            }
            on = 0;
        }
        else if (chance < 0.985)
        {
            // Whichever's turn it is, no list and no primitive left open.
            steps.push({ host: 'glEnd', on }, { host: 'glEndList', on });
            begun = false;
            on = beside ? 1 - on : 0;
        }
        else
        {
            add({ host: `glGetProgram${kind()}ParameterfvARB`, args: [target(), index(), 'out'],
                out: 16 });
            add({ host: 'glGetError' });
        }
    }
    steps.push({ host: 'glEnd', on }, { host: 'glEndList', on });
    readAll(on);
    return steps;
}

// A 32-bit process's routines alone keep that.
test('parameters written with what they hold make no record, and each holds what it would',
    { timeout: 300000, skip: BITS === 64 }, ()=>{
        let left = 0;
        let forgotten = 0;
        for (let seed = 1; seed <= 60; seed++)
        {
            const { wrong, repeats } = sequence(parametersProgram(seeded(seed), 500,
                seed % 2 === 0));
            assert.deepEqual(wrong, [], `seed ${seed}`);
            left += repeats.left;
            forgotten += repeats.forgotten;
        }
        assert.ok(left > 1500, `${left} left out`);
        assert.ok(forgotten > 500, `${forgotten} times unknown`);
    });

/** A program, 4, whose geometry shader takes points and no other primitive. @param {Gl} gl */
const pointsOnly = gl=>{
    const program = [[GL.VERTEX_SHADER, `#version 150 compatibility
void main() { gl_Position = gl_Vertex; }`], [GL.GEOMETRY_SHADER, `#version 150 compatibility
layout(points) in; layout(points, max_vertices = 1) out;
void main() { gl_Position = gl_in[0].gl_Position; EmitVertex(); }`],
    [GL.FRAGMENT_SHADER, `#version 150 compatibility
void main() { gl_FragColor = vec4(1.0); }`]].map(([kind, text])=>{
        const shader = gl('glCreateShader', /** @type {number} */ (kind));
        const at = gl.put(new TextEncoder().encode(`${text}\0`));
        gl('glShaderSource', shader, 1, gl.put([at]), 0);
        gl('glCompileShader', shader);
        return shader;
    });
    const made = gl('glCreateProgram');
    program.forEach(shader=>gl('glAttachShader', made, shader));
    gl('glLinkProgram', made);
    assert.equal(made, 4);
};

/** @param {string} ring @param {(number | string)[]} args @returns {Step} */
const step = (ring, ...args)=>({ ring, args, data: [0x00010000, 2, 0, 0] });
/** @param {string} host @param {(number | string)[]} args @returns {Step} */
const atHost = (host, ...args)=>({ host, args, data: [1, 0, 0, 0] });

/**
 * What a call's error hangs on beside its arguments: the calls that are all taken with no
 * error, then those of them that make the last one an error. Only the last could raise the
 * doubt, as every call before it has been seen.
 *
 * @type {Record<string, { made?: Step[], seen: Step[], then: Step[], error: number }>}
 */
const HANGS = {
    'the framebuffer drawn into': {
        seen: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glBindFramebufferEXT', GL.FRAMEBUFFER, 0), step('glClear', GL.COLOR_BUFFER_BIT)],
        then: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glClear', GL.COLOR_BUFFER_BIT)],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'the framebuffer of a draw by arrays': {
        made: [{ make: drawable() }],
        seen: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glBindFramebufferEXT', GL.FRAMEBUFFER, 0),
            step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        then: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'the framebuffer of a draw by elements': {
        made: [{ make: drawable() }],
        seen: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glBindFramebufferEXT', GL.FRAMEBUFFER, 0),
            step('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data')],
        then: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glDrawElements', GL.TRIANGLES, 3, GL.UNSIGNED_SHORT, 'data')],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'the framebuffer of a primitive': {
        made: [],
        seen: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            step('glBindFramebufferEXT', GL.FRAMEBUFFER, 0), step('glBegin', GL.TRIANGLES),
            step('glVertex3f', 0, 0, 0), step('glEnd')],
        then: [step('glBindFramebufferEXT', GL.FRAMEBUFFER, 1), step('glBegin', GL.TRIANGLES),
            step('glVertex3f', 0, 0, 0), step('glEnd')],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'vertices to draw into it': {
        made: [atHost('glBindFramebufferEXT', GL.FRAMEBUFFER, 1)],
        seen: [step('glDrawArrays', GL.TRIANGLES, 0, 0), step('glBegin', GL.TRIANGLES),
            step('glEnd'), atHost('glGetError')],
        then: [step('glBegin', GL.TRIANGLES), step('glVertex3f', 0, 0, 0), step('glEnd')],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'the buffers a clear reaches': {
        made: [{ make: COPIED }, atHost('glBindFramebufferEXT', GL.FRAMEBUFFER, 1),
            atHost('glFramebufferTexture2DEXT', GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0,
                GL.TEXTURE_2D, 5, 0)],
        seen: [step('glDrawBuffer', GL.COLOR_ATTACHMENT0 + 1),
            step('glDrawBuffer', GL.COLOR_ATTACHMENT0), step('glClear', GL.COLOR_BUFFER_BIT)],
        then: [step('glDrawBuffer', GL.COLOR_ATTACHMENT0 + 1),
            step('glClear', GL.COLOR_BUFFER_BIT)],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'the program in use': {
        made: [{ make: uniforms }],
        seen: [step('glUniform1f', 0, f(1)), step('glUseProgram', 0)],
        then: [step('glUseProgram', 0), step('glUniform1f', 0, f(1))],
        error: GL.INVALID_OPERATION,
    },
    'the primitives its geometry shader takes, at glBegin': {
        made: [{ make: pointsOnly }],
        seen: [step('glUseProgram', 4), step('glUseProgram', 0),
            step('glBegin', GL.TRIANGLES), step('glEnd')],
        then: [step('glUseProgram', 4), step('glBegin', GL.TRIANGLES)],
        error: GL.INVALID_OPERATION,
    },
    'the primitives its geometry shader takes, at a draw': {
        made: [{ make: drawable() }, { make: pointsOnly }],
        seen: [step('glUseProgram', 4), step('glUseProgram', 0),
            step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        then: [step('glUseProgram', 4), step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        error: GL.INVALID_OPERATION,
    },
    'what a name was made for since': {
        seen: [step('glBindTexture', GL.TEXTURE_2D, 1)],
        then: [atHost('glDeleteTextures', 1, 'data'),
            atHost('glBindTexture', GL.TEXTURE_CUBE_MAP, 1), atHost('glGetError'),
            step('glBindTexture', GL.TEXTURE_2D, 1)],
        error: GL.INVALID_OPERATION,
    },
    'the target a name is asked for': {
        seen: [step('glBindTexture', GL.TEXTURE_2D, 1),
            step('glBindTexture', GL.TEXTURE_CUBE_MAP, 2)],
        then: [step('glBindTexture', GL.TEXTURE_CUBE_MAP, 1)],
        error: GL.INVALID_OPERATION,
    },
    'the level a copy goes into': {
        made: [{ make: COPIED }, atHost('glBindTexture', GL.TEXTURE_2D, 6)],
        seen: [step('glBindTexture', GL.TEXTURE_2D, 6), step('glBindTexture', GL.TEXTURE_2D, 5),
            step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)],
        then: [step('glBindTexture', GL.TEXTURE_2D, 6),
            step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)],
        error: GL.INVALID_OPERATION,
    },
    'the unit a copy is made on': {
        made: [{ make: COPIED }],
        seen: [step('glActiveTextureARB', GL.TEXTURE0 + 1), step('glActiveTextureARB', GL.TEXTURE0),
            step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)],
        then: [step('glActiveTextureARB', GL.TEXTURE0 + 1),
            step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)],
        error: GL.INVALID_OPERATION,
    },
    'the size of a copy': {
        made: [{ make: COPIED }],
        seen: [step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 2)],
        then: [step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 0, 0, 0, 0, 2, 5)],
        error: GL.INVALID_VALUE,
    },
    'the size of the level': {
        made: [{ make: COPIED }],
        seen: [step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 2, 2, 0, 0, 2, 2)],
        then: [atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA,
            GL.UNSIGNED_BYTE, 0), step('glCopyTexSubImage2D', GL.TEXTURE_2D, 0, 2, 2, 0, 0, 2, 2)],
        error: GL.INVALID_VALUE,
    },
    'a list it was compiled into': {
        seen: [atHost('glNewList', 1, GL.COMPILE), step('glEnable', BAD), atHost('glEndList')],
        then: [step('glEnable', BAD)],
        error: GL.INVALID_ENUM,
    },
    'the buffer whose store is made': {
        made: [atHost('glBindBufferARB', GL.ARRAY_BUFFER, 2),
            atHost('glBufferStorage', GL.ARRAY_BUFFER, 16, 0, 0)],
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 2),
            step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW)],
        then: [step('glBindBufferARB', GL.ARRAY_BUFFER, 2),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 16, 0, GL.STATIC_DRAW)],
        error: GL.INVALID_OPERATION,
    },
    'a part past the end of its buffer': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, 16, 'data'),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [step('glBufferSubDataARB', GL.ARRAY_BUFFER, 24, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a store made smaller than the part': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 8, 0, GL.STATIC_DRAW),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [step('glBufferDataARB', GL.ARRAY_BUFFER, 8, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a part of a buffer mapped since': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [{ make: gl=>gl('glMapBufferARB', GL.ARRAY_BUFFER, GL.WRITE_ONLY) },
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_OPERATION,
    },
    'a part of a buffer deleted, its name given again': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [{ host: 'glDeleteBuffersARB', args: [1, 'data'], data: [1] },
            { host: 'glGenBuffersARB', args: [1, 'out'], out: 4 },
            step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 8, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a part of a buffer deleted and bound again with no store': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [{ host: 'glDeleteBuffersARB', args: [1, 'data'], data: [1] },
            step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a store made smaller by a call too large for the ring': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 40000, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 30000, 16, 'data')],
        then: [atHost('glBufferDataARB', GL.ARRAY_BUFFER, 20000, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 30000, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a store made for good, and smaller': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [atHost('glBufferStorage', GL.ARRAY_BUFFER, 8, 0, GL.DYNAMIC_STORAGE_BIT),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a buffer deleted, and made smaller, by a list': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [atHost('glNewList', 1, GL.COMPILE_AND_EXECUTE),
            { host: 'glDeleteBuffersARB', args: [1, 'data'], data: [1] },
            atHost('glEndList'), step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a store made smaller while a list is compiled': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        then: [atHost('glNewList', 1, GL.COMPILE),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 8, 0, GL.STATIC_DRAW),
            atHost('glEndList'), atHost('glCallList', 1),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 16, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'a part that begins before its buffer': {
        seen: [step('glBindBufferARB', GL.ARRAY_BUFFER, 1),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 32, 0, GL.STATIC_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, 16, 'data')],
        then: [step('glBufferSubDataARB', GL.ARRAY_BUFFER, -8, 16, 'data')],
        error: GL.INVALID_VALUE,
    },
    'an open primitive': {
        seen: [step('glLoadIdentity'), step('glBegin', GL.LINES), step('glEnd')],
        then: [step('glBegin', GL.LINES), step('glLoadIdentity')],
        error: GL.INVALID_OPERATION,
    },
    'none open': {
        seen: [step('glBegin', GL.LINES), step('glEnd')],
        then: [step('glEnd')],
        error: GL.INVALID_OPERATION,
    },
    'a negative count': {
        seen: [step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        then: [step('glDrawArrays', GL.TRIANGLES, 0, -3)],
        error: GL.INVALID_VALUE,
    },
    'a negative height': {
        seen: [step('glViewport', 0, 0, 4, 4)],
        then: [step('glViewport', 0, 0, 4, -4)],
        error: GL.INVALID_VALUE,
    },
    'a range that ends before it starts': {
        seen: [step('glDrawRangeElementsEXT', GL.TRIANGLES, 0, 2, 3, GL.UNSIGNED_SHORT, 'data')],
        then: [step('glDrawRangeElementsEXT', GL.TRIANGLES, 2, 0, 3, GL.UNSIGNED_SHORT, 'data')],
        error: GL.INVALID_VALUE,
    },
    'an error of a call its routine left to the host': {
        made: [{ make: drawable({ client: true }) },
            atHost('glBindFramebufferEXT', GL.FRAMEBUFFER, 1)],
        seen: [step('glDrawArrays', GL.TRIANGLES, 0, 3), atHost('glGetError'),
            step('glDisableClientState', GL.VERTEX_ARRAY), atHost('glGetError')],
        then: [{ make: drawable() }, step('glDrawArrays', GL.TRIANGLES, 0, 3)],
        error: GL.INVALID_FRAMEBUFFER_OPERATION,
    },
    'an error before it': {
        seen: [],
        then: [step('glEnable', BAD), atHost('glGetError'), step('glEnable', BAD)],
        error: GL.INVALID_ENUM,
    },
};

for (const [what, { made = [], seen, then, error }] of Object.entries(HANGS))
{
    test(`a call that was no error is in doubt again under ${what}`, ()=>{
        const { wrong, answers, doubts } = sequence([...made, atHost('glGetError'), ...seen,
            atHost('glGetError'), ...seen, atHost('glGetError'), ...then, atHost('glGetError')]);
        assert.deepEqual(wrong, []);
        assert.equal(answers.at(-1), error);
        // Seen twice: the second time with no doubt, but where a host's call is among them.
        assert.ok(seen.some(({ host })=>host) || seen.length === 0 || doubts.errors.sure > 0,
            JSON.stringify(doubts));
    });
}

test('a frame made again raises no doubt, however many calls of a kind it makes', ()=>{
    const caps = [GL.BLEND, GL.DEPTH_TEST, GL.CULL_FACE, GL.ALPHA_TEST, GL.STENCIL_TEST,
        GL.SCISSOR_TEST, GL.TEXTURE_2D, GL.LIGHTING, GL.FOG, GL.NORMALIZE, GL.POLYGON_OFFSET_FILL,
        GL.VERTEX_PROGRAM_ARB, GL.FRAGMENT_PROGRAM_ARB];
    const frame = [
        ...caps.flatMap(cap=>[step('glEnable', cap), step('glDisable', cap)]),
        ...Array.from({ length: 300 }, (_, i)=>step('glBindTexture', GL.TEXTURE_2D, i + 1)),
        ...Array.from({ length: 100 }, (_, i)=>step('glBindBufferARB', GL.ARRAY_BUFFER, i + 1)),
        ...Array.from({ length: 8 }, (_, i)=>step('glActiveTextureARB', GL.TEXTURE0 + i)),
        ...Array.from({ length: 40 }, (_, i)=>step('glProgramEnvParameter4fvARB',
            i % 2 ? GL.VERTEX_PROGRAM_ARB : GL.FRAGMENT_PROGRAM_ARB, i >> 1, 'data')),
        ...[GL.NEVER, GL.LESS, GL.EQUAL, GL.LEQUAL, GL.GREATER, GL.NOTEQUAL, GL.GEQUAL,
            GL.ALWAYS].map(func=>step('glDepthFunc', func)),
        atHost('glGetError'),
    ];
    const { wrong, doubts } = sequence([...frame, ...frame, ...frame]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(doubts.errors, { asked: 3, sure: 2, unread: 2 });
    assert.equal(doubts.runs.doubtful, 1);
});

test('what a load named and no frame asks for puts nothing of a frame in doubt', ()=>{
    // A level's names, three times the places there are, then frames of a few hundred of them.
    const load = Array.from({ length: 3000 }, (_, i)=>step('glBindTexture', GL.TEXTURE_2D, i + 1));
    const random = seeded(3);
    const used = Array.from({ length: 300 }, ()=>1 + Math.floor(random() * 3000));
    const image = atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, 0);
    /** Ten runs, the first with every clear there is. */
    const frame = Array.from({ length: 10 }, (_, part)=>[
        ...(part ? [GL.DEPTH_BUFFER_BIT] : [GL.COLOR_BUFFER_BIT, GL.DEPTH_BUFFER_BIT,
            GL.STENCIL_BUFFER_BIT, GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT]).map(mask=>
            step('glClear', mask)),
        ...used.slice(part * 30, part * 30 + 30).map(name=>
            step('glBindTexture', GL.TEXTURE_2D, name)),
        atHost('glFlush')]).flat();
    const frames = (/** @type {number} */ count)=>Array.from({ length: count }, ()=>frame).flat();
    // Images enough to fill the clears' places too, each a key they had not.
    const before = [...load, ...Array.from({ length: 12 }, ()=>[image,
        ...frame.slice(0, 4), atHost('glFlush')]).flat(), ...frames(6)];
    const settled = sequence(before);
    const after = sequence([...before, ...frames(10), image, ...frames(3)]);
    assert.deepEqual(after.wrong, []);
    // Thirteen frames of ten runs: some of the frame after the image, and no other.
    const doubtful = after.doubts.runs.doubtful - settled.doubts.runs.doubtful;
    assert.ok(doubtful >= 1 && doubtful <= 3, `${doubtful}: ${JSON.stringify(after.doubts.by)}`);
});

test('eight hundred textures a frame, of names far apart, are bound in no doubt once known', ()=>{
    // Names as a level leaves them: some of three thousand, after as many of another's.
    const gone = Array.from({ length: 3000 }, (_, k)=>step('glBindTexture', GL.TEXTURE_2D, k + 1));
    const frame = Array.from({ length: 800 }, (_, k)=>
        step('glBindTexture', GL.TEXTURE_2D, 3001 + k * 1597 % 3000));
    const doubtful = (/** @type {number} */ frames)=>sequence([...gone, atHost('glFlush'),
        ...Array.from({ length: frames }, ()=>[...frame, atHost('glFlush')]).flat()])
        .doubts.runs.doubtful;
    assert.equal(doubtful(8), doubtful(3), 'the frames after are all known');
});

test('clears are in no doubt a frame after an image, whichever places their keys share', ()=>{
    const masks = [GL.COLOR_BUFFER_BIT, GL.DEPTH_BUFFER_BIT, GL.STENCIL_BUFFER_BIT,
        GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT, GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT];
    const frame = [...masks.map(mask=>step('glClear', mask)), atHost('glFlush')];
    const image = atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 1, 1, 0, GL.RGBA,
        GL.UNSIGNED_BYTE, 0);
    const doubtful = (/** @type {number} */ frames)=>sequence(Array.from({ length: 60 }, ()=>
        [image, ...Array.from({ length: frames }, ()=>frame).flat()]).flat())
        .doubts.runs.doubtful;
    assert.equal(doubtful(8), doubtful(4), 'no image leaves two of them in doubt for good');
});

test('buffers written again, whole and in parts, are in no doubt, whatever else is bound', ()=>{
    // A vertex cache's frame: more pairs of a vertex and an index buffer than any table holds.
    const frame = [
        ...Array.from({ length: 120 }, (_, i)=>[
            step('glBindBufferARB', GL.ELEMENT_ARRAY_BUFFER, 200 + i % 7),
            step('glBindBufferARB', GL.ARRAY_BUFFER, 1 + i),
            step('glBufferDataARB', GL.ARRAY_BUFFER, 64, 0, GL.STREAM_DRAW),
            step('glBufferSubDataARB', GL.ARRAY_BUFFER, i % 5 * 8, 16 + i % 3 * 8, 'data')]).flat(),
        atHost('glGetError'),
    ];
    const { wrong, doubts } = sequence([...frame, ...frame, ...frame]);
    assert.deepEqual(wrong, []);
    assert.equal(doubts.runs.doubtful, 1, JSON.stringify(doubts.by));
});

test('an error nobody asked for leaves the runs after it in no doubt, and is there when asked',
    ()=>{
        const frame = [step('glEnable', GL.BLEND), step('glDepthFunc', GL.LESS),
            atHost('glFlush')];
        const { wrong, answers, doubts } = sequence([...frame, step('glEnable', BAD),
            atHost('glFlush'), ...frame, ...frame, ...frame, ...frame, atHost('glHint', BAD, BAD),
            ...frame, ...frame, ...frame, atHost('glGetError'), atHost('glGetError')]);
        assert.deepEqual(wrong, []);
        assert.deepEqual(answers.slice(-2), [GL.INVALID_ENUM, GL.NO_ERROR]);
        // The first frame, the error, and a frame after each of the two.
        assert.ok(doubts.runs.doubtful <= 4, JSON.stringify(doubts));
        assert.deepEqual(doubts.failed, { 'glEnable 0x500': 1, 'glHint 0x500': 1 });
    });

test('an error is told by the call that raised it, not by the first its run was in doubt of', ()=>{
    const { wrong, answers, doubts } = sequence([step('glClearDepth', 0, 0x3ff00000),
        step('glEnable', GL.SCISSOR_TEST), step('glScissor', 32000, 32000, -63999, -63999),
        step('glDepthFunc', GL.LESS), atHost('glGetError'), atHost('glGetError')]);
    assert.deepEqual(wrong, []);
    assert.deepEqual(answers, [GL.INVALID_VALUE, GL.NO_ERROR]);
    assert.deepEqual(doubts.failed, { 'glScissor of -63999 by -63999 0x501': 1 });
});

test('names generated and images given leave in no doubt what they do not decide', ()=>{
    const frame = [step('glEnable', GL.BLEND), step('glBindTexture', GL.TEXTURE_2D, 1),
        step('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR),
        atHost('glFlush')];
    const { wrong, doubts } = sequence([...frame,
        { host: 'glGenTextures', args: [2, 'out'], out: 8 }, ...frame,
        { host: 'glGenBuffersARB', args: [2, 'out'], out: 8 }, ...frame,
        atHost('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, 0),
        ...frame]);
    assert.deepEqual(wrong, []);
    assert.equal(doubts.runs.doubtful, 1, JSON.stringify(doubts));
});

test('glGetError is answered with the ring unread where nothing in it is in doubt', ()=>{
    const frame = [step('glEnable', GL.BLEND), step('glDepthFunc', GL.LESS), atHost('glGetError')];
    const { wrong, doubts } = sequence([...frame, ...frame, ...frame, step('glEnable', BAD),
        atHost('glGetError'), ...frame]);
    assert.deepEqual(wrong, []);
    assert.equal(doubts.errors.asked, 5);
    assert.equal(doubts.errors.unread, 2, JSON.stringify(doubts));
});

test('names a routine bound are handed out by no glGen, and are again once deleted', ()=>{
    /** What glGen* answered into 'out', then the names given back. @type {Step[]} */
    const steps = [];
    for (const [gen, remove, bind, target] of /** @type {[string, string, string, number][]} */ ([
        ['glGenTextures', 'glDeleteTextures', 'glBindTexture', GL.TEXTURE_2D],
        ['glGenBuffersARB', 'glDeleteBuffersARB', 'glBindBufferARB', GL.ARRAY_BUFFER],
        ['glGenProgramsARB', 'glDeleteProgramsARB', 'glBindProgramARB', GL.VERTEX_PROGRAM_ARB]]))
    {
        steps.push(step(bind, target, 1), step(bind, target, 3), step(bind, target, 0),
            { host: gen, args: [4, 'out'], out: 16 },
            { host: remove, args: [2, 'data'], data: [1, 3] },
            { host: gen, args: [3, 'out'], out: 12 },
            step(bind, target, 20000), { host: gen, args: [1, 'out'], out: 4 });
    }
    const { wrong, answers } = sequence(steps);
    assert.deepEqual(wrong, []);
    const words = (/** @type {any} */ answer)=>[...new Uint32Array(Uint8Array.from(answer[1])
        .buffer)];
    for (const from of [0, 4, 8])
    {
        assert.deepEqual(words(answers[from]), [2, 4, 5, 6]);
        assert.deepEqual(words(answers[from + 2]), [1, 3, 7]);
        assert.deepEqual(words(answers[from + 3]), [8]);
    }
});

test('a name whose bind was refused is handed out as one nobody bound', ()=>{
    const words = (/** @type {any} */ answer)=>[...new Uint32Array(Uint8Array.from(answer[1])
        .buffer)];
    // A target there is not; then a core context, which binds no name glGen* did not give.
    const refused = sequence([step('glBindBufferARB', BAD, 1),
        { host: 'glGenBuffersARB', args: [1, 'out'], out: 4 }]);
    assert.deepEqual(refused.wrong, []);
    assert.deepEqual(words(refused.answers[0]), [1]);
    for (const [bind, target, gen] of /** @type {[string, number, string][]} */ ([
        ['glBindBuffer', GL.ARRAY_BUFFER, 'glGenBuffers'],
        ['glBindTexture', GL.TEXTURE_2D, 'glGenTextures']]))
    {
        const core = sequence([
            { host: 'wglCreateContextAttribsARB', args: [HDC, 0, 'data'], keep: 'core',
                data: [0x2091, 3, 0x2092, 2, 0x9126, 1, 0] },
            { host: 'wglMakeCurrent', args: [HDC, 'core'] },
            step(bind, target, 1),
            { host: gen, args: [1, 'out'], out: 4 }]);
        assert.deepEqual(core.wrong.filter(line=>!line.startsWith('step 0')), [], bind);
        assert.deepEqual(words(core.answers.at(-1)), [1], bind);
    }
});

test('a matrix stack is in no doubt until it is full or empty, each its own', ()=>{
    const saves = (/** @type {number} */ count)=>Array.from({ length: count }, ()=>
        step('glPushMatrix'));
    const takes = (/** @type {number} */ count)=>Array.from({ length: count }, ()=>
        step('glPopMatrix'));
    for (const [mode, limit, before] of /** @type {[number, number, Step[]][]} */ ([
        [GL.MODELVIEW, 32, []], [GL.PROJECTION, 2, []],
        [GL.TEXTURE, 2, [step('glActiveTextureARB', GL.TEXTURE0 + 3)]]]))
    {
        const steps = [...before, step('glMatrixMode', mode), atHost('glGetError'),
            ...saves(limit - 1), ...takes(limit - 1), atHost('glGetError')];
        const within = sequence([...steps, ...steps]);
        assert.deepEqual(within.wrong, []);
        assert.equal(within.answers.every(answer=>answer === GL.NO_ERROR), true);
        assert.equal(within.doubts.by.glPushMatrix, undefined);
        assert.equal(within.doubts.by.glPopMatrix, undefined);
        const over = sequence([...steps, ...saves(limit), atHost('glGetError')]);
        assert.deepEqual(over.wrong, []);
        assert.equal(over.answers.at(-1), GL.STACK_OVERFLOW);
        const under = sequence([...steps, ...saves(1), ...takes(2), atHost('glGetError')]);
        assert.deepEqual(under.wrong, []);
        assert.equal(under.answers.at(-1), GL.STACK_UNDERFLOW);
    }
});

test('a ring played while its thread stands inside a routine settles no doubt', ()=>{
    const processor = machine();
    const { ring } = pair(processor);
    const settled = ()=>/** @type {any} */ (ring.opengl.diagnostics().doubts).runs.doubtful;
    ring.gl('glGetError');
    const before = settled();
    // As the routine leaves it that has raised its doubt and not written its call.
    const slot = GL_COMMANDS.commandSlot('glEnable');
    const [block] = new Uint32Array(processor.host.readPhysical(TEBS[0] + TEB_GL_CONTEXT, 4)
        .slice().buffer);
    processor.host.writePhysical(block + GL_DOUBT.CALL, new Uint8Array(u32(slot)));
    ring.opengl.drainRings(0);
    assert.equal(settled(), before);
    ring.gl('glGetError');
    assert.equal(settled(), before + 1);
});

test('the priorities a list holds are those given as it was made, and each texture has its own',
    ()=>{
        /** @param {string} how @param {number[]} data @returns {Step} */
        const give = (how, data)=>({ [how]: 'glPrioritizeTextures',
            args: [data.length / 2, 'data', DATA + data.length * 2], data });
        /** @param {number} name @returns {Step[]} */
        const priorityOf = name=>[{ ring: 'glBindTexture', args: [GL.TEXTURE_2D, name] },
            { host: 'glGetTexParameterfv', args: [GL.TEXTURE_2D, GL.TEXTURE_PRIORITY, 'out'],
                out: 4 }];
        const { wrong, answers, trapped } = sequence([
            ...[1, 2, 3].map(name=>({ ring: 'glBindTexture', args: [GL.TEXTURE_2D, name] })),
            { host: 'glNewList', args: [1, GL.COMPILE] },
            give('ring', [1, 2, f(0.25), f(0.5)]),
            { host: 'glEndList' },
            give('ring', [1, 2, 3, f(1), f(0), f(0.75)]),
            ...priorityOf(1), ...priorityOf(2), ...priorityOf(3),
            { host: 'glCallList', args: [1] },
            ...priorityOf(1), ...priorityOf(2), ...priorityOf(3), { host: 'glGetError' }]);
        assert.deepEqual(wrong, []);
        assert.equal(trapped, 0);
        assert.deepEqual(answers.filter(Array.isArray).map(([, bytes])=>
            new Float32Array(new Uint8Array(bytes).buffer)[0]), [1, 0, 0.75, 0.25, 0.5, 0.75]);
    });

const [ONE, TWO] = [[0x3f800000, 0, 0x80000000, 0x7fc00123], [0x40000000, 0, 0, 0]];
/** @param {'Env' | 'Local'} of @param {number[]} data @param {number} [on] @param {number} [at] */
const write = (of, data, on = 0, at = 1)=>({ ring: `glProgram${of}Parameter4fvARB`,
    args: [GL.VERTEX_PROGRAM_ARB, at, 'data'], data, on });
/** A program bound, known to be one from before: in no doubt. @param {number} name
 * @param {number} [target] */
const boundAs = (name, target = GL.VERTEX_PROGRAM_ARB)=>
    ({ ring: 'glBindProgramARB', args: [target, name] });
/** @param {'Env' | 'Local'} of @param {number} [on] @param {number} [at] @returns {Step} */
const read = (of, on = 0, at = 1)=>({ host: `glGetProgram${of}ParameterfvARB`,
    args: [GL.VERTEX_PROGRAM_ARB, at, 'out'], out: 16, on });
const SETTLED = { host: 'glFlush' };

/**
 * What stands between a parameter kept and the next write of the same, each time the reason the
 * write may not be left out. `known`: the calls made before, so that none is in doubt.
 *
 * @type {Record<string, Step[]>}
 */
const BETWEEN = {
    'the host writes the environment': [{ host: 'glProgramEnvParameter4dvARB', data: [0, 0, 0, 0,
        0, 0, 0, 0], args: [GL.VERTEX_PROGRAM_ARB, 1, 'data'] }],
    'the host writes the program\'s own': [{ host: 'glProgramLocalParameter4dvARB', data: [0, 0, 0,
        0, 0, 0, 0, 0], args: [GL.VERTEX_PROGRAM_ARB, 1, 'data'] }],
    'a list writes both': [{ host: 'glCallList', args: [1] }],
    'another program is bound': [boundAs(2), write('Local', TWO), boundAs(1)],
    'a program whose places are the same is bound': [boundAs(1025), write('Local', TWO),
        boundAs(1)],
    'the program is let go of and its name used again': [
        { host: 'glDeleteProgramsARB', args: [1, 'data'], data: [1] }, boundAs(1)],
    'a bind is refused, and the write is the bound one\'s': [boundAs(3), write('Local', TWO),
        boundAs(1)],
    'the write is refused inside glBegin': [step('glBegin', GL.TRIANGLES), write('Env', TWO),
        write('Local', TWO), step('glEnd'), write('Env', TWO), write('Local', TWO), read('Env'),
        read('Local'), { host: 'glGetError' }],
    'one it holds is refused inside glBegin': [step('glBegin', GL.TRIANGLES), write('Env', ONE),
        step('glEnd'), { host: 'glGetError' }, step('glBegin', GL.TRIANGLES), write('Local', ONE),
        step('glEnd'), { host: 'glGetError' }],
    'a list is being made': [{ host: 'glNewList', args: [2, GL.COMPILE] }, write('Env', TWO),
        write('Local', TWO), { host: 'glEndList' }, write('Env', TWO), write('Local', TWO),
        read('Env'), read('Local')],
    'another context writes the program, in this one\'s place': [
        { host: 'wglMakeCurrent', args: [HDC, 'second'] }, boundAs(1), write('Local', TWO), SETTLED,
        { host: 'wglMakeCurrent', args: [HDC, 'first'] }],
    'another context writes it, beside this one': [
        { host: 'wglMakeCurrent', args: [HDC, 'second'], on: 1 }, { ...boundAs(1), on: 1 },
        write('Local', TWO, 1), { ...SETTLED, on: 1 }, write('Local', ONE), SETTLED,
        write('Local', ONE), SETTLED,
        write('Local', TWO, 1), { ...SETTLED, on: 1 }],
    'another context wrote it beside this one, and is gone': [
        { host: 'wglMakeCurrent', args: [HDC, 'second'], on: 1 }, { ...boundAs(1), on: 1 },
        write('Local', TWO, 1), { host: 'wglMakeCurrent', args: [HDC, 0], on: 1 }],
};

for (const [what, between] of Object.entries(BETWEEN))
{
    test(`a parameter is written again where ${what}`, { skip: BITS === 64 }, ()=>{
        const again = [write('Env', ONE), write('Local', ONE), write('Env', ONE),
            write('Local', ONE)];
        /** @type {Step[]} */
        const known = [{ host: 'wglGetCurrentContext', keep: 'first' },
            { host: 'wglCreateContext', args: [HDC], keep: 'second' },
            { host: 'wglShareLists', args: ['first', 'second'] },
            { host: 'glNewList', args: [1, GL.COMPILE] }, write('Env', TWO), write('Local', TWO),
            { host: 'glEndList' }, boundAs(3, GL.FRAGMENT_PROGRAM_ARB),
            boundAs(0, GL.FRAGMENT_PROGRAM_ARB), boundAs(2), boundAs(1025), boundAs(1), SETTLED,
            write('Env', TWO), write('Local', TWO), SETTLED];
        // With the ring played after it, and the block's words written, and without.
        for (const settled of [[], [SETTLED]])
        {
            const { wrong, repeats } = sequence([...known, ...again, ...between, ...settled,
                ...again, read('Env'), read('Local'), { host: 'glGetError' }]);
            assert.deepEqual(wrong, []);
            assert.ok(repeats.left >= 2, `${repeats.left} left out before it`);
        }
    });
}

test('a parameter of which one word differs is written, by either call', ()=>{
    for (const kind of /** @type {const} */ (['Env', 'Local']))
    {
        const steps = [boundAs(1), SETTLED, ...[0, 1, 2, 3].flatMap(word=>[false, true].flatMap(
            pointer=>[0, 1].flatMap(value=>{
                const words = ONE.map((held, k)=>(k === word ? held ^ value : held));
                const args = [GL.VERTEX_PROGRAM_ARB, 1];
                return [pointer ? { ring: `glProgram${kind}Parameter4fvARB`,
                    args: [...args, 'data'], data: words }
                    : { ring: `glProgram${kind}Parameter4fARB`, args: [...args, ...words] },
                read(kind)];
            })))];
        assert.deepEqual(sequence(steps).wrong, []);
    }
});

test('a context that comes to share programs has its own of no name, and what it holds', ()=>{
    // Program 0 is all it may have written: with a program of a name it could not share.
    const { wrong, answers } = sequence([{ host: 'wglGetCurrentContext', keep: 'first' },
        { host: 'wglCreateContext', args: [HDC], keep: 'second' },
        { host: 'wglMakeCurrent', args: [HDC, 'second'] }, write('Local', TWO),
        { host: 'wglMakeCurrent', args: [HDC, 'first'] }, write('Local', ONE), SETTLED,
        write('Local', ONE), SETTLED,
        { host: 'wglShareLists', args: ['second', 'first'] }, read('Local'),
        write('Local', ONE), read('Local')]);
    assert.deepEqual(wrong, []);
    assert.equal(answers.at(-3), 1, 'they share');
});

test('the report says why each draw was left to the host, a ring full too',
    ()=>{
        const draw = { ring: 'glDrawElements', args: [GL.TRIANGLES, 8190, GL.UNSIGNED_SHORT,
            'data'], data: new Uint8Array(16380) };
        // As long as fits a record, with nothing for the drawing side to do.
        const filler = { ring: 'glBufferSubDataARB', args: [GL.ARRAY_BUFFER, 0, 16384, 'data'],
            data: new Uint8Array(16384) };
        const { wrong, trapped, drawsLeft } = sequence([{ make: drawable() },
            { ring: 'glBufferDataARB',
                args: [GL.ARRAY_BUFFER, 16384, 0, GL.STATIC_DRAW] }, { host: 'glFlush' },
            ...new Array(63).fill(filler), draw,
            { ...draw, args: [GL.TRIANGLES, MOST / 2 + 3, GL.UNSIGNED_SHORT, 'data'],
                data: new Uint8Array(MOST + 6) },
            { ring: 'glBindBufferARB', args: [GL.ARRAY_BUFFER, 0] },
            { make: drawable({ client: true }) }, { host: 'glFlush' }, draw,
            { ...draw, args: [GL.TRIANGLES, MOST / 2 + 3, GL.UNSIGNED_SHORT, 'data'],
                data: new Uint8Array(MOST + 6) }]);
        assert.deepEqual(wrong, []);
        assert.equal(trapped, 3);
        assert.deepEqual(drawsLeft, {
            'glDrawElements: the ring full': { calls: 1, elements: 8190 },
            'glDrawElements: more indices than a record takes': { calls: 1,
                elements: MOST / 2 + 3 },
            'glDrawElements: an array in the program\'s memory': { calls: 1,
                elements: MOST / 2 + 3 } });
    });

test('a thread is shown no block a routine may not write: one with no ring, or on the host\'s way',
    ()=>{
        const block = 0x4000;
        const teb = 0x100;
        /** @param {[number, number][]} words  of the block */
        const shown = words=>{
            const memory = new Uint8Array(0x8000);
            const view = new DataView(memory.buffer);
            words.forEach(([at, value])=>view.setUint32(block + at, value, true));
            view.setUint32(teb + TEB_GL_CONTEXT, 0xdeadbeef, true);
            const ready = pointThread(portOver(memory), teb, block);
            return [ready, view.getUint32(teb + TEB_GL_CONTEXT, true)];
        };
        /** @type {[number, number][]} */
        const whole = [[SHADOW.COMMANDS, 0x5000], [SHADOW.COMMAND_BYTES, 0x1000]];
        assert.deepEqual(shown(whole), [true, block]);
        assert.deepEqual(shown([]), [false, 0], 'no ring');
        assert.deepEqual(shown(whole.slice(1)), [false, 0], 'a ring nowhere');
        assert.deepEqual(shown(whole.slice(0, 1)), [false, 0], 'a ring of no bytes');
        assert.deepEqual(shown([...whole, [SHADOW.FLAGS, FLAG_SLOW_PATH]]), [false, 0]);
    });

test('a context another thread has cannot be deleted under it; deleted by its own, it is shown to'
    + ' none, and nothing is written where its block was', ()=>{
    const processor = machine();
    const { ring, calling, handles } = pair(processor);
    const word = (/** @type {number} */ at)=>new DataView(processor.host.readPhysical(at, 4)
        .slice().buffer).getUint32(0, true);
    const block = word(TEBS[0] + TEB_GL_CONTEXT);
    assert.notEqual(block, 0);
    assert.equal(processor.run('glDepthMask', [1], 0), null, 'the routine takes the call');
    calling.thread = 1;
    assert.equal(ring.gl('wglDeleteContext', handles[1]), 0, 'refused, as on Windows');
    assert.equal(word(TEBS[0] + TEB_GL_CONTEXT), block, 'the thread still has it');
    assert.equal(processor.run('glDepthMask', [0], 0), null, 'with its ring');
    calling.thread = 0;
    assert.equal(ring.gl('wglDeleteContext', handles[1]), 1);
    assert.deepEqual(TEBS.map(teb=>word(teb + TEB_GL_CONTEXT)), [0, 0]);
    // Whatever lies there now is another's.
    const before = processor.host.readPhysical(block, 0x4000).slice();
    for (const thread of [0, 1])
    {
        for (const [name, args] of /** @type {[string, number[]][]} */ ([['glDepthMask', [0]],
            ['glActiveTextureARB', [GL.TEXTURE0]], ['glVertexPointer', [3, GL.FLOAT, 0, DATA]],
            ['glProgramEnvParameter4fvARB', [GL.VERTEX_PROGRAM_ARB, 0, DATA]]]))
        {
            assert.deepEqual(processor.run(name, args, thread), args, `${name} is the host's`);
        }
    }
    assert.deepEqual(processor.host.readPhysical(block, 0x4000).slice(), before);
});

test('a context made current by another thread, or none by its own, is shown to no two', ()=>{
    const processor = machine();
    const { ring, calling, handles } = pair(processor);
    const shown = ()=>TEBS.map(teb=>new DataView(processor.host.readPhysical(
        teb + TEB_GL_CONTEXT, 4).slice().buffer).getUint32(0, true));
    const [block] = shown();
    ring.gl('wglMakeCurrent', 0, 0);
    assert.deepEqual(shown(), [0, 0]);
    calling.thread = 1;
    assert.equal(ring.gl('wglMakeCurrent', HDC, handles[1]), 1);
    assert.deepEqual(shown(), [0, block]);
    assert.equal(ring.gl('wglDeleteContext', handles[1]), 1);
    assert.deepEqual(shown(), [0, 0]);
});

test('glGetError was answered in the guest over the tests before, each time as at once', ()=>{
    assert.ok(answeredInGuest > 100, `${answeredInGuest} times`);
});
