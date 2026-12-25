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

import { hashText, sameHash } from './region-hash.js';
import { atWorkspaceEnd, openTables, closeTables, i32Room, i32Table, lastingI32Table,
    workspaceTranslation }
    from './emit/workspace.js';
import { RUNTIME_HELPERS, helperAt, helperInstructions } from './helpers.js';
import { FNV_OFFSET, POSITION_OFFSET } from './hash.js';
import { decode, decodeScratch, DecodeWorkspace, isX87Opcode } from './decode/decoder.js';
import { flagsWritten } from './decode/flag-word.js';
import { KeptList, ListsByLength, Records } from './kept-list.js';
import { LeafNotes, Numbers } from './leaf-notes.js';
import { whole } from './whole.js';
import { PageSet } from './page-set.js';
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

/** @typedef {Pick<ReadonlySet<number>, 'has' | 'size'> & Iterable<number>} Pages */
/** By a `ret` block's start, the return addresses it jumps to (`inlineReturns`).
 * @typedef {{ get(start: number): number[] | undefined }} ReturnsBy */
/**
 * @typedef {Object} Region
 * @property {number} entry
 * @property {Block[]} blocks            in address order; the entry's block first by address
 *                                       is not guaranteed -- find it by `entry`
 * @property {number[]} entries          every block start
 * @property {number} bytes
 * @property {Pages} pages               4 KiB pages the code and its switch tables span
 * @property {Pages} [reads]             every page forming read, `pages` among them: what a
 *                                       worker forms the region again from
 * @property {Pages} [formable]          every page forming was told it may form code on: the
 *                                       ones a worker forming it again may, and no others
 * @property {SwitchTable[]} [tables]    the switch tables its jumps go through, read as data
 * @property {string} hash               of the decoded bytes, for the cache
 * @property {number} [hashHigh]         of one formed `once`: the hash as its words, the text
 * @property {number} [hashLow]          made of them when it is asked for (`region-hash.js`)
 * @property {{ start: number, bytes: Uint8Array }[]} [sources]  every byte forming read, as
 *                                       it read them: its blocks, and what it looked at past
 *                                       them -- a callee, a jump's target, a table
 *                                       (`sourcesOf`)
 * @property {(address: number) => number} [read]  of one read before the next is formed
 *                                       (`once`), in place of `sources`: what it was formed by
 * @property {{ words: Int32Array, count: number }} [spans]  and the bytes it read, each run's
 *                                       start and length
 * @property {number} [forming]  of such a one, which forming it is of: its record is the next
 *     one's too, so what is kept by a region asks this as well
 * @property {Map<string, number>} refused   opcode -> times a refusal cut a block
 * @property {[number, number][]} [bases]  the switch table bases forming took from `baseOf`,
 *                                       by register, which forming it again is told
 * @property {number[]} [stops]          the addresses forming was told not to take in
 *                                       (`stops`), and the code it left out for never having
 *                                       run (`ran`): what a region formed again is told
 * @property {true} [full]  a cap left code out of it
 * @property {true} [moved]  what its stops form may be another: code was taken after it was
 *                                       left out (`ran`), and in the order they take it a cap
 *                                       may be met; or left out where a cap had cut a block
 * @property {{ bits: 32 | 64 }} [mode]  formed without records: the decoder's, to decode a
 *                                       block's again (`recorded`)
 */

/** Exits that end a block and are not followed into another block of this region. */
const TERMINAL = new Set(['ret', 'indirect', 'call', 'trap', 'hlt', 'refused', 'fault']);

/** The blocks of a region, at most, unless forming says otherwise (the runtime's
 * `maxRegionBlocks`). */
export const REGION_BLOCKS = 128;
const REGION_BYTES = 8192;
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
/** @type {number[]} */
const NO_TARGETS = [];

/**
 * How a block ends (`Block`'s `exit`), every field there from its making: one added later gave
 * the exits as many shapes as orders, and one deleted for the next region made its object a
 * dictionary, looked up by name at each read and grown at each write.
 */
class Exit {
    /** Its own lists of one and two, once needed: a list set to no length gives its store up,
     * and a block after another made one anew. @type {number[] | undefined} */
    #one;
    /** @type {number[] | undefined} */
    #two;

    /** @param {number} [target] @param {number} [fallthrough] */
    goTo(target, fallthrough){
        if (target === undefined)
        {
            this.targets = NO_TARGETS;
        }
        else if (fallthrough === undefined)
        {
            (this.targets = this.#one ??= [0])[0] = target;
        }
        else
        {
            const targets = this.targets = this.#two ??= [0, 0];
            targets[0] = target;
            targets[1] = fallthrough;
        }
    }

    /** @param {number} next */
    constructor(next){
        /** @type {ExitKind} */
        this.kind = 'cut';
        /** Where it goes: a list of its own (`goTo`), or one longer or shared. @type {number[]} */
        this.targets = NO_TARGETS;
        this.next = next;
        this.backEdge = false;
        /** @type {import('./decode/decoder.js').Refusal | undefined} */
        this.refusal = undefined;
        /** @type {SwitchTable | undefined} */
        this.table = undefined;
        /** @type {boolean | undefined} */
        this.predicted = undefined;
        /** @type {Apart | undefined} */
        this.apart = undefined;
        /** @type {boolean | undefined} */
        this.quiet = undefined;
        /** @type {number[] | undefined} */
        this.cold = undefined;
    }
}

/** A block's exit while its instructions are decoded: every way its decoding ends sets
 * one of its own. */
const DECODING = Object.freeze(new Exit(0));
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
 * Leaf tests and forming must follow the same branches. A far error path can
 * stay outside the region unless the profile shows it runs often.
 *
 * @param {Block['exit']} exit  of the instruction @param {number} eip  the instruction's
 * @param {number} target @param {number} reach
 * @param {(eip: number, target: number) => boolean} [hot]
 */
const coldBranch = (exit, eip, target, reach, hot)=>reach > 0 && exit.kind === 'jcc'
    && Math.abs(target - eip) > reach && hot?.(eip, target) !== true;

/**
 * A callee must fit whole. Return the starts it needs room for or the
 * reason it stays apart. A call inside it may leave through the hash.
 *
 * @param {FormScratch} scratch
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
 * @param {List} [far]  given, the branches reaching past `coldReach` are put
 *     there (with their targets), hot or not: what another `hot` could answer otherwise
 * @returns {Apart | List}
 */
function isLeaf(scratch, decodeAt, target, translatable, calls = false, limits = LEAF_LIMITS,
    translates = undefined, wide = false, coldReach = 0, hot = undefined, far = undefined)
{
    const seen = scratch.seen;
    seen.length = 0;
    const work = scratch.work;
    work.length = 0;
    work.push(target);
    let bytes = 0;
    while (work.length > 0)
    {
        const start = work.at(--work.length);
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
            const exit = exitOf(decoded, eip, scratch.exit);
            if (exit === null)
            {
                continue;
            }
            if (exit.kind === 'jump' || exit.kind === 'jcc' || exit.kind === 'loop')
            {
                for (let i = 0; i < exit.targets.length; i++)
                {
                    const to = exit.targets[i];
                    if (coldBranch(exit, decoded.eip, to, coldReach))
                    {
                        far?.push(decoded.eip);
                        far?.push(to);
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
 * A fixed import slot predicts a leaf even before the runtime has sampled
 * the call. A store can replace its target, so the emitted call compares
 * the slot again before entering that leaf.
 *
 * @param {(address: number) => number} dword
 * @param {import('./decode/decoder.js').Instruction} call
 * @param {(target: number, calls: boolean) => List | Apart} leafOf
 * @param {boolean} wide
 * @returns {number | undefined} the target, if the slot predicts a leaf
 */
function slotCallee(dword, call, leafOf, wide){
    const operand = call.operands[0];
    if (operand.kind !== 'mem' || operand.size !== (wide ? 8 : 4) || (operand.base ?? -1) >= 0
        || (operand.index ?? -1) >= 0 || operand.segment === 4 || operand.segment === 5
        || operand.addressSize === 16 || wide && operand.addressSize !== 64)
    {
        return undefined;
    }
    // A long-mode slot, `call [rip + d]` as an import's call is, holds a
    // quadword: a callee past the window is none to form in.
    const slot = wide ? operand.disp ?? 0 : (operand.disp ?? 0) >>> 0;
    if (wide && (slot < 0 || slot > 2 ** 32 - 8 || dword(slot + 4) !== 0))
    {
        return undefined;
    }
    const target = dword(slot);
    return target !== 0 && typeof leafOf(target, false) !== 'string' ? target : undefined;
}

/**
 * The callees a call block may go to inside the region: a direct call's, or
 * a predicted indirect call's.
 *
 * @param {Block['exit']} exit
 */
export const calleesOf = exit=>(exit.kind === 'call' || exit.kind === 'indirect' && exit.predicted
    ? exit.targets : NO_TARGETS);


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
 * @param {(block: Block) => import('./decode/decoder.js').Instruction} [recordOf]  its one record
 */
export function emptyCode(blockAt, start, recordOf = block=>block.instructions[0]){
    let at = start;
    for (let jumps = 0; jumps < 4; jumps++)
    {
        const block = blockAt(at);
        if (block === undefined || instructionCount(block) !== 1)
        {
            return 0;
        }
        const instruction = recordOf(block);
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
 * A formed callee can return to several callers. Keep their order in
 * this block array because the x87 tracker takes the first top it sees.
 * @param {Region} region
 * @param {Pick<Map<number, number>, 'get' | 'has'>} [index]
 * @returns {ReturnsBy} by ret block start, its return addresses: good for the next few answers
 */
export function inlineReturns(region, index){
    const { blocks } = region;
    for (let k = 0; k < RETURNS_KEPT.length; k++)
    {
        if (RETURNS_KEPT[k].fits(blocks))
        {
            return RETURNS_KEPT[k];
        }
    }
    // The one answered longest ago.
    const kept = RETURNS_KEPT[returnsNext];
    returnsNext = (returnsNext + 1) % RETURNS_KEPT.length;
    openTables();
    try
    {
        kept.over(blocks, index ?? blockIndex(blocks));
    }
    finally
    {
        closeTables();
    }
    return kept;
}

/**
 * Of an array of blocks, by the start of each `ret` that callees formed in reach, the return
 * addresses it jumps to; with the blocks the array held then, as one written since answers anew.
 */
class Returns {
    /** @type {readonly Block[] | null} */
    blocks = null;
    /** @type {KeptList<Block>} */
    held = new KeptList();
    /** A `ret`'s start and one address it goes to, pair after pair. @type {KeptList<number>} */
    pairs = new KeptList();
    /** The starts, each once, and the addresses of each. @type {KeptList<number>} */
    starts = new KeptList();
    /** @type {KeptList<number[]>} */
    to = new KeptList();
    /** @type {ListsByLength<number>} */
    lists = new ListsByLength();

    /** @param {number} start @returns {number[] | undefined} */
    get(start){
        const at = this.starts.length === 0 ? -1 : this.at(start);
        return at < 0 ? undefined : this.to.items[at];
    }

    /** @param {number} start */
    at(start){
        for (let i = 0; i < this.starts.length; i++)
        {
            if (this.starts.items[i] === start)
            {
                return i;
            }
        }
        return -1;
    }

    /** @param {readonly Block[]} blocks */
    fits(blocks){
        const { held } = this;
        let same = this.blocks === blocks && held.length === blocks.length;
        for (let i = 0; same && i < blocks.length; i++)
        {
            same = blocks[i] === held.items[i];
        }
        return same;
    }

    /** @param {Block[]} blocks @param {Pick<Map<number, number>, 'get' | 'has'>} index */
    over(blocks, index){
        this.held.clear();
        this.pairs.length = this.starts.length = this.to.length = 0;
        this.lists.clear();
        this.blocks = null;
        findReturns(blocks, index, this);
        this.group();
        for (let i = 0; i < blocks.length; i++)
        {
            this.held.push(blocks[i]);
        }
        this.blocks = blocks;
    }

    /** A `ret` and one address it goes to. @param {number} start @param {number} next */
    add(start, next){
        const { pairs } = this;
        for (let i = 0; i < pairs.length; i += 2)
        {
            if (pairs.items[i] === start && pairs.items[i + 1] === next)
            {
                return;
            }
        }
        pairs.push(start);
        pairs.push(next);
        this.at(start) < 0 && this.starts.push(start);
    }

    /** The addresses of each start, in the order they were found. */
    group(){
        const { pairs, starts, to, lists } = this;
        for (let k = 0; k < starts.length; k++)
        {
            let count = 0;
            for (let i = 0; i < pairs.length; i += 2)
            {
                count += pairs.items[i] === starts.items[k] ? 1 : 0;
            }
            const list = lists.take(count);
            for (let i = pairs.length - 2; i >= 0; i -= 2)
            {
                if (pairs.items[i] === starts.items[k])
                {
                    list[--count] = pairs.items[i + 1];
                }
            }
            to.push(list);
        }
    }
}

/** Those `inlineReturns` answered last, twice what a region asks for: its own order's and its
 * emitting order's. */
const RETURNS_KEPT = [new Returns(), new Returns(), new Returns(), new Returns()];
let returnsNext = 0;

/** An array of blocks given to another region (`Lent`): with its blocks used again as well, what
 * was kept of the last one would answer for it. @param {readonly Block[]} blocks */
function forgetReturns(blocks){
    for (let k = 0; k < RETURNS_KEPT.length; k++)
    {
        if (RETURNS_KEPT[k].blocks === blocks)
        {
            RETURNS_KEPT[k].blocks = null;
        }
    }
}

/**
 * By block start, its index: made once for an array of blocks, the last two kept
 * (`inlineReturns`), as the region's analyses each looked blocks up by start. Read only,
 * and good for the translation it is made in, which a scope of tables is open for.
 *
 * @param {readonly Block[]} blocks
 * @returns {BlockIndex}
 */
export function blockIndex(blocks){
    for (let k = 0; k < INDEXES_KEPT.length; k++)
    {
        const kept = INDEXES_KEPT[k];
        if (kept?.fits(blocks))
        {
            return kept;
        }
    }
    if (indexed !== workspaceTranslation())
    {
        // Those of the translation before are of tables that are gone: used again.
        indexed = workspaceTranslation();
        indexes = 0;
    }
    INDEXES_KEPT[0] = INDEXES_KEPT[1];
    const index = (indexes < INDEXES.length ? INDEXES[indexes] : new BlockIndex()).over(blocks);
    if (indexes < INDEXES_MOST)
    {
        INDEXES[indexes++] = index;
    }
    INDEXES_KEPT[1] = index;
    return index;
}

/** The indexes made in the translation `indexed`, the first `indexes` of them.
 * @type {BlockIndex[]} */
const INDEXES = [];
const INDEXES_MOST = 16;
let indexes = 0;
let indexed = -1;

/** `blockIndex`'s last two. @type {(BlockIndex | null)[]} */
const INDEXES_KEPT = [null, null];
atWorkspaceEnd(()=>{
    INDEXES_KEPT.fill(null);
    INDEXES.length = indexes = 0;
});

/** What `blockIndex` answers: a block's place by its start, the last of equal starts. */
export class BlockIndex {
    /** @type {readonly Block[]} */
    blocks = NO_BLOCKS;
    translation = -1;
    mask = 0;
    /** The first block of each bucket + 1, then by block the next of its bucket + 1. */
    rows = NO_ROWS;

    /** @param {readonly Block[]} blocks */
    over(blocks){
        this.blocks = blocks;
        this.translation = workspaceTranslation();
        const count = blocks.length;
        this.mask = 2 ** Math.ceil(Math.log2(2 * count + 1)) - 1;
        this.rows = lastingI32Table(this.mask + 1 + count).fill(0);
        for (let i = 0; i < count; i++)
        {
            const bucket = this.bucket(blocks[i].start);
            this.rows[this.mask + 1 + i] = this.rows[bucket];
            this.rows[bucket] = i + 1;
        }
        return this;
    }

    /** A copy of a block (`sited`) differs from it past the low half alone.
     * @param {number} start @returns {number} */
    bucket(start){
        return Math.imul(start ^ Math.floor(start / SITE), 0x9e3779b1) >>> 12 & this.mask;
    }

    /** @param {number} start @returns {number | undefined} */
    get(start){
        const { blocks, rows, mask } = this;
        for (let at = rows[this.bucket(start)]; at > 0; at = rows[mask + at])
        {
            if (blocks[at - 1].start === start)
            {
                return at - 1;
            }
        }
        return undefined;
    }

    /** @param {number} start */
    has(start){
        return this.get(start) !== undefined;
    }

    /**
     * Whether it is still the array's: one written since it was made is indexed anew.
     * @param {readonly Block[]} blocks
     */
    fits(blocks){
        if (this.blocks !== blocks || this.translation !== workspaceTranslation()
            || this.rows.length - this.mask - 1 !== blocks.length)
        {
            return false;
        }
        for (let i = 0; i < blocks.length; i++)
        {
            if (this.get(blocks[i].start) !== i)
            {
                return false;
            }
        }
        return true;
    }
}

/** @param {readonly Block[]} blocks @param {Pick<Map<number, number>, 'get' | 'has'>} index
 * @param {Returns} out */
function findReturns(blocks, index, out){
    /** By block, the caller (its index + 1) whose callees' walk reached it last. */
    const seen = i32Table(blocks.length);
    const work = i32Table(blocks.length);
    for (let caller = 0; caller < blocks.length; caller++)
    {
        const { next } = blocks[caller].exit;
        let left = index.has(next)
            ? queueBlocks(calleesOf(blocks[caller].exit), index, seen, caller + 1, work, 0) : 0;
        while (left > 0)
        {
            const { start, exit } = blocks[work[--left]];
            const { kind } = exit;
            if (kind === 'ret')
            {
                out.add(start, next);
                continue;
            }
            const goes = kind === 'fallthrough' || kind === 'jump' || kind === 'jcc'
                || kind === 'loop';
            if (goes)
            {
                left = queueBlocks(exit.targets, index, seen, caller + 1, work, left);
            }
            if (goes ? kind !== 'jump' : calleesOf(exit).length > 0)
            {
                // Past the branch, or where a callee of the callee comes back.
                WAY[0] = exit.next;
                left = queueBlocks(WAY, index, seen, caller + 1, work, left);
            }
        }
    }
}

/**
 * Puts the blocks at `starts` that `mark` has not been at on the walk's list.
 * @param {number[]} starts @param {Pick<Map<number, number>, 'get'>} index
 * @param {Int32Array} seen @param {number} mark @param {Int32Array} work @param {number} left
 * @returns {number}  how many are on it
 */
function queueBlocks(starts, index, seen, mark, work, left){
    for (let k = 0; k < starts.length; k++)
    {
        const at = index.get(starts[k]) ?? -1;
        if (at >= 0 && seen[at] !== mark)
        {
            seen[at] = mark;
            work[left++] = at;
        }
    }
    return left;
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
 * it: the callee's blocks as its own branches reach them (`Siting.bodyOf`),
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
    openTables();
    try
    {
        return SITING.shares(region) ? SITING.copied(region, room) : region;
    }
    finally
    {
        SITING.release();
        closeTables();
    }
}

/** @type {Block[]} */
const NO_BLOCKS = [];

/** What `sited` works with, in tables: a block is its index in the region. */
class Siting {
    blocks = NO_BLOCKS;
    /** By start, a block's index. @type {BlockIndex | null} */
    index = null;
    /** By block, the calls still sharing the callee it starts. */
    sharing = NO_ROWS;
    /** By block, how many blocks the innermost loop that holds it has; 0 outside one. */
    looped = NO_ROWS;
    /** By callee, its body as a set of blocks, `words` each; made when first asked for. */
    bodies = NO_ROWS;
    /** By block, its row in `bodies` + 1, negative until it is made. */
    row = NO_ROWS;
    words = 0;
    work = NO_ROWS;
    /** The callees a copy is looked at under (`parts`). */
    above = NO_ROWS;
    /** The blocks of the copy `parts` counted last. */
    size = 0;
    copies = 0;

    release(){
        this.blocks = NO_BLOCKS;
        this.index = null;
        this.sharing = this.looped = this.bodies = this.row = this.work = this.above = NO_ROWS;
    }

    /** A callee of a call that returns to a block of the region: its block, or -1.
     * @param {Block} block @param {number} k */
    calleeOf({ exit }, k){
        const { index } = this;
        return index?.has(exit.next) ? index.get(calleesOf(exit)[k]) ?? -1 : -1;
    }

    /** Counts the calls of each callee, and answers whether one has several.
     * @param {Region} region */
    shares(region){
        const { blocks } = region;
        this.blocks = blocks;
        this.index = blockIndex(blocks);
        this.sharing = i32Table(blocks.length);
        let shared = false;
        for (let s = 0; s < blocks.length; s++)
        {
            for (let k = 0; k < calleesOf(blocks[s].exit).length; k++)
            {
                const callee = this.calleeOf(blocks[s], k);
                if (callee >= 0)
                {
                    shared = ++this.sharing[callee] > 1 || shared;
                }
            }
        }
        return shared;
    }

    /** Where a callee's body lies in `bodies`. @param {number} callee */
    bodyOf(callee){
        const { row, bodies, words, work, blocks, index } = this;
        if (row[callee] > 0)
        {
            return (row[callee] - 1) * words;
        }
        row[callee] = -row[callee];
        const at = (row[callee] - 1) * words;
        let left = 0;
        /** Each block is queued once, as it joins the body. */
        bodies[at + (callee >> 5)] |= 1 << callee;
        work[left++] = callee;
        while (left > 0)
        {
            const ways = waysOn(blocks[work[--left]], WAY);
            for (let k = 0; k < ways.length; k++)
            {
                const to = index?.get(ways[k]) ?? -1;
                if (to >= 0 && !(bodies[at + (to >> 5)] & 1 << to))
                {
                    bodies[at + (to >> 5)] |= 1 << to;
                    work[left++] = to;
                }
            }
        }
        return at;
    }

    /** @param {number} body @param {number} block */
    holds(body, block){
        return (this.bodies[body + (block >> 5)] & 1 << block) !== 0;
    }

    /** @param {Region} region @param {number} room */
    copied(region, room){
        const count = region.blocks.length;
        this.looped = innermostLoops(region.blocks, blockIndex(region.blocks));
        this.row = i32Table(count);
        let callees = 0;
        for (let i = 0; i < count; i++)
        {
            this.row[i] = this.sharing[i] > 0 ? -(++callees) : 0;
        }
        this.words = count + 31 >> 5;
        this.bodies = i32Table(callees * this.words);
        this.work = i32Table(count);
        this.above = i32Table(callees + 1);
        this.reach();
        const { looped, sharing } = this;
        // The tightest loops' calls first, equally tight ones in block order.
        const sites = i32Table(count);
        let chosen = 0;
        for (let i = 0; i < count; i++)
        {
            if (looped[i] > 0 && calleesOf(region.blocks[i].exit).length > 0)
            {
                let at = chosen++;
                for (; at > 0 && looped[sites[at - 1]] > looped[i]; at--)
                {
                    sites[at] = sites[at - 1];
                }
                sites[at] = i;
            }
        }
        /** @type {Block[] | null} */
        let blocks = null;
        this.copies = 0;
        for (let s = 0; s < chosen; s++)
        {
            const site = region.blocks[sites[s]];
            /** @type {number[] | null} */
            let targets = null;
            for (let k = 0; k < calleesOf(site.exit).length; k++)
            {
                const callee = this.calleeOf(site, k);
                // The only call of it, or the last without a copy: the callee's own blocks.
                if (callee < 0 || sharing[callee] === 1
                    || this.holds(this.bodyOf(callee), sites[s]))
                {
                    continue;
                }
                this.size = 0;
                const parts = this.parts(region.entry, callee, 0);
                if (parts < 0 || this.size > room || this.copies + parts > SITES)
                {
                    continue;
                }
                room -= this.size;
                sharing[callee]--;
                targets ??= site.exit.targets.slice();
                blocks ??= region.blocks.slice();
                targets[targets.indexOf(region.blocks[callee].start)] = this.copy(callee, blocks);
            }
            if (targets !== null && blocks !== null)
            {
                blocks[sites[s]] = { ...site, exit: { ...site.exit, targets } };
            }
        }
        return blocks === null ? region : withBlocks(region, blocks);
    }

    /** A callee only a call in a loop goes to runs in that loop, its own calls with it. */
    reach(){
        const { blocks, looped, sharing } = this;
        for (let changed = true; changed;)
        {
            changed = false;
            for (let at = 0; at < blocks.length; at++)
            {
                const size = looped[at];
                const calls = size > 0 ? calleesOf(blocks[at].exit).length : 0;
                for (let k = 0; k < calls; k++)
                {
                    const callee = this.calleeOf(blocks[at], k);
                    if (callee < 0 || sharing[callee] !== 1)
                    {
                        continue;
                    }
                    const body = this.bodyOf(callee);
                    for (let b = 0; b < blocks.length; b++)
                    {
                        if (this.holds(body, b) && (looped[b] === 0 || looped[b] > size))
                        {
                            looped[b] = size;
                            changed = true;
                        }
                    }
                }
            }
        }
    }

    /**
     * How many callees a copy of `callee` is made of, itself among them, their blocks added
     * to `size`: -1 where it may have none.
     *
     * @param {number} entry @param {number} callee
     * @param {number} deep  how many callees it is copied under (`above`)
     * @returns {number}
     */
    parts(entry, callee, deep){
        const { blocks, above } = this;
        const body = this.bodyOf(callee);
        let out = 1;
        above[deep] = callee;
        for (let b = 0; b < blocks.length; b++)
        {
            if (!this.holds(body, b))
            {
                continue;
            }
            const block = blocks[b];
            if (block.start === entry || block.exit.table !== undefined)
            {
                return -1;
            }
            this.size++;
            for (let k = 0; k < calleesOf(block.exit).length; k++)
            {
                const inner = this.calleeOf(block, k);
                if (inner < 0)
                {
                    continue;
                }
                // A callee it is under, itself at last, would hold a copy of itself.
                let under = this.holds(body, inner);
                for (let a = 0; a < deep && !under; a++)
                {
                    under = above[a] === inner;
                }
                const more = under ? -1 : this.parts(entry, inner, deep + 1);
                if (more < 0)
                {
                    return -1;
                }
                out += more;
            }
        }
        return out;
    }

    /**
     * A copy of `callee`, with its callees' in turn (`parts` allowed them), onto `into`.
     *
     * @param {number} callee @param {Block[]} into
     * @returns {number} the key of its first block
     */
    copy(callee, into){
        const { blocks } = this;
        const shift = ++this.copies * SITE;
        const body = this.bodyOf(callee);
        for (let b = 0; b < blocks.length; b++)
        {
            if (!this.holds(body, b))
            {
                continue;
            }
            const block = blocks[b];
            const targets = block.exit.targets.slice();
            for (let k = 0; k < targets.length; k++)
            {
                const inner = k < calleesOf(block.exit).length ? this.calleeOf(block, k) : -1;
                targets[k] = inner >= 0 ? this.copy(inner, into)
                    : this.keyed(targets[k], body, shift);
            }
            into.push({ ...block, start: block.start + shift, end: block.end + shift,
                exit: { ...block.exit, next: this.keyed(block.exit.next, body, shift), targets } });
        }
        return blocks[callee].start + shift;
    }

    /** An address as the copy of the body at `body` names it.
     * @param {number} address @param {number} body @param {number} shift */
    keyed(address, body, shift){
        const at = this.index?.get(address) ?? -1;
        return at >= 0 && this.holds(body, at) ? address + shift : address;
    }
}

/**
 * By block, how many blocks the innermost loop of its function's own holds, 0 outside
 * one. A loop is blocks that come back to one another by the branches and past a call or a
 * trap, never through a callee formed in; the loops inside it are those of its blocks less
 * its head, the lowest one entered from outside it, else its lowest.
 *
 * @param {Block[]} blocks @param {Pick<Map<number, number>, 'get'>} index
 * @returns {Int32Array}
 */
function innermostLoops(blocks, index){
    const count = blocks.length;
    const out = i32Table(count);
    const first = i32Table(count + 1);
    for (let i = 0; i < count; i++)
    {
        first[i + 1] = first[i] + waysOn(blocks[i], WAY).length;
    }
    const to = i32Table(first[count]);
    for (let i = 0; i < count; i++)
    {
        const ways = waysOn(blocks[i], WAY);
        for (let k = 0; k < ways.length; k++)
        {
            to[first[i] + k] = index.get(ways[k]) ?? -1;
        }
    }
    // Sets of blocks still to look into are ranges of `member`: a loop's lies where the
    // set it was found in lay, less its head. `among` names the range a block is in.
    const member = i32Table(count);
    const among = i32Table(count);
    const found = i32Table(count);
    const ranges = i32Table(2 * (count + 1));
    const graph = { first, to, among, order: i32Table(count), low: i32Table(count),
        cursor: i32Table(count), parent: i32Table(count), stack: i32Table(count) };
    for (let i = 0; i < count; i++)
    {
        member[i] = i;
    }
    ranges[1] = count;
    for (let left = 1, id = 1; left > 0; id++)
    {
        left--;
        const start = ranges[2 * left];
        const end = ranges[2 * left + 1];
        for (let k = start; k < end; k++)
        {
            among[member[k]] = id;
            graph.order[member[k]] = 0;
        }
        const old = left;
        left = components(graph, id, member, start, end, found, ranges, left);
        for (let k = start; k < end; k++)
        {
            member[k] = found[k];
        }
        for (let l = old; l < left; l++)
        {
            ranges[2 * l + 1] = withoutHead(blocks, graph, member, ranges[2 * l],
                ranges[2 * l + 1], out);
        }
    }
    return out;
}

/** @typedef {{ first: Int32Array, to: Int32Array, among: Int32Array, order: Int32Array,
 *     low: Int32Array, cursor: Int32Array, parent: Int32Array, stack: Int32Array }} Ways */

/**
 * Notes a loop's size for each of its blocks and puts its head last among them.
 *
 * @param {Block[]} blocks @param {Ways} graph @param {Int32Array} member
 * @param {number} start @param {number} end  the loop's blocks in `member`
 * @param {Int32Array} out
 * @returns {number}  where its blocks end without the head
 */
function withoutHead(blocks, { first, to, order }, member, start, end, out){
    // `order` tells the loop's blocks apart until the next components are looked for.
    for (let k = start; k < end; k++)
    {
        out[member[k]] = end - start;
        order[member[k]] = -1;
    }
    for (let from = 0; from < blocks.length; from++)
    {
        for (let w = first[from]; order[from] >= 0 && w < first[from + 1]; w++)
        {
            if (to[w] >= 0 && order[to[w]] < 0)
            {
                order[to[w]] = -2;
            }
        }
    }
    let head = start;
    for (let k = start + 1; k < end; k++)
    {
        const at = member[k], best = member[head];
        if (order[at] < order[best]
            || order[at] === order[best] && blocks[at].start < blocks[best].start)
        {
            head = k;
        }
    }
    for (let k = start; k < end; k++)
    {
        order[member[k]] = 0;
    }
    const last = member[end - 1];
    member[end - 1] = member[head];
    member[head] = last;
    return end - 1;
}

/**
 * The strongly connected components of a set of blocks that are loops: of
 * more than one block, or one block that goes to itself (Tarjan's, its
 * recursion in `parent` and `cursor`).
 *
 * @param {Ways} graph @param {number} id  the set in `among`, its blocks' `order` 0
 * @param {Int32Array} member @param {number} start @param {number} end  the set in `member`
 * @param {Int32Array} found  the loops' blocks, from `start`
 * @param {Int32Array} ranges @param {number} loops  each loop's range of `found`, from here
 * @returns {number}  the ranges there are now
 */
function components({ first, to, among, order, low, cursor, parent, stack }, id, member, start,
    end, found, ranges, loops)
{
    let count = 0;
    let open = 0;
    let put = start;
    for (let k = start; k < end; k++)
    {
        let at = order[member[k]] === 0 ? member[k] : -1;
        if (at >= 0)
        {
            parent[at] = -1;
        }
        while (at >= 0)
        {
            if (order[at] === 0)
            {
                order[at] = low[at] = ++count;
                cursor[at] = first[at];
                stack[open++] = at;
            }
            if (cursor[at] < first[at + 1])
            {
                const next = to[cursor[at]++];
                if (next >= 0 && among[next] === id)
                {
                    if (order[next] === 0)
                    {
                        parent[next] = at;
                        at = next;
                    }
                    else
                    {
                        low[at] = Math.min(low[at], order[next]);
                    }
                }
                continue;
            }
            const back = parent[at];
            if (low[at] === order[at])
            {
                const from = put;
                for (let one = -1; one !== at;)
                {
                    one = stack[--open];
                    found[put++] = one;
                    // In a component of its own, no way into it leads back.
                    among[one] = 0;
                }
                if (put - from > 1 || goesTo(first, to, at, at))
                {
                    ranges[2 * loops] = from;
                    ranges[2 * loops++ + 1] = put;
                }
            }
            if (back >= 0)
            {
                low[back] = Math.min(low[back], low[at]);
            }
            at = back;
        }
    }
    return loops;
}

/** @param {Int32Array} first @param {Int32Array} to @param {number} from @param {number} at */
function goesTo(first, to, from, at){
    for (let w = first[from]; w < first[from + 1]; w++)
    {
        if (to[w] === at)
        {
            return true;
        }
    }
    return false;
}

/** Room for the way `waysOn` answers past a call. @type {number[]} */
const WAY = [0];

/**
 * Where a block goes on in its own function: its branches' targets, a
 * switch's cases, and past a call or a trap where that comes back.
 *
 * @param {Block} block
 * @param {number[]} [scratch]  room for the continuation of a call or trap
 * @returns {number[]}  borrowed until the next use of scratch
 */
export function waysOn(block, scratch){
    const { kind, targets, next, table } = block.exit;
    // Conditional branches and fall-throughs already name next in their targets.
    if (kind === 'fallthrough' || kind === 'jcc' || kind === 'loop' || kind === 'jump'
        || kind === 'indirect' && table !== undefined)
    {
        return targets;
    }
    if (kind === 'trap' || kind === 'call' || endsInCall(block))
    {
        const way = scratch ?? [];
        way[0] = next;
        return way;
    }
    return NO_TARGETS;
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

/** Only unrelated register writes can intervene between a bound and its use.
 * @param {Block['instructions']} code @param {number} start
 * @param {number} [first] @param {number} [second] */
function preserves(code, start, first, second){
    for (let i = start; i < code.length - 1; i++)
    {
        const one = code[i];
        const dest = one.operands[0];
        if (!PLAIN_WRITES.has(one.op) || dest?.kind !== 'reg'
            || dest.reg === first || dest.reg === second
            || one.op === 'imul' && one.operands.length === 1)
        {
            return false;
        }
    }
    return true;
}

/** The registers an index may be tested in. @type {import('./decode/decoder.js').Operand[]} */
const TESTED = Array.from({ length: 8 }, (_, reg)=>({ kind: 'reg', size: 4, reg }));

/** A jump's table as memory holds it. @param {(address: number) => number} read
 * @param {Looks} looks @param {import('./decode/decoder.js').Operand} operand  the jump's
 * @param {number} count */
function tableAt(read, looks, operand, count){
    const address = (operand.disp ?? 0) >>> 0;
    const table = looks.table(/** @type {number} */ (operand.index), address, count);
    for (let i = 0; i < count; i++)
    {
        const entry = address + i * 4;
        table.entries[i] = (read(entry) | read(entry + 1) << 8 | read(entry + 2) << 16
            | read(entry + 3) << 24) >>> 0;
    }
    return table;
}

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
 * @param {KeptList<Block>} blocks @param {Looks} looks
 * @param {number} [most]  entries a table may have
 * @returns {SwitchTable | null}
 */
function switchTable(read, block, blocks, looks, most = SWITCH_ENTRIES){
    const instructions = looks.records(block);
    const jump = instructions[instructions.length - 1];
    const operand = jump.operands[0];
    if (jump.op !== 'jmp' || operand.kind !== 'mem' || operand.size !== 4
        || (operand.base ?? -1) >= 0 || (operand.index ?? -1) < 0 || operand.scale !== 4
        || operand.addressSize === 16 || operand.segment === 4 || operand.segment === 5)
    {
        return null;
    }
    const index = /** @type {number} */ (operand.index);
    // A switch on a value masked to its low bits (`x & 15`, `x % 16` unsigned)
    // has every case in its table and no bound test: the `and` in the jump's
    // own block bounds the index on every way in.
    for (let at = instructions.length - 2; at >= 0; at--)
    {
        const one = instructions[at];
        const into = one.operands[0], by = one.operands[1];
        if (one.op === 'and' && into?.kind === 'reg' && into.size === 4 && into.reg === index
            && by?.kind === 'imm')
        {
            const count = (/** @type {number} */ (by.value) >>> 0) + 1;
            return count <= most ? tableAt(read, looks, operand, count) : null;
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
    let tested = TESTED[index];
    const load = instructions[0];
    const into = load.operands[0], from = load.operands[1];
    const loads = instructions.length > 1 && load.op === 'mov' && into.kind === 'reg'
        && into.size === 4 && into.reg === index && from.kind === 'mem';
    if (loads)
    {
        tested = from;
    }
    if (!preserves(instructions, loads ? 1 : 0, index))
    {
        return null;
    }
    const held = tested.kind === 'reg' ? index : tested.base;
    for (let k = 0; k < blocks.length; k++)
    {
        const guard = blocks.items[k];
        const { kind, targets, next } = guard.exit;
        // Its records looked at only where its branch may bound the jump's index.
        if (kind !== 'jcc' || next !== block.start && targets[0] !== block.start)
        {
            continue;
        }
        const looked = looks.records(guard);
        const branch = looked[looked.length - 1];
        const bounding = (branch.op === 'ja' || branch.op === 'jae') && next === block.start
            || (branch.op === 'jbe' || branch.op === 'jb') && targets[0] === block.start;
        if (!bounding)
        {
            continue;
        }
        let at = looked.length - 2;
        while (at >= 0 && flagsWritten(looked[at]) === 0)
        {
            at--;
        }
        const compare = looked[at];
        if (compare?.op !== 'cmp' || compare.operands[1].kind !== 'imm'
            || !sameOperand(compare.operands[0], tested))
        {
            continue;
        }
        if (!preserves(looked, at + 1, held, tested.index))
        {
            continue;
        }
        const bound = /** @type {number} */ (compare.operands[1].value) >>> 0;
        const count = branch.op === 'ja' || branch.op === 'jbe' ? bound + 1 : bound;
        if (count === 0 || count > most)
        {
            continue;
        }
        return tableAt(read, looks, operand, count);
    }
    return null;
}

/** What regions formed over the same bytes share. @typedef {LeafNotes} FormShared */

const NO_PAGES = new PageSet();
/** @type {{ callTargets?: Map<number, number[]>, stops?: number[],
 *     baseOf?: (reg: number) => number | null }} */
const NO_FORMATION = Object.freeze({});

/** A start gets a row only when a block or a whole callee has room for it. */
const BLOCK_LIMIT = REGION_BLOCKS + PREDICTED_ROOM.blocks;
const INSTRUCTION_LIMIT = REGION_BYTES + PREDICTED_ROOM.bytes;
const BUCKET = 0, LINK = 1, BLOCK = 2, FLAGS = 3, LOW = 4, HIGH = 5, STRIDE = 6;
const HELD = 1, PROMISED = 2, FELL = 4;
/** What `goesOn` notes of a block: of the entry's own function, its ways looked at, on a way back
 * to the entry, with a way on that waits. */
const OWN = 8, SEEN = 16, BACK = 32, LEAVES = 64;

/**
 * A guest address's upper word, 0 but for a 64-bit one past 4 GiB. Forming's tables hold an
 * address as two words, not as a double: code V8 has not optimised yet makes an object of each
 * double it reads, and a byte of code read was three of them.
 * @param {number} address
 */
const highOf = address=>(address >>> 0 === address ? 0 : Math.floor(address / 2 ** 32));

/** The address of two words. @param {number} high @param {number} low */
const addressOf = (high, low)=>(high === 0 ? low >>> 0 : high * 2 ** 32 + (low >>> 0));

/** Takes an item out where it is one, with no list of what went, as `splice` answers.
 * @param {number[]} list @param {number} at */
function dropAt(list, at){
    if (at < 0)
    {
        return;
    }
    for (let i = at + 1; i < list.length; i++)
    {
        list[i - 1] = list[i];
    }
    list.length--;
}

class Starts {
    rows = NO_ROWS;
    end = STRIDE;

    reset(){
        this.rows = i32Table((BLOCK_LIMIT + 1) * STRIDE);
        this.end = STRIDE;
    }

    /** @param {number} address */
    bucket(address){
        return ((Math.imul(address, 0x9e3779b1) >>> 12) % BLOCK_LIMIT) * STRIDE + BUCKET;
    }

    /** @param {number} address */
    find(address){
        const rows = this.rows;
        const low = address | 0;
        const high = highOf(address);
        for (let at = rows[this.bucket(address)]; at; at = rows[at + LINK])
        {
            if (rows[at + LOW] === low && rows[at + HIGH] === high)
            {
                return at;
            }
        }
        return 0;
    }

    /** Where the flags of the block at an address are. @param {number} address */
    flagsOf(address){
        return this.find(address) + FLAGS;
    }

    /** @param {number} address */
    row(address){
        const found = this.find(address);
        if (found)
        {
            return found;
        }
        const at = this.end;
        this.end += STRIDE;
        this.rows[at + LOW] = address;
        this.rows[at + HIGH] = highOf(address);
        const bucket = this.bucket(address);
        this.rows[at + LINK] = this.rows[bucket];
        this.rows[bucket] = at;
        return at;
    }
}

/** @type {Int32Array} */
const NO_ROWS = new Int32Array(0);
const SITING = new Siting();

/** One leaf probe at a time, including calls inside it. */
class List {
    /** @param {number} capacity */
    constructor(capacity){
        this.capacity = capacity;
    }

    /** Two words each. */
    data = NO_ROWS;
    length = 0;

    reset(){
        this.data = NO_ROWS;
        this.length = 0;
    }

    /** @param {number} value */
    push(value){
        if (!this.data.length)
        {
            this.data = i32Room(2 * this.capacity);
        }
        this.data[2 * this.length] = highOf(value);
        this.data[2 * this.length++ + 1] = value;
    }

    /** @param {number} index */
    at(index){
        return addressOf(this.data[2 * index], this.data[2 * index + 1]);
    }

    /** @param {number} value */
    includes(value){
        const low = value | 0;
        const high = highOf(value);
        for (let i = 0; i < this.length; i++)
        {
            if (this.data[2 * i + 1] === low && this.data[2 * i] === high)
            {
                return true;
            }
        }
        return false;
    }
}

/** A run of bytes read: where it starts, always below 4 GiB, and its length. */
const SPAN_START = 0, SPAN_LENGTH = 1, SPAN = 2;

class FormScratch {
    // Each block pops one start and pushes at most two. A far edge keeps both ends.
    work = new List(LEAF_BLOCKS + 1);
    seen = new List(LEAF_BLOCKS);
    far = new List(4 * LEAF_BLOCKS);
    /** The blocks of a leaf another region tested. */
    told = new List(LEAF_BLOCKS);
    exit = new Exit(0);
    starts = NO_ROWS;
    marks = NO_MARKS;
    spans = NO_ROWS;
    sorted = NO_ROWS;
    /** The ways out of the entry's function that are no blocks (`goesOn`). @type {number[]} */
    ends = [];

    reset(){
        this.work.reset();
        this.seen.reset();
        this.far.reset();
        this.told.reset();
        this.ends.length = 0;
        this.starts = this.spans = this.sorted = NO_ROWS;
        this.marks = NO_MARKS;
    }
}

/** @type {Uint16Array} */
const NO_MARKS = new Uint16Array(0);

/** @type {WeakMap<import('./decode/decoder.js').DecodeWorkspace, Block[]>} */
const WORKER_BLOCKS = new WeakMap();

/** A `read` and a `translatable` no forming was given. */
const NOWHERE = ()=>0;
/**
 * What a region read before the next is formed (`once`) is made in: the next one's too.
 */
/** Lists of a region that outlives the next: each made for it.
 * @type {{ take(length: number): any[] }} */
const MADE = { take: length=>new Array(length) };
/** @type {Pick<RegionLists, 'switches'> & Record<'blocks' | 'tables' | 'numbers', typeof MADE>} */
const MADE_LISTS = { blocks: MADE, tables: MADE, numbers: MADE,
    switches: new Records(()=>({ index: 0, address: 0, entries: NO_TARGETS })) };

/** The lists of a region read before the next, which takes them again. */
class RegionLists {
    /** @type {ListsByLength<Block>} */
    blocks = new ListsByLength();
    /** @type {ListsByLength<SwitchTable>} */
    tables = new ListsByLength();
    /** @type {ListsByLength<number>} */
    numbers = new ListsByLength();
    /** @type {Records<SwitchTable>} */
    switches = new Records(()=>({ index: 0, address: 0, entries: NO_TARGETS,
        entrySize: undefined, before: undefined }));

    clear(){
        this.blocks.clear();
        this.tables.clear();
        this.numbers.clear();
        this.switches.count = 0;
    }
}

/** A region's tables with one more, unless it was the last. @param {SwitchTable[]} tables
 * @param {SwitchTable} table @param {typeof MADE_LISTS} lists */
function withTable(tables, table, lists){
    if (tables.at(-1) === table)
    {
        return tables;
    }
    const more = lists.tables.take(tables.length + 1);
    for (let i = 0; i < tables.length; i++)
    {
        more[i] = tables[i];
    }
    more[tables.length] = table;
    return more;
}

/** @param {number[]} entries @param {typeof MADE} numbers
 * @returns {number[]}  each of them once, in their order */
function eachOnce(entries, numbers){
    let count = 0;
    for (let i = 0; i < entries.length; i++)
    {
        count += entries.indexOf(entries[i]) === i ? 1 : 0;
    }
    const once = numbers.take(count);
    for (let i = 0, k = 0; k < count; i++)
    {
        if (entries.indexOf(entries[i]) === i)
        {
            once[k++] = entries[i];
        }
    }
    return once;
}

class Lent {
    pages = new PageSet();
    touched = new PageSet();
    granted = new PageSet();
    /** Its lists by length: its blocks, its tables, their entries and the ways through them. */
    lists = new RegionLists();
    spans = { words: new Int32Array(64), count: 0 };
    starts = new Int32Array(512);
    marks = new Uint16Array(512);
    notes = new Notes(NO_ROWS, NO_MARKS);
    /** @type {Region & Pick<import('./runtime/summary.js').SummedRegion, 'made' | 'madeTop'>} */
    region = { entry: 0, blocks: NO_BLOCKS, entries: NO_TARGETS, bytes: 0, pages: this.pages,
        reads: this.touched, formable: this.granted, tables: NO_TABLES, hashHigh: 0, hashLow: 0,
        get hash(){ return hashText(/** @type {number} */ (this.hashHigh),
            /** @type {number} */ (this.hashLow)); },
        sources: undefined, refused: NO_REFUSED, spans: undefined, read: undefined,
        stops: undefined, full: undefined, moved: undefined, bases: undefined, mode: undefined,
        forming: 0, made: undefined, madeTop: undefined };

    /** The notes of the region about to be formed, put where forming works (`keepNotes` after).
     * @param {Int32Array} starts @param {Uint16Array} marks */
    begin(starts, marks){
        const { notes } = this;
        notes.starts = starts;
        notes.marks = marks;
        notes.count = 0;
        return notes;
    }

    /** @param {Int32Array} words @param {number} count */
    keepSpans(words, count){
        if (count > this.spans.words.length)
        {
            this.spans.words = new Int32Array(2 * count);
        }
        for (let i = 0; i < count; i++)
        {
            this.spans.words[i] = words[i];
        }
        this.spans.count = count;
        return this.spans;
    }

    /** @param {Notes} notes */
    keepNotes(notes){
        if (notes.count > this.starts.length)
        {
            this.starts = new Int32Array(2 * notes.count);
            this.marks = new Uint16Array(2 * notes.count);
        }
        for (let i = 0; i < notes.count; i++)
        {
            this.starts[i] = notes.starts[i];
            this.marks[i] = notes.marks[i];
        }
        notes.starts = this.starts;
        notes.marks = this.marks;
    }
}

/** Whether a cap cut a block where a stop now is. @param {Block[]} blocks
 * @param {number[] | undefined} stops */
function cutAtStop(blocks, stops){
    for (let i = 0; i < blocks.length; i++)
    {
        if (blocks[i].exit.kind === 'cut' && stops?.includes(blocks[i].end))
        {
            return true;
        }
    }
    return false;
}

/** The regions formed in the records of others before them (`Region.forming`). */
let formings = 0;

/** Of a region that jumps through none. @type {SwitchTable[]} */
const NO_TABLES = [];
/** @type {Map<string, number>} */
const NO_REFUSED = new Map();
const ALWAYS = ()=>true;

/** @param {number} length */
function markTable(length){
    const { buffer, byteOffset } = i32Room(Math.ceil(length / 2));
    if (marksMade.buffer !== buffer || marksMade.byteOffset !== byteOffset
        || marksMade.length !== length)
    {
        marksMade = new Uint16Array(buffer, byteOffset, length);
    }
    return marksMade;
}

/** `markTable`'s last: the next region's lies in the same place for the most part. */
let marksMade = NO_MARKS;
atWorkspaceEnd(()=>{
    marksMade = NO_MARKS;
});

/**
 * Notes a read of `[address, address + length)` in spans of two numbers each, in the order
 * met: the last one extended where the read meets it.
 * @param {Numbers} into @param {number} address @param {number} length
 */
function extend(into, address, length){
    const at = into.length - 2;
    const { values } = into;
    if (at >= 0 && address >= values[at] && address <= values[at + 1])
    {
        values[at + 1] = Math.max(values[at + 1], address + length);
        return;
    }
    into.push(address);
    into.push(address + length);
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

/** The bases forming is told, by register. @param {[number, number][]} bases */
export function basesBy(bases){
    const known = new Map(bases);
    return (/** @type {number} */ reg)=>known.get(reg) ?? null;
}

/**
 * What a region was formed with that its bytes do not say, as `formRegion` takes it: by
 * indirect call the callees formed in (`targets`), the code left out (`stops`), the switch
 * tables' bases (`bases`). Formed again from its record, job or shape it is the same region.
 *
 * @param {{ targets?: [number, number[]][], stops?: number[], bases?: [number, number][],
 *     ran?: (address: number) => boolean }} of  `ran`: of a region formed for the first time
 * @returns {{ callTargets?: Map<number, number[]>, stops?: number[],
 *     ran?: (address: number) => boolean, baseOf?: (reg: number) => number | null }}
 */
export function formedWith({ targets, stops, bases, ran }){
    if (targets === undefined && stops === undefined && bases === undefined
        && ran === undefined)
    {
        return NO_FORMATION;
    }
    return { ...targets === undefined ? {} : { callTargets: new Map(targets) },
        ...stops === undefined ? {} : { stops },
        ...ran === undefined ? {} : { ran },
        ...bases === undefined ? {} : { baseOf: basesBy(bases) } };
}

/** @returns {FormShared} */
export const formShared = ()=>new LeafNotes();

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
    /** @param {Int32Array} starts  below 4 GiB, as all code is @param {Uint16Array} marks */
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

// Blocks survive guest turns until publication or replacement by a summary.
// Keep at most one full region of shells, with no reference to its code.
const NO_NOTES = new Notes(NO_ROWS, NO_MARKS);
/** @type {Unrecorded[]} */
const idleBlocks = [];

/** Whether a jump through `to` may read a table: not a fixed slot's, as an import's is.
 * @param {import('./decode/decoder.js').Operand} to @param {boolean} wide */
const mayIndex = (to, wide)=>(to.kind === 'mem' ? (to.index ?? -1) >= 0 : wide);

/**
 * The records a switch's table is found by, of blocks formed without them: the jump's block
 * and one other at a time, decoded into two workspaces the next look takes again.
 */
export class Looks {
    own = new DecodeWorkspace();
    others = new DecodeWorkspace();
    /** @type {import('./decode/decoder.js').Instruction[]} */
    ownRecords = [];
    /** @type {import('./decode/decoder.js').Instruction[]} */
    otherRecords = [];
    /** @type {Block | null} */
    jumping = null;
    /** @type {Block | null} */
    other = null;
    /** What a table found is made of. */
    lists = MADE_LISTS;
    /** @type {(address: number) => number} */
    read = NOWHERE;
    /** @type {{ bits: 32 | 64 } | undefined} */
    mode = undefined;

    /** @param {Block} jumping @param {(address: number) => number} read
     * @param {{ bits: 32 | 64 } | undefined} mode */
    start(jumping, read, mode){
        this.jumping = this.other = null;
        this.read = read;
        this.mode = mode;
        if (unrecorded(jumping))
        {
            this.jumping = jumping;
            decodeBlock(jumping, read, mode, this.own, this.ownRecords);
        }
    }

    /** @param {Block} block  good until the next one but the jump's */
    records(block){
        if (!unrecorded(block))
        {
            return block.instructions;
        }
        if (block === this.jumping)
        {
            return this.ownRecords;
        }
        if (block !== this.other)
        {
            this.other = block;
            decodeBlock(block, this.read, this.mode, this.others, this.otherRecords);
        }
        return this.otherRecords;
    }

    /** A table to be filled. @param {number} index @param {number} address @param {number} count
     * @param {4 | 8} [entrySize] @param {number} [before] @returns {SwitchTable} */
    table(index, address, count, entrySize = undefined, before = undefined){
        const { lists } = this;
        if (lists === MADE_LISTS)
        {
            return { index, address, entries: lists.numbers.take(count),
                ...entrySize === undefined ? {} : { entrySize },
                ...before === undefined ? {} : { before } };
        }
        const table = lists.switches.next();
        table.index = index;
        table.address = address;
        table.entries = lists.numbers.take(count);
        table.entrySize = entrySize;
        table.before = before;
        return table;
    }

    release(){
        this.jumping = this.other = null;
        this.lists = MADE_LISTS;
        this.read = NOWHERE;
    }
}

/** The record of a region's block of one instruction, good until the next one is asked for.
 * @param {Region} region @param {Block} block */
export function onlyRecordOf(region, block){
    return !unrecorded(block) ? block.instructions[0] : block.kept?.[0]
        ?? /** @type {import('./decode/decoder.js').Instruction} */ (
            decodeScratch(readerOf(region), startAt(block, 0), region.mode));
}

/** @param {Region} region  no further reader may use its blocks */
export function releaseBlocks(region){
    if ('summary' in region)
    {
        return;
    }
    // What was last asked of a region may hold it (`trackedAt`): not the program's memory by it.
    region.read = undefined;
    const { blocks } = region;
    for (let i = 0; i < blocks.length && idleBlocks.length < BLOCK_LIMIT; i++)
    {
        const block = blocks[i];
        if (block instanceof Unrecorded)
        {
            block.notes = NO_NOTES;
            block.kept = undefined;
            resetExit(block.exit);
            idleBlocks.push(block);
        }
    }
}

/** @param {number} start @param {Notes} notes */
function unrecordedBlock(start, notes){
    const held = idleBlocks.pop();
    if (!held)
    {
        return new Unrecorded(start, notes);
    }
    held.start = held.end = start;
    held.notes = notes;
    held.first = notes.count;
    held.count = 0;
    return held;
}

/** @param {Block} block */
function reusableExit(block){
    return block.exit === DECODING ? undefined : block.exit;
}

/** An exit for the next block, but for where it goes. @param {Block['exit']} exit */
function resetExit(exit){
    exit.backEdge = false;
    exit.refusal = exit.table = exit.predicted = exit.apart = exit.quiet = exit.cold = undefined;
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
    : block.notes.starts[/** @type {number} */ (block.first) + i] >>> 0);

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
 * A block's records, decoded again: each its own, or a workspace's, good until its next block.
 * @param {Block} block @param {(address: number) => number} read
 * @param {{ bits: 32 | 64 } | undefined} mode
 * @param {DecodeWorkspace} [workspace] @param {import('./decode/decoder.js').Instruction[]} [out]
 */
function decodeBlock(block, read, mode, workspace = undefined, out = []){
    const { kept } = block;
    const count = instructionCount(block);
    if (workspace !== undefined)
    {
        workspace.used = 0;
    }
    let k = 0;
    for (let i = 0; i < count; i++)
    {
        const start = startAt(block, i);
        out[i] = kept !== undefined && k < kept.length && kept[k].eip === start ? kept[k++]
            : /** @type {import('./decode/decoder.js').Instruction} */ (workspace === undefined
                ? decode(read, start, mode) : workspace.decode(read, start, mode));
    }
    out.length = count;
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
 * @param {(address: number) => number} [past]
 */
export function readOf(sources, past = undefined){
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
                return past === undefined ? 0 : past(address);
            }
            last = sources[k];
        }
        return last.bytes[address - last.start];
    };
}

/** What a region was formed by, or the bytes kept of it.
 * @param {Pick<Region, 'read' | 'sources'>} region */
const readerOf = region=>region.read ?? readOf(region.sources ?? []);

/**
 * A region with other blocks. Its fields by name: one standing on its record answers them by
 * getters, which a spread leaves out. The type refuses a field of `Region` not named here.
 * @param {Region} region @param {Block[]} blocks
 * @param {OtherBlocks} [into]  the record to answer in, one of an emitter's own
 * @returns {Region}
 */
export function withBlocks(region, blocks, into = new OtherBlocks()){
    into.whole = region;
    into.blocks = blocks;
    into.entry = region.entry;
    into.entries = region.entries;
    into.bytes = region.bytes;
    into.pages = region.pages;
    into.reads = region.reads;
    into.formable = region.formable;
    into.tables = region.tables;
    into.sources = region.sources;
    into.refused = region.refused;
    into.bases = region.bases;
    into.stops = region.stops;
    into.mode = region.mode;
    into.full = region.full;
    into.moved = region.moved;
    into.read = region.read;
    into.spans = region.spans;
    into.forming = region.forming;
    return into;
}

/** @implements {Record<keyof Region, unknown>} */
export class OtherBlocks {
    /** The region it is but for the blocks, null for none now. @type {Region | null} */
    whole = null;
    /** @type {Block[]} */
    blocks = NO_BLOCKS;
    entry = 0;
    entries = NO_TARGETS;
    bytes = 0;
    /** @type {Pages} */
    pages = NO_PAGES;
    /** @type {Region['reads']} */
    reads = undefined;
    /** @type {Region['formable']} */
    formable = undefined;
    /** @type {Region['tables']} */
    tables = undefined;
    /** @type {Region['sources']} */
    sources = undefined;
    refused = NO_REFUSED;
    /** @type {Region['bases']} */
    bases = undefined;
    /** @type {Region['stops']} */
    stops = undefined;
    /** @type {Region['mode']} */
    mode = undefined;
    /** @type {Region['full']} */
    full = undefined;
    /** @type {Region['moved']} */
    moved = undefined;
    /** @type {Region['read']} */
    read = undefined;
    /** @type {Region['spans']} */
    spans = undefined;
    /** @type {Region['forming']} */
    forming = undefined;

    get hash(){
        return this.whole?.hash ?? '';
    }

    get hashHigh(){
        return this.whole?.hashHigh;
    }

    get hashLow(){
        return this.whole?.hashLow;
    }

    /** Lets go of the region. */
    clear(){
        this.whole = null;
        this.blocks = NO_BLOCKS;
        this.entries = NO_TARGETS;
        this.pages = NO_PAGES;
        this.refused = NO_REFUSED;
        this.reads = this.formable = this.tables = this.sources = this.bases = this.stops
            = this.mode = this.read = this.spans = undefined;
    }
}

/**
 * A region whose blocks answer their records, decoded again a block at a time from the bytes
 * it read, where it was formed without them: what reads each block's once, without the
 * region's records all held at once.
 * @param {Region} region @returns {Region}
 */
export function recorded(region){
    return region.blocks.some(unrecorded)
        ? withBlocks(region, recordedBlocks(region.blocks, readerOf(region),
            region.mode))
        : region;
}

/**
 * A pending publication can release its blocks. Replay the original sources
 * for a retry, refusing a different hash if the code changed during forming.
 * @param {Region | Pick<Region, 'read' | 'sources' | 'entry' | 'formable' | 'pages' | 'hash'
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
    const again = formRegion(readerOf(region), region.entry, { ...form,
        records: true, translatable: address=>formable.has(address >>> 12),
        ...formedWith(formationOf(region, targets)) });
    return sameHash(again, region) ? again : null;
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
 *     mode?: { bits: 32 | 64 }, slotHelpers?: boolean, coldReach?: number,
 *     translates?: (instruction: import('./decode/decoder.js').Instruction) => boolean,
 *     baseOf?: (reg: number) => number | null, stops?: number[],
 *     ran?: (address: number) => boolean, records?: boolean, once?: boolean,
 *     workspace?: import('./decode/decoder.js').DecodeWorkspace }}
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
 *     The workspace bounds a walk to BLOCK_LIMIT starts (promises included) and
 *     INSTRUCTION_LIMIT records, including instructions a helper expands to.
 *     ran: whether code at an address was jumped to: a branch's target and a callee that never
 *     were are left out, and are the region's `stops`, but for a target the entry's own function
 *     runs on into, whose having run no jump tells, and for all of them where the entry's loop
 *     was never left (`goesOn`);
 *     stops: addresses of the entry's own function not taken in, and callees not formed
 *     in (`apart` 'translated'): each a way out, to the region that holds it (`stopsOf` in
 *     runtime/translated-once.js);
 *     workspace: the worker borrows blocks and instruction records until its next job,
 *     for an emitter: the region has none of its `entries`, `pages`, `reads` and
 *     `formable`, all empty.
 *     records: false for a region nothing emits - an executor's, which a translator forms
 *     again: each instruction decoded into one record rewritten by the next, its blocks
 *     keeping where their instructions start and what they are (`notes`), the
 *     region the same in all else. Its records were most of what forming allocated, and
 *     the region in progress outlived the collections forming itself brought on.
 * @returns {Region}
 */
export function formRegion(read, entry, options = {}){
    // A reader may itself form a region, so each active walk needs its own cursors.
    const forming = IDLE.pop() ?? newForming();
    openTables();
    try
    {
        return forming.run(read, entry, options);
    }
    finally
    {
        forming.release();
        closeTables();
        IDLE.push(forming);
    }
}

/** The formings no region holds. @type {ReturnType<typeof newForming>[]} */
const IDLE = [];


/** Keep the callbacks between walks, releasing their tables even if a reader throws. */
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
    /** @type {import('./decode/decoder.js').DecodeWorkspace | undefined} */
    let workspace;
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
    /** @type {FormShared | undefined} */
    let leaves;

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
    // Every page forming reads decides what it forms -- an import slot a call is predicted
    // through, a callee looked at for a leaf or a runtime helper -- so a worker forms the
    // region again from copies of all of them (`reads`); only the pages its code is made
    // of (`pages`) drop it when written.
    let touched = NO_PAGES;
    let lastTouched = -1;
    // The pages `translatable` answered yes for: a worker forming the region
    // again answers the same for them and no for the rest, or its region
    // differs -- a callee looked into here and not there, a prediction made
    // here and not there -- and the batch's copy of it is refused as changed.
    let granted = NO_PAGES;
    /** Where a region read `once` is made, and that room while one is. @type {Lent | null} */
    let ownLent = null;
    /** @type {Lent | null} */
    let lent = null;
    /** What the leaf test being made reads and asks, for the regions that take its
     * answer from `shared`, while one is made for them. */
    const noted = { reads: new Numbers(), asked: new Numbers() };
    let noting = false;
    /** @param {number} address */
    const translatable = address=>{
        noting && noted.asked.push(address);
        const yes = (!wide || address >= 0 && address < 2 ** 32) && asked(address);
        if (yes && workspace === undefined)
        {
            granted.add(address >>> 12);
        }
        return yes;
    };
    /** The bytes read, as spans in the order met, `SPAN` words each, the
     * first `spanCount` of the scratch's. */
    let spanCount = 0;
    /** @param {number} address @param {number} length */
    const noteRead = (address, length)=>{
        let { spans } = scratch;
        const at = spanCount - SPAN;
        const into = at < 0 ? -1 : address - (spans[at + SPAN_START] >>> 0);
        if (into >= 0 && into <= spans[at + SPAN_LENGTH])
        {
            if (into + length > spans[at + SPAN_LENGTH])
            {
                spans[at + SPAN_LENGTH] = into + length;
            }
        }
        else
        {
            if (spanCount === spans.length)
            {
                spanCount = mergeSpans(spans, spanCount);
                if (spanCount > spans.length / 2)
                {
                    const more = i32Room(2 * spans.length);
                    more.set(spans);
                    scratch.spans = spans = more;
                }
            }
            spans[spanCount + SPAN_START] = address;
            spans[spanCount + SPAN_LENGTH] = length;
            spanCount += SPAN;
        }
        if (noting)
        {
            extend(noted.reads, address, length);
        }
    };
    /** @param {number} address */
    const read = address=>{
        const page = address >>> 12;
        if (page !== lastTouched && workspace === undefined)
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
    const decodeAt = address=>(!records ? decodeScratch(read, address, mode, 1)
        : workspace ? workspace.decode(read, address, mode) : decode(read, address, mode));
    // For what keeps nothing it decodes - a callee's test, a call's look at its target for
    // an import thunk: what is formed in is decoded again for its block.
    /** @param {number} address */
    const glanceAt = address=>decodeScratch(read, address, mode);
    /** @param {number} at */
    const dword = at=>(read(at) | read(at + 1) << 8 | read(at + 2) << 16
        | read(at + 3) << 24) >>> 0;
    const starts = new Starts();
    /** Block references are the emitter's interface. The rows hold their indices
     * plus one, in insertion order for overlapping code and switch guards.
     * @type {KeptList<Block>} */
    const met = new KeptList();
    const { items: blocks } = met;
    /** @param {number} address */
    const blockAt = address=>{
        const index = starts.rows[starts.find(address) + BLOCK];
        return index ? blocks[index - 1] : undefined;
    };
    /** @type {Notes | null} */
    let notes = null;
    // Each block queues at most two walks, one for its successors and one
    // for a call's callees. A split can move the exit while it waits.
    /** @type {(Block['exit'] | undefined)[]} */
    const exits = new Array(2 * BLOCK_LIMIT);
    let queued = 0;
    const heads = [0, 0, 0];
    const tails = [0, 0, 0];
    let pending = NO_ROWS;
    let inPredicted = false;
    let depth = 0;
    let candidate = 0;
    /** @type {Block['exit'] | undefined} */
    let calling;
    /** Whether the block being left runs on into the candidate, with no jump to count. */
    let falls = false;
    /** @param {Block['exit']} exit @param {boolean} [callees] @param {boolean} [predicted] */
    const follow = (exit, callees = false, predicted = false)=>{
        const level = depth + Number(callees);
        const queue = Math.min(level, 2);
        exits[queued++] = exit;
        const at = queued * 3;
        pending[at + 1] = level;
        pending[at + 2] = Number(inPredicted || predicted) | (callees ? 2 : 0);
        if (tails[queue])
        {
            pending[tails[queue]] = at;
        }
        else
        {
            heads[queue] = at;
        }
        tails[queue] = at;
    };
    const next = ()=>{
        for (let queue = 0; queue < heads.length; queue++)
        {
            while (heads[queue])
            {
                const at = heads[queue];
                const exit = /** @type {Block['exit']} */ (exits[at / 3 - 1]);
                const state = pending[at + 2];
                const index = state >>> 2;
                depth = pending[at + 1];
                calling = state & 2 ? exit : undefined;
                inPredicted = !!(state & 1);
                const targets = exit.targets;
                const resume = !calling && !exit.table && TERMINAL.has(exit.kind);
                const forward = calling || exit.table;
                cased = !calling && exit.table !== undefined;
                candidate = resume ? exit.next
                    : targets[forward ? index : targets.length - index - 1];
                falls = !forward && candidate === exit.next
                    && (exit.kind === 'fallthrough' || exit.kind === 'jcc'
                        || exit.kind === 'loop' || exit.kind === 'trap');
                if (resume || index + 1 === targets.length)
                {
                    heads[queue] = pending[at];
                    if (!heads[queue])
                    {
                        tails[queue] = 0;
                    }
                }
                else
                {
                    pending[at + 2] += 4;
                }
                if (!exit.cold?.includes(candidate))
                {
                    return true;
                }
            }
        }
        return false;
    };
    /**
     * Whether the region goes on where nothing jumped to: a loop is hot before it is first
     * left, so the code after the entry's says nothing by not having run. Where no jump was
     * counted past that loop, what waits is taken, and nothing after it is judged.
     */
    const goesOn = ()=>{
        if (ran === undefined || judged || waiting.length === 0)
        {
            return false;
        }
        judged = true;
        // The entry's function, callees left out: its blocks by a mark, the ways out of it that
        // are no blocks by their addresses. Marks, as a set of each was a tenth of forming's
        // garbage.
        const { ends } = scratch;
        ends.length = 0;
        const { rows } = starts;
        const own = blockAt(first);
        if (own === undefined)
        {
            return false;
        }
        rows[starts.flagsOf(first)] |= OWN;
        for (let grown = true; grown;)
        {
            grown = false;
            for (let k = 0; k < met.length; k++)
            {
                const row = starts.flagsOf(blocks[k].start);
                if ((rows[row] & (OWN | SEEN)) !== OWN)
                {
                    continue;
                }
                rows[row] |= SEEN;
                grown = true;
                const ways = waysOn(blocks[k], WAY);
                for (let i = 0; i < ways.length; i++)
                {
                    const at = starts.find(ways[i]);
                    if (at !== 0 && rows[at + BLOCK] !== 0)
                    {
                        rows[at + FLAGS] |= OWN;
                    }
                    else if (!ends.includes(ways[i]))
                    {
                        ends.push(ways[i]);
                    }
                }
            }
        }
        // Of it, what leads back to the entry.
        for (let grown = true; grown;)
        {
            grown = false;
            for (let k = 0; k < met.length; k++)
            {
                const row = starts.flagsOf(blocks[k].start);
                if ((rows[row] & (OWN | BACK)) !== OWN)
                {
                    continue;
                }
                const ways = waysOn(blocks[k], WAY);
                let back = false;
                for (let i = 0; i < ways.length && !back; i++)
                {
                    const at = starts.find(ways[i]);
                    back = ways[i] === first || at !== 0 && (rows[at + FLAGS] & BACK) !== 0;
                }
                rows[row] |= back ? BACK : 0;
                grown ||= back;
            }
        }
        if ((rows[starts.flagsOf(first)] & BACK) === 0)
        {
            return false;
        }
        for (let k = 0; k < ends.length; k++)
        {
            if (ran(ends[k]))
            {
                return false;
            }
        }
        for (let k = 0; k < met.length; k++)
        {
            if ((rows[starts.flagsOf(blocks[k].start)] & (OWN | BACK)) === OWN
                && ran(blocks[k].start))
            {
                return false;
            }
        }
        let leaving = 0;
        for (let k = 0; k < met.length; k++)
        {
            const row = starts.flagsOf(blocks[k].start);
            if ((rows[row] & OWN) === 0 || blocks[k].exit.table !== undefined)
            {
                continue;
            }
            const ways = waysOn(blocks[k], WAY);
            let waits = false;
            for (let i = 0; i < ways.length && !waits; i++)
            {
                waits = waiting.includes(ways[i]);
            }
            rows[row] |= waits ? LEAVES : 0;
            leaving += waits ? 1 : 0;
        }
        if (leaving === 0)
        {
            return false;
        }
        open = late = true;
        depth = 0;
        inPredicted = false;
        for (let k = 0; k < met.length; k++)
        {
            if ((rows[starts.flagsOf(blocks[k].start)] & LEAVES) === 0)
            {
                continue;
            }
            const ways = waysOn(blocks[k], WAY);
            for (let i = 0; i < ways.length; i++)
            {
                dropAt(waiting, waiting.indexOf(ways[i]));
            }
            follow(blocks[k].exit);
        }
        return true;
    };
    /** @type {number[] | undefined} */
    let stopped;
    /** @type {((address: number) => boolean) | undefined} */
    let ran;
    /** Branches' targets that never ran, left out unless a block of the entry's own function
     * runs on into one. @type {number[]} */
    const waiting = [];
    /** Callees that never ran: out of the region however they are met. @type {number[]} */
    const shut = [];
    /** Whether the entry's loop was looked at, and code that never ran is taken (`goesOn`). */
    let judged = false;
    let open = false;
    /** Whether the candidate is a switch's case. */
    let cased = false;
    /** Whether one that waited was taken after all, and whether a cap left something out. */
    let late = false;
    let capped = false;
    /** The blocks and bytes a callee's are judged by, the least of the caps. */
    const leastRoom = { blocks: 0, bytes: 0 };
    /** Whether a cap was met, or may be with the same code taken in another order: not where
     * every start met has room at once. */
    const pastCaps = ()=>capped || starts.end / STRIDE - 1 > leastRoom.blocks
        || bytes >= leastRoom.bytes;
    /** Whether a callee is left out for never having run. @param {number} target */
    const unran = target=>{
        if (ran === undefined || open || target === first || ran(target)
            || starts.rows[starts.find(target) + FLAGS] & FELL)
        {
            return false;
        }
        const inside = containing(target);
        if (inside === null || inside.start === target || waiting.includes(target))
        {
            return true;
        }
        let at = instructionCount(inside);
        while (at > 0 && startAt(inside, at - 1) !== target)
        {
            at--;
        }
        return at === 0;
    };
    /** The entry. */
    let first = 0;
    /** @param {number} eip @param {number} target */
    const hot = (eip, target)=>callTargets?.get(eip)?.includes(target) === true;
    /** @param {number} target @param {boolean} calls  @returns {List | Apart} good until the next */
    const leafOf = (target, calls)=>{
        if (stopped?.includes(target))
        {
            return 'translated';
        }
        // Left out at one call, it is at every one: the region's stops say it for all of them.
        if (shut.includes(target))
        {
            return 'translated';
        }
        if (unran(target))
        {
            shut.push(target);
            return 'translated';
        }
        const key = target * 2 + (calls ? 1 : 0);
        const row = leaves === undefined ? -1 : leaves.find(key);
        /** @type {List | Apart} */
        let leaf;
        let heats = false;
        if (leaves !== undefined && row >= 0)
        {
            const { rows: { values } } = leaves;
            const blocksAt = leaves.from(row, 0), farAt = leaves.from(row, 1);
            const readsAt = leaves.from(row, 2), askedAt = leaves.from(row, 3);
            const past = leaves.from(row, 4);
            for (let k = readsAt; k < askedAt; k += 2)
            {
                const start = values[k];
                const end = values[k + 1];
                noteRead(start, end - start);
                if (workspace === undefined)
                {
                    touched.addSpan(start, end);
                }
            }
            for (let k = askedAt; k < past; k++)
            {
                translatable(values[k]);
            }
            for (let k = farAt; k < readsAt && !heats; k += 2)
            {
                heats = hot(values[k], values[k + 1]);
            }
            const reason = /** @type {Apart | null} */ (leaves.reasonAt(row));
            leaf = reason ?? scratch.told;
            scratch.told.length = 0;
            for (let k = blocksAt; k < farAt; k++)
            {
                scratch.told.push(values[k]);
            }
        }
        else
        {
            const far = scratch.far;
            far.length = 0;
            noting = leaves !== undefined;
            noted.reads.clear();
            noted.asked.clear();
            leaf = isLeaf(scratch, glanceAt, target, translatable, calls, leafLimits,
                translates, wide, coldReach, undefined, far);
            noting = false;
            leaves?.keep(key, leaf, far, noted.reads, noted.asked);
            for (let k = 0; k < far.length && !heats; k += 2)
            {
                heats = hot(far.at(k), far.at(k + 1));
            }
        }
        if (heats)
        {
            leaf = isLeaf(scratch, glanceAt, target, translatable, calls, leafLimits,
                translates, wide, coldReach, hot);
        }
        return leaf;
    };
    let bytes = 0;
    /** Of the blocks and the bytes, those of the callees the runtime predicted: they are
     * counted against their own room, so that a region formed again with them keeps the
     * callees it had - counted with the rest they took the room of the callees decoded
     * after them, and the region came back without a callee its hot loop calls. */
    let predictedBlocks = 0;
    let predictedBytes = 0;
    /** @param {number} length  of an instruction taken into the block being decoded */
    const took = length=>{
        bytes += length;
        if (inPredicted)
        {
            predictedBytes += length;
        }
    };
    // Clearing a worker's instruction array before filling it discards its storage.
    // Trim once the block ends, before any guard can inspect it.
    let written = 0;
    let instructions = 0;
    /**
     * An instruction into a block: its record, or where it starts and what it is, with the
     * record kept where no decoding of its bytes gives it (`kept`).
     * @param {Block} block @param {import('./decode/decoder.js').Instruction} one
     * @param {boolean} made  a helper's or a thunk call's record
     */
    const take = (block, one, made)=>{
        instructions++;
        if (notes === null)
        {
            block.instructions[written++] = one;
            return;
        }
        notes.starts[notes.count] = one.eip;
        notes.marks[notes.count++] = markOf(one);
        block.count = /** @type {number} */ (block.count) + 1;
        if (made)
        {
            (block.kept ??= []).push(one);
        }
    };

    /**
     * A helper stands for one call. Leave the call for the next region
     * when its expansion would straddle the instruction limit.
     * @param {Block} block @param {import('./decode/decoder.js').Instruction} call
     * @param {readonly import('./helpers.js').RuntimeHelper[]} helpers
     * @param {boolean} slotsAllowed
     */
    const expand = (block, call, helpers, slotsAllowed)=>{
        const called = call.operands[0].kind === 'rel'
            ? /** @type {number} */ (call.operands[0].target) : -1;
        const helper = called >= 0 && translatable(called)
            ? helperAt(read, called, helpers, wide ? 64 : 32) : null;
        // A direct call may reach an import slot through a jump. Its bytes
        // belong to the region just as the helper's do.
        const direct = helper === null && slotsAllowed ? importSlot(call, wide) : -1;
        const thunk = direct < 0 && called >= 0 && !helper && slotsAllowed && translatable(called)
            ? glanceAt(called) : null;
        const thunkSlot = thunk && !('refused' in thunk) ? importSlot(thunk, wide, true) : -1;
        const slot = direct >= 0 ? direct : thunkSlot;
        const slotted = slot < 0 || wide && dword(slot + 4) !== 0 ? -1 : dword(slot);
        const through = slotted > 0 && translatable(slotted)
            ? helperAt(read, slotted, helpers, wide ? 64 : 32) : null;
        const runtime = helper ?? (through?.does !== undefined ? through : null);
        if (!runtime)
        {
            return 'call';
        }
        const body = helperInstructions(runtime, call, helper ? called : slotted, read);
        if (instructions + body.length > INSTRUCTION_LIMIT)
        {
            return 'cut';
        }
        const stub = thunkSlot >= 0 && thunk && !('refused' in thunk)
            ? { name: 'thunk', address: called, length: thunk.length } : undefined;
        for (const one of body)
        {
            take(block, !helper && one.op === 'crt' ? { ...one, crtSlot: slot,
                crtTarget: slotted, crtSlotBytes: wide ? 8 : 4,
                ...stub ? { stub } : {} } : one, true);
        }
        return 'expanded';
    };

    const looks = new Looks();
    /**
     * The switch table a block's jump goes through, or null. Apart from the loop, whose
     * variables a closure there would put in a context made for every block.
     * @param {Block} block
     */
    const tableOf = block=>{
        if (!notes)
        {
            block.instructions.length = written;
        }
        looks.start(block, source, mode);
        return wide ? switchTable64(read, block, met, looks, switchEntries,
            told === undefined ? undefined : baseOf)
            : switchTable(read, block, met, looks, switchEntries);
    };

    /** Block indices in address order let `containing` find a block without a second lookup. */
    let sortedCount = 0;
    /** Where `at` goes in `sorted`: the first start not below it. @param {number} at */
    const place = at=>{
        const { sorted } = scratch;
        let lo = 0;
        let hi = sortedCount;
        while (lo < hi)
        {
            const mid = (lo + hi) >> 1;
            if (blocks[sorted[mid]].start < at)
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
        const sorted = scratch.sorted;
        sorted.copyWithin(to + 1, to, sortedCount++);
        sorted[to] = met.length;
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
            const block = at < 0 ? undefined : blocks[scratch.sorted[at]];
            return block !== undefined && address < block.end ? block : null;
        }
        for (let i = 0; i < met.length; i++)
        {
            const block = blocks[i];
            if (address >= block.start && address < block.end)
            {
                return block;
            }
        }
        return null;
    };

    /** Worker records live until the next job on that decoder. The emitter
     * needs stable references to the instructions, exits and blocks together.
     * @type {Block[] | undefined} */
    let slots;
    /** @param {number} start */
    const addBlock = start=>{
        const index = met.length;
        const row = starts.row(start);
        starts.rows[row + BLOCK] = index + 1;
        addStart(start);
        /** @type {Block} */
        let block;
        if (notes !== null)
        {
            block = unrecordedBlock(start, notes);
        }
        else
        {
            const held = slots?.[index];
            if (held)
            {
                block = held;
                block.start = block.end = start;
                resetExit(block.exit);
            }
            else
            {
                block = { start, end: start, instructions: [],
                    exit: new Exit(start),
                    x87Stack: IDENTITY, x87Reset: -1, x87Reads: false };
                if (slots && index < BLOCK_LIMIT)
                {
                    slots[index] = block;
                }
            }
        }
        met.push(block);
        return block;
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
        const tail = addBlock(at);
        tail.end = block.end;
        const fresh = reusableExit(tail);
        tail.exit = block.exit;
        if (notes === null)
        {
            for (let k = index; k < count; k++)
            {
                tail.instructions[k - index] = block.instructions[k];
            }
            tail.instructions.length = count - index;
            block.instructions.length = index;
        }
        else
        {
            tail.first = /** @type {number} */ (block.first) + index;
            tail.count = count - index;
            block.count = index;
            const kept = block.kept;
            if (kept)
            {
                let k = kept.length;
                while (k && kept[k - 1].eip >= at)
                {
                    k--;
                }
                if (k < kept.length)
                {
                    tail.kept = kept.splice(k);
                }
            }
        }
        block.end = at;
        block.exit = exitRecord(fresh, 'fallthrough', at, at);
        if (starts.rows[starts.find(block.start) + FLAGS] & HELD)
        {
            starts.rows[starts.find(at) + FLAGS] |= HELD;
            predictedBlocks++;
        }
        return true;
    };

    /** The bytes read. */
    const sourcesOf = ()=>{
        spanCount = mergeSpans(scratch.spans, spanCount);
        const { spans } = scratch;
        /** @type {{ start: number, bytes: Uint8Array }[]} */
        const sources = new Array(spanCount / SPAN);
        let length = 0;
        for (let k = 0; k < spanCount; k += SPAN)
        {
            length += spans[k + SPAN_LENGTH];
        }
        // One buffer for all of them: each of its own was an allocation outside the heap too.
        const all = new Uint8Array(length);
        let from = 0;
        for (let k = 0; k < sources.length; k++)
        {
            const start = spans[SPAN * k + SPAN_START] >>> 0;
            const count = spans[SPAN * k + SPAN_LENGTH];
            for (let i = 0; i < count; i++)
            {
                all[from + i] = source(start + i);
            }
            sources[k] = { start, bytes: all.subarray(from, from + count) };
            from += count;
        }
        return sources;
    };

    /**
     * What a region's owner keeps of it past its code: its blocks' starts and the pages
     * its code is made of, noted as read too.
     * @param {Block[]} ordered @param {ReturnType<typeof helpersOf>} usedHelpers
     * @param {SwitchTable[]} tables @param {number[]} entries @param {PageSet} pages
     */
    const keep = (ordered, usedHelpers, tables, entries, pages)=>{
        pages.clear();
        for (let i = 0; i < ordered.length; i++)
        {
            entries[i] = ordered[i].start;
            pages.addSpan(ordered[i].start, ordered[i].end);
        }
        // A runtime helper a call was formed as decides the code as its bytes do:
        // they are the region's, so a write to them drops it.
        for (let i = 0; i < usedHelpers.length; i++)
        {
            const { address, length } = usedHelpers[i];
            pages.addSpan(address, address + length);
        }
        // A table's entries decide the region's blocks: they are hashed with the
        // code, and their pages are the region's, so a region is formed again --
        // on a worker, from copies of its pages -- from the same entries.
        for (let i = 0; i < tables.length; i++)
        {
            const { address, entries: cases, entrySize = 4 } = tables[i];
            pages.addSpan(address, address + cases.length * entrySize);
        }
        for (let i = 0; i < pages.size; i++)
        {
            touched.add(pages.at(i));
        }
    };

    /**
     * @param {(address: number) => number} given  `read`
     * @param {number} asks  the entry @param {Parameters<typeof formRegion>[2]} options
     * @returns {Region}
     */
    const run = (given, asks, { maxBlocks = REGION_BLOCKS, maxBytes = REGION_BYTES,
        translatable: answers = ALWAYS, leafCalls = true, callTargets: hotTargets, shared,
        helpers = true, leafBlocks = LEAF_BLOCKS, leafBytes = LEAF_BYTES,
        formDepth = FORM_DEPTH, predictedRoom = PREDICTED_ROOM,
        ownRoom,
        switchEntries: entriesFollowed = SWITCH_ENTRIES, mode: decoding,
        translates: emitted, baseOf: base, slotHelpers = true, coldReach: reach = COLD_REACH,
        stops, ran: hasRun, records: recording = true, workspace: borrowed, once = false } = {})=>
    {
        const entry = whole(asks);
        source = given;
        asked = answers;
        mode = decoding;
        wide = mode?.bits === 64;
        records = recording;
        workspace = borrowed;
        if (workspace)
        {
            workspace.used = 0;
            slots = WORKER_BLOCKS.get(workspace);
            if (!slots)
            {
                slots = [];
                WORKER_BLOCKS.set(workspace, slots);
            }
        }
        callTargets = hotTargets;
        translates = emitted ?? (wide ? translatesLong : undefined);
        told = base;
        switchEntries = entriesFollowed;
        coldReach = reach;
        leafLimits = leafBlocks === LEAF_BLOCKS && leafBytes === LEAF_BYTES ? LEAF_LIMITS
            : { blocks: Math.min(leafBlocks, LEAF_BLOCKS), bytes: leafBytes };
        leaves = shared;
        based = undefined;
        starts.reset();
        pending = i32Table(3 * (2 * BLOCK_LIMIT + 1));
        scratch.sorted = i32Room(BLOCK_LIMIT);
        scratch.spans = i32Room(SPAN * BLOCK_LIMIT);
        if (!records)
        {
            scratch.starts = i32Room(INSTRUCTION_LIMIT);
            scratch.marks = markTable(INSTRUCTION_LIMIT);
        }
        stopped = stops?.length ? unionOf(stops, NO_TARGETS, NO_TARGETS) : undefined;
        ran = hasRun;
        waiting.length = shut.length = 0;
        judged = open = false;
        late = capped = false;
        leastRoom.blocks = Math.min(maxBlocks, BLOCK_LIMIT);
        leastRoom.bytes = maxBytes;
        first = entry;
        falls = false;
        lent = once ? ownLent ??= new Lent() : null;
        touched = borrowed ? NO_PAGES : lent === null ? new PageSet() : lent.touched;
        lastTouched = -1;
        granted = borrowed ? NO_PAGES : lent === null ? new PageSet() : lent.granted;
        if (lent !== null)
        {
            touched.clear();
            granted.clear();
            forgetReturns(lent.region.blocks);
            lent.lists.clear();
        }
        // What outlives the next region is of lists of its own.
        const lists = looks.lists = lent === null ? MADE_LISTS : lent.lists;
        const { numbers } = lists;
        noting = false;
        spanCount = 0;
        notes = records ? null : lent !== null ? lent.begin(scratch.starts, scratch.marks)
            : new Notes(scratch.starts, scratch.marks);
        inPredicted = false;
        candidate = entry;
        depth = 0;
        bytes = instructions = 0;
        predictedBlocks = 0;
        predictedBytes = 0;
        sortedCount = 0;
        overlapping = false;
        const importThunks = !wide;
        /** By opcode text, the instructions refused. @type {Map<string, number> | null} */
        let refused = null;
        /** The switch tables the region's jumps go through, read as data. @type {SwitchTable[]} */
        let tables = NO_TABLES;

        do {
            const start = whole(candidate);
            /** @type {List | undefined} */
            let leaf;
            if (calling)
            {
                const probe = leafOf(start, depth <= formDepth);
                if (typeof probe === 'string')
                {
                    calling.apart ??= probe;
                    continue;
                }
                leaf = probe;
            }
            const row = starts.find(start);
            if (starts.rows[row + BLOCK] || !row && starts.end === starts.rows.length)
            {
                capped ||= !row;
                if (falls && row)
                {
                    starts.rows[row + FLAGS] |= FELL;
                }
                continue;
            }
            const inside = containing(start);
            if (inside && split(inside, start))
            {
                starts.rows[starts.find(start) + FLAGS] |= FELL;
                continue;
            }
            if (ran !== undefined && depth === 0 && !calling && start !== entry)
            {
                if (shut.includes(start))
                {
                    continue;
                }
                const at = waiting.indexOf(start);
                if (falls && at >= 0)
                {
                    dropAt(waiting, at);
                    late = true;
                }
                else if (!falls && (!open || cased) && !ran(start))
                {
                    at < 0 && waiting.push(start);
                    continue;
                }
            }
            if (inside)
            {
                overlapping = true;
            }
            // The caller goes first so its callees cannot cut its loops.
            const room = inPredicted ? predictedRoom : depth > 0 ? NO_ROOM : ownRoom;
            const blocksMost = maxBlocks + (room ? room.blocks : maxBlocks);
            const bytesMost = maxBytes + (room ? room.bytes : maxBytes);
            // What counts against the caps and the room: a predicted callee's blocks all
            // of the region, the others' those that are not a predicted callee's.
            const blocksNow = inPredicted ? met.length : met.length - predictedBlocks;
            if (blocksNow >= blocksMost || !translatable(start)
                || depth === 0 && start !== entry && stopped?.includes(start))
            {
                // Not followed: whoever jumps here exits to the runtime.
                capped ||= blocksNow >= blocksMost;
                continue;
            }
            if (leaf && !(starts.rows[row + FLAGS] & PROMISED))
            {
                // A callee needs room for its whole body, including earlier
                // promises whose blocks have not reached the front yet.
                const rows = starts.rows;
                let owed = 0;
                for (let at = STRIDE; at < starts.end; at += STRIDE)
                {
                    if (!rows[at + BLOCK] && (inPredicted || !(rows[at + FLAGS] & HELD)))
                    {
                        owed++;
                    }
                }
                let more = 0;
                for (let k = 0; k < leaf.length; k++)
                {
                    if (!starts.find(/** @type {number} */ (leaf.at(k))))
                    {
                        more++;
                    }
                }
                if (blocksNow + owed + more > blocksMost
                    || starts.end + more * STRIDE > rows.length)
                {
                    capped = true;
                    continue;
                }
                for (let k = 0; k < leaf.length; k++)
                {
                    rows[starts.row(/** @type {number} */ (leaf.at(k))) + FLAGS] |= PROMISED
                        | (inPredicted ? HELD : 0);
                }
            }
            const block = addBlock(start);
            if (falls)
            {
                starts.rows[starts.find(start) + FLAGS] |= FELL;
            }
            written = 0;
            const probe = reusableExit(block);
            if (inPredicted)
            {
                starts.rows[starts.find(start) + FLAGS] |= HELD;
                predictedBlocks++;
            }
            let eip = start;
            // The next block's start: none is made while this one is decoded.
            const after = place(start + 1);
            const limit = after < sortedCount ? blocks[scratch.sorted[after]].start : Infinity;
            for (;;)
            {
                // The exclusive end can be 4 GiB even when the next 32-bit
                // instruction starts at zero. Never merge those two spans.
                if (eip === 0 && block.end === 2 ** 32)
                {
                    block.exit = exitRecord(probe, 'cut', eip);
                    break;
                }
                if (eip !== start && (eip === limit
                    || overlapping && (blockAt(eip) || containing(eip))
                    || depth === 0 && eip !== entry && (waiting.includes(eip)
                        || shut.includes(eip) || stopped?.includes(eip))))
                {
                    // Ran into a block already decoded, or code another region holds: fall
                    // through to it.
                    block.exit = exitRecord(probe, 'fallthrough', eip, eip);
                    follow(block.exit);
                    break;
                }
                if (instructions >= INSTRUCTION_LIMIT
                    || (inPredicted ? bytes : bytes - predictedBytes) >= bytesMost)
                {
                    capped = true;
                    block.exit = exitRecord(probe, 'cut', eip);
                    break;
                }
                let decoded = decodeAt(eip);
                if (!('refused' in decoded) && eip + decoded.length > 2 ** 32)
                {
                    // Leave a straddling instruction to the interpreter, including helpers.
                    block.exit = exitRecord(probe, 'cut', eip);
                    break;
                }
                if ('refused' in decoded)
                {
                    refused ??= new Map();
                    refused.set(decoded.opcode, (refused.get(decoded.opcode) ?? 0) + 1);
                    block.exit = exitRecord(probe, 'refused', eip);
                    block.exit.refusal = decoded;
                    break;
                }
                if (decoded.op === 'call' && helpers !== false)
                {
                    const result = expand(block, decoded, helpers === true ? RUNTIME_HELPERS
                        : helpers, !wide || slotHelpers);
                    if (result === 'cut')
                    {
                        capped = true;
                        block.exit = exitRecord(probe, 'cut', eip);
                        break;
                    }
                    if (result === 'expanded')
                    {
                        took(decoded.length);
                        block.end = eip + decoded.length;
                        eip = wide ? block.end : block.end >>> 0;
                        continue;
                    }
                }
                if (translates !== undefined && !translates(decoded))
                {
                    // The emitter has no case for it.
                    block.exit = exitRecord(probe, 'cut', eip);
                    break;
                }
                // Two all-zero instructions in a row (`add [eax], al` twice) are
                // a page's zero fill, not code: a region that walked past a call
                // that never returns would otherwise decode a page of it.
                if (decoded.length === 2 && read(decoded.eip) === 0 && read(decoded.eip + 1) === 0)
                {
                    // Without records, the one before is the last start and runs to this one:
                    // a helper's, which has none of its own, starts at a call, never at a zero.
                    const count = notes === null ? written : instructionCount(block);
                    const previous = count === 0 ? -1 : startAt(block, count - 1);
                    const length = notes === null ? block.instructions[count - 1]?.length
                        : eip - previous;
                    if (count && length === 2 && read(previous) === 0 && read(previous + 1) === 0)
                    {
                        if (notes === null)
                        {
                            written--;
                        }
                        else
                        {
                            // The block decoded last: its notes are the last ones.
                            notes.count--;
                            block.count = count - 1;
                        }
                        instructions--;
                        block.end = previous;
                        bytes -= length;
                        refused ??= new Map();
                        refused.set('00 00', (refused.get('00 00') ?? 0) + 1);
                        block.exit = exitRecord(probe, 'refused', previous);
                        block.exit.refusal = { refused: true, eip: previous, opcode: '00 00',
                            reason: 'zero fill', invalid: false };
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
                if (limit < decoded.eip + decoded.length)
                {
                    overlapping = true;
                }
                block.end = eip + decoded.length;
                eip = wide ? block.end : block.end >>> 0;
                const exit = exitOf(decoded, eip, probe);
                if (exit === null)
                {
                    continue;
                }
                block.exit = exit;
                const table = exit.kind === 'indirect' && decoded.op === 'jmp'
                    && mayIndex(decoded.operands[0], wide) ? tableOf(block) : null;
                if (table !== null)
                {
                    // The cases join the region in the table's order: a switch's
                    // jump becomes a branch among them.
                    exit.table = table;
                    tables = withTable(tables, table, looks.lists);
                    exit.targets = eachOnce(table.entries, numbers);
                    follow(exit);
                }
                else if (!TERMINAL.has(exit.kind))
                {
                    // The fall-through first, so a capped region keeps the code
                    // that follows in address order rather than a far target. A
                    // callee's branch to cold code is a way out (`coldBranch`).
                    for (let at = exit.targets.length - 1; at >= 0; at--)
                    {
                        const target = exit.targets[at];
                        if (depth && coldBranch(exit, decoded.eip, target, coldReach, hot))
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
                    follow(exit);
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
                    follow(exit);
                    const listed = exit.kind !== 'indirect' ? undefined
                        : callTargets?.get(decoded.eip);
                    // Named with no callees, the call's samples showed none worth forming
                    // in: it is sampled no more (`quiet`), a fixed slot still read.
                    const predicted = exit.kind !== 'indirect' ? undefined
                        : listed !== undefined && listed.length > 0 ? listed
                            : slotCallee(dword, decoded, leafOf, wide);
                    if (listed !== undefined && listed.length === 0)
                    {
                        exit.quiet = true;
                    }
                    if (leafCalls && predicted !== undefined)
                    {
                        exit.predicted = true;
                        if (typeof predicted === 'number')
                        {
                            /** @type {Exit} */ (exit).goTo(predicted);
                        }
                        else
                        {
                            exit.targets = numbers.take(predicted.length);
                            for (let i = 0; i < predicted.length; i++)
                            {
                                exit.targets[i] = predicted[i];
                            }
                        }
                    }
                    if (leafCalls && calleesOf(exit).length)
                    {
                        follow(exit, true, listed !== undefined && listed.length > 0);
                    }
                    if (exit.kind === 'indirect' && !exit.predicted)
                    {
                        exit.apart = 'unpredicted';
                    }
                }
                break;
            }
            if (!notes)
            {
                block.instructions.length = written;
            }
        } while (met.length < BLOCK_LIMIT && (next() || goesOn() && next()));

        // In address order, as their starts are kept: no copy of the blocks to sort.
        /** @type {Block[]} */
        const ordered = lists.blocks.take(sortedCount);
        for (let i = 0; i < sortedCount; i++)
        {
            ordered[i] = blocks[scratch.sorted[i]];
        }
        if (notes !== null && lent !== null)
        {
            lent.keepNotes(notes);
        }
        else if (notes !== null)
        {
            // The next region may overwrite both scratch columns.
            notes.starts = scratch.starts.slice(0, notes.count);
            notes.marks = scratch.marks.slice(0, notes.count);
        }
        for (let i = 0; i < ordered.length; i++)
        {
            const block = ordered[i];
            foldStack(block);
            const { exit } = block;
            let inside = false;
            for (let k = 0; k < exit.targets.length; k++)
            {
                const target = exit.targets[k];
                if (blockAt(target))
                {
                    inside = true;
                    if (target <= block.start)
                    {
                        exit.backEdge = true;
                    }
                }
            }
            if (!inside && exit.kind === 'indirect' && exit.predicted)
            {
                exit.predicted = false;
                exit.targets = NO_TARGETS;
            }
        }
        const usedHelpers = helpersOf(ordered);
        // The hash reads the code again, through `read`: its spans are the region's too.
        hashBlocks(read, ordered, tables, usedHelpers);
        const hashHigh = laneWord(2), hashLow = laneWord(0);
        const stopsKept = waiting.length + shut.length === 0 ? stopped
            : unionOf(stopped ?? NO_TARGETS, waiting, shut);
        const pages = borrowed ? NO_PAGES : lent === null ? new PageSet() : lent.pages;
        /** @type {number[]} */
        const entries = borrowed ? NO_TARGETS : numbers.take(ordered.length);
        borrowed || keep(ordered, usedHelpers, tables, entries, pages);
        /** @type {Region} */
        let region;
        if (lent === null)
        {
            region = { entry, blocks: ordered, entries, bytes, pages, reads: touched,
                formable: granted, tables, hash: hashText(hashHigh, hashLow),
                sources: sourcesOf(),
                refused: refused ?? NO_REFUSED };
        }
        else
        {
            ({ region } = lent);
            region.forming = ++formings;
            region.entry = entry;
            region.blocks = ordered;
            region.entries = entries;
            region.bytes = bytes;
            region.pages = pages;
            region.reads = touched;
            region.formable = granted;
            region.tables = tables;
            region.hashHigh = hashHigh;
            region.hashLow = hashLow;
            region.refused = refused ?? NO_REFUSED;
            region.stops = region.full = region.moved = region.bases = region.mode = undefined;
            // What was kept of the one before it (`summaryOf`).
            lent.region.made = lent.region.madeTop = undefined;
            spanCount = mergeSpans(scratch.spans, spanCount);
            region.spans = lent.keepSpans(scratch.spans, spanCount);
            region.read = source;
        }
        if (stopsKept !== undefined)
        {
            region.stops = stopsKept;
        }
        const full = capped || met.length >= BLOCK_LIMIT;
        if (full)
        {
            region.full = true;
        }
        if (late && pastCaps() || full && cutAtStop(ordered, stopsKept))
        {
            region.moved = true;
        }
        if (based !== undefined)
        {
            region.bases = [...based].sort((a, b)=>a[0] - b[0]);
        }
        if (!records && mode !== undefined)
        {
            region.mode = mode;
        }
        return region;
    };

    const release = ()=>{
        workspace = slots = undefined;
        source = NOWHERE;
        looks.release();
        asked = ALWAYS;
        told = leaves = callTargets = translates = based = mode = undefined;
        touched = granted = NO_PAGES;
        lent = null;
        notes = null;
        noting = false;
        met.clear();
        starts.rows = NO_ROWS;
        scratch.reset();
        pending = NO_ROWS;
        heads.fill(0);
        tails.fill(0);
        exits.fill(undefined, 0, queued);
        queued = 0;
        calling = stopped = ran = undefined;
    };
    return { run, release };
}

/**
 * The numbers of three lists, each once and in order: the first as it is where it alone has any
 * and is in order already.
 * @param {number[]} a @param {number[]} b @param {number[]} c @returns {number[]}
 */
function unionOf(a, b, c){
    let ordered = b.length + c.length === 0;
    for (let k = 1; k < a.length && ordered; k++)
    {
        ordered = a[k - 1] < a[k];
    }
    if (ordered)
    {
        return a;
    }
    /** @type {number[]} */
    const all = [];
    uniteInto(all, a);
    uniteInto(all, b);
    uniteInto(all, c);
    return all;
}

/** @param {number[]} all  in order, each once @param {number[]} list */
function uniteInto(all, list){
    for (let k = 0; k < list.length; k++)
    {
        // From the end: the lists come in order for the most part.
        let at = all.length;
        while (at > 0 && all[at - 1] > list[k])
        {
            at--;
        }
        if (at > 0 && all[at - 1] === list[k])
        {
            continue;
        }
        all.push(list[k]);
        for (let i = all.length - 1; i > at; i--)
        {
            all[i] = all[i - 1];
        }
        all[at] = list[k];
    }
}

/**
 * Reads of code, tables and probes can repeat without adding a single byte
 * to the snapshot: the spans in place as their union, in address order.
 * @param {Int32Array} spans  `SPAN` words each @param {number} length  the words
 * @returns {number}  how many words the union takes
 */
function mergeSpans(spans, length){
    // A Shell sort by the start: in place, where a typed array's own sort copies one
    // that lies in shared memory.
    const many = length / SPAN;
    for (let gap = many >> 1; gap > 0; gap >>= 1)
    {
        for (let k = gap; k < many; k++)
        {
            const start = spans[SPAN * k + SPAN_START] >>> 0;
            const bytes = spans[SPAN * k + SPAN_LENGTH];
            let at = k;
            for (; at >= gap && spans[SPAN * (at - gap) + SPAN_START] >>> 0 > start; at -= gap)
            {
                spans[SPAN * at + SPAN_START] = spans[SPAN * (at - gap) + SPAN_START];
                spans[SPAN * at + SPAN_LENGTH] = spans[SPAN * (at - gap) + SPAN_LENGTH];
            }
            spans[SPAN * at + SPAN_START] = start;
            spans[SPAN * at + SPAN_LENGTH] = bytes;
        }
    }
    let last = -SPAN;
    for (let k = 0; k < length; k += SPAN)
    {
        const into = last < 0 ? -1
            : (spans[k + SPAN_START] >>> 0) - (spans[last + SPAN_START] >>> 0);
        if (into >= 0 && into <= spans[last + SPAN_LENGTH])
        {
            spans[last + SPAN_LENGTH] = Math.max(spans[last + SPAN_LENGTH],
                into + spans[k + SPAN_LENGTH]);
        }
        else
        {
            last += SPAN;
            spans[last + SPAN_START] = spans[k + SPAN_START];
            spans[last + SPAN_LENGTH] = spans[k + SPAN_LENGTH];
        }
    }
    return last + SPAN;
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
export function helpersOf(blocks){
    // Made only where there are some: most regions have none, asked of each twice.
    /** @type {Map<number, { address: number, length: number }> | null} */
    let found = null;
    for (let i = 0; i < blocks.length; i++)
    {
        const records = keptRecords(blocks[i]);
        for (let k = 0; k < records.length; k++)
        {
            const instruction = records[k];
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
export function slotsOf(blocks){
    /** @type {Map<number, number> | null} */
    let found = null;
    for (let i = 0; i < blocks.length; i++)
    {
        const records = keptRecords(blocks[i]);
        for (let k = 0; k < records.length; k++)
        {
            const instruction = records[k];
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
    hashBlocks(read, blocks, tables, helpersOf(blocks));
    return lanesText();
}

/** Forming already knows the helpers whose pages it must watch.
 * @param {(address: number) => number} read @param {Block[]} blocks
 * @param {SwitchTable[]} tables @param {ReturnType<typeof helpersOf>} helpers */
function hashBlocks(read, blocks, tables, helpers){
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
    const slots = slotsOf(blocks);
    for (let i = 0; i < slots.length; i++)
    {
        const slot = slots[i];
        mixBytes(read, slot[0], slot[0] + slot[1]);
    }
    for (let i = 0; i < helpers.length; i++)
    {
        const { address, length } = helpers[i];
        mixLanes(0x48);
        mixBytes(read, address, address + length);
    }
}

/** @param {(address: number) => number} read @param {number} start @param {number} end */
export function mixBytes(read, start, end){
    for (let address = start; address < end; address++)
    {
        mixLanes(read(address));
    }
}

/** @param {number} word */
export function mixWord(word){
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
    return lanesText();
}

/**
 * `hashOfPlan`'s two lanes, FNV-1a's (0, 1) and the positioned one's (2, 3), each as
 * its high and low 16 bits, and the bytes mixed (4): a 32-bit lane held whole passes
 * a small integer's 31 bits, and every step of it was a number made anew where the
 * hashing is not optimised (a Chrome or Electron tab).
 */
const LANES = new Int32Array(5);

export function startLanes(){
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
export function mixLanes(byte){
    stepLane(0, byte);
    // `positionStep`: the byte with its place's low byte.
    stepLane(2, byte ^ LANES[4] & 0xff);
    LANES[4] = LANES[4] + 1 & 0x3fffffff;
}

/** @param {number} at */
export function laneWord(at){
    return LANES[at] << 16 | LANES[at + 1];
}

/** The hash mixed since `startLanes`. */
export const lanesText = ()=>hashText(laneWord(2), laneWord(0));

/** Whether the lanes are those of a hash's text (`lanesText`): one
 * compared for every region met is made no text for. @param {string} hash @returns {boolean} */
export function lanesAre(hash){
    for (let k = 0; k < 16; k++)
    {
        const digit = LANES[(k >> 2) + 2 & 3] >>> 12 - 4 * (k & 3) & 15;
        if (hash.charCodeAt(k) !== (digit < 10 ? 48 : 87) + digit)
        {
            return false;
        }
    }
    return hash.length === 16;
}

/** The lanes as one number, 52 bits of their 64: what a look is told from a later one by. */
export const lanesNumber = ()=>((LANES[2] << 4 | LANES[0] >>> 12) * 2 ** 32)
    + ((LANES[3] << 16 | LANES[1]) >>> 0);

/**
 * How an instruction ends a block, or null when it does not.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {number} next
 * @param {Block['exit']} [probe]  a leaf test keeps no exit
 * @returns {Block['exit'] | null}
 */
function exitOf(instruction, next, probe){
    const { op, operands, cc, faults } = instruction;
    if (faults === 'halt')
    {
        return exitRecord(probe, 'hlt', next);
    }
    if (faults === 'invalid')
    {
        return exitRecord(probe, 'fault', next);
    }
    if (faults === 'trap')
    {
        return exitRecord(probe, 'trap', next);
    }
    const target = operands[0]?.target ?? 0;
    switch (op)
    {
        case 'jmp':
            return operands[0].kind === 'rel'
                ? exitRecord(probe, 'jump', next, target)
                : exitRecord(probe, 'indirect', next);
        case 'call':
            // `call $+5` pushes its return address. A call edge would give
            // its successor two different x87 tops at a return.
            if (operands[0].kind === 'rel' && target === next && !instruction.prefixes.operand)
            {
                return null;
            }
            return operands[0].kind === 'rel'
                ? exitRecord(probe, 'call', next, target)
                : exitRecord(probe, 'indirect', next);
        case 'ret':
            return exitRecord(probe, 'ret', next);
        case 'loop': case 'loope': case 'loopne': case 'jecxz':
            return exitRecord(probe, 'loop', next, target, next);
        default:
            if (cc !== undefined && op.startsWith('j'))
            {
                return exitRecord(probe, 'jcc', next, target, next);
            }
            return null;
    }
}

/** @param {Block['exit'] | undefined} probe @param {ExitKind} kind @param {number} next
 * @param {number} [target] @param {number} [fallthrough] @returns {Block['exit']} */
function exitRecord(probe, kind, next, target, fallthrough){
    const exit = /** @type {Exit | undefined} */ (probe) ?? new Exit(next);
    exit.kind = kind;
    exit.next = next;
    exit.goTo(target && whole(target), fallthrough && whole(fallthrough));
    return exit;
}
