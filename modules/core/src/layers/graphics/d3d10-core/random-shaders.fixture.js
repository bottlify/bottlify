/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Compiled programs of every stage made at random from a seed, for the gate of the two
 * translators: every opcode, with operands of every kind an instruction may name, in flow nested
 * as a compiler nests it. They need not mean anything: what is held is that both translators say
 * the same of them.
 */

import { COMPONENT_TYPE, SHADER_KIND, SYSTEM_VALUE, parseDxbc } from '../d3d10/dxbc.js';
import { OPCODE, OPERAND } from '../d3d10/sm4.js';
import { container } from '../d3d10/shader-fixtures.js';

const { PIXEL, VERTEX, GEOMETRY, HULL, DOMAIN, COMPUTE } = SHADER_KIND;

/** A seeded stream of whole numbers. @param {number} seed */
export function diceOf(seed){
    let state = seed >>> 0;
    /** @param {number} below */
    const roll = below=>{
        state = state + 0x6d2b79f5 >>> 0;
        let mixed = Math.imul(state ^ state >>> 15, 1 | state);
        mixed = mixed + Math.imul(mixed ^ mixed >>> 7, 61 | mixed) ^ mixed;
        return ((mixed ^ mixed >>> 14) >>> 0) % below;
    };
    return {
        roll,
        /** True once in `of`. @param {number} of */
        once: of=>roll(of) === 0,
        /** @template T @param {readonly T[]} all @returns {T} */
        pick: all=>all[roll(all.length)],
        word: ()=>(roll(0x10000) << 16 | roll(0x10000)) >>> 0,
        /** A word that is a number as a float too: what the core writes of another is its own
         * (`shaders.itest.js`). */
        number: ()=>{
            const word = (roll(0x10000) << 16 | roll(0x10000)) >>> 0;
            return (word & 0x7f800000) === 0x7f800000 ? (word ^ 0x800000) >>> 0 : word;
        },
    };
}
/** @typedef {ReturnType<typeof diceOf>} Dice */

/** What an instruction's operands are: a destination, a source, or something of its own. */
const SHAPES = /** @type {Record<string, string[]>} */ ({
    ds: ['MOV', 'EXP', 'LOG', 'RSQ', 'SQRT', 'FRC', 'ROUND_NE', 'ROUND_NI', 'ROUND_PI', 'ROUND_Z',
        'DERIV_RTX', 'DERIV_RTY', 'DERIV_RTX_COARSE', 'DERIV_RTX_FINE', 'DERIV_RTY_COARSE',
        'DERIV_RTY_FINE', 'INEG', 'NOT', 'ITOF', 'UTOF', 'FTOI', 'FTOU', 'COUNTBITS',
        'FIRSTBIT_HI', 'FIRSTBIT_LO', 'FIRSTBIT_SHI', 'BFREV', 'F32TOF16', 'F16TOF32', 'RCP',
        'DMOV', 'DRCP', 'DTOF', 'DTOI', 'DTOU', 'FTOD', 'ITOD', 'UTOD'],
    dss: ['ADD', 'MUL', 'DIV', 'MIN', 'MAX', 'DP2', 'DP3', 'DP4', 'LT', 'GE', 'EQ', 'NE', 'IADD',
        'IMAX', 'IMIN', 'UMAX', 'UMIN', 'ISHL', 'ISHR', 'USHR', 'AND', 'OR', 'XOR', 'IEQ', 'INE',
        'IGE', 'ILT', 'UGE', 'ULT', 'DADD', 'DMUL', 'DDIV', 'DMIN', 'DMAX', 'DEQ', 'DNE', 'DLT',
        'DGE'],
    dsss: ['MAD', 'MOVC', 'IMAD', 'UMAD', 'UBFE', 'IBFE', 'DFMA', 'DMOVC', 'MSAD'],
    dssss: ['BFI'],
    dds: ['SINCOS'],
    ddss: ['IMUL', 'UMUL', 'UDIV', 'UADDC', 'USUBB'],
    ddsss: ['SWAPC'],
    dstS: ['SAMPLE', 'LOD', 'GATHER4'],
    dstSs: ['SAMPLE_L', 'SAMPLE_B', 'SAMPLE_C', 'SAMPLE_C_LZ', 'GATHER4_C'],
    dstSss: ['SAMPLE_D'],
    dsstS: ['GATHER4_PO'],
    dsstSs: ['GATHER4_PO_C'],
    dst: ['LD', 'RESINFO'],
    dsts: ['LD_MS'],
    dn: ['SAMPLE_INFO'],
    dns: ['SAMPLE_POS'],
    dv: ['EVAL_CENTROID'],
    dvs: ['EVAL_SAMPLE_INDEX', 'EVAL_SNAPPED'],
    dsR: ['LD_RAW'],
    dssR: ['LD_STRUCTURED'],
    Wss: ['STORE_RAW'],
    Wsss: ['STORE_STRUCTURED'],
    dsU: ['LD_UAV_TYPED'],
    Uss: ['STORE_UAV_TYPED', 'ATOMIC_AND', 'ATOMIC_OR', 'ATOMIC_XOR', 'ATOMIC_IADD', 'ATOMIC_IMAX',
        'ATOMIC_IMIN', 'ATOMIC_UMAX', 'ATOMIC_UMIN'],
    Usss: ['ATOMIC_CMP_STORE'],
    dUss: ['IMM_ATOMIC_IADD', 'IMM_ATOMIC_AND', 'IMM_ATOMIC_OR', 'IMM_ATOMIC_XOR',
        'IMM_ATOMIC_EXCH', 'IMM_ATOMIC_IMAX', 'IMM_ATOMIC_IMIN', 'IMM_ATOMIC_UMAX',
        'IMM_ATOMIC_UMIN'],
    dUsss: ['IMM_ATOMIC_CMP_EXCH'],
    dU: ['IMM_ATOMIC_ALLOC', 'IMM_ATOMIC_CONSUME', 'BUFINFO'],
    c: ['DISCARD', 'RETC'],
    '': ['NOP', 'SYNC', 'EMIT', 'CUT', 'EMITTHENCUT', 'ABORT', 'DEBUG_BREAK'],
    M: ['EMIT_STREAM', 'CUT_STREAM', 'EMITTHENCUT_STREAM'],
});
const PLAIN = Object.entries(SHAPES).flatMap(([shape, names])=>names.map(name=>({ name, shape })));

/** The textures each opcode takes, by slot: slot n is declared as dimension n + 1, 10 and 11 as
 * raw and structured buffers, 12 as nothing. @type {[RegExp, number[]][]} */
const TEXTURES = [[/^GATHER/, [2, 5, 7, 9]], [/^(SAMPLE_INFO|SAMPLE_POS|RESINFO)/,
    [1, 2, 3, 4, 5, 6, 7, 8, 9]], [/^(SAMPLE|LOD)/, [1, 2, 4, 5, 6, 7, 9]],
[/^LD_MS/, [3, 8]], [/^LD$/, [0, 1, 2, 3, 4, 6, 7, 8]], [/^BUFINFO/, [0, 10, 11]], [/./, [10, 11]]];
/** And the views, 0 to 7 typed, 8 raw, 9 and 10 structured, 11 nothing. @type {typeof TEXTURES} */
const VIEWS = [[/UAV_TYPED/, [0, 1, 2, 3, 4, 5, 6, 7]], [/ALLOC|CONSUME/, [9, 10]],
    [/ATOMIC/, [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]], [/./, [8, 9, 10]]];
/** Every slot there is, for a program that strays. */
const ANY = Array.from({ length: 13 }, (_, slot)=>slot);

/** A name for each semantic two stages may meet by. */
const NAMES = ['TEXCOORD', 'COLOR', 'Normal', 'BLENDWEIGHT'];
const COMPONENTS = [COMPONENT_TYPE.FLOAT, COMPONENT_TYPE.FLOAT, COMPONENT_TYPE.UINT,
    COMPONENT_TYPE.SINT];

/** @typedef {{ name: string, index: number, systemValue: number, componentType: number,
 *     register: number, mask: number, readWriteMask: number, stream?: number }} Row */

/** A signature chunk. @param {Row[]} rows @param {number} size  bytes a row, 24 for no stream */
function signature(rows, size = 24){
    const names = rows.map(({ name })=>`${name}\0`);
    const words = [rows.length, 8];
    let at = 8 + rows.length * size;
    rows.forEach((row, k)=>{
        words.push(...size > 24 ? [row.stream ?? 0] : [], at, row.index, row.systemValue,
            row.componentType, row.register, row.mask | row.readWriteMask << 8,
            ...size > 28 ? [0] : []);
        at += names[k].length;
    });
    const text = names.join('').padEnd(Math.ceil(names.join('').length / 4) * 4, '\0');
    const bytes = new Uint8Array(words.length * 4 + text.length);
    words.forEach((word, k)=>new DataView(bytes.buffer).setUint32(k * 4, word >>> 0, true));
    bytes.set(Uint8Array.from(text, one=>one.charCodeAt(0)), words.length * 4);
    return bytes;
}

/** A program being written. */
class Program {
    /** @type {number[]} */
    words = [];
    /** The opcodes it has. @type {Set<number>} */
    used = new Set();
    /** What each texture's reads return, by slot. @type {number[]} */
    returned = [];
    /** The registers indexed into, by file.
     * @type {Map<number, { first: number, count: number }>} */
    ranges = new Map();

    /** @param {number} kind @param {Dice} dice @param {{ inputs: Row[], outputs: Row[] }} rows */
    constructor(kind, dice, rows){
        this.kind = kind;
        this.dice = dice;
        this.rows = rows;
        /** Whether it names what it did not declare, and is refused for it. */
        this.strays = dice.once(4);
        this.inputs = Math.max(1, ...rows.inputs.map(row=>row.register + 1));
        this.outputs = Math.max(1, ...rows.outputs.map(row=>row.register + 1));
    }

    /**
     * @param {string} name @param {number[][]} [operands]
     * @param {{ control?: number, extra?: number[], head?: number[] }} [more]  `head`: the words
     *     between the opcode and its operands
     */
    op(name, operands = [], { control = 0, extra = [], head = [] } = {}){
        const opcode = OPCODE[/** @type {keyof typeof OPCODE} */ (name)];
        this.used.add(opcode);
        const rest = [...head, ...operands.flat(), ...extra];
        // An extended opcode's words are all of `head` but `fcall`'s place.
        const extended = head.length > 0 && name !== 'INTERFACE_CALL' ? 0x80000000 : 0;
        this.words.push((opcode | control << 11 | rest.length + 1 << 24 | extended) >>> 0, ...rest);
    }

    /**
     * An operand: its file, the registers it names and how its lanes are chosen.
     *
     * @param {number} file @param {(number | { add?: number, from: number[] })[]} places
     * @param {{ lanes?: number, selection?: number, field?: number, modifier?: number,
     *     values?: number[] }} [how]
     */
    operand(file, places, how = {}){
        const { lanes = 2, selection = 1, field = 0xe4, modifier = 0, values = [] } = how;
        let token = lanes | selection << 2 | field << 4 | file << 12 | places.length << 20;
        /** @type {number[]} */
        const words = [];
        places.forEach((place, at)=>{
            // A dword, two, a register, or a dword and a register.
            const [form, ...own] = typeof place === 'number'
                ? this.dice.once(12) ? [1, place, 0] : [0, place]
                : place.add === undefined ? [2, ...place.from] : [3, place.add, ...place.from];
            token |= form << 22 + at * 3;
            words.push(...own);
        });
        return [(token | (modifier ? 0x80000000 : 0)) >>> 0,
            ...modifier ? [(1 | modifier << 6) >>> 0] : [], ...values, ...words];
    }
    /** A register's number, at times computed. @param {number} most @param {number} [once] */
    place(most, once = 4){
        const { dice } = this;
        const number = dice.roll(most);
        if (!dice.once(once))
        {
            return number;
        }
        const from = this.operand(OPERAND.TEMP, [dice.roll(4)], { selection: 2,
            field: dice.roll(4) });
        return dice.once(2) ? { from } : { add: number, from };
    }

    /** The same, of inputs or outputs: one computed falls in the range declared, if any is.
     * @param {number} file @param {number} most */
    ranged(file, most){
        const range = this.ranges.get(file);
        if (this.strays || !range)
        {
            return this.place(most, this.strays ? 5 : Infinity);
        }
        const place = this.place(range.count, 3);
        return typeof place === 'number' ? place + range.first
            : { add: range.first + (place.add ?? 0), from: place.from };
    }

    /** A slot an opcode takes. @param {typeof TEXTURES} table @param {string} name */
    slot(table, name){
        const slots = table.find(([names])=>names.test(name))?.[1] ?? ANY;
        const fit = /^GATHER/.test(name) ? slots.filter(slot=>this.returned[slot] === 5) : slots;
        return this.dice.pick(this.strays || fit.length === 0 ? ANY : fit);
    }

    /** @returns {number[]} */
    source(){
        const { dice, kind } = this;
        const how = { ...dice.pick([{ selection: 1, field: dice.roll(256) },
            { selection: 2, field: dice.roll(4) }, { selection: 0, field: 15 }]),
        modifier: dice.once(3) ? 1 + dice.roll(3) : 0 };
        const one = (/** @type {number} */ file)=>this.operand(file, [], how);
        /** @type {(() => number[])[]} */
        const ways = [
            ()=>this.operand(OPERAND.TEMP, [dice.roll(4)], how),
            ()=>this.operand(OPERAND.TEMP, [dice.roll(4)], how),
            ()=>this.operand(OPERAND.CONSTANT_BUFFER, [dice.roll(3), this.place(8)], how),
            ()=>this.operand(OPERAND.IMMEDIATE_CONSTANT_BUFFER, [this.place(3, 2)], how),
            ()=>this.operand(OPERAND.INDEXABLE_TEMP, [dice.roll(2), this.place(4, 2)], how),
            ()=>this.operand(OPERAND.IMMEDIATE32, [], { ...how, values:
                Array.from({ length: 4 }, ()=>dice.number()) }),
            ()=>this.operand(OPERAND.IMMEDIATE32, [], { ...how, lanes: 1,
                values: [dice.number()] }),
            ()=>this.operand(OPERAND.IMMEDIATE64, [], dice.once(2)
                ? { ...how, lanes: 1, values: [dice.word(), dice.word()] }
                : { ...how, values: Array.from({ length: 4 }, ()=>dice.word()) }),
            ()=>this.operand(OPERAND.THIS_POINTER, [this.place(3, 2)], how),
            ()=>this.operand(OPERAND.OUTPUT, [dice.roll(this.outputs)], how),
        ];
        const input = ()=>this.operand(OPERAND.INPUT, kind === GEOMETRY || kind === HULL
            ? [this.place(3), this.place(this.inputs)]
            : [this.ranged(OPERAND.INPUT, this.inputs)], how);
        ways.push(input, input);
        if (kind === PIXEL)
        {
            ways.push(()=>one(OPERAND.INPUT_COVERAGE_MASK));
        }
        if (kind === COMPUTE)
        {
            ways.push(()=>one(dice.pick([OPERAND.INPUT_THREAD_ID, OPERAND.INPUT_THREAD_GROUP_ID,
                OPERAND.INPUT_THREAD_ID_IN_GROUP, OPERAND.INPUT_THREAD_ID_IN_GROUP_FLATTENED])));
        }
        if (kind === HULL || kind === DOMAIN)
        {
            ways.push(()=>this.operand(OPERAND.INPUT_CONTROL_POINT,
                [this.place(3), this.place(this.inputs)], how),
            ()=>this.operand(OPERAND.INPUT_PATCH_CONSTANT, [this.place(3)], how),
            ()=>one(OPERAND.INPUT_PRIMITIVE_ID));
        }
        if (kind === HULL)
        {
            ways.push(()=>this.operand(OPERAND.OUTPUT_CONTROL_POINT,
                [this.place(3), this.place(this.outputs)], how),
            ()=>one(dice.pick([OPERAND.OUTPUT_CONTROL_POINT_ID, OPERAND.INPUT_FORK_INSTANCE_ID,
                OPERAND.INPUT_JOIN_INSTANCE_ID])));
        }
        if (kind === DOMAIN)
        {
            ways.push(()=>one(OPERAND.INPUT_DOMAIN_POINT));
        }
        if (kind === GEOMETRY)
        {
            ways.push(()=>one(dice.pick([OPERAND.INPUT_GS_INSTANCE_ID,
                OPERAND.INPUT_PRIMITIVE_ID])));
        }
        // What no stage has, once in a while.
        return this.strays && dice.once(30) ? one(OPERAND.FUNCTION_INPUT) : dice.pick(ways)();
    }

    /** @returns {number[]} */
    destination(){
        const { dice, kind } = this;
        const how = { selection: 0, field: dice.once(3) ? 15 : 1 + dice.roll(15) };
        const ways = [
            ()=>this.operand(OPERAND.TEMP, [dice.roll(4)], how),
            ()=>this.operand(OPERAND.TEMP, [dice.roll(4)], how),
            ()=>this.operand(OPERAND.OUTPUT, [this.ranged(OPERAND.OUTPUT, this.outputs)], how),
            ()=>this.operand(OPERAND.INDEXABLE_TEMP, [dice.roll(2), this.place(4)], how),
            ()=>this.operand(OPERAND.NULL, [], { lanes: 0, selection: 0, field: 0 }),
        ];
        if (kind === PIXEL)
        {
            ways.push(()=>this.operand(dice.pick([OPERAND.OUTPUT_DEPTH,
                OPERAND.OUTPUT_DEPTH_GREATER_EQUAL, OPERAND.OUTPUT_DEPTH_LESS_EQUAL,
                OPERAND.OUTPUT_COVERAGE_MASK]), [], { lanes: 1, selection: 0, field: 0 }));
        }
        return dice.pick(ways)();
    }

    /** What one letter of an opcode's shape stands for. @param {string} letter
     * @param {string} [name] @returns {number[]} */
    operandOf(letter, name = ''){
        const { dice } = this;
        const how = { selection: 1, field: dice.roll(256) };
        const view = ()=>this.operand(OPERAND.UNORDERED_ACCESS_VIEW, [this.slot(VIEWS, name)], how);
        const texture = ()=>this.operand(OPERAND.RESOURCE, [this.slot(TEXTURES, name)], how);
        const memory = ()=>dice.roll(this.strays ? 3 : 2);
        const shared = ()=>this.operand(OPERAND.THREAD_GROUP_SHARED_MEMORY, [memory()], how);
        /** @type {Record<string, () => number[]>} */
        const ways = {
            d: ()=>this.destination(),
            s: ()=>this.source(),
            c: ()=>this.operand(OPERAND.TEMP, [dice.roll(4)], { selection: 2,
                field: dice.roll(4) }),
            v: ()=>this.operand(OPERAND.INPUT, [dice.roll(this.inputs)], how),
            t: texture,
            n: ()=>(dice.once(2) ? this.operand(OPERAND.RASTERIZER, [], how) : texture()),
            S: ()=>this.operand(OPERAND.SAMPLER, [dice.roll(4)], { selection: 2,
                field: dice.roll(4) }),
            R: ()=>dice.pick([view, shared, texture])(),
            W: ()=>{
                const mask = { selection: 0, field: 1 + dice.roll(15) };
                return dice.once(2) ? this.operand(OPERAND.UNORDERED_ACCESS_VIEW,
                    [this.slot(VIEWS, name)], mask)
                    : this.operand(OPERAND.THREAD_GROUP_SHARED_MEMORY, [memory()], mask);
            },
            U: ()=>(this.strays ? dice.pick([view, shared, texture])()
                : /^(IMM_)?ATOMIC_(?!ALLOC|CONSUME)/.test(name) && dice.once(3) ? shared()
                    : view()),
            M: ()=>this.operand(16, [dice.roll(4)], { lanes: 0, selection: 0, field: 0 }),
        };
        return ways[letter]();
    }

    plain(){
        const { dice } = this;
        let { name, shape } = dice.pick(PLAIN);
        const alive = this.kind === PIXEL || !['DISCARD', 'SAMPLE', 'SAMPLE_B', 'SAMPLE_C', 'LOD',
            'EVAL_CENTROID', 'EVAL_SAMPLE_INDEX', 'EVAL_SNAPPED'].includes(name) || this.strays;
        const made = this.kind === GEOMETRY || !/EMIT|CUT/.test(name) || this.strays;
        const known = !['ABORT', 'DEBUG_BREAK'].includes(name) || this.strays;
        if (!alive || !made || !known)
        {
            [name, shape] = ['MOV', 'ds'];
        }
        // Three signed offsets of four bits, where the opcode takes them.
        const head = /^(SAMPLE|GATHER|LD$|LOD)/.test(name) && dice.once(3)
            ? [(1 | dice.roll(4096) << 9) >>> 0] : [];
        // Saturated, the test's sense, or what `resinfo` and `sampleinfo` return.
        this.op(name, [...shape].map(letter=>this.operandOf(letter, name)), { head,
            control: dice.pick([0, 0, 1, 2, 4, 128, 15]) });
    }

    test(){
        return { control: this.dice.once(2) ? 128 : 0 };
    }

    /** @param {number} length @param {boolean} calls  whether it may call */
    block(length, calls){
        const { dice } = this;
        for (let k = 0; k < length; k++)
        {
            const inside = ()=>this.block(dice.roll(4), calls);
            const way = dice.roll(40);
            if (way === 0)
            {
                this.op('IF', [this.operandOf('c')], this.test());
                inside();
                if (dice.once(2))
                {
                    this.op('ELSE');
                    inside();
                }
                this.op('ENDIF');
            }
            else if (way === 1)
            {
                this.op('LOOP');
                inside();
                this.op('BREAKC', [this.operandOf('c')], this.test());
                inside();
                this.op(dice.pick(['BREAK', 'CONTINUE', 'NOP']));
                this.op('CONTINUEC', [this.operandOf('c')], this.test());
                this.op('ENDLOOP');
            }
            else if (way === 2)
            {
                this.op('SWITCH', [this.source()]);
                for (let cases = dice.roll(4); cases >= 0; cases--)
                {
                    this.op('CASE', [this.operand(OPERAND.IMMEDIATE32, [], { lanes: 1,
                        values: [cases] })]);
                    if (dice.once(4))
                    {
                        this.op('DEFAULT');
                    }
                    if (!dice.once(3))
                    {
                        inside();
                        this.op('BREAK');
                    }
                }
                this.op('ENDSWITCH');
            }
            else if (way === 3 && calls)
            {
                const label = this.operand(OPERAND.LABEL, [dice.roll(this.strays ? 4 : 3)],
                    { lanes: 0, selection: 0, field: 0 });
                const conditional = dice.once(2);
                this.op(conditional ? 'CALLC' : 'CALL',
                    conditional ? [this.operandOf('c'), label] : [label], this.test());
            }
            else if (way === 4 && calls)
            {
                const number = dice.roll(this.strays ? 3 : 2);
                this.op('INTERFACE_CALL', [this.operand(OPERAND.INTERFACE,
                    [number, number === 0 ? 0 : this.place(2, 2)],
                    { lanes: 0, selection: 0, field: 0 })],
                { head: [dice.roll(this.strays ? 3 : 2)] });
            }
            else
            {
                this.plain();
            }
        }
    }

    /** What every stage may declare. */
    declarations(){
        const { dice, kind } = this;
        const register = { selection: 0, field: 15 };
        if (dice.once(2))
        {
            this.op('DCL_GLOBAL_FLAGS', [], { control: dice.roll(8) });
        }
        const rows = [dice.number(), 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
        this.used.add(OPCODE.CUSTOMDATA);
        this.words.push((OPCODE.CUSTOMDATA | 3 << 11) >>> 0, rows.length + 2, ...rows);
        for (let slot = 0; slot < 3; slot++)
        {
            this.op('DCL_CONSTANT_BUFFER', [this.operand(OPERAND.CONSTANT_BUFFER,
                [slot, 1 + dice.roll(20)])], { control: dice.roll(2) });
        }
        for (let slot = 0; slot < 4; slot++)
        {
            this.op('DCL_SAMPLER', [this.operand(OPERAND.SAMPLER, [slot], { lanes: 0 })],
                { control: dice.pick([0, 0, 1, 2]) });
        }
        for (let slot = 0; slot < 10; slot++)
        {
            const returned = dice.pick([1, 2, 3, 4, 5, 5, 5, 5]);
            this.returned.push(returned);
            this.op('DCL_RESOURCE', [this.operand(OPERAND.RESOURCE, [slot], register)],
                { control: this.strays && dice.once(9) ? 11 : slot + 1,
                    extra: [returned * 0x1111] });
        }
        this.op('DCL_RESOURCE_RAW', [this.operand(OPERAND.RESOURCE, [10], register)]);
        this.op('DCL_RESOURCE_STRUCTURED', [this.operand(OPERAND.RESOURCE, [11], register)],
            { extra: [4 + 4 * dice.roll(8)] });
        for (let slot = 0; slot < 8; slot++)
        {
            this.op('DCL_UAV_TYPED', [this.operand(OPERAND.UNORDERED_ACCESS_VIEW, [slot],
                register)], { control: dice.pick([1, 2, 3, 3, 5, 7, 8]),
                extra: [dice.pick([3, 4, 5]) * 0x1111] });
        }
        this.op('DCL_UAV_RAW', [this.operand(OPERAND.UNORDERED_ACCESS_VIEW, [8], register)]);
        for (let slot = 9; slot < 11; slot++)
        {
            this.op('DCL_UAV_STRUCTURED', [this.operand(OPERAND.UNORDERED_ACCESS_VIEW, [slot],
                register)], { control: dice.once(2) ? 1 << 12 : 0, extra: [4 + 4 * dice.roll(8)] });
        }
        this.op('DCL_TGSM_RAW', [this.operand(OPERAND.THREAD_GROUP_SHARED_MEMORY, [0], register)],
            { extra: [dice.roll(100)] });
        this.op('DCL_TGSM_STRUCTURED', [this.operand(OPERAND.THREAD_GROUP_SHARED_MEMORY, [1],
            register)], { extra: [4 + 4 * dice.roll(8), dice.roll(40)] });
        for (let table = 0; table < 3; table++)
        {
            this.op('DCL_FUNCTION_BODY', [], { extra: [table] });
            this.op('DCL_FUNCTION_TABLE', [], { extra: [table, 2, dice.roll(3),
                dice.roll(this.strays ? 4 : 3)] });
        }
        this.op('DCL_INTERFACE', [], { extra: [0, 2, 1 << 16 | 2, 0, 1] });
        this.op('DCL_INTERFACE', [], { extra: [1, 2, 2 << 16 | 2, 1, 2] });
        this.op('DCL_INDEXABLE_TEMP', [], { extra: [0, 4, 4] });
        this.op('DCL_INDEXABLE_TEMP', [], { extra: [1, 7, 4] });
        this.op('DCL_TEMPS', [], { extra: [4] });
        for (const { register: number, systemValue } of this.rows.inputs)
        {
            const places = kind === GEOMETRY || kind === HULL ? [3, number] : [number];
            const name = kind !== PIXEL ? dice.pick(['DCL_INPUT', 'DCL_INPUT_SIV', 'DCL_INPUT_SGV'])
                : systemValue === SYSTEM_VALUE.POSITION ? 'DCL_INPUT_PS_SIV'
                    : systemValue !== 0 ? 'DCL_INPUT_PS_SGV' : 'DCL_INPUT_PS';
            this.op(name, [this.operand(OPERAND.INPUT, places, register)],
                { control: name === 'DCL_INPUT_PS' ? dice.roll(8) : 0,
                    extra: systemValue === 0 ? [] : [systemValue] });
        }
        for (const { register: number, systemValue } of this.rows.outputs.filter(row=>
            row.register >= 0))
        {
            this.op(dice.pick(['DCL_OUTPUT', 'DCL_OUTPUT_SIV', 'DCL_OUTPUT_SGV']),
                [this.operand(OPERAND.OUTPUT, [number], register)],
                { extra: systemValue === 0 ? [] : [systemValue] });
        }
        for (const [file, count] of [[OPERAND.INPUT, this.inputs], [OPERAND.OUTPUT, this.outputs]])
        {
            if (dice.once(2))
            {
                const first = dice.roll(count);
                const range = { first, count: 1 + dice.roll(count - first) };
                this.ranges.set(file, range);
                this.op('DCL_INDEX_RANGE', [this.operand(file, file === OPERAND.INPUT
                    && (kind === GEOMETRY || kind === HULL) ? [3, first] : [first], register)],
                { extra: [range.count] });
            }
        }
    }

    /** What only its stage declares. */
    stage(){
        const { dice, kind } = this;
        if (kind === COMPUTE)
        {
            this.op('DCL_THREAD_GROUP', [], { extra: [dice.roll(9), 1 + dice.roll(8), 1] });
        }
        if (kind === GEOMETRY)
        {
            this.op('DCL_GS_INPUT_PRIMITIVE', [], { control: dice.pick([1, 2, 3, 3, 6, 7, 11]) });
            for (const stream of dice.once(2) ? [0] : [0, 2])
            {
                this.op('DCL_STREAM', [this.operand(16, [stream], { lanes: 0, selection: 0,
                    field: 0 })]);
            }
            this.op('DCL_GS_OUTPUT_PRIMITIVE_TOPOLOGY', [], { control: dice.pick([1, 3, 5]) });
            this.op('DCL_MAX_OUTPUT_VERTEX_COUNT', [], { extra: [dice.roll(9)] });
            if (dice.once(2))
            {
                this.op('DCL_GS_INSTANCE_COUNT', [], { extra: [1 + dice.roll(4)] });
            }
        }
    }

    /** The subroutines a program calls, after its main part. */
    routines(){
        const plain = { lanes: 0, selection: 0, field: 0 };
        for (const [file, count] of [[OPERAND.LABEL, 3], [OPERAND.FUNCTION_BODY, 3]])
        {
            for (let number = 0; number < count; number++)
            {
                this.op('LABEL', [this.operand(file, [number], plain)]);
                // A subroutine calls no further: what calls itself is refused, and is tried once.
                this.block(1 + this.dice.roll(3), this.strays);
                this.op('RET');
            }
        }
    }

    /** A hull shader's phases. */
    phases(){
        const { dice } = this;
        this.op('HS_DECLS');
        this.op('DCL_INPUT_CONTROL_POINT_COUNT', [], { control: dice.roll(5) });
        this.op('DCL_OUTPUT_CONTROL_POINT_COUNT', [], { control: dice.roll(5) });
        this.op('DCL_TESS_DOMAIN', [], { control: dice.roll(4) });
        this.op('DCL_TESS_PARTITIONING', [], { control: dice.roll(5) });
        this.op('DCL_TESS_OUTPUT_PRIMITIVE', [], { control: dice.roll(5) });
        this.op('DCL_HS_MAX_TESSFACTOR', [], { extra: [0x42000000] });
        this.declarations();
        const phases = [...dice.once(2) ? ['CONTROL_POINT'] : [],
            ...Array.from({ length: dice.roll(3) }, ()=>'FORK'),
            ...Array.from({ length: dice.roll(3) }, ()=>'JOIN')];
        for (const phase of phases)
        {
            this.op(`HS_${phase}_PHASE`);
            if (phase !== 'CONTROL_POINT' && dice.once(2))
            {
                this.op(`DCL_HS_${phase}_PHASE_INSTANCE_COUNT`, [], { extra: [1 + dice.roll(4)] });
            }
            this.op('DCL_TEMPS', [], { extra: [4] });
            this.block(dice.roll(6), false);
            this.op('RET');
        }
    }
}

/**
 * A stage's signature: two stages made of one `dice` in a row share names and registers often, as
 * a pair a compiler made does.
 *
 * @param {Dice} dice @param {number} kind @param {'inputs' | 'outputs'} side @returns {Row[]}
 */
function rowsOf(dice, kind, side){
    /** @type {Row[]} */
    const rows = [];
    const count = 1 + dice.roll(5);
    for (let register = 0; register < count; register++)
    {
        const row = { name: NAMES[register % NAMES.length], index: register >> 2, systemValue: 0,
            componentType: dice.pick(COMPONENTS), register, mask: 15,
            readWriteMask: side === 'inputs' ? dice.pick([0, 15, 15, 15]) : 0,
            stream: dice.pick([0, 0, 0, 2]) };
        // Two in one register, and a name its other stage has in another.
        rows.push(...dice.once(6) ? [{ ...row, mask: 3 }, { ...row, mask: 12, index: 7 }]
            : [dice.once(8) ? { ...row, index: 5 } : row]);
    }
    /** @param {number} systemValue @param {string} name @param {Partial<Row>} [more] */
    const add = (systemValue, name, more = {})=>rows.push({ name, index: 0, systemValue,
        componentType: COMPONENT_TYPE.UINT, register: count + rows.length, mask: 1,
        readWriteMask: side === 'inputs' ? 1 : 14, stream: 0, ...more });
    const some = (/** @type {() => void} */ then)=>void (dice.once(3) && then());
    const routes = ()=>{
        some(()=>add(SYSTEM_VALUE.RENDER_TARGET_ARRAY_INDEX, 'SV_RenderTargetArrayIndex',
            { mask: dice.pick([1, 4]) }));
        some(()=>add(SYSTEM_VALUE.VIEWPORT_ARRAY_INDEX, 'SV_ViewportArrayIndex'));
    };
    const float = { componentType: COMPONENT_TYPE.FLOAT };
    if (kind === VERTEX && side === 'inputs')
    {
        some(()=>add(SYSTEM_VALUE.VERTEX_ID, 'SV_VertexID'));
        some(()=>add(SYSTEM_VALUE.INSTANCE_ID, 'SV_InstanceID'));
    }
    else if (kind === PIXEL && side === 'inputs')
    {
        some(()=>add(SYSTEM_VALUE.POSITION, 'SV_Position', { ...float, mask: 15 }));
        some(()=>add(SYSTEM_VALUE.IS_FRONT_FACE, 'SV_IsFrontFace'));
        some(()=>add(SYSTEM_VALUE.SAMPLE_INDEX, 'SV_SampleIndex', { mask: dice.pick([1, 2]) }));
        some(()=>add(SYSTEM_VALUE.PRIMITIVE_ID, 'SV_PrimitiveID', { mask: dice.pick([1, 2]) }));
        some(()=>add(SYSTEM_VALUE.INSTANCE_ID, 'SV_InstanceID'));
        some(()=>add(SYSTEM_VALUE.CLIP_DISTANCE, 'SV_ClipDistance', { ...float, mask: 3 }));
        routes();
    }
    else if (kind === PIXEL)
    {
        const named = [()=>add(SYSTEM_VALUE.TARGET, 'SV_Target', { index: dice.roll(3), mask: 15 }),
            ()=>add(dice.pick([0, SYSTEM_VALUE.DEPTH]), 'SV_Depth', { ...float, register: -1 }),
            ()=>add(0, dice.pick(['SV_DepthGreaterEqual', 'SV_DepthLessEqual']),
                { ...float, register: -1 }),
            ()=>add(dice.pick([0, SYSTEM_VALUE.COVERAGE]), 'SV_Coverage', { register: -1 })];
        named.forEach(some);
    }
    else if (side === 'outputs')
    {
        if (!dice.once(12))
        {
            add(SYSTEM_VALUE.POSITION, 'SV_Position', { ...float, mask: 15 });
        }
        some(()=>add(SYSTEM_VALUE.CLIP_DISTANCE, 'SV_ClipDistance', { ...float,
            mask: 1 + dice.roll(15) }));
        some(()=>add(SYSTEM_VALUE.CLIP_DISTANCE, 'SV_ClipDistance', { ...float, index: 1,
            mask: 1 + dice.roll(15) }));
        some(()=>add(SYSTEM_VALUE.CULL_DISTANCE, 'SV_CullDistance', { ...float,
            mask: 1 + dice.roll(15) }));
        some(()=>add(SYSTEM_VALUE.INSTANCE_ID, 'SV_InstanceID'));
        some(()=>add(SYSTEM_VALUE.PRIMITIVE_ID, 'SV_PrimitiveID'));
        routes();
    }
    if (dice.once(40))
    {
        add(99, 'SV_Unheard');
    }
    return rows;
}

/** A hull or domain shader's patch constants. @param {Dice} dice @returns {Row[]} */
function constantsOf(dice){
    const value = SYSTEM_VALUE;
    const [edge, inside] = dice.pick([[value.QUAD_EDGE_TESSFACTOR, value.QUAD_INSIDE_TESSFACTOR],
        [value.TRI_EDGE_TESSFACTOR, value.TRI_INSIDE_TESSFACTOR],
        [value.LINE_DETAIL_TESSFACTOR, value.LINE_DENSITY_TESSFACTOR]]);
    return Array.from({ length: 1 + dice.roll(6) }, (_, register)=>({
        name: register < 4 ? 'SV_TessFactor' : 'SV_InsideTessFactor', index: register % 4,
        systemValue: register < 4 ? edge : inside, componentType: COMPONENT_TYPE.FLOAT, register,
        mask: dice.pick([1, 2, 8]), readWriteMask: 0, stream: 0 }));
}

/**
 * A program of `kind`, and the opcodes it has.
 *
 * @param {Dice} dice @param {number} kind
 */
export function randomShader(dice, kind){
    const rows = { inputs: rowsOf(dice, kind, 'inputs'), outputs: rowsOf(dice, kind, 'outputs') };
    const program = new Program(kind, dice, rows);
    if (kind === HULL)
    {
        program.phases();
    }
    else
    {
        program.stage();
        program.declarations();
        program.block(4 + dice.roll(14), true);
        program.op('RET');
        program.routines();
    }
    const code = new Uint8Array(8 + program.words.length * 4);
    const view = new DataView(code.buffer);
    [kind << 16 | 0x50, program.words.length + 2, ...program.words].forEach((word, k)=>
        view.setUint32(k * 4, word >>> 0, true));
    const streamed = kind === GEOMETRY ? dice.pick([0, 28, 32]) : 0;
    const constants = kind === HULL || kind === DOMAIN ? constantsOf(dice) : null;
    const wide = dice.once(3);
    const bytes = container([
        { name: 'ISGN', bytes: signature(rows.inputs) },
        { name: streamed === 0 ? 'OSGN' : streamed === 28 ? 'OSG5' : 'OSG1',
            bytes: signature(rows.outputs, streamed || 24) },
        ...constants ? [{ name: wide ? 'PSG1' : 'PCSG',
            bytes: signature(constants, wide ? 32 : 24) }] : [],
        { name: 'SHEX', bytes: code },
    ]);
    const parsed = parseDxbc(bytes);
    if (!parsed)
    {
        throw new Error('a program made at random that no reader takes');
    }
    return { parsed, used: program.used };
}
