/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A region: the unit of translation.
 *
 * From an entry, blocks are decoded along fall-through and direct branches
 * until the code meets an indirect jump, a return, a call, a trap, a halt,
 * an instruction the decoder refuses, a page the runtime says not to
 * translate, or one of the size caps. A branch into the middle of a block
 * already decoded splits it at the target, so every block starts on an
 * instruction boundary another block can jump to. The result is a set of
 * blocks in address order with their exits: what kind of instruction ended
 * the block, where it can go, and whether an edge goes backwards -- the
 * shape the emitter turns into one wasm function.
 */

import { RUNTIME_HELPERS, helperAt, helperInstructions } from './helpers.js';
import { FNV_OFFSET, POSITION_OFFSET } from './hash.js';
import { decode, decodeScratch, isX87Opcode } from './decode/decoder.js';
import { switchTable64 } from './region-switch64.js';
import { translatesLong } from './emit/long-ops.js';
import { IDENTITY, StackFold, stackEffect } from './emit/x87-stack.js';

/**
 * @typedef {'fallthrough' | 'jump' | 'jcc' | 'loop' | 'ret' | 'indirect' | 'call' | 'trap'
 *     | 'hlt' | 'refused' | 'fault' | 'cut'} ExitKind
 *   fallthrough  the block ends where another block starts
 *   jump         an unconditional direct jump
 *   jcc          a conditional jump: targets [taken, not taken]
 *   loop         loop/jecxz: the same two targets
 *   ret          a return
 *   indirect     jmp r/m: the target is in a register or memory
 *   call         a call: targets [callee], the return address in `next`
 *   trap         out to the trap port, int, cli/sti, in: the runtime's
 *   hlt          the processor halts
 *   refused      the decoder refused the next instruction, named in `refusal`
 *   fault        ud2 and friends: a fault by design
 *   cut          a cap: the region stops here and `next` is an exit
 */

/**
 * @typedef {Object} Block
 * @property {number} start
 * @property {number} end                [start, end)
 * @property {import('./decode/decoder.js').Instruction[]} instructions
 * @property {Notes} [notes]             formed without records (`records`): where each of the
 *                                       region's instructions starts and what it is, its own
 *                                       `count` from `first` (`startAt`, `markAt`)
 * @property {number} [first] @property {number} [count]
 * @property {import('./decode/decoder.js').Instruction[]} [kept]  and the records no
 *                                       decoding of its bytes gives: a call formed as a
 *                                       runtime helper or through an import thunk
 * @property {number} x87Stack            what it does to the x87 stack up to its first reset
 *                                       (`StackFold`): the state it leaves from the identity
 *                                       at top 0, -1 where the tracking ends in it
 * @property {number} x87Reset            past that reset, from the identity at top 0; -1
 *                                       for none
 * @property {boolean} x87Reads           whether the first of its x87 instructions to read
 *                                       or set a register reads one (`topAfterCall`)
 * @property {{ kind: ExitKind, targets: number[], next: number, backEdge: boolean,
 *              refusal?: import('./decode/decoder.js').Refusal,
 *              table?: SwitchTable, predicted?: boolean, apart?: Apart,
 *              quiet?: boolean, cold?: number[] }} exit
 *   an `indirect` exit through a switch's table of addresses carries the table,
 *   and its distinct targets as `targets`; an indirect call the runtime has
 *   seen go to a few callees (`callTargets`) is `predicted`, those callees its
 *   `targets`, and one it has seen enough of to know it has none to form in is
 *   `quiet`; a call whose callee forming did not take in says why (`apart`); a callee's
 *   branch to cold code left as a way out (`coldBranch`) names those targets (`cold`),
 *   and is `quiet` once the run has seen enough of it to know it stays cold
 */

/**
 * @typedef {'blocks' | 'bytes' | 'shape' | 'nested' | 'unpredicted' | 'translated'} Apart
 *   why a call's callee was not formed into its caller, for a profiling run's
 *   counts: more blocks or bytes than a callee formed in may have; a way out of
 *   it other than a `ret` and direct branches (an indirect jump or call, a
 *   trap, a refusal, a page not to translate); a call of its own inside a
 *   callee already formed in; an indirect call with no callee predicted; a callee
 *   another region translated, called there (`stops`)
 */

/**
 * A `jmp [table + r*4]` whose index a `cmp r, n` and an unsigned branch bound
 * before it, as compilers lay out a switch: the table's entries as they were
 * when the region was formed. The jump still loads its target and compares it
 * with the entry, so a table written since leaves the region as any indirect
 * jump does. Long-mode tables (`region-switch64.js`) say how wide an entry is
 * (`entrySize`, 4 where absent), and where a table's read writes the index
 * register over, the address of that read (`before`): the index is the register
 * as it stood there.
 *
 * @typedef {{ index: number, address: number, entries: number[], entrySize?: 4 | 8,
 *     before?: number }} SwitchTable
 */

/**
 * @typedef {Object} Region
 * @property {number} entry
 * @property {Block[]} blocks            in address order; the entry's block first by address
 *                                       is not guaranteed -- find it by `entry`
 * @property {number[]} entries          every block start
 * @property {number} bytes
 * @property {Set<number>} pages         4 KiB pages the code and its switch tables span
 * @property {Set<number>} [reads]       every page forming read, `pages` among them: what a
 *                                       worker forms the region again from
 * @property {Set<number>} [formable]    every page forming was told it may form code on: the
 *                                       ones a worker forming it again may, and no others
 * @property {SwitchTable[]} [tables]    the switch tables its jumps go through, read as data
 * @property {string} hash               of the decoded bytes, for the cache
 * @property {{ start: number, bytes: Uint8Array }[]} [sources]  every byte forming read, as
 *                                       it read them: its blocks, and what it looked at past
 *                                       them -- a callee, a jump's target, a table
 *                                       (`sourcesOf`)
 * @property {Map<string, number>} refused   opcode -> times a refusal cut a block
 * @property {[number, number][]} [bases]  the switch table bases forming took from `baseOf`,
 *                                       by register, which forming it again is told
 * @property {number[]} [stops]          the addresses forming was told not to take in
 *                                       (`stops`), which a region formed again is told too
 * @property {{ bits: 32 | 64 }} [mode]  formed without records: the decoder's, to decode a
 *                                       block's again (`recorded`)
 */

/** Exits that end a block and are not followed into another block of this region. */
const TERMINAL = new Set(['ret', 'indirect', 'call', 'trap', 'hlt', 'refused', 'fault']);

/** The blocks of a region, at most, unless forming says otherwise (the runtime's
 * `maxRegionBlocks`). */
export const REGION_BLOCKS = 128;
/** The callee a direct call is formed into its caller with, at most: a leaf,
 * or one with direct calls of its own (formed one level deep; the runtime's
 * `leafBytes`). */
const LEAF_BLOCKS = 16;
export const LEAF_BYTES = 512;
/** Levels of callees formed in that may keep direct calls of their own (the
 * runtime's `formDepth`). */
export const FORM_DEPTH = 1;
/** How large a callee formed into its caller may be, unless forming says otherwise. */
const LEAF_LIMITS = Object.freeze({ blocks: LEAF_BLOCKS, bytes: LEAF_BYTES });
/** A block's exit while its instructions are decoded: every way its decoding ends sets
 * one of its own. */
const DECODING = /** @type {Block['exit']} */ (Object.freeze({ kind: 'cut', targets: [],
    next: 0, backEdge: false }));
/** Past the caps, for the callees the runtime predicted: thirty-two of the largest leaves,
 * as many as a call may have formed in (`PREDICT_CALLEES` in runtime/relink.js). At four,
 * a loop whose three virtual calls each went to two dozen small methods took a third of
 * them and left for the rest. */
const PREDICTED_ROOM = Object.freeze({ blocks: 32 * LEAF_BLOCKS, bytes: 32 * LEAF_BYTES });
const NO_ROOM = Object.freeze({ blocks: 0, bytes: 0 });
/** How far a callee's conditional branch may reach and still be followed (`coldBranch`;
 * the runtime's `coldReach`). */
export const COLD_REACH = 4096;

/**
 * Whether a conditional branch of a callee formed in goes to cold code: farther from the
 * branch than `reach` (0: none does). A compiler that lays out by profile, or puts error
 * paths in a section of their own, moves a function's rare paths far from its hot ones -- a
 * bounds check's failure megabytes away, its call to a reporting routine there -- and a
 * small function that keeps such a path is no leaf if the path is followed: its blocks,
 * bytes and calls count, and the call to it stays a wasm call. Not followed, the branch is
 * a way out of the region to its target, which returns past the call through the entry
 * hash as any callee's `ret` does. `isLeaf` and `formRegion` ask the same question of
 * the same instruction, so a callee found a leaf is formed as it was found. A branch the
 * run has seen go there often (`hot`) is not cold, however far it reaches: a runtime's
 * hook checked on every call (a function pointer it set itself, rarely null) lies as far
 * from the check as an error path, and as a way out it left the region at every call.
 *
 * @param {Block['exit']} exit  of the instruction @param {number} eip  the instruction's
 * @param {number} target @param {number} reach
 * @param {(eip: number, target: number) => boolean} [hot]
 */
const coldBranch = (exit, eip, target, reach, hot)=>reach > 0 && exit.kind === 'jcc'
    && Math.abs(target - eip) > reach && hot?.(eip, target) !== true;

/**
 * Whether the function at `target` is small enough to form into its caller:
 * a few blocks reached by direct branches alone, every way out of them a
 * `ret`. Only a guess at the shape -- a return is still checked against the
 * return address at run time -- so anything else (an indirect jump, a trap,
 * a refusal, a page not to translate) answers no; so does a direct call in
 * it unless `calls`, when the callee's own callees leave through the hash as
 * any call does and come back to the block after their call. Answers the
 * starts of the blocks it found for yes -- what forming must have room for to
 * take it in whole -- and for no why not (`Apart`).
 *
 * @param {(address: number) => import('./decode/decoder.js').Instruction
 *     | import('./decode/decoder.js').Refusal} decodeAt
 * @param {number} target
 * @param {(eip: number) => boolean} translatable @param {boolean} [calls]
 * @param {{ blocks: number, bytes: number }} [limits]  its blocks and bytes at most
 * @param {(instruction: import('./decode/decoder.js').Instruction) => boolean} [translates]
 *     whether the emitter has a case for an instruction (`formRegion`'s)
 * @param {boolean} [wide]  long-mode code
 * @param {number} [coldReach]  a conditional branch reaching farther is a way out
 *     (`coldBranch`), its target not part of the callee
 * @param {(eip: number, target: number) => boolean} [hot]  branches no reach makes cold
 * @param {[number, number][]} [far]  given, the branches reaching past `coldReach` are put
 *     there (with their targets), hot or not: what another `hot` could answer otherwise
 * @returns {Apart | number[]}
 */
function isLeaf(decodeAt, target, translatable, calls = false, limits = LEAF_LIMITS,
    translates = undefined, wide = false, coldReach = 0, hot = undefined, far = undefined)
{
    // A few blocks at most (`limits`): a list, where a set made a table a callee asked.
    /** @type {number[]} */
    const seen = [];
    const work = [target];
    let bytes = 0;
    while (work.length > 0)
    {
        const start = /** @type {number} */ (work.pop());
        if (seen.includes(start))
        {
            continue;
        }
        if (seen.length >= limits.blocks)
        {
            return 'blocks';
        }
        if (!translatable(start))
        {
            return 'shape';
        }
        seen.push(start);
        for (let eip = start; ;)
        {
            const decoded = decodeAt(eip);
            if ('refused' in decoded || translates?.(decoded) === false)
            {
                return 'shape';
            }
            bytes += decoded.length;
            if (bytes > limits.bytes)
            {
                return 'bytes';
            }
            // Long mode's targets are not taken mod 2^32: one past the window
            // is not translatable, and no block is followed there.
            eip = wide ? eip + decoded.length : (eip + decoded.length) >>> 0;
            const exit = exitOf(decoded, eip);
            if (exit === null)
            {
                continue;
            }
            if (exit.kind === 'jump' || exit.kind === 'jcc' || exit.kind === 'loop')
            {
                for (const to of exit.targets)
                {
                    if (coldBranch(exit, decoded.eip, to, coldReach))
                    {
                        far?.push([decoded.eip, to]);
                        if (hot?.(decoded.eip, to) !== true)
                        {
                            continue;
                        }
                    }
                    work.push(to);
                }
                break;
            }
            // A jump through a register or memory leaves through the entry hash
            // from wherever it stands -- a thunk forwarding to a virtual
            // function, a switch's table -- and what it reaches returns past
            // the call as the callee would have: the path ends there, as at a `ret`.
            if (exit.kind === 'ret' || (exit.kind === 'indirect' && decoded.op === 'jmp'))
            {
                break;
            }
            // A call through a register or memory -- a virtual call, the most
            // of what a C++ setter or accessor calls -- is a call out as any
            // indirect call in a region is, and the callee around it forms in
            // as one with a direct call does.
            const call = exit.kind === 'call'
                || (exit.kind === 'indirect' && decoded.op === 'call');
            if (calls && call && seen.length < limits.blocks)
            {
                // The return lands after the call: a block of its own.
                if (!seen.includes(eip))
                {
                    seen.push(eip);
                }
                continue;
            }
            return call && seen.length < limits.blocks ? 'nested' : call ? 'blocks' : 'shape';
        }
    }
    return seen;
}

/**
 * A direct call to an import thunk -- a `jmp [slot]` through a fixed slot and
 * nothing else, which a linker makes for each function a module imports and
 * a compiler calls directly where the declaration did not say it was imported
 * -- as the call through that slot it amounts to: the same return address
 * pushed, the target read from the slot, the thunk's jump retired with it
 * (`thunk`, emit/integer.js). As a callee formed in, the thunk's jump left
 * through the entry hash and the target's `ret` did again; as a call through
 * the slot it is predicted from the slot and formed in, or made as a wasm call,
 * as any `call [slot]` is (`slotCallee`). The thunk's bytes decide the code
 * as a runtime helper's do (`helper`): hashed with the region, and their pages
 * its pages. A slot read that faults leaves before the call, which the
 * interpreter runs again into the thunk. Null for any other call.
 *
 * @param {(address: number) => import('./decode/decoder.js').Instruction
 *     | import('./decode/decoder.js').Refusal} glanceAt  a decode kept only until the next
 * @param {(eip: number) => boolean} translatable
 * @param {import('./decode/decoder.js').Instruction} call  a `call rel32`
 * @returns {import('./decode/decoder.js').Instruction | null}
 */
function thunkCall(glanceAt, translatable, call){
    const thunk = /** @type {number} */ (call.operands[0].target);
    if (call.prefixes.operand || !translatable(thunk))
    {
        return null;
    }
    const jump = glanceAt(thunk);
    if ('refused' in jump || jump.op !== 'jmp' || jump.prefixes.operand)
    {
        return null;
    }
    const operand = jump.operands[0];
    if (operand.kind !== 'mem' || operand.size !== 4 || (operand.base ?? -1) >= 0
        || (operand.index ?? -1) >= 0 || operand.segment === 4 || operand.segment === 5
        || operand.addressSize === 16)
    {
        return null;
    }
    const slot = (operand.disp ?? 0) >>> 0;
    const length = jump.length;
    // `call [slot]`, at the call's own address and of its length.
    const bytes = [0xff, 0x15, slot & 0xff, slot >>> 8 & 0xff, slot >>> 16 & 0xff, slot >>> 24];
    const through = decode(address=>bytes[address - call.eip] ?? 0, call.eip);
    if ('refused' in through)
    {
        return null;
    }
    return { ...through, length: call.length, thunk,
        helper: { name: 'import thunk', address: thunk, length } };
}

/**
 * The slot a `call [address]` reads its target from -- an import's call
 * through the import table -- or -1 for any other instruction.
 *
 * @param {import('./decode/decoder.js').Instruction} call
 * @param {boolean} [wide]  long-mode code
 * @param {boolean} [jump]  a `jmp [address]` too: a thunk's jump through the slot
 */
function importSlot(call, wide = false, jump = false){
    const operand = call.operands[0];
    if (call.op !== 'call' && !(jump && call.op === 'jmp') || call.prefixes.operand
        || operand?.kind !== 'mem'
        || operand.size !== (wide ? 8 : 4) || (operand.base ?? -1) >= 0
        || (operand.index ?? -1) >= 0 || operand.segment === 4 || operand.segment === 5
        || operand.addressSize === 16 || wide && operand.addressSize !== 64)
    {
        return -1;
    }
    // A long-mode slot, `call [rip + d]` as an import's call is, within the 4 GiB its
    // code may be translated in.
    const slot = wide ? operand.disp ?? 0 : (operand.disp ?? 0) >>> 0;
    return slot < 0 || slot > 2 ** 32 - 8 ? -1 : slot;
}

/**
 * The callee of a call through a fixed slot -- `call [address]`, an import's
 * call through the import table -- when it is a leaf to form in: predicted
 * from the slot as it reads now, as the runtime predicts an indirect call
 * from the targets it sampled. The call compares the slot's value with it
 * when it runs, so a slot written since goes out as any indirect call does.
 *
 * @param {(address: number) => number} read
 * @param {import('./decode/decoder.js').Instruction} call
 * @param {(target: number, calls: boolean) => Apart | null} leafAt
 * @param {boolean} [wide]  long-mode code
 * @returns {number[] | undefined}
 */
function slotCallee(read, call, leafAt, wide = false){
    const operand = call.operands[0];
    if (operand.kind !== 'mem' || operand.size !== (wide ? 8 : 4) || (operand.base ?? -1) >= 0
        || (operand.index ?? -1) >= 0 || operand.segment === 4 || operand.segment === 5
        || operand.addressSize === 16 || wide && operand.addressSize !== 64)
    {
        return undefined;
    }
    /** @param {number} at */
    const dword = at=>(read(at) | read(at + 1) << 8 | read(at + 2) << 16
        | read(at + 3) << 24) >>> 0;
    // A long-mode slot, `call [rip + d]` as an import's call is, holds a
    // quadword: a callee past the window is none to form in.
    const slot = wide ? operand.disp ?? 0 : (operand.disp ?? 0) >>> 0;
    if (wide && (slot < 0 || slot > 2 ** 32 - 8 || dword(slot + 4) !== 0))
    {
        return undefined;
    }
    const target = dword(slot);
    return target !== 0 && leafAt(target, false) === null ? [target] : undefined;
}

/**
 * A block's exit, every one of one shape: a function of its own, where a closure over
 * `next` that `exitOf` made was one object more for every instruction it was asked of.
 *
 * @param {ExitKind} kind @param {number[]} targets @param {number} next
 * @returns {Block['exit']}
 */
const exitRecord = (kind, targets, next)=>({ kind, targets, next, backEdge: false });

/**
 * The callees a call block may go to inside the region: a direct call's, or
 * a predicted indirect call's.
 *
 * @param {Block['exit']} exit
 */
const calleesOf = exit=>(exit.kind === 'call' || exit.kind === 'indirect' && exit.predicted
    ? exit.targets : []);

/**
 * Whether the block at `start` is a function that does nothing: a `ret` or a `ret imm16`
 * alone, or reached from `start` through at most three blocks that are each a direct `jmp`
 * alone -- an incremental linker's thunk to an empty method is one. A call to it returns
 * where it was made, `esp` past the return address and the bytes the `ret` pops, and nothing
 * else changes; the transfer through the entry hash does that without entering the region
 * (`finishModule`). Answered as the byte a hash slot keeps for it: the jumps in the top two
 * bits, the bytes popped in dwords plus one in the low six; 0 for anything else, among them a
 * `ret imm16` not a multiple of four or past 248, and a `ret` or `jmp` of a word's operand
 * size, which pops a word or jumps within the first 64 KB. A `rep ret` is a `ret`.
 * The blocks are a region's (`blockAt`), so a store into their bytes drops the entry with it.
 *
 * @param {(start: number) => Block | undefined} blockAt  the region's block at an address
 * @param {number} start
 */
export function emptyCode(blockAt, start){
    let at = start;
    for (let jumps = 0; jumps < 4; jumps++)
    {
        const block = blockAt(at);
        if (block === undefined || instructionCount(block) !== 1)
        {
            return 0;
        }
        const [instruction] = block.instructions;
        if (instruction.prefixes.operand)
        {
            return 0;
        }
        if (instruction.op === 'ret')
        {
            const popped = instruction.operands[0]?.kind === 'imm'
                ? /** @type {number} */ (instruction.operands[0].value) : 0;
            return popped % 4 === 0 && popped <= 248 ? jumps << 6 | (popped / 4 + 1) : 0;
        }
        const operand = instruction.operands[0];
        if (instruction.op !== 'jmp' || operand?.kind !== 'rel')
        {
            return 0;
        }
        at = /** @type {number} */ (operand.target);
    }
    return 0;
}

/**
 * Whether a block ends in a call that leaves its region: a direct call whose
 * callee is not formed in, or an indirect one that no prediction or table
 * formed a callee of in. Under `callReturn` such a call is a wasm call, and
 * its return address the block's way on.
 *
 * @param {Block} block
 * @param {{ has(start: number): boolean }} starts  the region's block starts
 */
export function callsOut(block, starts){
    const { kind, targets, table, predicted } = block.exit;
    return kind === 'call' ? !starts.has(targets[0])
        : kind === 'indirect' && endsInCall(block) && table === undefined && !predicted;
}

/**
 * Where each `ret` of the region may come back to inside it: the return
 * addresses of the calls -- direct, or indirect with their callees predicted
 * -- whose callee is formed into the region with them (the callee's start and
 * the return address both blocks), for the rets the callee reaches by its own
 * branches. Such a ret that comes back to one of them jumps there rather than
 * leaving; the region's other rets are no edge to them.
 *
 * Asked again of the same blocks, the answer is the one made the last time: the
 * emitter and its x87 analyses each ask it of a region. Read only.
 *
 * @param {Region} region
 * @returns {Map<number, number[]>}  ret block start -> return addresses
 */
export function inlineReturns(region){
    const { blocks } = region;
    for (let k = 0; k < RETURNS_KEPT.length; k += 3)
    {
        if (RETURNS_KEPT[k] === blocks && sameBlocks(blocks,
            /** @type {Block[]} */ (RETURNS_KEPT[k + 1])))
        {
            return /** @type {Map<number, number[]>} */ (RETURNS_KEPT[k + 2]);
        }
    }
    const out = returnsOf(region);
    RETURNS_KEPT.splice(0, 3);
    RETURNS_KEPT.push(blocks, blocks.slice(), out);
    return out;
}

/**
 * The last two blocks arrays `inlineReturns` answered, each with the blocks it held then
 * (an array written since answers anew) and its answer: a region's own and its emitting
 * order's. Nothing outlives a translation for long.
 * @type {unknown[]}
 */
const RETURNS_KEPT = [null, [], null, null, [], null];

/** Whether an array holds the blocks it held. @param {readonly Block[]} blocks @param {Block[]} held */
function sameBlocks(blocks, held){
    if (blocks.length !== held.length)
    {
        return false;
    }
    for (let i = 0; i < blocks.length; i++)
    {
        if (blocks[i] !== held[i])
        {
            return false;
        }
    }
    return true;
}

/**
 * By block start, its index: made once for an array of blocks, the last two kept
 * (`inlineReturns`), as the region's analyses each looked blocks up by start. Read only.
 *
 * @param {readonly Block[]} blocks
 * @returns {Map<number, number>}
 */
export function blockIndex(blocks){
    for (let k = 0; k < INDEXES_KEPT.length; k += 2)
    {
        const index = /** @type {Map<number, number>} */ (INDEXES_KEPT[k + 1]);
        if (INDEXES_KEPT[k] === blocks && indexes(index, blocks))
        {
            return index;
        }
    }
    /** @type {Map<number, number>} */
    const index = new Map();
    for (let i = 0; i < blocks.length; i++)
    {
        index.set(blocks[i].start, i);
    }
    INDEXES_KEPT.splice(0, 2);
    INDEXES_KEPT.push(blocks, index);
    return index;
}

/** `blockIndex`'s last two, each its array and its answer. @type {unknown[]} */
const INDEXES_KEPT = [null, null, null, null];

/**
 * Whether an index is still the array's: an array written since it was made is indexed
 * anew. @param {Map<number, number>} index @param {readonly Block[]} blocks
 */
function indexes(index, blocks){
    if (index.size !== blocks.length)
    {
        return false;
    }
    for (let i = 0; i < blocks.length; i++)
    {
        if (index.get(blocks[i].start) !== i)
        {
            return false;
        }
    }
    return true;
}

/** `inlineReturns` made anew. @param {Region} region @returns {Map<number, number[]>} */
function returnsOf(region){
    const { blocks } = region;
    const index = blockIndex(blocks);
    /** @type {Map<number, number[]>} */
    const out = new Map();
    /** By block, the caller (its index + 1) whose callees' walk reached it last. */
    const seen = new Int32Array(blocks.length);
    /** @type {number[]} */
    const work = [];
    for (let caller = 0; caller < blocks.length; caller++)
    {
        const { exit } = blocks[caller];
        const { next } = exit;
        const callees = calleesOf(exit);
        if (!index.has(next))
        {
            continue;
        }
        for (let k = 0; k < callees.length; k++)
        {
            if (index.has(callees[k]))
            {
                work.push(callees[k]);
            }
        }
        while (work.length > 0)
        {
            const at = /** @type {number} */ (work.pop());
            const to = index.get(at);
            if (to === undefined || seen[to] === caller + 1)
            {
                continue;
            }
            seen[to] = caller + 1;
            const way = blocks[to].exit;
            if (way.kind === 'ret')
            {
                const list = out.get(at) ?? [];
                if (!list.includes(next))
                {
                    list.push(next);
                }
                out.set(at, list);
            }
            else if (way.kind === 'fallthrough' || way.kind === 'jump' || way.kind === 'jcc'
                || way.kind === 'loop')
            {
                for (let k = 0; k < way.targets.length; k++)
                {
                    work.push(way.targets[k]);
                }
                if (way.kind !== 'jump')
                {
                    work.push(way.next);
                }
            }
            else if (calleesOf(way).length > 0)
            {
                // A callee of the callee comes back after its call.
                work.push(way.next);
            }
        }
    }
    return out;
}

/**
 * Past every guest address (48 bits in long mode): a copy of a block (`sited`)
 * is keyed by its address and so many of these as its copy's number, so each
 * key is an integer and the address what is left of it (`guestOf`).
 */
export const SITE = 2 ** 48;

/** The most copies a region's callees are given, each key an integer below 2^53. */
const SITES = 31;

/** The most blocks the copies of a region's callees come to in all. */
const SITE_BLOCKS = 24;

/**
 * The guest address of a block's key: the key itself, or a copy's less its
 * copy's number (`sited`).
 *
 * @param {number} key
 */
export const guestOf = key=>(key < SITE ? key : key % SITE);

/**
 * The region with the callees formed into it copied for its calls inside
 * loops, for an emitter. Formed in once, a callee joins the ways of every
 * call of it -- its `ret` goes to each one's return address -- so a call
 * inside a loop and one elsewhere made the loop one with a way into its
 * middle through the callee, and no loop of the function's to emit as one.
 * A call in a loop (`inLoops`) of a callee other calls go to takes a copy of
 * it: the callee's blocks as its own branches reach them (`calleeBlocks`),
 * keyed past `SITE`, and with them a copy of each callee they call in turn,
 * all of it or none -- a callee left shared between a copy and its original
 * joins the loop to the original's caller as before. The calls in the
 * tightest loops come first (`innermostLoops`), while `room` blocks last: a
 * loop inside another turns the more. The call's target and
 * the ways among a copy's blocks are its keys, every other address is as it
 * was, and the instructions are the callee's own. A copy has no entry from
 * outside: the blocks at the addresses stay the region's entries, for the
 * calls with no copy, the last one where each could have had its own.
 *
 * A callee stays one for all where it holds its caller or the region's
 * entry, calls itself or is called by a callee of its own -- its `ret` goes
 * several ways in a copy as well -- or holds a switch, whose table names
 * addresses; and where `room` blocks would not hold the copies.
 *
 * The region itself is not written: the blocks changed are new objects.
 *
 * @param {Region} region
 * @param {number} [room]  the most blocks copied in all
 * @returns {Region}  the same region where nothing was copied
 */
export function sited(region, room = SITE_BLOCKS){
    const index = blockIndex(region.blocks);
    /** @type {Map<number, number[]>} by callee, the blocks that call it */
    const callers = new Map();
    let shared = false;
    for (let s = 0; s < region.blocks.length; s++)
    {
        const { start, exit } = region.blocks[s];
        const callees = calleesOf(exit);
        for (let k = 0; k < callees.length && index.has(exit.next); k++)
        {
            if (index.has(callees[k]))
            {
                const list = callers.get(callees[k]);
                if (list === undefined)
                {
                    callers.set(callees[k], [start]);
                }
                else
                {
                    list.push(start);
                    shared = true;
                }
            }
        }
    }
    if (!shared)
    {
        return region;
    }
    /** @type {Map<number, Block>} */
    const byKey = new Map(region.blocks.map(block=>[block.start, block]));
    /** @param {Block} block  the callees its call returns from to a block of the region */
    const formedIn = block=>(byKey.has(block.exit.next)
        ? calleesOf(block.exit).filter(callee=>byKey.has(callee)) : []);
    /** @type {Map<number, number[]>} */
    const bodies = new Map();
    /** @param {number} callee */
    const bodyOf = callee=>{
        const body = bodies.get(callee) ?? calleeBlocks(byKey, callee);
        bodies.set(callee, body);
        return body;
    };
    const looped = innermostLoops(region.blocks, byKey);
    // A callee only a call in a loop goes to runs in that loop, its own calls with it.
    for (const work = [...looped.keys()]; work.length > 0;)
    {
        const at = /** @type {number} */ (work.pop());
        const size = /** @type {number} */ (looped.get(at));
        for (const callee of formedIn(/** @type {Block} */ (byKey.get(at))))
        {
            for (const start of callers.get(callee)?.length === 1 ? bodyOf(callee) : [])
            {
                if ((looped.get(start) ?? Infinity) > size)
                {
                    looped.set(start, size);
                    work.push(start);
                }
            }
        }
    }
    /**
     * The callees a copy of `callee` is made of, itself first: null where it may have none.
     *
     * @param {number} callee @param {number[]} above  the callees it is copied under
     * @returns {number[] | null}
     */
    const whole = (callee, above)=>{
        const body = bodyOf(callee);
        const out = [callee];
        for (const start of body)
        {
            const block = /** @type {Block} */ (byKey.get(start));
            if (start === region.entry || block.exit.table !== undefined)
            {
                return null;
            }
            for (const inner of formedIn(block))
            {
                const more = body.includes(inner) || above.includes(inner) ? null
                    : whole(inner, [...above, callee]);
                if (more === null)
                {
                    return null;
                }
                out.push(...more);
            }
        }
        return out;
    };
    /** @type {Block[]} */
    const blocks = [...region.blocks];
    let copies = 0;
    let left = room;
    /**
     * A copy of `callee`, with its callees' in turn (`whole` found them), onto `blocks`.
     *
     * @param {number} callee
     * @returns {number} the key of its first block
     */
    const copyOf = callee=>{
        const shift = ++copies * SITE;
        const inside = new Set(bodyOf(callee));
        /** @param {number} address */
        const keyed = address=>(inside.has(address) ? address + shift : address);
        for (const start of [...inside].sort((a, b)=>a - b))
        {
            const block = /** @type {Block} */ (byKey.get(start));
            const inner = formedIn(block);
            blocks.push({ ...block, start: start + shift, end: block.end + shift,
                exit: { ...block.exit, next: keyed(block.exit.next),
                    targets: block.exit.targets.map(target=>(
                        inner.includes(target) ? copyOf(target) : keyed(target))) } });
        }
        return callee + shift;
    };
    /** @type {Map<number, number>} by callee, the calls of it with no copy of their own */
    const sharing = new Map([...callers].map(([callee, sites])=>[callee, sites.length]));
    // The tightest loops first: the room goes to the code that turns most.
    const sites = [...region.blocks.entries()].filter(([, site])=>looped.has(site.start))
        .sort(([a, one], [b, other])=>/** @type {number} */ (looped.get(one.start))
            - /** @type {number} */ (looped.get(other.start)) || a - b);
    for (const [at, site] of sites)
    {
        /** @type {number[] | null} */
        let targets = null;
        for (const callee of formedIn(site))
        {
            if (sharing.get(callee) === 1)
            {
                // The only call of it, or the last without a copy: the callee's own blocks.
                continue;
            }
            const parts = bodyOf(callee).includes(site.start) ? null : whole(callee, []);
            const size = parts?.reduce((sum, part)=>sum + bodyOf(part).length, 0) ?? 0;
            if (parts === null || size > left || copies + parts.length > SITES)
            {
                continue;
            }
            left -= size;
            sharing.set(callee, /** @type {number} */ (sharing.get(callee)) - 1);
            targets ??= [...site.exit.targets];
            targets[targets.indexOf(callee)] = copyOf(callee);
        }
        if (targets !== null)
        {
            blocks[at] = { ...site, exit: { ...site.exit, targets } };
        }
    }
    return copies === 0 ? region : { ...region, blocks };
}

/**
 * The blocks of a region that are in a loop of their function's own, each
 * with the size in blocks of the innermost loop that holds it. A loop is a
 * set of blocks that come back to one another by the branches and, past a
 * call or a trap, where it comes back -- never through a callee formed in,
 * whose `ret` is no way on; the loops inside one are those of its blocks
 * without its head, the block entered from outside it.
 *
 * @param {Block[]} blocks @param {Map<number, Block>} byKey
 * @returns {Map<number, number>}  by start
 */
function innermostLoops(blocks, byKey){
    /** @type {Map<number, number>} */
    const out = new Map();
    /** @type {Map<number, number[]>} */
    const ways = new Map(blocks.map(block=>[block.start,
        waysOn(block).filter(to=>byKey.has(to))]));
    /** @param {Set<number>} among  the loops of these blocks, by the ways among them */
    const within = among=>{
        const loops = components(among, ways);
        for (let n = 0; n < loops.length; n++)
        {
            const loop = loops[n];
            for (let k = 0; k < loop.length; k++)
            {
                out.set(loop[k], loop.length);
            }
            // The head: a block of the loop something outside it goes to, the lowest
            // such, or its lowest block.
            const inside = new Set(loop);
            const entered = new Set();
            ways.forEach((to, from)=>{
                if (!inside.has(from))
                {
                    for (let k = 0; k < to.length; k++)
                    {
                        entered.add(to[k]);
                    }
                }
            });
            let head = Infinity;
            let lowest = Infinity;
            for (let k = 0; k < loop.length; k++)
            {
                lowest = Math.min(lowest, loop[k]);
                head = entered.has(loop[k]) ? Math.min(head, loop[k]) : head;
            }
            inside.delete(head < Infinity ? head : lowest);
            within(inside);
        }
    };
    within(new Set(ways.keys()));
    return out;
}

/**
 * The strongly connected components of `among` by `ways` that are loops: of
 * more than one block, or one block that goes to itself.
 *
 * @param {Set<number>} among @param {Map<number, number[]>} ways
 * @returns {number[][]}
 */
function components(among, ways){
    /** @type {Map<number, number>} */
    const order = new Map();
    /** @type {Map<number, number>} */
    const low = new Map();
    /** @type {number[]} */
    const stack = [];
    const open = new Set();
    /** @type {number[][]} */
    const out = [];
    /** @param {number} at */
    const visit = at=>{
        order.set(at, order.size);
        low.set(at, order.size - 1);
        stack.push(at);
        open.add(at);
        let onItself = false;
        const next = /** @type {number[]} */ (ways.get(at));
        for (let k = 0; k < next.length; k++)
        {
            const to = next[k];
            onItself ||= to === at;
            if (!among.has(to))
            {
                continue;
            }
            if (!order.has(to))
            {
                visit(to);
                low.set(at, Math.min(/** @type {number} */ (low.get(at)),
                    /** @type {number} */ (low.get(to))));
            }
            else if (open.has(to))
            {
                low.set(at, Math.min(/** @type {number} */ (low.get(at)),
                    /** @type {number} */ (order.get(to))));
            }
        }
        if (low.get(at) === order.get(at))
        {
            const component = stack.splice(stack.lastIndexOf(at));
            for (let k = 0; k < component.length; k++)
            {
                open.delete(component[k]);
            }
            if (component.length > 1 || onItself)
            {
                out.push(component);
            }
        }
    };
    for (const at of among)
    {
        if (!order.has(at))
        {
            visit(at);
        }
    }
    return out;
}

/**
 * Where a block goes on in its own function: its branches' targets, a
 * switch's cases, and past a call or a trap where that comes back.
 *
 * @param {Block} block
 * @returns {number[]}
 */
export function waysOn(block){
    const { kind, targets, next, table } = block.exit;
    if (kind === 'fallthrough' || kind === 'jcc' || kind === 'loop')
    {
        return [...targets, next];
    }
    if (kind === 'jump' || kind === 'indirect' && table !== undefined)
    {
        return targets;
    }
    return kind === 'trap' || kind === 'call' || endsInCall(block) ? [next] : [];
}

/**
 * The blocks of a callee formed into a region, as its own branches reach them
 * from its start: past its calls and traps where they come back, never into
 * a call's callee.
 *
 * @param {Map<number, Block>} byKey @param {number} callee
 * @returns {number[]}  their keys
 */
export function calleeBlocks(byKey, callee){
    const seen = new Set();
    const work = [callee];
    while (work.length > 0)
    {
        const at = /** @type {number} */ (work.pop());
        const reached = byKey.get(at);
        if (reached !== undefined && !seen.has(at))
        {
            seen.add(at);
            work.push(...waysOn(reached));
        }
    }
    return [...seen];
}

/** The most entries a switch's table is read for. */
const SWITCH_ENTRIES = 1024;

/** What may stand between a switch's bound test and its branch: a write to a
 * register the instruction names, and nothing else. */
const PLAIN_WRITES = new Set([
    'mov', 'movzx', 'movsx', 'lea', 'add', 'sub', 'and', 'or', 'xor', 'inc', 'dec', 'not', 'neg',
    'shl', 'shr', 'sar', 'imul',
]);

/** @param {import('./decode/decoder.js').Operand} a @param {import('./decode/decoder.js').Operand} b */
const sameOperand = (a, b)=>a.kind === b.kind && a.size === b.size && a.reg === b.reg
    && (a.base ?? -1) === (b.base ?? -1) && (a.index ?? -1) === (b.index ?? -1)
    && (a.scale ?? 1) === (b.scale ?? 1) && (a.disp ?? 0) === (b.disp ?? 0)
    && a.segment === b.segment && a.addressSize === b.addressSize && a.high === b.high;

/**
 * The table a block's jump goes through: `jmp [table + r*4]`, alone in its
 * block or after the `mov r, x` that loads its index, where the branch into
 * the block bounds the index as compilers lay out a switch -- the last flag
 * writer before it `cmp x, n` (x the register r, or the memory the index is
 * loaded from), then `ja`/`jae` falling through to the block or `jbe`/`jb`
 * taken to it, with only register writes that leave x alone between. The
 * bound holds on that edge only; another way into the block reaches the same
 * code, whose index test sends an index past the table out of the region. Or
 * the block masks the index itself, `and r, m` with only such writes after it,
 * and the table has m + 1 entries.
 *
 * @param {(address: number) => number} read @param {Block} block
 * @param {Iterable<Block>} blocks
 * @param {number} [most]  entries a table may have
 * @returns {SwitchTable | null}
 */
function switchTable(read, block, blocks, most = SWITCH_ENTRIES){
    const { instructions } = block;
    const jump = instructions[instructions.length - 1];
    const operand = jump.operands[0];
    if (jump.op !== 'jmp' || operand.kind !== 'mem' || operand.size !== 4
        || (operand.base ?? -1) >= 0 || (operand.index ?? -1) < 0 || operand.scale !== 4
        || operand.addressSize === 16 || operand.segment === 4 || operand.segment === 5)
    {
        return null;
    }
    const index = /** @type {number} */ (operand.index);
    /** @param {number} count */
    const tableOf = count=>{
        const address = (operand.disp ?? 0) >>> 0;
        /** @type {number[]} */
        const entries = [];
        for (let i = 0; i < count; i++)
        {
            const entry = address + i * 4;
            entries.push((read(entry) | read(entry + 1) << 8 | read(entry + 2) << 16
                | read(entry + 3) << 24) >>> 0);
        }
        return { index, address, entries };
    };
    // A switch on a value masked to its low bits (`x & 15`, `x % 16` unsigned)
    // has every case in its table and no bound test: the `and` in the jump's
    // own block bounds the index on every way in.
    for (let at = instructions.length - 2; at >= 0; at--)
    {
        const one = instructions[at];
        const [into, by] = one.operands;
        if (one.op === 'and' && into?.kind === 'reg' && into.size === 4 && into.reg === index
            && by?.kind === 'imm')
        {
            const count = (/** @type {number} */ (by.value) >>> 0) + 1;
            return count <= most ? tableOf(count) : null;
        }
        if (!(PLAIN_WRITES.has(one.op) && into?.kind === 'reg' && into.reg !== index
            && !(one.op === 'imul' && one.operands.length === 1)))
        {
            break;
        }
    }
    // What the bound test must have compared: the index register itself, or
    // the memory a `mov` at the block's start loads it from. Writes to other
    // registers may stand between that and the jump, where a compiler
    // schedules the code the cases share.
    /** @type {import('./decode/decoder.js').Operand} */
    let tested = { kind: 'reg', size: 4, reg: index };
    const [load] = instructions;
    const [into, from] = load.operands;
    const loads = instructions.length > 1 && load.op === 'mov' && into.kind === 'reg'
        && into.size === 4 && into.reg === index && from.kind === 'mem';
    if (loads)
    {
        tested = from;
    }
    if (!instructions.slice(loads ? 1 : 0, -1).every(one=>PLAIN_WRITES.has(one.op)
        && one.operands[0]?.kind === 'reg' && one.operands[0].reg !== index
        && !(one.op === 'imul' && one.operands.length === 1)))
    {
        return null;
    }
    // The registers the tested operand is made of, which nothing between the
    // test and the jump may write.
    const held = new Set(tested.kind === 'reg' ? [tested.reg]
        : [tested.base ?? -1, tested.index ?? -1].filter(r=>r >= 0));
    for (const guard of blocks)
    {
        const { kind, targets, next } = guard.exit;
        // Its records looked at only where its branch may bound the jump's index.
        if (kind !== 'jcc' || next !== block.start && targets[0] !== block.start)
        {
            continue;
        }
        const branch = guard.instructions[guard.instructions.length - 1];
        const bounding = (branch.op === 'ja' || branch.op === 'jae') && next === block.start
            || (branch.op === 'jbe' || branch.op === 'jb') && targets[0] === block.start;
        if (!bounding)
        {
            continue;
        }
        let at = guard.instructions.length - 2;
        while (at >= 0 && guard.instructions[at].flagsWritten === 0)
        {
            at--;
        }
        const compare = guard.instructions[at];
        if (compare?.op !== 'cmp' || compare.operands[1].kind !== 'imm'
            || !sameOperand(compare.operands[0], tested))
        {
            continue;
        }
        const between = guard.instructions.slice(at + 1, -1);
        if (!between.every(one=>PLAIN_WRITES.has(one.op) && one.operands[0]?.kind === 'reg'
            && !held.has(/** @type {number} */ (one.operands[0].reg))
            && !(one.op === 'imul' && one.operands.length === 1)))
        {
            continue;
        }
        const bound = /** @type {number} */ (compare.operands[1].value) >>> 0;
        const count = branch.op === 'ja' || branch.op === 'jbe' ? bound + 1 : bound;
        if (count === 0 || count > most)
        {
            continue;
        }
        return tableOf(count);
    }
    return null;
}

/**
 * What forming learns of bytes that stay as they are while several regions are
 * formed over them -- a batch on the engine thread, a relink over its copy of
 * the pages -- so each callee's leaf test is made once for all of them: a
 * loading phase's regions call the same small functions, and each region
 * tested every callee again.
 *
 * A leaf test's answer is kept with what the test read and where it asked
 * `translatable` (`reads`, `asked`): a region that takes the answer read and
 * asked the same, and says so -- its bytes read are what a worker forms it
 * again from and what tells whether it would be formed the same later
 * (`sources`), its pages asked what a worker answers alike.
 *
 * @typedef {{ leaves: Map<number, { leaf: Apart | number[], far: [number, number][],
 *         reads: number[], asked: number[] }> }} FormShared
 */

const NO_FORMATION = Object.freeze({});

/**
 * What forming reuses from one region to the next: the room for where instructions start
 * and what they are (`Notes`), the spans read, the block starts in order. Grown as a region
 * needs and never shrunk; a region keeps copies at its size.
 */
class FormScratch {
    constructor(){
        this.starts = new Float64Array(256);
        this.marks = new Uint16Array(256);
        this.spans = new Float64Array(64);
        this.order = new Float64Array(32);
        this.sorted = new Float64Array(64);
    }
}

/** A `read` and a `translatable` no forming was given. */
const NOWHERE = ()=>0;
const ALWAYS = ()=>true;

/**
 * An array with room for `length` elements: itself, or one twice as long with its elements.
 * @template {Float64Array | Uint16Array} T @param {T} array @param {number} length @returns {T}
 */
function withRoom(array, length){
    if (length <= array.length)
    {
        return array;
    }
    const grown = /** @type {T} */ (new /** @type {any} */ (array.constructor)(
        Math.max(length, 2 * array.length)));
    grown.set(array);
    return grown;
}

/**
 * The first `length` numbers of a typed array, as an array of that length.
 * @param {Float64Array | Uint16Array} array @param {number} length
 */
function exactly(array, length){
    /** @type {number[]} */
    const out = new Array(length);
    for (let i = 0; i < length; i++)
    {
        out[i] = array[i];
    }
    return out;
}

/**
 * Notes a read of `[address, address + length)` in spans of two numbers each, in the order
 * met: the last one extended where the read meets it.
 * @param {number[]} into @param {number} address @param {number} length
 */
function extend(into, address, length){
    const at = into.length - 2;
    if (at >= 0 && address >= into[at] && address <= into[at + 1])
    {
        into[at + 1] = Math.max(into[at + 1], address + length);
        return;
    }
    into.push(address, address + length);
}

/**
 * The inputs to replay a region's formation, shared by the worker, the
 * relinker and the cache. Targets belong to the caller, stops and switch
 * bases to the region that used them.
 * @param {{ stops?: number[], bases?: [number, number][] }} region
 * @param {[number, number[]][]} [targets]
 */
export function formationOf(region, targets){
    if (targets === undefined && region.stops === undefined && region.bases === undefined)
    {
        return NO_FORMATION;
    }
    return {
        ...targets === undefined ? {} : { targets },
        ...region.stops === undefined ? {} : { stops: region.stops },
        ...region.bases === undefined ? {} : { bases: region.bases },
    };
}

/**
 * What a region was formed with that its bytes do not say - by indirect call the callees
 * formed in (`targets`), the code other regions held (`stops`), the switch table bases it
 * took from the registers (`bases`) - as `formRegion` takes it, so a region formed again
 * from its record, job or shape is the same region.
 *
 * @param {{ targets?: [number, number[]][], stops?: number[], bases?: [number, number][] }} of
 * @returns {{ callTargets?: Map<number, number[]>, stops?: number[],
 *     baseOf?: (reg: number) => number | null }}
 */
export function formedWith({ targets, stops, bases }){
    const known = bases === undefined ? null : new Map(bases);
    return { ...targets === undefined ? {} : { callTargets: new Map(targets) },
        ...stops === undefined ? {} : { stops },
        ...known === null ? {} : { baseOf: (/** @type {number} */ reg)=>known.get(reg) ?? null } };
}

/** @returns {FormShared} */
export function formShared(){
    return { leaves: new Map() };
}

/** What forming notes of each instruction of a block it keeps no records of: an x87 one. */
export const MARK_X87 = 1;
/** One that reaches memory through esp alone (`throughEsp`). */
export const MARK_STACK = 2;
/** A call. */
export const MARK_CALL = 4;
/** An MMX one: an mm register among its operands, or `emms`. */
export const MARK_MMX = 8;
/** The bits of those marks: what an instruction does to the x87 stack is above them. */
const MARK_BITS = 4;

/**
 * Whether an instruction reaches memory through esp alone: a push, a call, an operand off
 * esp with no index - the accesses a loose region leaves untested.
 * @param {import('./decode/decoder.js').Instruction} instruction
 */
export function throughEsp({ op, operands }){
    if (op.startsWith('push') || op === 'call' || op === 'enter')
    {
        return true;
    }
    // A loop, not `some`: asked of every instruction an executor forms, a callback each was
    // an object each.
    for (let i = 0; i < operands.length; i++)
    {
        const operand = operands[i];
        if (operand.kind === 'mem' && operand.base === 4 && (operand.index ?? -1) < 0)
        {
            return true;
        }
    }
    return false;
}

/** @param {import('./decode/decoder.js').Instruction} instruction */
function markOf(instruction){
    const x87 = isX87Opcode(instruction.opcode);
    // Other than x87, only an MMX instruction does anything to the stack.
    const effect = stackEffect(instruction);
    return (x87 ? MARK_X87 : effect !== 0 ? MARK_MMX : 0)
        | (throughEsp(instruction) ? MARK_STACK : 0)
        | (instruction.op === 'call' ? MARK_CALL : 0) | effect << MARK_BITS;
}

/** The fold every block's stack transition is made in. */
const FOLD = new StackFold();

/**
 * A block's stack transition (`x87Stack`, `x87Reset`, `x87Reads`), folded from its marks
 * or its records once it holds all of its instructions.
 * @param {Block} block
 */
function foldStack(block){
    const fold = FOLD.begin();
    const { notes, first = 0 } = block;
    if (notes === undefined)
    {
        const { instructions } = block;
        for (let i = 0; i < instructions.length; i++)
        {
            fold.add(stackEffect(instructions[i]));
        }
    }
    else
    {
        for (let i = first; i < first + instructionCount(block); i++)
        {
            fold.add(notes.marks[i] >> MARK_BITS);
        }
    }
    block.x87Stack = fold.stack;
    block.x87Reset = fold.reset;
    block.x87Reads = fold.reads;
}

/**
 * Where the instructions of a region formed without records start, and what each is and
 * does to the x87 stack (`markOf`): every block's in one pair of arrays, a block's own a
 * span of them (`first`, `count`). Two arrays a block were most of what forming allocated
 * besides the records, and a block split moves none of them.
 */
class Notes {
    /** @param {Float64Array | number[]} starts @param {Uint16Array | number[]} marks */
    constructor(starts, marks){
        this.starts = starts;
        this.marks = marks;
        this.count = 0;
    }
}

/**
 * A block formed without its records (`records`): where its instructions start and what
 * they are (`notes`). Asked for its records, it says so; `recorded` decodes them again.
 */
class Unrecorded {
    /** @param {number} start @param {Notes} notes */
    constructor(start, notes){
        this.start = start;
        this.end = start;
        this.exit = DECODING;
        this.notes = notes;
        this.first = notes.count;
        this.count = 0;
        /** @type {import('./decode/decoder.js').Instruction[] | undefined} */
        this.kept = undefined;
        this.x87Stack = IDENTITY;
        this.x87Reset = -1;
        this.x87Reads = false;
    }

    /** @returns {import('./decode/decoder.js').Instruction[]} */
    get instructions(){
        throw new Error(`cork: the block at 0x${this.start.toString(16)} was formed without`
            + ' its instructions (recorded, withRecords)');
    }
}

/**
 * A block of such a region with its records decoded again each time they are asked for:
 * one block's at a time, for what reads them once (a switch's guards, a held window).
 */
class Recorded {
    /** @param {Block} block @param {(block: Block) => import('./decode/decoder.js').Instruction[]} decoded */
    constructor(block, decoded){
        this.start = block.start;
        this.end = block.end;
        this.exit = block.exit;
        this.notes = block.notes;
        this.first = block.first;
        this.count = block.count;
        this.kept = block.kept;
        this.x87Stack = block.x87Stack;
        this.x87Reset = block.x87Reset;
        this.x87Reads = block.x87Reads;
        this.block = block;
        this.decoded = decoded;
    }

    get instructions(){
        return this.decoded(this.block);
    }
}

/** @param {Block} block */
const unrecorded = block=>block instanceof Unrecorded;

/** How many instructions a block holds. @param {Block} block */
export const instructionCount = block=>block.count ?? block.instructions.length;

/** Where a block's `i`th instruction starts. @param {Block} block @param {number} i */
export const startAt = (block, i)=>(block.notes === undefined ? block.instructions[i].eip
    : block.notes.starts[/** @type {number} */ (block.first) + i]);

/** What a block's `i`th instruction is (`MARK_X87`...). @param {Block} block @param {number} i */
export const markAt = (block, i)=>(block.notes === undefined ? markOf(block.instructions[i])
    : block.notes.marks[/** @type {number} */ (block.first) + i]);

/** Whether a block's last instruction is a call. @param {Block} block */
export const endsInCall = block=>instructionCount(block) > 0
    && (markAt(block, instructionCount(block) - 1) & MARK_CALL) !== 0;

/** Whether an instruction of a block has a mark. @param {Block} block @param {number} mark */
export function anyMarked(block, mark){
    for (let i = 0; i < instructionCount(block); i++)
    {
        if ((markAt(block, i) & mark) !== 0)
        {
            return true;
        }
    }
    return false;
}

/**
 * The records of a block that only forming makes - a runtime helper's, a call through an
 * import thunk - or every record of a block that has them.
 * @param {Block} block
 */
export const keptRecords = block=>(block.notes === undefined ? block.instructions
    : block.kept ?? NO_RECORDS);

/** @type {import('./decode/decoder.js').Instruction[]} */
const NO_RECORDS = [];

/**
 * A block's records decoded again from `read`, the kept ones where they stand.
 * @param {Block} block @param {(address: number) => number} read
 * @param {{ bits: 32 | 64 } | undefined} mode
 */
function decodeBlock(block, read, mode){
    const { kept } = block;
    /** @type {import('./decode/decoder.js').Instruction[]} */
    const out = [];
    let k = 0;
    for (let i = 0; i < instructionCount(block); i++)
    {
        const start = startAt(block, i);
        if (kept !== undefined && k < kept.length && kept[k].eip === start)
        {
            out.push(kept[k++]);
            continue;
        }
        out.push(/** @type {import('./decode/decoder.js').Instruction} */ (
            decode(read, start, mode)));
    }
    return out;
}

/**
 * Blocks that answer their records, decoded again from `read` one block at a time (the last
 * asked kept), where they were formed without them; the blocks themselves otherwise.
 * @param {Iterable<Block>} blocks @param {(address: number) => number} read
 * @param {{ bits: 32 | 64 } | undefined} mode
 * @returns {Block[]}
 */
function recordedBlocks(blocks, read, mode){
    /** @type {Block | null} */
    let last = null;
    /** @type {import('./decode/decoder.js').Instruction[]} */
    let lastRecords = [];
    /** @param {Block} block */
    const decoded = block=>{
        if (block !== last)
        {
            last = block;
            lastRecords = decodeBlock(block, read, mode);
        }
        return lastRecords;
    };
    return Array.from(blocks, block=>(unrecorded(block) ? new Recorded(block, decoded) : block));
}

/**
 * The bytes a region read (`sources`), as `read` answers: zeros past them.
 * @param {{ start: number, bytes: Uint8Array }[]} sources
 */
function readOf(sources){
    let [last] = sources;
    return (/** @type {number} */ address)=>{
        if (last === undefined || address < last.start || address >= last.start + last.bytes.length)
        {
            // A loop, not `find`: a callback each was an object a span crossed.
            let k = 0;
            while (k < sources.length && !(address >= sources[k].start
                && address < sources[k].start + sources[k].bytes.length))
            {
                k++;
            }
            if (k === sources.length)
            {
                return 0;
            }
            last = sources[k];
        }
        return last.bytes[address - last.start];
    };
}

/**
 * A block's records, decoded again from the bytes its region read where it was formed
 * without them.
 * @param {Region} region @param {Block} block
 */
export const recordsOf = (region, block)=>(unrecorded(block)
    ? decodeBlock(block, readOf(region.sources ?? []), region.mode) : block.instructions);

/**
 * A region whose blocks answer their records, decoded again a block at a time from the bytes
 * it read, where it was formed without them: what reads each block's once, without the
 * region's records all held at once.
 * @param {Region} region @returns {Region}
 */
export function recorded(region){
    return region.blocks.some(unrecorded)
        ? { ...region, blocks: recordedBlocks(region.blocks, readOf(region.sources ?? []),
            region.mode) }
        : region;
}

/**
 * A pending publication can release its blocks. Replay the original sources
 * for a retry, refusing a different hash if the code changed during forming.
 * @param {Region | Pick<Region, 'sources' | 'entry' | 'formable' | 'pages' | 'hash'
 *     | 'stops' | 'bases'>} region
 * @param {Parameters<typeof formRegion>[2]} form
 * @param {[number, number[]][]} [targets]  the callees it was formed with (`formationOf`)
 * @returns {Region | null}
 */
export function withRecords(region, form, targets){
    if ('blocks' in region && !region.blocks.some(unrecorded))
    {
        return region;
    }
    const formable = region.formable ?? region.pages;
    const again = formRegion(readOf(region.sources ?? []), region.entry, { ...form,
        bytesOf: undefined, records: true, translatable: address=>formable.has(address >>> 12),
        ...formedWith(formationOf(region, targets)) });
    return again.hash === region.hash ? again : null;
}

/**
 * @param {(address: number) => number} read
 * @param {number} entry
 * @param {{ maxBlocks?: number, maxBytes?: number, leafBlocks?: number, leafBytes?: number,
 *     formDepth?: number, predictedRoom?: { blocks: number, bytes: number },
 *     ownRoom?: { blocks: number, bytes: number }, switchEntries?: number,
 *     translatable?: (eip: number) => boolean, leafCalls?: boolean,
 *     callTargets?: Map<number, number[]>, shared?: FormShared,
 *     helpers?: boolean | readonly import('./helpers.js').RuntimeHelper[],
 *     bytesOf?: (start: number, end: number) => Uint8Array,
 *     mode?: { bits: 32 | 64 }, slotHelpers?: boolean, coldReach?: number,
 *     translates?: (instruction: import('./decode/decoder.js').Instruction) => boolean,
 *     baseOf?: (reg: number) => number | null, stops?: number[], records?: boolean }}
 *     [options]
 *     leafCalls: a small leaf callee is formed into its caller (see `isLeaf`), of
 *     `leafBlocks` blocks and `leafBytes` bytes at most; formDepth: how many levels of
 *     callees formed in may have direct calls of their own, formed in in turn when small
 *     (1: a callee's callees leave; 0: only leaves are formed in); switchEntries: the most
 *     entries a switch's jump table is followed through; helpers: a
 *     call to a compiler's runtime helper is formed as what it amounts to (helpers.js), those
 *     of RUNTIME_HELPERS or of the list given, and a direct call to an import thunk as the
 *     call through its slot (`thunkCall`), not in long mode, where only helpers of
 *     64-bit code are; callTargets:
 *     by the address of an indirect call, the callees it has been seen to go to, formed in
 *     as a direct call's small callee is -- the call compares its target with each; a call
 *     named with none is `quiet`, its calls no longer sampled; by the address of a callee's
 *     conditional branch, the far targets the run has seen it take often, which are then
 *     not cold (`coldBranch`): the same profile, where an instruction was seen to go;
 *     predictedRoom: the blocks and bytes past `maxBlocks` and `maxBytes` those callees may
 *     take, all of them together: a region full of its own function is where a hot call
 *     was left out, and the runtime asks for its callees having seen it go there;
 *     ownRoom: the blocks and bytes past them the entry's own function may take (the caps
 *     again unless given), the callees formed in stopping at the caps: a function the caps
 *     cut leaves through the entry hash at every block they left out and comes back the
 *     same way -- an interpreter's opcode handlers, the blocks its calls return to, which
 *     a call needs in the region to be a wasm call rather than two ways out;
 *     shared: what forming found, for other regions formed over the same bytes with the
 *     same `translatable` (`formShared`);
 *     bytesOf: `[start, end)` of what `read` answers, copied at once -- the region's
 *     `sources` are read so where given, a byte at a time through `read` otherwise;
 *     coldReach: how far a conditional branch of a callee formed in may reach and still
 *     be followed, a farther one a way out to cold code (`coldBranch`; 0: every one followed);
 *     slotHelpers: whether a long-mode call through an import slot to a function the
 *     dictionary knows is formed as it (not in a space past 4 GiB, whose addresses the check of the
 *     slot does not take);
 *     mode: the decoder's (`MODE_64` for long-mode code: no address past the 4 GiB
 *     window is translatable, and only a 64-bit runtime helper is formed); translates: whether the
 *     emitter has a case for an instruction -- one it has none for ends its block,
 *     which exits there (`cut`), and keeps a callee from being a leaf (in long mode the
 *     shared emitter's, `translatesLong`, unless named); baseOf: a long-mode
 *     register's value as the region is formed, for a switch table whose base was set
 *     outside the region (`region-switch64.js`) -- only where the region is formed where
 *     it runs, never on a worker forming it again from copies of its pages;
 *     stops: addresses of the entry's own function not taken in, and callees not formed
 *     in (`apart` 'translated'): each a way out, to the region that holds it (`stopsOf` in
 *     runtime/translated-once.js);
 *     records: false for a region nothing emits - an executor's, which a translator forms
 *     again: each instruction decoded into one record rewritten by the next, its blocks
 *     keeping where their instructions start and what they are (`notes`), the
 *     region the same in all else. Its records were most of what forming allocated, and
 *     the region in progress outlived the collections forming itself brought on.
 * @returns {Region}
 */
export function formRegion(read, entry, options = {}){
    // A forming's closures and the room it keeps, made once and taken by each region in
    // turn; another only when forming runs inside forming.
    const forming = IDLE.pop() ?? newForming();
    try
    {
        return forming(read, entry, options);
    }
    finally
    {
        IDLE.push(forming);
    }
}

/** The formings no region holds. @type {ReturnType<typeof newForming>[]} */
const IDLE = [];

/**
 * A forming: `formRegion`'s closures over the state of the region it forms, made once and
 * reset for each region. Made each region, they and the maps they keep were a fifth of what
 * forming allocated beside the region it answers.
 */
function newForming(){
    const scratch = new FormScratch();
    /** What a region is formed from, and with: set for each one. */
    /** @type {(address: number) => number} */
    let source = NOWHERE;
    /** @type {(eip: number) => boolean} */
    let asked = ALWAYS;
    /** @type {{ bits: 32 | 64 } | undefined} */
    let mode;
    let wide = false;
    let records = true;
    /** @type {Map<number, number[]> | undefined} */
    let callTargets;
    /** @type {((instruction: import('./decode/decoder.js').Instruction) => boolean)
     * | undefined} */
    let translates;
    /** @type {((reg: number) => number | null) | undefined} */
    let told;
    let switchEntries = SWITCH_ENTRIES;
    let coldReach = COLD_REACH;
    /** @type {{ blocks: number, bytes: number }} */
    let leafLimits = LEAF_LIMITS;
    /** What forming found, shared with other regions, or this forming's own. */
    let leaves = /** @type {FormShared['leaves']} */ (new Map());
    const ownLeaves = leaves;

    // The bases a switch's table was read through, kept with the region (`bases`).
    /** @type {Map<number, number> | undefined} */
    let based;
    /** @param {number} reg */
    const baseOf = reg=>{
        const value = /** @type {(reg: number) => number | null} */ (told)(reg);
        if (value !== null)
        {
            (based ??= new Map()).set(reg, value);
        }
        return value;
    };
    // Code another region holds: not taken in, the way into it a way out to that region.
    /** @type {Set<number> | null} */
    let stopped = null;
    // Every page forming reads decides what it forms -- an import slot a call is predicted
    // through, a callee looked at for a leaf or a runtime helper -- so a worker forms the
    // region again from copies of all of them (`reads`); only the pages its code is made
    // of (`pages`) drop it when written.
    /** @type {Set<number>} */
    let touched = new Set();
    let lastTouched = -1;
    // The pages `translatable` answered yes for: a worker forming the region
    // again answers the same for them and no for the rest, or its region
    // differs -- a callee looked into here and not there, a prediction made
    // here and not there -- and the batch's copy of it is refused as changed.
    /** @type {Set<number>} */
    let granted = new Set();
    /** What the leaf test being made reads and asks, for the regions that take its
     * answer from `shared`; null outside one.
     * @type {{ reads: number[], asked: number[] } | null} */
    let noting = null;
    /** @param {number} address */
    const translatable = address=>{
        noting?.asked.push(address);
        const yes = (!wide || address >= 0 && address < 2 ** 32) && asked(address);
        if (yes)
        {
            granted.add(address >>> 12);
        }
        return yes;
    };
    /** The bytes read, as `[start, end)` spans in the order met, two numbers each, the
     * first `spanCount` of the scratch's. */
    let spanCount = 0;
    /** @param {number} address @param {number} length */
    const noteRead = (address, length)=>{
        const at = spanCount - 2;
        if (at >= 0 && address >= scratch.spans[at] && address <= scratch.spans[at + 1])
        {
            scratch.spans[at + 1] = Math.max(scratch.spans[at + 1], address + length);
        }
        else
        {
            scratch.spans = withRoom(scratch.spans, spanCount + 2);
            scratch.spans[spanCount++] = address;
            scratch.spans[spanCount++] = address + length;
        }
        if (noting !== null)
        {
            extend(noting.reads, address, length);
        }
    };
    /** @param {number} address */
    const read = address=>{
        const page = address >>> 12;
        if (page !== lastTouched)
        {
            lastTouched = page;
            touched.add(page);
        }
        noteRead(address, 1);
        return source(address);
    };
    // Each region decodes its own: a cache of the instructions for the regions told the same
    // pages took more, its map over every one, than decoding again what two regions share.
    // Without records, into the scratch slot a glance at other code leaves alone.
    /** @param {number} address */
    const decodeAt = address=>(records ? decode(read, address, mode)
        : decodeScratch(read, address, mode, 1));
    // For what keeps nothing it decodes - a callee's test, a call's look at its target for
    // an import thunk: what is formed in is decoded again for its block.
    /** @param {number} address */
    const glanceAt = address=>decodeScratch(read, address, mode);
    /** @param {number} at */
    const dword = at=>(read(at) | read(at + 1) << 8 | read(at + 2) << 16
        | read(at + 3) << 24) >>> 0;
    /** @type {Map<number, Block>} by start */
    let blocks = new Map();
    /** @type {Notes | null} */
    let notes = null;
    /** The starts still to decode, by how many callees deep they were reached:
     * the entry's own function first, so the callees formed into it take only
     * what the caps leave rather than cutting the caller's own loops. A callee
     * that makes calls of its own is formed into the entry's function alone,
     * a leaf into that callee too. @type {number[][]} */
    const pendingAt = [[], [], []];
    /** @type {Map<number, number>} */
    let depthOf = new Map();
    // The sets and maps below hold nothing for most regions: emptied where one did, made
    // once.
    /** The starts reached through a callee `callTargets` named, which may take
     * `predictedRoom` past the caps. @type {Set<number>} */
    const predictedStarts = new Set();
    /** Whether the block being decoded was reached through such a callee. */
    let inPredicted = false;
    /** @param {number} at @param {number} depth */
    const follow = (at, depth)=>{
        if (inPredicted)
        {
            predictedStarts.add(at);
        }
        pendingAt[Math.min(depth, 2)].push(at);
        if (!((depthOf.get(at) ?? Infinity) <= depth))
        {
            depthOf.set(at, depth);
        }
    };
    const next = ()=>{
        for (let depth = 0; depth < pendingAt.length; depth++)
        {
            if (pendingAt[depth].length > 0)
            {
                return pendingAt[depth].shift();
            }
        }
        return undefined;
    };
    /** The far branches this region's profile names taken (`callTargets`).
     * @param {number} eip @param {number} target */
    const hot = (eip, target)=>callTargets?.get(eip)?.includes(target) === true;
    /** `isLeaf` with those branches followed, for the callees that have one: not shared,
     * as what is hot is this region's. @type {Map<number, Apart | number[]>} */
    const heated = new Map();
    /** @param {number} target @param {boolean} calls @returns {Apart | number[]} */
    const leafOf = (target, calls)=>{
        if (stopped?.has(target))
        {
            return 'translated';
        }
        const key = target * 2 + (calls ? 1 : 0);
        let found = leaves.get(key);
        if (found === undefined)
        {
            /** @type {[number, number][]} */
            const far = [];
            const outer = noting;
            const noted = { reads: /** @type {number[]} */ ([]),
                asked: /** @type {number[]} */ ([]) };
            noting = noted;
            const leaf = isLeaf(glanceAt, target, translatable, calls, leafLimits, translates,
                wide, coldReach, undefined, far);
            noting = outer;
            found = { leaf, far, reads: noted.reads, asked: noted.asked };
            leaves.set(key, found);
        }
        else if (leaves !== ownLeaves)
        {
            // Tested for another region: read and asked here all the same.
            const { reads } = found;
            for (let k = 0; k < reads.length; k += 2)
            {
                const start = reads[k];
                const end = reads[k + 1];
                noteRead(start, end - start);
                for (let page = start >>> 12; page <= (end - 1) >>> 12; page++)
                {
                    touched.add(page);
                }
            }
            for (let k = 0; k < found.asked.length; k++)
            {
                translatable(found.asked[k]);
            }
        }
        let heats = false;
        for (let k = 0; k < found.far.length && !heats; k++)
        {
            heats = hot(found.far[k][0], found.far[k][1]);
        }
        if (!heats)
        {
            return found.leaf;
        }
        let leaf = heated.get(key);
        if (leaf === undefined)
        {
            leaf = isLeaf(glanceAt, target, translatable, calls, leafLimits, translates, wide,
                coldReach, hot);
            heated.set(key, leaf);
        }
        return leaf;
    };
    /** @param {number} target @param {boolean} calls @returns {Apart | null} */
    const leafAt = (target, calls)=>{
        const leaf = leafOf(target, calls);
        return typeof leaf === 'string' ? leaf : null;
    };
    /** The starts of the blocks each callee to be formed in was found to have, by its
     * entry: it is taken in only while the room holds all of them. @type {Map<number,
     * number[]>} */
    const calleeStarts = new Map();
    /** Every start of the callees taken in: those not decoded yet are room promised.
     * @type {Set<number>} */
    const promised = new Set();
    let bytes = 0;
    /** Of the blocks and the bytes, those of the callees the runtime predicted: they are
     * counted against their own room, so that a region formed again with them keeps the
     * callees it had - counted with the rest they took the room of the callees decoded
     * after them, and the region came back without a callee its hot loop calls. */
    let predictedBlocks = 0;
    let predictedBytes = 0;
    /** The starts of those blocks, decoded or promised. @type {Set<number>} */
    const predictedHeld = new Set();
    /** @param {number} length  of an instruction taken into the block being decoded */
    const took = length=>{
        bytes += length;
        if (inPredicted)
        {
            predictedBytes += length;
        }
    };
    /**
     * An instruction into a block: its record, or where it starts and what it is, with the
     * record kept where no decoding of its bytes gives it (`kept`).
     * @param {Block} block @param {import('./decode/decoder.js').Instruction} one
     * @param {boolean} made  a helper's or a thunk call's record
     */
    const take = (block, one, made)=>{
        if (notes === null)
        {
            block.instructions.push(one);
            return;
        }
        notes.starts = scratch.starts = withRoom(scratch.starts, notes.count + 1);
        notes.marks = scratch.marks = withRoom(scratch.marks, notes.count + 1);
        notes.starts[notes.count] = one.eip;
        notes.marks[notes.count++] = markOf(one);
        block.count = /** @type {number} */ (block.count) + 1;
        if (made)
        {
            (block.kept ??= []).push(one);
        }
    };

    /**
     * The switch table a block's jump goes through, or null: its records and its guards',
     * decoded again where they have none. Apart from the loop, whose variables a closure
     * there would put in a context made for every block.
     * @param {Block} block
     */
    const tableOf = block=>{
        const looked = recordedBlocks(blocks.values(), source, mode);
        const jumping = /** @type {Block} */ (looked.find(one=>one.start === block.start));
        return wide ? switchTable64(read, jumping, looked, switchEntries,
            told === undefined ? undefined : baseOf)
            : switchTable(read, jumping, looked, switchEntries);
    };

    /** The block starts in address order, for `containing`'s search: the first
     * `sortedCount` of the scratch's. */
    let sortedCount = 0;
    /** Where `at` goes in `sorted`: the first start not below it. @param {number} at */
    const place = at=>{
        const { sorted } = scratch;
        let lo = 0;
        let hi = sortedCount;
        while (lo < hi)
        {
            const mid = (lo + hi) >> 1;
            if (sorted[mid] < at)
            {
                lo = mid + 1;
            }
            else
            {
                hi = mid;
            }
        }
        return lo;
    };
    /** @param {number} at */
    const addStart = at=>{
        const to = place(at);
        const sorted = scratch.sorted = withRoom(scratch.sorted, sortedCount + 1);
        sorted.copyWithin(to + 1, to, sortedCount++);
        sorted[to] = at;
    };
    // Whether two blocks share a byte: a target inside an instruction another
    // block decoded, or an instruction running into a block after it. Until
    // they do, the blocks are disjoint and the one holding an address is the
    // last to start at or below it; once they do, the first block made that
    // holds it answers, as the scan in insertion order always did.
    let overlapping = false;

    /** The block that contains an address, if any. @param {number} address */
    const containing = address=>{
        if (!overlapping)
        {
            const at = place(address + 1) - 1;
            const block = at < 0 ? undefined : blocks.get(scratch.sorted[at]);
            return block !== undefined && address < block.end ? block : null;
        }
        for (const block of blocks.values())
        {
            if (address >= block.start && address < block.end)
            {
                return block;
            }
        }
        return null;
    };

    /**
     * Splits a block at an instruction boundary inside it, so the address
     * becomes a block start. Answers false when the address is not on a
     * boundary of that block (overlapping code): the target then gets a
     * block of its own, decoded afresh.
     *
     * @param {Block} block @param {number} at
     */
    const split = (block, at)=>{
        const count = instructionCount(block);
        let index = 0;
        while (index < count && startAt(block, index) !== at)
        {
            index++;
        }
        if (index === 0 || index === count)
        {
            return index === 0 && count > 0;
        }
        // The head keeps its array, cut short: a copy was made of both halves.
        /** @type {Block} */
        let tail;
        if (notes === null)
        {
            tail = { start: at, end: block.end, instructions: block.instructions.splice(index),
                exit: block.exit, x87Stack: IDENTITY, x87Reset: -1, x87Reads: false };
        }
        else
        {
            const cut = new Unrecorded(at, notes);
            cut.end = block.end;
            cut.exit = block.exit;
            cut.first = /** @type {number} */ (block.first) + index;
            cut.count = count - index;
            block.count = index;
            const kept = block.kept?.filter(one=>one.eip >= at);
            if (kept !== undefined && kept.length > 0)
            {
                cut.kept = kept;
                block.kept = block.kept?.filter(one=>one.eip < at);
            }
            tail = cut;
        }
        block.end = at;
        block.exit = { kind: 'fallthrough', targets: [at], next: at, backEdge: false };
        blocks.set(at, tail);
        addStart(at);
        if (predictedHeld.has(block.start))
        {
            predictedHeld.add(at);
            predictedBlocks++;
        }
        return true;
    };

    /**
     * @param {(address: number) => number} given  `read`
     * @param {number} entry @param {Parameters<typeof formRegion>[2]} options
     * @returns {Region}
     */
    return (given, entry, { maxBlocks = REGION_BLOCKS, maxBytes = 8192,
        translatable: answers = ALWAYS, leafCalls = true, callTargets: hotTargets, shared,
        helpers = true, leafBlocks = LEAF_BLOCKS, leafBytes = LEAF_BYTES,
        formDepth = FORM_DEPTH, predictedRoom = PREDICTED_ROOM,
        ownRoom = { blocks: maxBlocks, bytes: maxBytes },
        switchEntries: entriesFollowed = SWITCH_ENTRIES, bytesOf, mode: decoding,
        translates: emitted, baseOf: base, slotHelpers = true, coldReach: reach = COLD_REACH,
        stops, records: recording = true } = {})=>
    {
        source = given;
        asked = answers;
        mode = decoding;
        wide = mode?.bits === 64;
        records = recording;
        callTargets = hotTargets;
        translates = emitted ?? (wide ? translatesLong : undefined);
        told = base;
        switchEntries = entriesFollowed;
        coldReach = reach;
        leafLimits = leafBlocks === LEAF_BLOCKS && leafBytes === LEAF_BYTES ? LEAF_LIMITS
            : { blocks: leafBlocks, bytes: leafBytes };
        leaves = shared?.leaves ?? ownLeaves;
        for (const used of [ownLeaves, heated, calleeStarts, predictedStarts, promised,
            predictedHeld])
        {
            if (used.size > 0)
            {
                used.clear();
            }
        }
        based = undefined;
        stopped = stops === undefined || stops.length === 0 ? null : new Set(stops);
        touched = new Set();
        lastTouched = -1;
        granted = new Set();
        noting = null;
        spanCount = 0;
        blocks = new Map();
        notes = records ? null : new Notes(scratch.starts, scratch.marks);
        for (const queue of pendingAt)
        {
            queue.length = 0;
        }
        pendingAt[0].push(entry);
        depthOf = new Map();
        depthOf.set(entry, 0);
        inPredicted = false;
        bytes = 0;
        predictedBlocks = 0;
        predictedBytes = 0;
        sortedCount = 0;
        overlapping = false;
        const importThunks = !wide;
        /** @type {Map<string, number>} */
        const refused = new Map();
        /** The switch tables the region's jumps go through, read as data. @type {SwitchTable[]} */
        const tables = [];

        for (let start = next(); start !== undefined; start = next())
        {
            const depth = depthOf.get(start) ?? 0;
            if (blocks.has(start))
            {
                continue;
            }
            const inside = containing(start);
            if (inside && split(inside, start))
            {
                continue;
            }
            if (inside)
            {
                overlapping = true;
            }
            inPredicted = predictedStarts.has(start);
            // The entry's own function is decoded first (`pendingAt`): it may take its room
            // past the caps, and the callees after it stop at them.
            const room = inPredicted ? predictedRoom : depth === 0 ? ownRoom : NO_ROOM;
            // What counts against the caps and the room: a predicted callee's blocks all
            // of the region, the others' those that are not a predicted callee's.
            const blocksNow = inPredicted ? blocks.size : blocks.size - predictedBlocks;
            if (blocksNow >= maxBlocks + room.blocks || !translatable(start)
                || depth === 0 && start !== entry && stopped?.has(start))
            {
                // Not followed: whoever jumps here exits to the runtime.
                continue;
            }
            if (depth > 0)
            {
                // A callee is taken in whole or not at all: one the caps cut in its middle left
                // through the entry hash at the first block they left out, its `ret` then
                // finding no wasm call waiting -- two ways out and a region entered in the
                // middle of a function, where a wasm call to it costs one call.
                const found = calleeStarts.get(start);
                if (found !== undefined && !promised.has(start))
                {
                    let owed = 0;
                    for (const at of promised)
                    {
                        // A predicted callee's promise is on its own room, as its blocks are.
                        owed += blocks.has(at) || (!inPredicted && predictedHeld.has(at)) ? 0 : 1;
                    }
                    let more = 0;
                    for (const at of found)
                    {
                        more += blocks.has(at) || promised.has(at) ? 0 : 1;
                    }
                    if (blocksNow + owed + more > maxBlocks + room.blocks)
                    {
                        continue;
                    }
                    for (const at of found)
                    {
                        promised.add(at);
                        if (inPredicted)
                        {
                            predictedHeld.add(at);
                        }
                    }
                }
            }
            /** @type {Block} */
            const block = notes === null ? { start, end: start, instructions: [], exit: DECODING,
                x87Stack: IDENTITY, x87Reset: -1, x87Reads: false } : new Unrecorded(start, notes);
            blocks.set(start, block);
            addStart(start);
            if (inPredicted)
            {
                predictedHeld.add(start);
                predictedBlocks++;
            }
            let eip = start;
            for (;;)
            {
                // The exclusive end can be 4 GiB even when the next 32-bit
                // instruction starts at zero. Never merge those two spans.
                if (eip === 0 && block.end === 2 ** 32)
                {
                    block.exit = { kind: 'cut', targets: [], next: eip, backEdge: false };
                    break;
                }
                if (eip !== start && (blocks.has(eip) || containing(eip)
                    || depth === 0 && eip !== entry && stopped?.has(eip)))
                {
                    // Ran into a block already decoded, or code another region holds: fall
                    // through to it.
                    block.exit = { kind: 'fallthrough', targets: [eip], next: eip,
                        backEdge: false };
                    follow(eip, depth);
                    break;
                }
                if ((inPredicted ? bytes : bytes - predictedBytes) >= maxBytes + room.bytes)
                {
                    block.exit = { kind: 'cut', targets: [], next: eip, backEdge: false };
                    break;
                }
                let decoded = decodeAt(eip);
                if (!('refused' in decoded) && eip + decoded.length > 2 ** 32)
                {
                    // Leave a straddling instruction to the interpreter, including helpers.
                    block.exit = { kind: 'cut', targets: [], next: eip, backEdge: false };
                    break;
                }
                const called = !('refused' in decoded) && helpers !== false && decoded.op === 'call'
                    && decoded.operands[0].kind === 'rel'
                    ? /** @type {number} */ (decoded.operands[0].target) : -1;
                const helper = called >= 0 && translatable(called)
                    ? helperAt(read, called, helpers === true ? RUNTIME_HELPERS
                        : /** @type {readonly import('./helpers.js').RuntimeHelper[]} */ (helpers),
                    wide ? 64 : 32)
                    : null;
                // A call through an import slot to a function the dictionary knows, in a
                // runtime the program loads as a library: formed as its operation while the
                // slot still holds it (`crtSlot`, emit/crt.js).
                const direct = helper === null && helpers !== false && (!wide || slotHelpers)
                    && !('refused' in decoded) ? importSlot(decoded, wide) : -1;
                // Or a call to an import's thunk, `jmp [slot]`, as a compiler links a call
                // to an import not declared one: seen through to its slot, the thunk's
                // bytes taken with the region's (`stub`).
                const thunk = direct < 0 && called >= 0 && helper === null && helpers !== false
                    && (!wide || slotHelpers) && !('refused' in decoded) && translatable(called)
                    ? glanceAt(called) : null;
                const thunkSlot = thunk !== null && !('refused' in thunk)
                    ? importSlot(thunk, wide, true) : -1;
                const slot = direct >= 0 ? direct : thunkSlot;
                // A long-mode slot holds a quadword: a function past 4 GiB is none formed.
                const slotted = slot < 0 || wide && dword(slot + 4) !== 0 ? -1 : dword(slot);
                const through = slotted > 0 && translatable(slotted)
                    ? helperAt(read, slotted, helpers === true ? RUNTIME_HELPERS
                        : /** @type {readonly import('./helpers.js').RuntimeHelper[]} */ (helpers),
                    wide ? 64 : 32)
                    : null;
                if (through !== null && through.does !== undefined && !('refused' in decoded))
                {
                    const stub = thunkSlot >= 0 && thunk !== null && !('refused' in thunk)
                        ? { name: 'thunk', address: called, length: thunk.length } : undefined;
                    // A loop rather than a closure over `slot`: one would put this block's
                    // variables in a context made for every instruction decoded.
                    for (const one of helperInstructions(through, decoded, slotted, read))
                    {
                        take(block, one.op === 'crt' ? { ...one, crtSlot: slot,
                            crtTarget: slotted, crtSlotBytes: wide ? 8 : 4,
                            ...stub ? { stub } : {} } : one, true);
                    }
                    took(decoded.length);
                    block.end = eip + decoded.length;
                    eip = wide ? block.end : block.end >>> 0;
                    continue;
                }
                if (helper !== null && !('refused' in decoded))
                {
                    // A compiler's runtime helper: its call is formed as the
                    // instructions it amounts to, and the block goes on (helpers.js).
                    for (const one of helperInstructions(helper, decoded, called, read))
                    {
                        take(block, one, true);
                    }
                    took(decoded.length);
                    block.end = eip + decoded.length;
                    eip = wide ? block.end : block.end >>> 0;
                    continue;
                }
                if ('refused' in decoded)
                {
                    refused.set(decoded.opcode, (refused.get(decoded.opcode) ?? 0) + 1);
                    block.exit = {
                        kind: 'refused', targets: [], next: eip, backEdge: false, refusal: decoded,
                    };
                    break;
                }
                if (translates !== undefined && !translates(decoded))
                {
                    // The emitter has no case for it.
                    block.exit = { kind: 'cut', targets: [], next: eip, backEdge: false };
                    break;
                }
                // Two all-zero instructions in a row (`add [eax], al` twice) are
                // a page's zero fill, not code: a region that walked past a call
                // that never returns would otherwise decode a page of it.
                if (decoded.length === 2 && read(decoded.eip) === 0 && read(decoded.eip + 1) === 0)
                {
                    // Without records, the one before is the last start and runs to this one:
                    // a helper's, which has none of its own, starts at a call, never at a zero.
                    const count = instructionCount(block);
                    const previous = count === 0 ? undefined : notes === null
                        ? block.instructions[count - 1]
                        : { eip: startAt(block, count - 1),
                            length: eip - startAt(block, count - 1) };
                    if (previous && previous.length === 2 && read(previous.eip) === 0
                        && read(previous.eip + 1) === 0)
                    {
                        if (notes === null)
                        {
                            block.instructions.pop();
                        }
                        else
                        {
                            // The block decoded last: its notes are the last ones.
                            notes.count--;
                            block.count = count - 1;
                        }
                        block.end = previous.eip;
                        bytes -= previous.length;
                        refused.set('00 00', (refused.get('00 00') ?? 0) + 1);
                        block.exit = {
                            kind: 'refused', targets: [], next: previous.eip, backEdge: false,
                            refusal: {
                                refused: true, eip: previous.eip, opcode: '00 00',
                                reason: 'zero fill', invalid: false,
                            },
                        };
                        break;
                    }
                }
                const thunked = importThunks && decoded.op === 'call'
                    && decoded.operands[0].kind === 'rel'
                    ? thunkCall(glanceAt, translatable, decoded) : null;
                decoded = thunked ?? decoded;
                take(block, decoded, thunked !== null);
                took(decoded.length);
                // A block that starts inside this instruction's bytes shares them.
                const after = place(decoded.eip + 1);
                if (after < sortedCount && scratch.sorted[after] < decoded.eip + decoded.length)
                {
                    overlapping = true;
                }
                block.end = eip + decoded.length;
                eip = wide ? block.end : block.end >>> 0;
                const exit = exitOf(decoded, eip);
                if (exit === null)
                {
                    continue;
                }
                block.exit = exit;
                const table = exit.kind !== 'indirect' || decoded.op !== 'jmp' ? null
                    : tableOf(block);
                if (table !== null)
                {
                    // The cases join the region in the table's order: a switch's
                    // jump becomes a branch among them.
                    exit.table = table;
                    exit.targets = [...new Set(table.entries)];
                    tables.push(table);
                    for (const target of exit.targets)
                    {
                        follow(target, depth);
                    }
                }
                else if (!TERMINAL.has(exit.kind))
                {
                    // The fall-through first, so a capped region keeps the code
                    // that follows in address order rather than a far target. A
                    // callee's branch to cold code is a way out (`coldBranch`).
                    for (let at = exit.targets.length - 1; at >= 0; at--)
                    {
                        const target = exit.targets[at];
                        if (depth === 0 || !coldBranch(exit, decoded.eip, target, coldReach, hot))
                        {
                            follow(target, depth);
                        }
                        else
                        {
                            (exit.cold ??= []).push(target);
                            if (callTargets?.get(decoded.eip)?.length === 0)
                            {
                                // Named with no target, its samples showed it cold: sampled
                                // no more.
                                exit.quiet = true;
                            }
                        }
                    }
                }
                else if (exit.kind === 'call' || exit.kind === 'trap' && decoded.op !== 'int3'
                    || decoded.op === 'call')
                {
                    // The callee's return lands after the call, direct or through
                    // a register or a table, and the host's trap resumes after
                    // the port write: a block there lets the return come back
                    // into translated code. Not after a breakpoint: compilers pad
                    // between functions with int3, and following each to the next
                    // byte made a block of every byte of the padding, until the
                    // region had none left for the callees it forms in.
                    follow(exit.next, depth);
                    const listed = exit.kind !== 'indirect' ? undefined
                        : callTargets?.get(decoded.eip);
                    // Named with no callees, the call's samples showed none worth forming
                    // in: it is sampled no more (`quiet`), a fixed slot still read.
                    const predicted = exit.kind !== 'indirect' ? undefined
                        : listed !== undefined && listed.length > 0 ? listed
                            : slotCallee(read, decoded, leafAt, wide);
                    if (listed !== undefined && listed.length === 0)
                    {
                        exit.quiet = true;
                    }
                    if (leafCalls && predicted !== undefined && predicted.length > 0)
                    {
                        exit.predicted = true;
                        exit.targets = [...predicted];
                    }
                    for (const callee of leafCalls ? calleesOf(exit) : [])
                    {
                        // A small callee is formed into its caller: the call
                        // becomes a jump inside the region, and its return, when
                        // it comes back to this call's return address, one too.
                        const leaf = leafOf(callee, depth < formDepth);
                        if (typeof leaf === 'string')
                        {
                            exit.apart ??= leaf;
                        }
                        else
                        {
                            if ((calleeStarts.get(callee)?.length ?? 0) < leaf.length)
                            {
                                calleeStarts.set(callee, leaf);
                            }
                            if (exit.predicted === true && callTargets?.has(decoded.eip))
                            {
                                predictedStarts.add(callee);
                            }
                            follow(callee, depth + 1);
                        }
                    }
                    if (exit.kind === 'indirect' && !exit.predicted)
                    {
                        exit.apart = 'unpredicted';
                    }
                }
                break;
            }
        }

        for (const { exit } of blocks.values())
        {
            // A predicted call none of whose callees the room took in is an indirect call as any
            // other, a wasm call: predicted, every call of it would leave the region.
            if (exit.kind === 'indirect' && exit.predicted === true
                && !exit.targets.some(target=>blocks.has(target)))
            {
                exit.predicted = false;
                exit.targets = [];
            }
        }
        // In address order, as their starts are kept: no copy of the blocks to sort.
        /** @type {Block[]} */
        const ordered = new Array(sortedCount);
        for (let i = 0; i < sortedCount; i++)
        {
            ordered[i] = /** @type {Block} */ (blocks.get(scratch.sorted[i]));
        }
        if (notes !== null)
        {
            // The region keeps its notes at their size, as arrays: a typed array is a buffer
            // and a view, more than its numbers for a region's hundred. The scratch keeps its
            // room.
            notes.starts = exactly(scratch.starts, notes.count);
            notes.marks = exactly(scratch.marks, notes.count);
        }
        const pages = new Set();
        for (const block of ordered)
        {
            foldStack(block);
            for (const target of block.exit.targets)
            {
                if (blocks.has(target) && target <= block.start)
                {
                    block.exit.backEdge = true;
                }
            }
            // Each page the block spans, in address order, once: the set of every
            // byte's page, without a set operation a byte.
            if (block.end > block.start)
            {
                for (let page = block.start >>> 12; page <= (block.end - 1) >>> 12; page++)
                {
                    pages.add(page);
                }
            }
        }
        // A runtime helper a call was formed as decides the code as its bytes do:
        // they are the region's, so a write to them drops it.
        for (const { address, length } of helpersOf(ordered))
        {
            for (let page = address >>> 12; page <= (address + length - 1) >>> 12; page++)
            {
                pages.add(page);
            }
        }
        // A table's entries decide the region's blocks: they are hashed with the
        // code, and their pages are the region's, so a region is formed again --
        // on a worker, from copies of its pages -- from the same entries.
        for (const table of tables)
        {
            const end = table.address + table.entries.length * (table.entrySize ?? 4);
            for (let page = table.address >>> 12; end > table.address && page <= (end - 1) >>> 12;
                page++)
            {
                pages.add(page);
            }
        }
        for (const page of pages)
        {
            touched.add(page);
        }
        // The hash reads the code again, through `read`: its spans are the region's too.
        const hash = hashRegion(read, { blocks: ordered, tables });
        const region = {
            entry,
            blocks: ordered,
            entries: ordered.map(block=>block.start),
            bytes,
            pages,
            reads: touched,
            formable: granted,
            tables,
            hash,
            sources: copiesOf(source, scratch, spanCount, bytesOf),
            refused,
            ...stopped === null ? {} : { stops: [...stopped].sort((a, b)=>a - b) },
            ...based === undefined ? {} : { bases: [...based].sort((a, b)=>a[0] - b[0]) },
            ...records || mode === undefined ? {} : { mode },
        };
        // Nothing of the caller's is held past its region.
        source = NOWHERE;
        asked = ALWAYS;
        told = undefined;
        callTargets = undefined;
        translates = undefined;
        leaves = ownLeaves;
        return region;

    };
}

/**
 * The bytes of `spans`, merged where they meet, as `read` answers now: copied
 * at once by `bytesOf` where the host has it -- a byte at a time, a call each,
 * was a third of forming a region.
 *
 * @param {(address: number) => number} read
 * @param {FormScratch} scratch  the spans in its `spans`, the first `length` numbers, two each
 * @param {number} length @param {((start: number, end: number) => Uint8Array) | undefined} bytesOf
 * @returns {{ start: number, bytes: Uint8Array }[]}
 */
function copiesOf(read, scratch, length, bytesOf){
    // Sorted as numbers, a span's start above its place among them (a start is below
    // 2^33, the spans fewer than 2^20): a pair each was an array, sorted by a comparator.
    const { spans } = scratch;
    const count = length / 2;
    scratch.order = withRoom(scratch.order, count);
    const order = scratch.order.subarray(0, count);
    for (let k = 0; k < count; k++)
    {
        order[k] = spans[2 * k] * 2 ** 20 + k;
    }
    order.sort();
    /** @type {{ start: number, bytes: Uint8Array }[]} */
    const copies = [];
    let start = 0;
    let end = -1;
    for (let k = 0; k <= count; k++)
    {
        const at = k < count ? order[k] % 2 ** 20 : 0;
        if (k < count && end >= 0 && spans[2 * at] <= end)
        {
            end = Math.max(end, spans[2 * at + 1]);
            continue;
        }
        if (end >= 0)
        {
            copies.push({ start, bytes: bytesOf?.(start, end)
                ?? Uint8Array.from({ length: end - start }, (_, byte)=>read(start + byte)) });
        }
        if (k < count)
        {
            start = spans[2 * at];
            end = spans[2 * at + 1];
        }
    }
    return copies;
}

/**
 * The bytes a region's code is made of, as `[start, end)` spans: its blocks',
 * and the runtime helpers' and import thunks' its calls were formed as
 * (`helper`), which no block holds: a store into any of them is a store into
 * the region's code.
 *
 * @param {{ blocks: Block[] }} region
 * @returns {[number, number][]}
 */
export function codeSpans({ blocks }){
    return [...blocks.map(block=>/** @type {[number, number]} */ ([block.start, block.end])),
        ...helpersOf(blocks).map(({ address, length })=>/** @type {[number, number]} */ (
            [address, address + length]))];
}

/**
 * The runtime helpers the region's calls were formed as, each once, by address.
 *
 * @param {Block[]} blocks
 * @returns {readonly { address: number, length: number }[]}
 */
function helpersOf(blocks){
    // Made only where there are some: most regions have none, asked of each twice.
    /** @type {Map<number, { address: number, length: number }> | null} */
    let found = null;
    for (const block of blocks)
    {
        for (const instruction of keptRecords(block))
        {
            if (instruction.helper !== undefined)
            {
                (found ??= new Map()).set(instruction.helper.address, instruction.helper);
            }
            if (instruction.stub !== undefined)
            {
                (found ??= new Map()).set(instruction.stub.address, instruction.stub);
            }
        }
    }
    return found === null ? NO_HELPERS : [...found.values()].sort((a, b)=>a.address - b.address);
}

/** @type {readonly { address: number, length: number }[]} */
const NO_HELPERS = Object.freeze([]);

/**
 * The import slots the region's calls were formed through, each once, by
 * address, with its bytes: a dword, a quadword in long mode.
 *
 * @param {Block[]} blocks
 * @returns {readonly [number, number][]}
 */
function slotsOf(blocks){
    /** @type {Map<number, number> | null} */
    let found = null;
    for (const block of blocks)
    {
        for (const instruction of keptRecords(block))
        {
            if (instruction.crtSlot !== undefined)
            {
                (found ??= new Map()).set(instruction.crtSlot, instruction.crtSlotBytes ?? 4);
            }
        }
    }
    return found === null ? NO_SLOTS : [...found].sort((a, b)=>a[0] - b[0]);
}

/** @type {readonly [number, number][]} */
const NO_SLOTS = Object.freeze([]);

/**
 * A region's hash, over what decides its code: its blocks' bytes in address
 * order, the callees its predictions name, its quiet calls and its switch
 * tables' entries. Two FNV lanes, 64 bits: the hash is what a stored
 * translation is found by, and a store -- a bundle's seed above all, made on
 * another machine from a build of the program that may differ -- must not
 * answer for other bytes at the same entry. Thirty-two bits met that at one
 * pair in four billion, and a birthday search finds such a pair in a second.
 * Read again later, it tells a region whose code was written since it was
 * formed from one that still fits.
 *
 * @param {(address: number) => number} read
 * @param {{ blocks: Block[], tables?: SwitchTable[] }} region  its blocks in address order
 * @returns {string}
 */
export function hashRegion(read, { blocks, tables = [] }){
    // `hashOfPlan` of its `hashPlan`, mixed as the plan is walked: the plan made pairs to
    // be read once.
    startLanes();
    for (let k = 0; k < blocks.length; k++)
    {
        mixBytes(read, blocks[k].start, blocks[k].end);
    }
    for (let k = 0; k < blocks.length; k++)
    {
        const { exit } = blocks[k];
        for (let t = 0; exit.predicted && t < exit.targets.length; t++)
        {
            mixWord(exit.targets[t]);
        }
        if (exit.quiet)
        {
            mixWord(0);
        }
    }
    for (let k = 0; k < tables.length; k++)
    {
        const { address, entries, entrySize } = tables[k];
        mixBytes(read, address, address + entries.length * (entrySize ?? 4));
    }
    for (const [address, length] of slotsOf(blocks))
    {
        mixBytes(read, address, address + length);
    }
    for (const { address, length } of helpersOf(blocks))
    {
        mixLanes(0x48);
        mixBytes(read, address, address + length);
    }
    return laneText(2) + laneText(0);
}

/** @param {(address: number) => number} read @param {number} start @param {number} end */
function mixBytes(read, start, end){
    for (let address = start; address < end; address++)
    {
        mixLanes(read(address));
    }
}

/** @param {number} word */
function mixWord(word){
    for (let shift = 0; shift < 32; shift += 8)
    {
        mixLanes(word >>> shift & 0xff);
    }
}

/**
 * What a region's hash is taken over, with no instruction of it: the spans of
 * its blocks in address order, the callees its predictions name (0 for a
 * quiet call) in the blocks' order, its switch tables as an address and a
 * length in bytes each, and the runtime helpers and stubs formed in. A record
 * of a stored region keeps it (`runtime/summary.js`), so a later run tells
 * whether the bytes still hash as they did without decoding them.
 *
 * @typedef {{ spans: [number, number][], named: number[], tables: [number, number][],
 *     helpers: [number, number][] }} HashPlan
 */

/**
 * @param {{ blocks: Block[], tables?: SwitchTable[] }} region  its blocks in address order
 * @returns {HashPlan}
 */
export function hashPlan({ blocks, tables = [] }){
    return {
        spans: blocks.map(block=>[block.start, block.end]),
        // A prediction decides blocks as a table does: its callees are hashed too.
        // A quiet call decides code, the profile left out: hashed as a callee at 0,
        // which no call is predicted to.
        named: blocks.flatMap(block=>[...block.exit.predicted ? block.exit.targets : [],
            ...block.exit.quiet ? [0] : []]),
        // And the import slots its calls were formed through (`crtSlot`): the code
        // holds the function each named, so a slot that names another - the same
        // bytes placed elsewhere, a runtime library laid out anew - is another code.
        tables: [...tables.map(table=>/** @type {[number, number]} */ ([table.address,
            table.entries.length * (table.entrySize ?? 4)])), ...slotsOf(blocks)],
        helpers: helpersOf(blocks).map(({ address, length })=>[address, length]),
    };
}

/**
 * @param {(address: number) => number} read @param {HashPlan} plan
 * @returns {string}
 */
export function hashOfPlan(read, { spans, named, tables, helpers }){
    startLanes();
    for (const [start, end] of spans)
    {
        for (let address = start; address < end; address++)
        {
            mixLanes(read(address));
        }
    }
    for (const target of named)
    {
        for (let shift = 0; shift < 32; shift += 8)
        {
            mixLanes(target >>> shift & 0xff);
        }
    }
    for (const [address, length] of tables)
    {
        for (let byte = address; byte < address + length; byte++)
        {
            mixLanes(read(byte));
        }
    }
    for (const [address, length] of helpers)
    {
        // Tagged, so the same bytes formed in as a leaf callee are keyed apart.
        mixLanes(0x48);
        for (let byte = address; byte < address + length; byte++)
        {
            mixLanes(read(byte));
        }
    }
    return laneText(2) + laneText(0);
}

/**
 * `hashOfPlan`'s two lanes, FNV-1a's (0, 1) and the positioned one's (2, 3), each as
 * its high and low 16 bits, and the bytes mixed (4): a 32-bit lane held whole passes
 * a small integer's 31 bits, and every step of it was a number made anew where the
 * hashing is not optimised (a Chrome or Electron tab).
 */
const LANES = new Int32Array(5);

function startLanes(){
    LANES[0] = FNV_OFFSET >>> 16;
    LANES[1] = FNV_OFFSET & 0xffff;
    LANES[2] = POSITION_OFFSET >>> 16;
    LANES[3] = POSITION_OFFSET & 0xffff;
    LANES[4] = 0;
}

/**
 * `fnv1aStep` on lane `at`, in halves: times FNV_PRIME, 2^24 + 0x193, each part
 * under 2^26.
 * @param {number} at @param {number} unit  a byte
 */
function stepLane(at, unit){
    const high = LANES[at];
    const low = LANES[at + 1] ^ unit;
    const lowTimes = low * 0x193;
    LANES[at + 1] = lowTimes & 0xffff;
    LANES[at] = ((lowTimes >>> 16) + high * 0x193 + ((low & 0xff) << 8)) & 0xffff;
}

/** @param {number} byte */
function mixLanes(byte){
    stepLane(0, byte);
    // `positionStep`: the byte with its place's low byte.
    stepLane(2, byte ^ LANES[4] & 0xff);
    LANES[4] = LANES[4] + 1 & 0x3fffffff;
}

/** @param {number} at @returns {string} */
function laneText(at){
    return LANES[at].toString(16).padStart(4, '0') + LANES[at + 1].toString(16).padStart(4, '0');
}

/**
 * How an instruction ends a block, or null when it does not.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {number} next
 * @returns {Block['exit'] | null}
 */
function exitOf(instruction, next){
    const { op, operands, cc, faults } = instruction;
    if (faults === 'halt')
    {
        return exitRecord('hlt', [], next);
    }
    if (faults === 'invalid')
    {
        return exitRecord('fault', [], next);
    }
    if (faults === 'trap')
    {
        return exitRecord('trap', [], next);
    }
    const target = operands[0]?.target ?? 0;
    switch (op)
    {
        case 'jmp':
            return operands[0].kind === 'rel'
                ? exitRecord('jump', [target], next)
                : exitRecord('indirect', [], next);
        case 'call':
            // `call $+5` pushes its own return address and goes on to it: a
            // push, not a call -- a program's way to find its own address,
            // which ends no block. Taken as a call, its callee and its return
            // address would be one block, the target of the `ret` the callee
            // is formed in with: x87 code whose stack is deeper or shallower
            // at that `ret` than at the call would give the block two tops.
            if (operands[0].kind === 'rel' && target === next && !instruction.prefixes.operand)
            {
                return null;
            }
            return operands[0].kind === 'rel'
                ? exitRecord('call', [target], next)
                : exitRecord('indirect', [], next);
        case 'ret':
            return exitRecord('ret', [], next);
        case 'loop': case 'loope': case 'loopne': case 'jecxz':
            return exitRecord('loop', [target, next], next);
        default:
            if (cc !== undefined && op.startsWith('j'))
            {
                return exitRecord('jcc', [target, next], next);
            }
            return null;
    }
}
