/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * PROTOTYPE. What a scan of an image can say of its functions before they run: how deep each
 * takes the stack, and which of its calls it knows the target of.
 *
 *     node facts.mjs <image.exe> --cork <tree with cork's scan.js and image.js>
 *         [--ran blocks.json] [--at 0x400000]
 *
 * `--ran` weighs the functions by how often a run entered them: `[[address, count], ...]`, or a
 * report with `blockCounts`; `--at` is where the image lay in that run, its own base unless said.
 *
 * A function's depth is bounded where esp changes by constants alone on every path. What a
 * callee pops is taken as its `ret n` for a direct call and as nothing for any other, which can
 * only make the bound too deep; a loop that still goes deeper each turn has none.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const args = process.argv.slice(2);
const option = name=>(args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const root = resolve(option('--cork') ?? '.');
const { scanCode, isStart } = await import(`${root}/modules/cork/src/scan.js`);
const { imageIn } = await import(`${root}/modules/cork/src/image.js`);
const { decode } = await import(`${root}/modules/cork/src/decode/decoder.js`);

const file = readFileSync(args[0]);
const pe = file.readUInt32LE(0x3c);
const wide = file.readUInt16LE(pe + 24) === 0x20b;
const own = wide ? Number(file.readBigUInt64LE(pe + 48)) : file.readUInt32LE(pe + 52);
const bytes = new Uint8Array(file.readUInt32LE(pe + 80));
bytes.set(file.subarray(0, file.readUInt32LE(pe + 84)));
for (let i = 0; i < file.readUInt16LE(pe + 6); i++)
{
    const at = pe + 24 + file.readUInt16LE(pe + 20) + i * 40;
    const [start, stored, from] = [12, 16, 20].map(field=>file.readUInt32LE(at + field));
    bytes.set(file.subarray(from, from + stored).subarray(0, bytes.length - start), start);
}
const found = scanCode(imageIn(bytes, own));
const starts = [...found.blocks].filter((_, k)=>isStart(found.marks[k]));
const isFunction = new Set(starts);
const mode = { bits: wide ? 64 : 32 };
const slot = wide ? 8 : 4;
// Decoded by offsets: a relative target is then an offset too.
const read = at=>bytes[at] ?? 0;
const ESP = 4, EBP = 5;
const isReg = (operand, reg)=>operand?.kind === 'reg' && operand.reg === reg
    && operand.size >= 4;

/** The scan's blocks from a function's start to the next function's. @param {number} start */
const blocksOf = start=>{
    const end = starts[starts.indexOf(start) + 1] ?? Infinity;
    return [...found.blocks].filter(at=>at >= start && at < end);
};
const memo = new Map();

/** One function: its blocks walked by esp's lowest value, from 0 at its entry. */
function walk(start, pops){
    const deepest = new Map();
    const passed = new Set();
    const work = [[start, 0, null]];
    const facts = { depth: 0, why: '', pop: -1, direct: [], indirect: [], fixed: [] };
    let steps = 0;
    /** Where esp lay at a jump through a table: its cases begin there. */
    let table = null;
    const cases = memo.get(start) ?? blocksOf(start);
    memo.set(start, cases);
    for (;;)
    {
        if (work.length === 0)
        {
            // The cases are the function's blocks no other way reached.
            const missed = table === null ? undefined : cases.find(at=>!passed.has(at));
            if (missed === undefined) { break; }
            work.push([missed, ...table]);
        }
        let [at, esp, frame] = work.pop();
        const before = deepest.get(at);
        if (before !== undefined && before[0] <= esp && before[1] === frame)
        {
            continue;
        }
        if (++steps > 20000 || esp < -(1 << 20) || (before !== undefined && ++before[2] > 8))
        {
            facts.why = 'deeper each turn';
            return facts;
        }
        deepest.set(at, [esp, frame, before?.[2] ?? 0]);
        for (let n = 0; n < 4000; n++)
        {
            const one = decode(read, at, mode);
            if (one?.op === undefined || at >= bytes.length)
            {
                facts.why ||= 'code not decoded';
                break;
            }
            const next = at + one.length;
            passed.add(at);
            const [into, from] = one.operands;
            const { op } = one;
            if (op.startsWith('push')) { esp -= op === 'pushad' ? 32 : slot; }
            else if (op === 'pop' && isReg(into, ESP)) { facts.why = 'esp from memory'; return facts; }
            else if (op.startsWith('pop')) { esp += op === 'popad' ? 32 : slot; }
            else if (op === 'enter') { facts.why = 'enter'; return facts; }
            else if (op === 'leave')
            {
                if (frame === null) { facts.why = 'leave with no frame'; return facts; }
                esp = frame + slot;
            }
            else if (op === 'mov' && isReg(into, EBP) && isReg(from, ESP)) { frame = esp; }
            else if (op === 'lea' && isReg(into, EBP) && from.base === ESP && (from.index ?? -1) < 0)
            {
                frame = esp + from.disp;
            }
            else if (isReg(into, EBP) && !['cmp', 'test', 'push'].includes(op)) { frame = null; }
            else if (isReg(into, ESP) && !['cmp', 'test'].includes(op))
            {
                if ((op === 'sub' || op === 'add') && from.kind === 'imm')
                {
                    const by = Number(BigInt.asIntN(32, BigInt(from.value)));
                    esp += op === 'sub' ? -by : by;
                }
                else if (op === 'and' && from.kind === 'imm')
                {
                    esp -= -Number(BigInt.asIntN(32, BigInt(from.value))) - 1;
                }
                else if (op === 'mov' && isReg(from, EBP) && frame !== null) { esp = frame; }
                else if (op === 'lea' && from.base === ESP && (from.index ?? -1) < 0) { esp += from.disp; }
                else if (op === 'lea' && from.base === EBP && (from.index ?? -1) < 0 && frame !== null)
                {
                    esp = frame + from.disp;
                }
                else { facts.why = `esp by ${op} of a register`; return facts; }
            }
            facts.depth = Math.max(facts.depth, -esp);
            if (op === 'call')
            {
                facts.depth = Math.max(facts.depth, slot - esp);
                if (into.kind === 'rel') { facts.direct.push([at, into.target]); esp += pops.get(into.target) ?? 0; }
                else { (into.kind === 'mem' && ((into.base ?? -1) < 0 && (into.index ?? -1) < 0 || into.rip)
                    ? facts.fixed : facts.indirect).push([at, 0]); }
            }
            else if (op.startsWith('ret')) { facts.pop = Number(into?.value ?? 0); break; }
            else if (op === 'hlt' || op === 'int3' || op === 'ud2') { break; }
            else if (op === 'jmp')
            {
                if (into.kind === 'rel' && !(isFunction.has(into.target) && into.target !== start))
                {
                    work.push([into.target, esp, frame]);
                }
                else if (into.kind !== 'rel' && !((into.base ?? -1) < 0 && (into.index ?? -1) < 0
                    && into.kind === 'mem'))
                {
                    // A jump out at esp's place at the entry is a call that does not come back here.
                    if (esp !== 0 || into.kind === 'mem' && (into.index ?? -1) >= 0)
                    {
                        table = [Math.min(esp, table?.[0] ?? 0), frame];
                        facts.table = true;
                    }
                }
                break;
            }
            else if (op[0] === 'j' || op.startsWith('loop'))
            {
                work.push([into.target, esp, frame]);
            }
            at = next;
        }
    }
    return facts;
}

const pops = new Map();
for (const start of starts)
{
    const { pop } = walk(start, new Map());
    pops.set(start, Math.max(0, pop));
}
const facts = new Map(starts.map(start=>[start, walk(start, pops)]));
const lay = Number(option('--at') ?? own);
let ran = null;
if (option('--ran') !== undefined)
{
    const said = JSON.parse(readFileSync(option('--ran'), 'utf8'));
    ran = new Map((said.blockCounts ?? said.blocks ?? said).map(([at, count])=>[at - lay, count]));
}
const share = (rows, of)=>`${(100 * rows / Math.max(1, of)).toFixed(1)} %`;
const line = (what, weigh)=>{
    let all = 0, bounded = 0;
    const why = new Map(), under = new Map([[256, 0], [1024, 0], [4096, 0], [65536, 0]]);
    for (const [start, one] of facts)
    {
        const weight = weigh(start);
        all += weight;
        if (one.why === '')
        {
            bounded += weight;
            for (const most of under.keys())
            {
                under.set(most, under.get(most) + (one.depth <= most ? weight : 0));
            }
        }
        else if (weight > 0) { why.set(one.why, (why.get(one.why) ?? 0) + weight); }
    }
    console.log(`${what}: depth bounded ${share(bounded, all)}; ${[...under].map(([most, n])=>
        `under ${most} B ${share(n, all)}`).join(', ')}; not: ${[...why].sort((a, b)=>b[1] - a[1])
        .slice(0, 5).map(([w, n])=>`${w} ${share(n, all)}`).join(', ')}`);
};
console.log(`${args[0].split('/').pop()}: ${starts.length} functions`);
line('  of the functions', ()=>1);
console.log(`  with a jump through a table: ${share([...facts.values()].filter(one=>one.table).length,
    starts.length)}`);
if (ran !== null)
{
    line('  of the entries a run made', start=>ran.get(start) ?? 0);
    const kinds = { direct: 0, fixed: 0, indirect: 0 };
    // A call's count is its block's: the counted start at or before it.
    const counted = [...ran.keys()].sort((a, b)=>a - b);
    const of = at=>{
        let low = 0, high = counted.length;
        while (low < high)
        {
            const mid = low + high >> 1;
            if (counted[mid] <= at) { low = mid + 1; } else { high = mid; }
        }
        return low === 0 ? 0 : ran.get(counted[low - 1]);
    };
    const seen = new Set();
    for (const one of facts.values())
    {
        for (const kind of ['direct', 'fixed', 'indirect'])
        {
            for (const [at] of one[kind])
            {
                if (!seen.has(at)) { seen.add(at); kinds[kind] += of(at); }
            }
        }
    }
    const all = kinds.direct + kinds.fixed + kinds.indirect;
    console.log(`  calls made: direct ${share(kinds.direct, all)}, through a fixed slot (an import's)`
        + ` ${share(kinds.fixed, all)}, through a register or a table ${share(kinds.indirect, all)}`);
}
