/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the machine instructions of translated code are for, told from the code itself: x86-64
 * as objdump prints it, a straight run of it at a time. A look before an access, a register
 * moved between the machine and the state block, an access's address cut to 32 bits, a value
 * parked on the machine's stack: each has a shape V8 gives it. By shape, so an instruction V8
 * moved far from the rest of its own is counted for what it is alone; a share is good to a per
 * cent or so.
 */

/** The causes, in the order they are told. */
export const CAUSES = /** @type {const} */ ([
    'state block', 'state parked on the stack', 'address of an access', 'look: page flags',
    'look: run\'s end', 'look: frame', 'look: marked frame', 'frame\'s delta',
    'look: alignment', 'stack slots', 'registers moved', 'guest memory',
    'vectors and floats', 'arithmetic', 'compares and branches', 'other']);
/** @typedef {typeof CAUSES[number]} Cause */

/** How far on an address is looked for in an access. */
const ADDRESS_WAITS = 14;
/** Where the run of a flat process lies in the memory: its guest addresses begin there. */
const RUN = 1 << 27;
const MEMORY = /\[([^\]]+)\]/;
const DWORD = /^(?:e[a-z]{2}|r\d+d)$/;
const PARTS = new Map([['a', 'rax'], ['b', 'rbx'], ['c', 'rcx'], ['d', 'rdx'], ['si', 'rsi'],
    ['di', 'rdi']].flatMap(([short, whole])=>(short.length === 1
    ? [`e${short}x`, `${short}x`, `${short}l`] : [`e${short}`, short, `${short}l`])
    .map(name=>/** @type {[string, string]} */ ([name, whole]))));
/** A register's name whole, whatever part of it is named. @param {string} name */
const wholeOf = name=>PARTS.get(name) ?? name.replace(/^(r\d+)[dwb]$/, '$1');

/**
 * An instruction's parts.
 *
 * @param {string} text  `mov QWORD PTR [rbp-0x18],rax`
 */
function partsOf(text){
    const [op] = /** @type {RegExpMatchArray} */ (/^\S+/.exec(text));
    const operands = text.slice(op.length).trim().split(',');
    const place = op === 'lea' || op === 'nop' ? null : MEMORY.exec(text);
    const inside = MEMORY.exec(text)?.[1] ?? '';
    const [, sign = '+', digits = '0'] = /([+-])0x([0-9a-f]+)$/.exec(inside) ?? [];
    return { op, to: wholeOf(operands[0]), from: wholeOf(operands[operands.length - 1]),
        dword: DWORD.test(operands[0]), literal: /^0x[0-9a-f]+$/.test(operands.at(-1) ?? ''),
        value: Number.parseInt(operands.at(-1) ?? '', 16),
        memory: place !== null, stores: place !== null && operands[0].includes('['),
        registers: /** @type {string[]} */ (inside.match(/\br[a-z0-9]+\b|\be[a-z]{2}\b/g) ?? []),
        disp: Number.parseInt(digits, 16) * (sign === '-' ? -1 : 1) };
}
/** @typedef {ReturnType<typeof partsOf>} Parts */

/**
 * What each instruction of a straight run of code is for.
 *
 * @param {string[]} code @param {{ state: ReadonlySet<number>, flags: number, end: number,
 *     frames?: number }} where  by their offsets from the state block's start: its fields, the page
 *     flags, the word that says how far the run's memory reaches, and the frame table
 * @returns {Cause[]}
 */
export function causesOf(code, { state, flags, end, frames }){
    const parts = code.map(partsOf);
    /** @type {(Cause | undefined)[]} */
    const causes = new Array(code.length);
    // The state block is reached off the memory's start and its own place: two registers that
    // some field is named by.
    const homes = new Set();
    for (const { memory, registers, disp } of parts)
    {
        memory && registers.length === 2 && disp !== 0 && state.has(disp)
            && homes.add(registers.toSorted().join());
    }
    const onStack = (/** @type {Parts | undefined} */ one)=>one !== undefined && one.memory
        && /^r[bs]p$/.test(one.registers[0] ?? '');
    parts.forEach((one, i)=>{
        if (!one.memory || onStack(one) || !homes.has(one.registers.toSorted().join()))
        {
            return;
        }
        if (one.disp === end)
        {
            causes[i] = 'look: run\'s end';
            return;
        }
        if (!state.has(one.disp))
        {
            return;
        }
        causes[i] = 'state block';
        // Loaded and parked at once, or taken from where it was parked to be written.
        const step = one.stores ? -1 : 1;
        const moved = one.stores ? one.from : one.to;
        for (let k = i + step; k >= 0 && k < parts.length && Math.abs(k - i) <= 5; k += step)
        {
            if (onStack(parts[k]) && parts[k].stores === !one.stores
                && (one.stores ? parts[k].to : parts[k].from) === moved)
            {
                causes[k] ??= 'state parked on the stack';
                break;
            }
        }
    });
    parts.forEach((one, i)=>{
        const { op } = one;
        if (one.memory && op.startsWith('movzx') && one.registers.length > 1 && one.disp === flags)
        {
            causes[i] = 'look: page flags';
            for (let k = i - 1; k >= Math.max(0, i - 5); k--)
            {
                if (parts[k].op === 'shr' && parts[k].value === 12)
                {
                    causes[k] = 'look: page flags';
                    break;
                }
            }
            for (let k = i + 1; k < Math.min(parts.length, i + 6); k++)
            {
                const branch = parts[k].op.startsWith('j');
                if (branch || /^(test|and|or|shl|cmp)$/.test(parts[k].op))
                {
                    causes[k] ??= 'look: page flags';
                }
                if (branch)
                {
                    break;
                }
            }
        }
        if (op === 'test' && one.value === 15 && one.literal)
        {
            causes[i] = 'look: alignment';
            causes[i + 1] = 'look: alignment';
        }
        if (op === 'cmp' && /^j(be|a|ae|b)$/.test(parts[i + 1]?.op ?? ''))
        {
            // The address less the null range, against how far the run reaches.
            for (let k = i - 1; k >= Math.max(0, i - 5); k--)
            {
                const by = Math.abs(parts[k].op === 'lea' ? parts[k].disp : parts[k].value);
                if (/^(lea|sub|add)$/.test(parts[k].op) && by > 0xf000 && by <= 0x10000)
                {
                    causes[k] = causes[i] = causes[i + 1] = 'look: run\'s end';
                    break;
                }
            }
        }
    });
    framesFound(parts, causes, frames);
    parts.forEach((one, i)=>{
        // Summed or copied in 32 bits, for an access soon after or the program's own.
        if (!one.dword || one.memory || one.op !== 'lea' && (one.op !== 'mov' || one.literal))
        {
            return;
        }
        for (let k = i + 1; k < Math.min(parts.length, i + ADDRESS_WAITS); k++)
        {
            if (parts[k].memory && parts[k].registers.includes(one.to))
            {
                causes[i] ??= 'address of an access';
                return;
            }
            if (parts[k].to === one.to && !/^(cmp|test)$/.test(parts[k].op))
            {
                return;
            }
        }
    });
    causes.length = code.length;
    return parts.map((one, i)=>causes[i] ?? causeAlone(one, onStack(one)));
}

/**
 * The looks for a frame: the entry loaded off the table, the shift and mask before it and the
 * test after; the way of an entry with a mark (a seam, a closed page), told by the compare with a
 * frame's or a page's end moved to the top, or by the entry's bits taken off; and the delta added
 * to an address on its way to an access.
 *
 * @param {Parts[]} parts @param {(Cause | undefined)[]} causes @param {number | undefined} frames
 */
function framesFound(parts, causes, frames){
    if (frames === undefined)
    {
        return;
    }
    const marked = parts.some(({ op, value, literal }, i)=>literal && (op === 'and'
        && value === 0xffff0000 || op === 'cmp' && value >= 0xfff00000 && value < 0xffffffff
        && parts[i - 1]?.op === 'shl'));
    parts.forEach((one, i)=>{
        const { op, to } = one;
        if (one.memory && op === 'mov' && one.registers.length > 1 && one.disp === frames)
        {
            causes[i] = 'look: frame';
            for (let k = i - 1; k >= Math.max(0, i - 5); k--)
            {
                if (/^(shr|and|shl)$/.test(parts[k].op) || parts[k].op === 'mov'
                    && parts[k].dword && parts[k].to === parts[k].from)
                {
                    causes[k] = 'look: frame';
                }
            }
            for (let k = i + 1; k < Math.min(parts.length, i + 4); k++)
            {
                if (parts[k].op === 'test' && parts[k].value === 3)
                {
                    causes[k] = 'look: frame';
                    causes[k + 1] = 'look: frame';
                }
            }
            return;
        }
        if (marked && causes[i] === undefined)
        {
            causes[i] = 'look: marked frame';
        }
        if (op === 'add' && !one.memory && !one.literal)
        {
            const used = parts.slice(i + 1, i + 4).some(({ memory, registers })=>memory
                && registers.includes(to));
            if (used)
            {
                causes[i] = 'frame\'s delta';
            }
        }
    });
}

/** @param {Parts} one @param {boolean} onStack @returns {Cause} */
function causeAlone(one, onStack){
    const { op } = one;
    if (onStack || op === 'push' || op === 'pop')
    {
        return 'stack slots';
    }
    if (one.memory)
    {
        // Off a base that holds the run's start already, or with it in the instruction.
        return one.disp >= RUN || one.registers.length === 2 && one.disp === 0 ? 'guest memory'
            : 'other';
    }
    if (op === 'lea')
    {
        return 'arithmetic';
    }
    if (op === 'mov')
    {
        return one.literal ? 'other' : 'registers moved';
    }
    if (/^vmov(aps|apd|dqa)$/.test(op))
    {
        return 'registers moved';
    }
    return /^(cmp|test|bt|set.*|cmov.*|v?u?comis[sd])$/.test(op) || op.startsWith('j')
        ? 'compares and branches' : op.startsWith('v') ? 'vectors and floats'
            : /^(call|ret|nop|leave|movabs|cs|data16)$/.test(op) ? 'other' : 'arithmetic';
}

/** The word past the state block that says how far a run reaches (cork's `RUN_TOP_WORD`). */
const RUN_TOP_WORD = 4092;

/**
 * Where a process's state block has what `causesOf` asks, by offsets from its start.
 *
 * @param {Record<string, any>} layout  @param {number} pageFlags @param {number} frames
 */
export const stateOf = (layout, pageFlags, frames)=>{
    const { regs, xmm, flagRecord, bits = 32 } = layout;
    const fields = Object.values(layout).flatMap(at=>(typeof at === 'number' && at >= regs
        && at < regs + RUN_TOP_WORD ? [at - regs] : []));
    const slots = (/** @type {number} */ from, /** @type {number} */ count, /** @type {number} */
        step)=>Array.from({ length: count }, (_, k)=>from - regs + k * step);
    return { flags: pageFlags - regs, frames: frames - regs, end: RUN_TOP_WORD, state: [...fields,
        ...slots(regs, bits / 4, bits / 8), ...slots(xmm, bits / 4, 16),
        ...slots(flagRecord, 8, 4)] };
};

/**
 * The machine instructions of the translated code that ran, by what they are for, of each image.
 *
 * @param {ReturnType<typeof import('./qemu-count.mjs').codeAsRan>} ran  one window's
 * @param {number} guest  the guest's instructions in it
 * @param {{ name: string, from: number, to: number }[]} images
 * @param {Parameters<typeof causesOf>[1]} where
 */
export const causesIn = (ran, guest, images, where)=>{
    /** @type {Record<string, { baseline: number, optimised: number, by: Record<string, number> }>} */
    const told = Object.fromEntries([...images.map(({ name })=>name), 'the rest'].map(name=>
        [name, { baseline: 0, optimised: 0, by: Object.fromEntries(CAUSES.map(one=>[one, 0])) }]));
    for (const { entry, optimised, runs, code } of ran)
    {
        const image = told[images.find(({ from, to })=>entry >= from && entry < to)?.name
            ?? 'the rest'];
        image[optimised ? 'optimised' : 'baseline'] += runs * code.length / guest;
        optimised && causesOf(code, where).forEach(cause=>{
            image.by[cause] += runs / guest;
        });
    }
    return told;
};

/**
 * One window's causes as a table, an image a column.
 *
 * @param {ReturnType<typeof causesIn>} causes @param {number} window
 */
export const tellCauses = (causes, window)=>{
    const images = Object.entries(causes).filter(([, { baseline, optimised }])=>
        baseline + optimised > 0);
    const row = (/** @type {string} */ name, /** @type {string[]} */ cells)=>
        console.log(`      ${name.padEnd(36)}${cells.map(cell=>cell.padStart(12)).join('')}`);
    row(`what for, window ${window + 1}`, images.map(([name])=>name));
    row('a guest instruction: baseline', images.map(([, { baseline }])=>baseline.toFixed(4)));
    row('                     optimised', images.map(([, { optimised }])=>optimised.toFixed(4)));
    for (const cause of CAUSES)
    {
        row(`  ${cause}, %`, images.map(([, { optimised, by }])=>
            (optimised > 0 ? (by[cause] / optimised * 100).toFixed(1) : '-')));
    }
};
