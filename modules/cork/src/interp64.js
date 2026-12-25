/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The interpreter tier for long mode: the 64-bit decoder and model
 * (`ir64.js`) run instruction by instruction over cork's 64-bit state block
 * (`ownLayout({ bits: 64 })`), as `interp.js` runs 32-bit code over the
 * 32-bit one. Slow -- every value a BigInt -- and the only tier long mode has
 * until the translator takes 64-bit code; what it leaves in the block is what
 * the translator will have to.
 *
 * The registers and the XMM registers are views of the block itself; RIP and
 * the flags word are the state's own between `syncIn` and `syncOut`. Memory
 * is the 32-bit tier's (`BlockMemory`): the same page flags, the same faults
 * with the address an access could not reach, the same notes of a store into
 * translated code. An address past the space (4 GiB, or `spaceLayout`'s) faults.
 */

import { MODE_64, decodeScratch } from './decode/decoder.js';
import { storeVector } from './ir-simd.js';
import { TF } from './decode/table.js';
import { eflagsOf } from './emit/flags.js';
import { blockMemoryOf } from './interp.js';

/** @typedef {import('./interp.js').BlockMemory} BlockMemory */
import { Fault, Unsupported, asChange } from './ir.js';
import { evaluate64, freshX87 } from './ir64.js';
import { LOW_SPACE, Tables, codeRangesAt, mmuAt, pageFlagsAt } from './runtime/layout.js';

const BLOCK = 2 ** 32;

/**
 * Long mode's view of the 32-bit tier's memory: BigInt addresses and values,
 * quadword and wider accesses as dwords, every part of one tested before any
 * is written, so a store that faults on its second page writes nothing. A
 * space past 4 GiB (`spaceLayout`) is a `BlockMemory` a 4 GiB block, each over
 * its block's part of the space's page flags, code granules and frame table,
 * whose 4-byte entries hold a delta of the address's low half.
 */
class WindowMemory {
    /**
     * @param {BlockMemory} first  the block below 4 GiB
     * @param {WebAssembly.Memory} memory
     * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
     * @param {((address: number, size: number) => void) | null} onCodeWrite
     * @param {{ faultEip: number, frameAway: ((frame: number) => boolean) | null }} owner
     */
    constructor(first, memory, layout, onCodeWrite, owner){
        this.memory = first;
        this.owner = owner;
        this.space = BigInt(layout.space ?? LOW_SPACE);
        /** @type {BlockMemory[]} each 4 GiB block's, made as it is first reached */
        this.blocks = [first];
        /** @param {number} high */
        this.makeBlock = high=>{
            const block = blockMemoryOf(memory, /** @type {any} */ ({ ...layout,
                pageFlags: pageFlagsAt(layout) + high * Tables.PAGE_FLAGS_SIZE,
                codeRanges: codeRangesAt(layout) + high * Tables.PAGE_FLAGS_SIZE * 2,
                // A memory64's entries are 8 bytes, each a delta of the whole address.
                mmu: mmuAt(layout) + high * Tables.MMU_SIZE * ((layout.entryBytes ?? 4) / 4),
                blockBase: high * BLOCK }),
            onCodeWrite && ((address, size)=>onCodeWrite(address + high * BLOCK, size)), {
                get faultEip(){
                    return owner.faultEip;
                },
                frameAway: frame=>owner.frameAway?.(frame + high * (BLOCK >>> 16)) === true,
            });
            block.atomic = first.atomic;
            block.readThrough = first.readThrough;
            return block;
        };
    }

    /**
     * Where the access lies: its address as a number, or -1 where its bytes lie
     * in two 4 GiB blocks, each byte to be placed on its own. Past the space it
     * faults.
     *
     * @param {bigint} address @param {number} size
     */
    place(address, size){
        if (address + BigInt(size) > this.space)
        {
            throw new Fault(13, this.owner.faultEip);
        }
        const at = Number(address);
        return at % BLOCK + size > BLOCK ? -1 : at;
    }

    /**
     * Every block's views made again where the memory grew (`BlockMemory.fit`): a
     * frame faulted in past where they ended is read through the views of now in
     * whichever block it lies.
     */
    fit(){
        for (const block of this.blocks)
        {
            block?.fit();
        }
    }

    /** The memory of the block `at` lies in. @param {number} at */
    blockOf(at){
        const high = Math.floor(at / BLOCK);
        return this.blocks[high] ?? (this.blocks[high] = this.makeBlock(high));
    }

    /**
     * A fault a block raised, named at the address in the space.
     *
     * @param {unknown} error @param {number} at
     */
    spaceFault(error, at){
        if (error instanceof Fault && /** @type {any} */ (error).address !== undefined)
        {
            /** @type {any} */ (error).address += at - at % BLOCK;
        }
        return error;
    }

    /** @param {bigint} address @param {number} size */
    probeStore(address, size){
        const at = this.place(address, size);
        if (at < 0)
        {
            for (let offset = 0; offset < size; offset++)
            {
                this.probeStore(address + BigInt(offset), 1);
            }
            return;
        }
        try
        {
            this.blockOf(at).probeStore(at % BLOCK, size);
        }
        catch (e){
            throw this.spaceFault(e, at);
        }
    }

    /** @param {bigint} address @param {number} size @returns {bigint} */
    read(address, size){
        const at = this.place(address, size);
        if (at < 0)
        {
            let value = 0n;
            for (let offset = 0; offset < size; offset++)
            {
                value |= this.read(address + BigInt(offset), 1) << BigInt(offset * 8);
            }
            return value;
        }
        const block = this.blockOf(at);
        const low = at % BLOCK;
        try
        {
            if (size <= 4)
            {
                return BigInt(block.read(low, size) >>> 0);
            }
            // The first dword first: a fault names the lowest byte that is not there.
            let value = 0n;
            for (let offset = 0; offset < size; offset += 4)
            {
                value |= BigInt(block.read(low + offset, 4) >>> 0) << BigInt(offset * 8);
            }
            return value;
        }
        catch (e){
            throw this.spaceFault(e, at);
        }
    }

    /** @param {bigint} address @param {number} size @param {bigint} value */
    write(address, size, value){
        const at = this.place(address, size);
        if (at < 0)
        {
            // Every page the store reaches is tested before a byte of it lands.
            this.probeStore(address, size);
            for (let offset = 0; offset < size; offset++)
            {
                this.write(address + BigInt(offset), 1, value >> BigInt(offset * 8) & 0xffn);
            }
            return;
        }
        const block = this.blockOf(at);
        const low = at % BLOCK;
        try
        {
            if (size <= 4)
            {
                block.write(low, size, Number(value & 0xffffffffn));
                return;
            }
            // Every page the store reaches is tested before a byte of it lands.
            if (block.inaccessible(low, size))
            {
                throw block.fault(low, size, true);
            }
            for (let offset = 0; offset < size; offset += 4)
            {
                block.write(low + offset, 4, Number(value >> BigInt(offset * 8) & 0xffffffffn));
            }
        }
        catch (e){
            throw this.spaceFault(e, at);
        }
    }
}

/**
 * Whether the instruction is one the atomic variant makes indivisible: a
 * `lock` prefix on a memory form, or `xchg` with a memory operand. Not
 * `cmpxchg16b`: no host access swaps sixteen bytes at once, and it runs plain
 * holding the process's lock word (`BlockMemory.held`).
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 */
const isLocked = instruction=>instruction.memory === true && instruction.op !== 'cmpxchg16b'
    && (instruction.prefixes.lock === true || instruction.op === 'xchg');

/**
 * The memory a locked instruction's one attempt sees (`evaluateLocked`): its
 * operand read as one load, the value it would store kept for the swap.
 */
class LockedAccess64 {
    /** @param {WindowMemory} memory */
    constructor(memory){
        this.memory = memory;
        this.address = -1n;
        // Where the operand lies in its block (`place`), and the block.
        this.at = 0;
        /** @type {BlockMemory | null} */
        this.block = null;
        this.size = 0;
        this.old = 0n;
        this.value = 0n;
        this.wrote = false;
    }

    /** Another attempt, over `memory`. @param {WindowMemory} memory */
    reset(memory){
        this.memory = memory;
        this.address = -1n;
        this.wrote = false;
    }

    /** @param {bigint} address @param {number} size @returns {bigint} */
    read(address, size){
        const at = this.address < 0n && size <= 8 ? this.memory.place(address, size) : -1;
        if (at >= 0)
        {
            const block = this.memory.blockOf(at);
            this.block = block;
            this.address = address;
            this.at = at % BLOCK;
            this.size = size;
            this.old = size === 8 ? block.loadQword(this.at)
                : BigInt(block.loadLocked(this.at, size) >>> 0);
            return this.old;
        }
        return address === this.address && size === this.size ? this.old
            : this.memory.read(address, size);
    }

    /** @param {bigint} address @param {number} size @param {bigint} value */
    write(address, size, value){
        if (address === this.address && size === this.size)
        {
            this.value = value;
            this.wrote = true;
            return;
        }
        this.memory.write(address, size, value);
    }

    /** Whether memory still held what the attempt read, the value it made now there. */
    swap(){
        if (this.address < 0n)
        {
            return true;
        }
        const { at } = this;
        const block = /** @type {BlockMemory} */ (this.block);
        const next = this.wrote ? this.value : this.old;
        return this.size === 8
            ? block.exchangeQword(at, this.old, BigInt.asUintN(64, next)) === this.old
            : block.exchangeLocked(at, this.size, Number(this.old), Number(next & 0xffffffffn));
    }
}

/**
 * A locked instruction in the atomic variant, as the 32-bit tier's
 * (`lockedStep`): the model run over the value memory holds, its result
 * swapped in only if memory still holds that, and the instruction again -
 * registers and flags as they were - if another executor's store came between.
 *
 * @param {import('./decode/decoder.js').Instruction} instruction
 * @param {BlockState64} state
 */
function evaluateLocked(instruction, state){
    const memory = state.memory;
    // Kept on the state: a locked instruction runs millions of times, and a
    // snapshot and an access made per run are garbage for the collector.
    const { lockedRegisters: registers, lockedAccess: access } = state;
    registers.set(state.r);
    const { rip, rflags, retired } = state;
    for (;;)
    {
        access.reset(memory);
        state.memory = /** @type {any} */ (access);
        try
        {
            evaluate64(instruction, state);
        }
        finally
        {
            state.memory = memory;
        }
        if (access.swap())
        {
            return;
        }
        state.r.set(registers);
        state.rip = rip;
        state.rflags = rflags;
        state.retired = retired;
    }
}

/**
 * A `State64` over cork's 64-bit state block.
 */
class BlockState64 {
    /**
     * @param {WebAssembly.Memory} memory
     * @param {import('../../core/src/layers/cpu/engine.js').StateLayout} layout
     * @param {((address: number, size: number) => void) | null} onCodeWrite
     * @param {(() => number) | undefined} rdtsc
     * @param {import('./ir64.js').State64['ports']} ports
     */
    constructor(memory, layout, onCodeWrite, rdtsc, ports){
        if (layout.bits !== 64)
        {
            throw new Error('cork: the long-mode interpreter runs over a 64-bit layout');
        }
        this.view = new DataView(memory.buffer);
        this.layout = layout;
        this.r = new BigUint64Array(memory.buffer, layout.regs, 16);
        this.xmm = new Uint32Array(memory.buffer, layout.xmm, 64);
        this.rip = this.view.getBigUint64(layout.eip, true);
        this.rflags = eflagsOf(this.view, layout);
        this.faultEip = 0;
        /**
         * The host's answer to a frame paged out or trimmed (Cellar's frames): true
         * once it is in, false for the access's fault.
         *
         * @type {((frame: number) => boolean) | null}
         */
        this.frameAway = null;
        this.blockMemory = blockMemoryOf(memory, layout, onCodeWrite, this);
        this.memory = new WindowMemory(this.blockMemory, memory, layout, onCodeWrite, this);
        this.halted = false;
        this.retired = 0;
        // As the 32-bit state's (`interp.js`).
        this.until = Infinity;
        this.work = 0;
        /** @type {number[]} */
        this.trapped = [];
        this.stepping = false;
        this.shadow = false;
        this.rdtsc = rdtsc;
        this.ports = ports;
        /** @type {number | undefined} the processor `cpuid` names */
        this.processor = undefined;
        this.lockedRegisters = new BigUint64Array(16);
        this.lockedAccess = new LockedAccess64(this.memory);
    }

    get mxcsr(){
        return this.view.getUint32(this.layout.mxcsr, true);
    }

    set mxcsr(value){
        this.view.setUint32(this.layout.mxcsr, value >>> 0, true);
    }

    get fsBase(){
        return this.view.getBigUint64(this.layout.fsBase, true);
    }

    /**
     * The x87 unit as the block holds it, as the 32-bit block does: a double
     * every sixteen bytes, the quadword a `fild` left exact beside it, and the
     * words past the registers.
     *
     * @returns {import('./ir64.js').X87State}
     */
    loadX87(){
        const { view, layout } = this;
        const unit = freshX87();
        // As bits: a register MMX wrote holds a quadword, not a double, and the
        // language leaves the bits of a NaN read as a float to the engine.
        for (let i = 0; i < 8; i++)
        {
            unit.f80bits[i] = view.getBigInt64(layout.x87 + i * 16, true);
        }
        unit.top = view.getUint8(layout.x87Top) & 7;
        unit.empty = view.getUint8(layout.x87Empty);
        unit.control = view.getUint16(layout.x87Control, true);
        unit.status = view.getUint16(layout.x87Status, true);
        // The 64-bit layout always has the place (`longLayout`).
        unit.x87Exact = view.getUint8(/** @type {number} */ (layout.x87Exact));
        for (let i = 0; i < 8; i++)
        {
            if ((unit.x87Exact >>> i & 1) !== 0)
            {
                unit.x87Shadow[i] = view.getBigInt64(layout.x87 + i * 16 + 8, true);
            }
        }
        return unit;
    }

    /** @param {import('./ir64.js').X87State} unit */
    storeX87(unit){
        const { view, layout } = this;
        for (let i = 0; i < 8; i++)
        {
            view.setBigInt64(layout.x87 + i * 16, unit.f80bits[i], true);
            if ((unit.x87Exact >>> i & 1) !== 0)
            {
                view.setBigInt64(layout.x87 + i * 16 + 8, unit.x87Shadow[i], true);
            }
        }
        view.setUint8(layout.x87Top, unit.top & 7);
        view.setUint8(layout.x87Empty, unit.empty & 0xff);
        view.setUint16(layout.x87Control, unit.control & 0xffff, true);
        view.setUint16(layout.x87Status, unit.status & 0xffff, true);
        view.setUint8(/** @type {number} */ (layout.x87Exact), unit.x87Exact & 0xff);
    }

    get gsBase(){
        return this.view.getBigUint64(this.layout.gsBase, true);
    }

    /** RIP as a number, for a host that keeps addresses as numbers. */
    get eip(){
        return Number(this.rip);
    }

    set eip(value){
        this.rip = BigInt(value);
    }

    /** Takes RIP and folds any pending translated flags before the interpreter writes the word. */
    syncIn(){
        this.rip = this.view.getBigUint64(this.layout.eip, true);
        this.rflags = eflagsOf(this.view, this.layout);
    }

    /** Writes them back. */
    syncOut(){
        this.view.setBigUint64(this.layout.eip, BigInt.asUintN(64, this.rip), true);
        this.view.setUint32(this.layout.eflags, this.rflags >>> 0, true);
    }
}

BlockState64.prototype.storeVector = storeVector;

/**
 * @param {{ memory: WebAssembly.Memory,
 *     layout: import('../../core/src/layers/cpu/engine.js').StateLayout,
 *     writeTrace?: import('./runtime/write-trace.js').StoreObserver,
 *     onCodeWrite?: (address: number, size: number) => void,
 *     rdtsc?: () => number, ports?: import('./ir64.js').State64['ports'],
 *     readThrough?: [number, number][], atomic?: boolean }} what
 *     `readThrough` and `atomic` as `blockState`'s
 */
export function blockState64(what){
    const { memory, layout, onCodeWrite, rdtsc, ports, readThrough = [], atomic = false } = what;
    const state = new BlockState64(memory, layout, onCodeWrite ?? null, rdtsc, ports);
    state.blockMemory.atomic = atomic;
    state.blockMemory.readThrough = readThrough;
    const trace = what.writeTrace;
    if (trace)
    {
        trace.observe(state, state, 'storeVector');
        trace.observe(state.memory, state, 'write');
        trace.swaps(state.blockMemory, state);
        const make = state.memory.makeBlock;
        state.memory.makeBlock = high=>{
            const block = make(high);
            trace.swaps(block, state);
            return block;
        };
    }
    return state;
}

/**
 * Runs up to `budget` instructions of long-mode code from the state's RIP and
 * answers how many it retired. It stops early after an instruction that
 * wrote the trap port (the host answers it), at a `hlt`, or where
 * `options.shouldStop` says so before a run of instructions -- the first, and
 * each one a jump began; `options.onStep` hears each run's start and whether a
 * jump led there. A fault or an instruction the model has no case for is
 * thrown, RIP left at the instruction.
 *
 * @param {BlockState64} state
 * @param {number} budget
 * @param {{ shouldStop?: () => boolean, onStep?: (at: number, jumped: boolean) => void,
 *     force?: boolean, jumped?: boolean }} [options]
 */
export function interpret64(state, budget, options = {}){
    const before = state.retired;
    state.until = before + budget;
    const memory = state.blockMemory;
    // A growing memory may have grown since the last run (`fit`): a page the
    // host opened past where the memory ended is read through the views of now,
    // in every 4 GiB block.
    state.memory.fit();
    const space = Number(state.memory.space);
    /** @param {number} address */
    const fetch = address=>{
        if (address >= space)
        {
            throw new Fault(14, Number(state.rip));
        }
        fetched = address;
        return state.memory.blockOf(address).read(address % BLOCK, 1);
    };
    /** The address the last byte was fetched from, whose block a fetch's fault is named in. */
    let fetched = 0;
    let jumped = false;
    let first = true;
    let runStart = true;
    try
    {
        while (state.retired < state.until && !state.halted)
        {
            const at = Number(state.rip);
            if (runStart)
            {
                if (!(first && options.force) && options.shouldStop?.())
                {
                    break;
                }
                options.onStep?.(at, jumped);
            }
            first = false;
            state.faultEip = at;
            /** @type {ReturnType<typeof decodeScratch>} */
            let instruction;
            try
            {
                // Run and let go: one record rewritten a step, as a callee's test does.
                instruction = decodeScratch(fetch, at, MODE_64);
            }
            catch (e){
                // Named at its whole address, as a data access's fault is.
                throw state.memory.spaceFault(e, fetched);
            }
            if ('refused' in instruction)
            {
                if (instruction.invalid)
                {
                    throw new Fault(6, at);
                }
                throw new Unsupported(instruction.reason, at);
            }
            const fallthrough = at + instruction.length;
            try
            {
                if (/** @type {{ atomic?: boolean }} */ (memory).atomic === true
                    && isLocked(instruction))
                {
                    evaluateLocked(instruction, state);
                }
                else if (instruction.op === 'cmpxchg16b' && instruction.prefixes.lock === true)
                {
                    state.blockMemory.held(()=>evaluate64(instruction, state));
                }
                else
                {
                    evaluate64(instruction, state);
                }
            }
            catch (e){
                throw asChange(e, instruction);
            }
            jumped = Number(state.rip) !== fallthrough;
            // The host looks at TF before the next one.
            runStart = jumped || (state.rflags & TF) !== 0;
            if (state.trapped.length > 0)
            {
                break;
            }
        }
    }
    finally
    {
        options.jumped = jumped;
    }
    return state.retired - before;
}
