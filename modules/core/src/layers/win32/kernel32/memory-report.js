/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Who holds a block of a program's memory, and who wrote it, told at the moment the program goes
 * wrong: a diagnostic, for a fault whose cause is a block given out while it is in use. What the
 * registers and the stack lead to is told with the words around it, every pointer to it in all of
 * the program's memory with what kind of place each is in, the host's last writes of its page, and
 * where each thread stands.
 *
 * A probe (`probes`) stops the program before it goes wrong. At an address of a module's code it
 * looks at a register, or at what one points at, and a value outside its bounds ends in the same
 * report, the program standing still; or at a range that has to be zeros. The look is guest code in a gap of that module's own code:
 * nothing is placed for it, and a value within bounds leaves for no host.
 * cold: a diagnostic.
 */

import { keepRoots, rootsOf } from '../../../system/stop-roots.js';
import { wholeAddress } from '../../../system/address.js';
import { askForWrites, hostWriteCount, hostWritesOf, keepEvents, lastEvents, lastHostWrites } from '../../../system/host-writes.js';

const COMMIT = 0x1000;
const [PRIVATE, MAPPED, IMAGE] = [0x20000, 0x40000, 0x1000000];
const CHUNK = 1 << 20;
const PAGE = 4096;
/** What of a block is told, its words either side of its start. */
const AROUND = 32;
/** How far past its start a pointer into it is its own. */
const INSIDE = 256;
/** Candidates, places told of each, slots of a stack looked at. */
const BLOCKS = 24;
const PLACES = 24;
const SLOTS = 160;
const LONG = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11',
    'r12', 'r13', 'r14', 'r15'];
const SHORT = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];

const hex = (/** @type {number | bigint} */ value)=>`0x${value.toString(16)}`;

/** @typedef {{ base: number, allocation: number, size: number, state: number, protect: number, type: number }} Region */
/**
 * @typedef {Object} Probe
 * @property {string} module  its file's name
 * @property {number} at  the instruction's place past the module's base
 * @property {string} [value]  a register's name, or `[name+displacement]`: what is looked at
 * @property {number} [low] @property {number} [high]  the least it may be, and what it is below
 * @property {boolean} [zero]  whether zero is right too, true unless said
 * @property {number} [align]  what it is a multiple of
 * @property {string} [from]  in place of `value`: where a range that has to be zeros begins,
 *     `name+displacement`
 * @property {string} [bytes]  how long it is, a register's name or `[name+displacement]`
 * @property {number} [scale]  times this, 1, 2, 4 or 8
 * @property {number} [least]  a shorter one is not looked at
 * @property {number} [most]  nor a longer
 * @property {number} [aligned]  nor one whose register is no multiple of this
 *     With `low` a word of the range is wrong only where it is not zero and below that.
 */

/**
 * @param {Object} host
 * @param {4 | 8} host.word
 * @param {(address: number, length: number) => Uint8Array} host.read
 * @param {(address: number, bytes: Uint8Array) => void} host.write
 * @param {(address: number) => Region | null} host.regionAt  null past the top of the space
 * @param {(address: number) => { name: string, base: number } | null} host.moduleOf
 * @param {() => any[]} host.threads
 * @param {() => any} host.current
 * @param {() => bigint[]} host.registers  the running thread's
 * @param {(read: (at: number) => number, at: number) => { length: number, op: string }} host.decode
 * @param {(line: string) => void} host.say
 * @param {{ probes?: Probe[], events?: boolean, faults?: boolean, standsIn?: string,
 *     value?: string, array?: string, roots?: number }} asked  `events`: memory given
 *     and taken and threads stopped are kept, for the report; `faults`: a fault the program may
 *     well catch is reported too; `standsIn`: a module's file, at a fault of whose code the
 *     program stands once it was told; `array`: what a managed array that held the bad pointer
 *     is known by, the register with its length; `roots`: of how many stops of a collector's the
 *     threads' registers and stacks are kept, to say who held the array
 */
export function createMemoryReport(host, asked){
    const { word, say } = host;
    const NAMES = word === 8 ? LONG : SHORT;
    let reports = 0;
    asked.events && keepEvents();
    asked.roots && keepRoots(asked.roots);
    /** The probes' stops, by where the breakpoint stands. @type {Map<number, { probe: Probe, at: number }>} */
    const stops = new Map();

    /** Bytes, null where they cannot be read. @param {number} address @param {number} length */
    const bytesAt = (address, length)=>{
        try
        {
            return host.read(address, length);
        }
        catch {
            return null;
        }
    };
    /** @param {number} address */
    const wordAt = address=>{
        const bytes = bytesAt(address, word);
        if (bytes === null)
        {
            return null;
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, word);
        return word === 8 ? view.getBigUint64(0, true) : BigInt(view.getUint32(0, true));
    };
    /** Every committed region of the space. @returns {Region[]} */
    const regions = ()=>{
        const list = [];
        for (let at = 0, steps = 0; steps < 2_000_000; steps++)
        {
            const region = host.regionAt(at);
            if (region === null || !(region.size > 0))
            {
                break;
            }
            region.state === COMMIT && list.push(region);
            at = region.base + region.size;
        }
        return list;
    };
    /** Each thread's stack, and where it stands. */
    const stacks = ()=>host.threads().map(thread=>{
        const teb = wholeAddress(thread.tebAddress ?? 0);
        const [top, bottom] = teb === 0 ? [0n, 0n] : [wordAt(teb + word), wordAt(teb + 2 * word)];
        const own = thread === host.current();
        const gpr = own ? host.registers() : savedRegisters(thread);
        return { thread, own, top: Number(top ?? 0), bottom: Number(bottom ?? 0), gpr,
            sp: Number(thread.resumeStack != null && !own ? wholeAddress(thread.resumeStack)
                : gpr[4] ?? 0n) };
    });
    /** A stopped thread's registers, as its context keeps them. @param {any} thread @returns {bigint[]} */
    const savedRegisters = thread=>{
        const { block, layout, reg32 } = thread.context ?? {};
        if (!block || layout?.regs === undefined)
        {
            return reg32 ? Array.from(reg32, (/** @type {number} */ value)=>BigInt(value >>> 0)) : [];
        }
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        const pending = thread.resumeRegisters?.long?.gpr;
        return Array.from({ length: NAMES.length }, (_, index)=>{
            if (pending?.[index] !== undefined)
            {
                return BigInt.asUintN(64, pending[index]);
            }
            if (word === 4)
            {
                return BigInt(reg32[index] >>> 0);
            }
            const value = view.getBigUint64(layout.regs + index * 8, true);
            return index < 8 ? value & 0xffffffff00000000n | BigInt(reg32[index] >>> 0) : value;
        });
    };
    /**
     * What kind of place an address is, as a person looks for it.
     *
     * @param {number} address @param {Region | null} region @param {ReturnType<typeof stacks>} standing
     */
    const placeOf = (address, region, standing)=>{
        const whose = standing.find(({ bottom, top })=>address >= bottom && address < top);
        if (whose)
        {
            return `stack of thread ${whose.thread.id} ${whose.thread.name ?? ''} ${
                address < whose.sp ? `BELOW its stack pointer by ${hex(whose.sp - address)}, dead`
                    : `${hex(address - whose.sp)} above its stack pointer, LIVE`}`;
        }
        const module = host.moduleOf(address);
        if (module)
        {
            return `image ${module.name}+${hex(address - module.base)}`;
        }
        if (region === null)
        {
            return 'nowhere';
        }
        const kind = region.type === PRIVATE ? 'private' : region.type === MAPPED ? 'mapped'
            : region.type === IMAGE ? 'image' : hex(region.type);
        return `${kind} memory of ${hex(region.allocation)}+${hex(address - region.allocation)
        } protect ${hex(region.protect)}`;
    };
    /** Words of memory told, four a line. @param {number} from @param {number} count @param {number} mark */
    const words = (from, count, mark)=>{
        for (let at = 0; at < count; at += 4)
        {
            const line = [0, 1, 2, 3].map(k=>{
                const address = from + (at + k) * word;
                return `${address === mark ? '>' : ' '}${wordAt(address)?.toString(16)
                    .padStart(word * 2, '0') ?? '?'.repeat(word * 2)}`;
            });
            say(`    ${hex(from + at * word)}:${line.join('')}`);
        }
    };

    /**
     * Every place in `all` that holds a pointer into one of `blocks`, or the value `same`.
     *
     * @param {Region[]} all @param {number[]} blocks @param {bigint} same
     * @param {number[]} [sizes]  how far past its start a pointer into each is its own
     */
    const search = (all, blocks, same, sizes = blocks.map(()=>INSIDE))=>{
        const found = blocks.map(()=>/** @type {{ at: number, past: number, region: Region }[]} */ ([]));
        const counts = blocks.map(()=>0);
        /** @type {{ at: number, region: Region }[]} */
        const equal = [];
        let equals = 0;
        let unread = 0;
        let looked = 0;
        const highs = blocks.map(block=>Math.floor(block / 2 ** 32));
        const lows = blocks.map(block=>block >>> 0);
        const least = Math.min(...lows, Infinity);
        const most = Math.max(...lows, -Infinity) + Math.max(...sizes, 0);
        const [sameLow, sameHigh] = [Number(same & 0xffffffffn), Number(same >> 32n)];
        const step = word === 8 ? 1 : 0;
        for (const region of all)
        {
            for (let from = region.base; from < region.base + region.size; from += CHUNK)
            {
                const length = Math.min(CHUNK, region.base + region.size - from);
                // The next word too, for a pointer across the end.
                const bytes = bytesAt(from, length);
                if (bytes === null)
                {
                    unread += length;
                    continue;
                }
                looked += length;
                const view = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
                const fours = new Uint32Array(view.buffer, view.byteOffset, length >>> 2);
                for (let k = 0; k < fours.length - step; k++)
                {
                    const low = fours[k];
                    if (low === sameLow && (step === 0 || fours[k + 1] === sameHigh))
                    {
                        equals++;
                        equal.length < PLACES && equal.push({ at: from + k * 4, region });
                    }
                    if (low < least || low >= most)
                    {
                        continue;
                    }
                    for (let n = 0; n < blocks.length; n++)
                    {
                        if (low >= lows[n] && low < lows[n] + sizes[n]
                            && (step === 0 || fours[k + 1] === highs[n]))
                        {
                            counts[n]++;
                            found[n].length < PLACES && found[n].push({ at: from + k * 4,
                                past: low - lows[n], region });
                        }
                    }
                }
            }
        }
        return { found, counts, equal, equals, unread, looked };
    };

    /**
     * The managed arrays the places of `same` are elements of: a header of four words, its type,
     * none, none and its length, which is `length`, then the elements, a word each.
     *
     * @param {number[]} places @param {number} length
     */
    const arraysOf = (places, length)=>{
        /** @type {{ base: number, index: number }[]} */
        const arrays = [];
        for (const place of places)
        {
            const before = Math.min(length * word, 1 << 20);
            const head = 4 * word;
            const from = place - before - head;
            const bytes = bytesAt(from, before + head);
            if (bytes === null)
            {
                continue;
            }
            const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
            const at = (/** @type {number} */ offset)=>(word === 8
                ? Number(view.getBigUint64(offset, true)) : view.getUint32(offset, true));
            for (let start = before; start >= 0; start -= word)
            {
                if (at(start + 3 * word) === length && at(start + word) === 0
                    && at(start + 2 * word) === 0 && at(start) > 0xffff)
                {
                    arrays.push({ base: from + start, index: (before - start) / word });
                }
            }
        }
        return arrays;
    };
    /**
     * An array told whole: the elements that are not zero, run by run, and whose its pages are.
     *
     * @param {{ base: number, index: number }} array @param {number} length
     * @param {(address: number) => string} where
     */
    const tellArray = ({ base, index }, length, where)=>{
        say(`=== an array at ${hex(base)}, ${length} elements, the bad one ${index}, ${
            hex(4 * word + index * word)} from its start, ${hex((base + (4 + index) * word) % PAGE)
        } in its page: ${where(base)}`);
        words(base, 4, base + 3 * word);
        const first = base + 4 * word;
        let run = -1;
        for (let k = 0; k <= length; k++)
        {
            const filled = k < length && (wordAt(first + k * word) ?? 0n) !== 0n;
            if (filled && run < 0)
            {
                run = k;
            }
            if (!filled && run >= 0)
            {
                const told = Array.from({ length: Math.min(k - run, 16) }, (_, n)=>
                    wordAt(first + (run + n) * word)?.toString(16));
                say(`  elements ${run}..${k - 1} not zero: ${told.join(' ')}${
                    k - run > 16 ? ' ...' : ''}`);
                run = -1;
            }
        }
        say('  who held an address of it as a collector had the threads stopped:');
        rootsOf(base, first + length * word).forEach(line=>say(`    ${line}`));
        say('  its memory past its end:');
        words(first + length * word, 32, 0);
        hostWritesOf(base, first + length * word).forEach(line=>say(`  host: ${line}`));
    };
    /**
     * The fours from `place` on, as far as they are not zero, 32 bytes at most: what is looked for
     * elsewhere, where it was copied from or who writes such.
     *
     * @param {number} place
     */
    const rowAt = place=>{
        const bytes = bytesAt(place - 16, 48);
        if (bytes === null)
        {
            return null;
        }
        const fours = Array.from({ length: 12 }, (_, k)=>new DataView(bytes.buffer,
            bytes.byteOffset).getUint32(k * 4, true));
        let [from, to] = [4, 5];
        while (from > 0 && fours[from - 1] !== 0)
        {
            from--;
        }
        while (to < 12 && fours[to] !== 0)
        {
            to++;
        }
        return fours.slice(from, to);
    };
    /**
     * Where else a row of fours lies, and one that goes on as it does: each four as much past the
     * one before.
     *
     * @param {Region[]} all @param {number[]} row @param {(address: number) => string} where
     */
    const tellRow = (all, row, where)=>{
        say(`=== the row ${row.map(four=>four.toString(16)).join(' ')} elsewhere in the memory:`);
        let count = 0;
        for (const region of all)
        {
            for (let from = region.base; from < region.base + region.size; from += CHUNK)
            {
                const length = Math.min(CHUNK, region.base + region.size - from);
                const bytes = bytesAt(from, length);
                if (bytes === null)
                {
                    continue;
                }
                const view = bytes.byteOffset % 4 === 0 ? bytes : bytes.slice();
                const fours = new Uint32Array(view.buffer, view.byteOffset, length >>> 2);
                for (let k = fours.indexOf(row[0]); k >= 0; k = fours.indexOf(row[0], k + 1))
                {
                    if (row.every((four, n)=>fours[k + n] === four))
                    {
                        count++;
                        if (count <= PLACES)
                        {
                            const at = from + k * 4;
                            say(`  ${hex(at)}: ${where(at)}`);
                            count <= 8 && words(at - at % word - 4 * word, 12, at - at % word);
                        }
                    }
                }
            }
        }
        say(`  ${count} places in all`);
    };

    /**
     * The report: `why`, at `rip`. `block`, where it is known, is told first.
     *
     * @param {string} why @param {number} rip @param {number | null} [block] @param {bigint} [value]
     */
    const report = (why, rip, block = null, value = undefined)=>{
        const began = performance.now();
        const gpr = host.registers();
        say(`===== memory report ${++reports} at ${began.toFixed(1)} ms: ${why}`);
        const standing = stacks();
        const all = regions();
        const regionOf = (/** @type {number} */ address)=>all.find(({ base, size })=>
            address >= base && address < base + size) ?? null;
        say(`at ${hex(rip)}, ${placeOf(rip, regionOf(rip), standing)}, thread ${host.current()?.id} ${
            host.current()?.name ?? ''}`);
        NAMES.forEach((name, index)=>{
            const address = Number(gpr[index] ?? 0n);
            say(`  ${name} = ${hex(gpr[index] ?? 0n)}: ${
                placeOf(address, regionOf(address), standing)}`);
        });
        const code = bytesAt(rip - 64, 128);
        say(`  code from ${hex(rip - 64)}: ${code === null ? 'not read' : [...code].map(byte=>
            byte.toString(16).padStart(2, '0')).join(' ')}`);
        const sp = Number(gpr[4] ?? 0n);
        say('  its stack:');
        words(sp, 64, sp);

        // What the registers, then the stack, lead to outside code, data and stacks: blocks.
        /** @type {Map<number, string>} */
        const blocks = new Map();
        block !== null && blocks.set(block, 'the one the probe names');
        const consider = (/** @type {bigint} */ pointer, /** @type {string} */ where)=>{
            const address = Number(pointer);
            const region = regionOf(address);
            if (blocks.size < BLOCKS && region?.type === PRIVATE && address % word === 0
                && !blocks.has(address) && !host.moduleOf(address)
                && !standing.some(({ bottom, top })=>address >= bottom && address < top))
            {
                blocks.set(address, where);
            }
        };
        NAMES.forEach((name, index)=>consider(gpr[index] ?? 0n, name));
        for (let slot = 0; slot < SLOTS; slot++)
        {
            const held = wordAt(sp + slot * word);
            held !== null && consider(held, `[sp+${hex(slot * word)}]`);
        }
        const same = value ?? gpr[Math.max(0, NAMES.indexOf(asked.value ?? NAMES[0]))] ?? 0n;
        const where = (/** @type {number} */ address)=>placeOf(address, regionOf(address), standing);
        /** How long the blocks are whose length is known. @type {Map<number, number>} */
        const sizeOf = new Map();
        if (asked.array !== undefined && same !== 0n)
        {
            const length = Number(gpr[NAMES.indexOf(asked.array)] ?? 0n);
            const places = search(all, [], same).equal.map(({ at })=>at);
            say(`=== arrays of ${length} elements that hold ${hex(same)}:`);
            const arrays = length > 0 && length < 1 << 24 ? arraysOf(places, length) : [];
            arrays.length === 0 && say('  none found');
            for (const array of arrays.slice(0, 4))
            {
                tellArray(array, length, where);
                blocks.set(array.base, 'an array that holds the value');
                sizeOf.set(array.base, (4 + length) * word);
                const row = rowAt(array.base + (4 + array.index) * word);
                row !== null && tellRow(all, row, where);
                // And with the zeros between them, as numbers of 64 bits lie.
                const bytes = bytesAt(array.base + (4 + array.index) * word, 32);
                const whole = bytes === null ? [] : Array.from({ length: 8 }, (_, k)=>
                    new DataView(bytes.buffer, bytes.byteOffset).getUint32(k * 4, true));
                (row?.length ?? 0) < 3 && whole.filter(four=>four !== 0).length > 1
                    && tellRow(all, whole, where);
            }
        }
        /** The arrays first. */
        const list = [...blocks.keys()].sort((one, other)=>
            Number(blocks.get(other)?.startsWith('an array')) - Number(blocks.get(one)?.startsWith('an array')));
        const { found, counts, equal, equals, unread, looked } = search(all, list, same,
            list.map(address=>sizeOf.get(address) ?? INSIDE));
        say(`looked through ${(looked / 2 ** 20).toFixed(0)} MiB of the program's memory, ${
            (unread / 2 ** 20).toFixed(1)} MiB not read`);
        say(`the value ${hex(same)} itself lies in ${equals} places`);
        equal.forEach(({ at, region })=>say(`  ${hex(at)}: ${placeOf(at, region, standing)}`));
        list.forEach((address, n)=>{
            const region = regionOf(address);
            say(`--- block ${hex(address)} (from ${blocks.get(address)}): ${
                placeOf(address, region, standing)}; ${counts[n]} pointers into its first ${
                sizeOf.get(address) ?? INSIDE} bytes`);
            words(address - AROUND * word, 2 * AROUND, address);
            found[n].forEach(({ at, past, region: its })=>say(`  ${hex(at)} holds it+${hex(past)}${
                at % word === 0 ? '' : ', NOT aligned'}: ${placeOf(at, its, standing)}`));
            const registers = standing.flatMap(({ thread, gpr: held })=>held.flatMap((each, index)=>{
                const past = Number(each) - address;
                return past >= 0 && past < (sizeOf.get(address) ?? INSIDE)
                    ? [`${NAMES[index]} of thread ${thread.id}+${hex(past)}`] : [];
            }));
            registers.length > 0 && say(`  registers: ${registers.join(', ')}`);
            hostWritesOf(address, address + INSIDE).forEach(line=>say(`  host: ${line}`));
        });
        say('threads:');
        standing.forEach(({ thread, own, top, bottom, sp: at, gpr: held })=>say(`  ${thread.id} ${
            thread.name ?? ''}${own ? ' (this one)' : ''}: ${thread.state}, suspended ${
            thread.suspendCount}, waits on ${thread.waitingOn ?? 'nothing'}, eip ${
            hex(wholeAddress(thread.parkedReturn ?? thread.context?.eip ?? 0))}, sp ${hex(at)}, stack ${
            hex(bottom)}..${hex(top)}, registers ${held.map(each=>each.toString(16)).join(' ')}`));
        say(`the host's last writes of ${hostWriteCount()} on this thread:`);
        lastHostWrites(60).forEach(line=>say(`  ${line}`));
        say('memory given and taken back, and threads stopped, the last first:');
        lastEvents(120).forEach(line=>say(`  ${line}`));
        const ofBlocks = lastEvents(40, line=>{
            const given = /Virtual(?:Alloc|Free)\((0x[\da-f]+), (0x[\da-f]+).*?(?:= (0x[\da-f]+))?$/u.exec(line);
            const from = Number(given?.[3] ?? given?.[1] ?? 0);
            return given !== null && list.slice(0, 4).some(address=>address >= from
                && address < from + Math.max(Number(given[2]), PAGE));
        });
        say('those that reach the first blocks:');
        ofBlocks.forEach(line=>say(`  ${line}`));
        askForWrites(list.map(address=>[address, address + INSIDE]));
        say(`===== end of memory report ${reports}, ${(performance.now() - began).toFixed(0)} ms`);
    };

    /**
     * The report of a range that had to be zeros: where it is not, run by run.
     *
     * @param {string} name @param {number} rip @param {number} from @param {number} length
     */
    const dirty = (name, rip, from, length)=>{
        const bytes = bytesAt(from, length) ?? new Uint8Array();
        const first = bytes.findIndex(byte=>byte !== 0);
        report(`the probe at ${name}: ${hex(length)} bytes from ${hex(from)}, the first not zero at ${
            hex(from + first)}, ${hex(first)} in`, rip, from + first - first % word, undefined);
        const lines = [];
        for (let at = first; at >= 0 && at < bytes.length && lines.length < 64;)
        {
            let to = at;
            while (to < bytes.length && bytes.subarray(to, to + word).some(byte=>byte !== 0))
            {
                to += word;
            }
            lines.push(`  not zero ${hex(from + at)}..${hex(from + Math.min(to, bytes.length))}`);
            at = bytes.findIndex((byte, k)=>k >= to && byte !== 0);
        }
        say(`the range ${hex(from)}..${hex(from + length)}, its pages' ends at ${
            hex(Math.ceil((from + 1) / PAGE) * PAGE)}:`);
        lines.forEach(line=>say(line));
        for (let at = 0; at < Math.min(bytes.length, 8192); at += 32)
        {
            say(`  ${hex(from + at)}: ${[...bytes.subarray(at, at + 32)].map(byte=>
                byte.toString(16).padStart(2, '0')).join('')}`);
        }
        hostWritesOf(from, from + length).forEach(line=>say(`  host: ${line}`));
        const id = host.current()?.id;
        say('this thread stopped, or asked of, in its last moments:');
        lastEvents(40, line=>line.includes(` of ${id} by `)).forEach(line=>say(`  ${line}`));
    };

    /**
     * The instructions at `at` a jump is put over: bytes that run anywhere, five at least.
     *
     * @param {number} at
     */
    const movable = at=>{
        const code = /** @type {Uint8Array} */ (bytesAt(at, 32));
        let length = 0;
        while (length < 5)
        {
            const from = length;
            // The same bytes read elsewhere: one that says where it is says another thing there.
            const [here, there] = [at, at + 0x1000].map(base=>host.decode(where=>
                code[where - base], base + from));
            const plain = (/** @type {any} */ one)=>JSON.stringify(one, (_, held)=>(
                typeof held === 'bigint' ? String(held) : held));
            if (plain({ ...here, address: 0, at: 0, next: 0 })
                !== plain({ ...there, address: 0, at: 0, next: 0 }))
            {
                throw new Error(`probe: the instruction at ${hex(at + from)} (${here.op}) hangs on`
                    + ' where it stands: name one before or after it');
            }
            length += here.length;
        }
        return code.slice(0, length);
    };
    /**
     * A gap of `bytes` in the module's code: a run of int3 or zeros in a page of it that runs.
     *
     * @param {number} base @param {number} bytes @param {number} near
     */
    const gapIn = (base, bytes, near)=>{
        const region = /** @type {Region} */ (host.regionAt(near));
        /** @type {number} */
        let run = 0;
        const code = /** @type {Uint8Array} */ (host.read(region.base, region.size));
        // From the end, where the section's slack is, which no code of the module's reaches.
        for (let k = code.length - 1; k >= 0; k--)
        {
            run = code[k] === 0xcc || code[k] === 0 ? run + 1 : 0;
            // Apart from the code either side.
            if (run >= bytes + 32 && !taken.some(([from, to])=>region.base + k + 16 < to
                && region.base + k + 16 + bytes > from))
            {
                const at = region.base + k + 16;
                taken.push([at, at + bytes]);
                return at;
            }
        }
        throw new Error(`probe: no gap of ${bytes} bytes in the code of the module at ${hex(base)}`);
    };
    /** @type {[number, number][]} */
    const taken = [];
    /**
     * `name`, `name+displacement` or the same in brackets, for what lies there.
     *
     * @param {string} text
     */
    const expression = text=>{
        const match = /^(\[?)(\w+)(?:\s*([+-])\s*(0x[\da-f]+|\d+))?\]?$/iu.exec(text.trim());
        const held = NAMES.indexOf(match?.[2].toLowerCase() ?? '');
        if (match === null || held < 0)
        {
            throw new Error(`probe: ${text} is no register of this program's to look at`);
        }
        return { held, through: match[1] !== '', past: Number(match[4] ?? 0)
            * (match[3] === '-' ? -1 : 1) };
    };
    /** What an expression is now. @param {ReturnType<typeof expression>} its @returns {bigint} */
    const valueOf = ({ held, through, past })=>{
        const sum = host.registers()[held] + BigInt(past);
        return through ? wordAt(Number(sum)) ?? 0n : sum;
    };

    /** @param {Probe} probe */
    const nameOf = probe=>`${probe.module}+${hex(probe.at)} looking at ${probe.value
        ?? `${probe.bytes} times ${probe.scale ?? 1} bytes from ${probe.from}`}`;
    /** @param {Probe} probe @param {number} base */
    const place = (probe, base)=>{
        const at = base + probe.at;
        const looked = [probe.value, probe.from, probe.bytes].flatMap(text=>(
            text === undefined ? [] : [expression(text)]));
        const own = movable(at);
        const [one, two] = [0, 1, 2, 3].filter(register=>looked.every(({ held })=>
            held !== register));
        const long = word === 8;
        /** @param {number} rm @param {number} [reg] */
        const wide = (rm, reg = 0)=>(long ? [0x48 | (rm > 7 ? 1 : 0) | (reg > 7 ? 4 : 0)] : []);
        const whole = (/** @type {number} */ value)=>{
            const bytes = new Uint8Array(word);
            const view = new DataView(bytes.buffer);
            long ? view.setBigUint64(0, BigInt(value), true) : view.setUint32(0, value, true);
            return [...bytes];
        };
        const offset = (/** @type {number} */ value)=>{
            const bytes = new Uint8Array(4);
            new DataView(bytes.buffer).setInt32(0, value, true);
            return [...bytes];
        };
        /** `mov into, [held + past]` or `lea into, [held + past]`; the stack pointer as it was.
         * @param {ReturnType<typeof expression>} its @param {number} into */
        const load = ({ held, through, past }, into)=>[...wide(held, into), through ? 0x8b : 0x8d,
            0x80 | into << 3 | held & 7, ...(held & 7) === 4 ? [0x24] : [],
            ...offset(past + (held === 4 ? 3 * word : 0))];
        const keep = [0x9c, 0x50 | one, 0x50 | two]; //          pushf; push one; push two
        const back = [0x58 | two, 0x58 | one, 0x9d]; //          pop two; pop one; popf
        /** @type {(number | 'right' | 'wrong')[]} its jumps' places are filled in below */
        const body = [];
        if (probe.from !== undefined)
        {
            const shift = Math.log2(probe.scale ?? 1);
            // No memory given is none to look at: mov two, held; test two, two; jz right
            looked[0].through || body.push(...load({ ...looked[0], past: 0 }, two),
                ...wide(two, two), 0x85, 0xc0 | two << 3 | two, 0x74, 'right');
            // mov two, held; test two, aligned - 1; jnz right
            probe.aligned === undefined || body.push(...load({ ...looked[0], through: false,
                past: 0 }, two), ...wide(two), 0xf7, 0xc0 | two, ...offset(probe.aligned - 1), 0x75,
            'right');
            body.push(...load(looked[0], one), ...load(looked[1], two),
                ...wide(two), 0xc1, 0xe0 | two, shift, //             shl two, shift
                ...wide(two), 0x81, 0xf8 | two, ...offset(probe.least ?? word), 0x72, 'right');
            probe.most === undefined || body.push(...wide(two), 0x81, 0xf8 | two,
                ...offset(probe.most), 0x77, 'right');
            // again: cmp word [one], 0; jnz wrong; add one, word; sub two, word; cmp two, word;
            // jae again
            const again = body.length;
            body.push(...wide(one), 0x83, 0x38 | one, 0);
            if (probe.low === undefined)
            {
                body.push(0x75, 'wrong');
            }
            else
            {
                // jz next; cmp word [one], low; jb wrong
                const below = [...wide(one), 0x81, 0x38 | one, ...offset(probe.low)];
                body.push(0x74, below.length + 2, ...below, 0x72, 'wrong');
            }
            body.push(...wide(one), 0x83, 0xc0 | one, word, ...wide(two), 0x83, 0xe8 | two, word,
                ...wide(two), 0x83, 0xf8 | two, word, 0x73);
            body.push(again - (body.length + 1) & 255);
        }
        else
        {
            body.push(...load(looked[0], one));
            probe.zero === false
                || body.push(...wide(one, one), 0x85, 0xc0 | one << 3 | one, 0x74, 'right');
            probe.align === undefined
                || body.push(...wide(one), 0xf7, 0xc0 | one, ...offset(probe.align - 1), 0x75, 'wrong');
            for (const [bound, jump] of [[probe.low ?? 0x10000, 0x72],
                [probe.high ?? (long ? 0x7fffffff0000 : 0xffff0000), 0x73]])
            {
                body.push(...wide(two), 0xb8 | two, ...whole(bound), //   mov two, bound
                    ...wide(one, two), 0x39, 0xc0 | two << 3 | one, jump, 'wrong');
            }
        }
        // right: pops, its own instructions, and back; wrong: pops, int3, then as if right.
        const right = keep.length + body.length;
        const wrong = right + back.length + own.length + 5;
        const code = [...keep, ...body].map((byte, from)=>(typeof byte === 'number' ? byte
            : (byte === 'right' ? right : wrong) - (from + 1)));
        if (wrong - keep.length > 127)
        {
            throw new Error('probe: its look is too long for a short jump');
        }
        const gap = gapIn(base, wrong + back.length + 1 + own.length + 5, at);
        const home = (/** @type {number} */ from)=>[0xe9,
            ...offset(at + own.length - (gap + from + 5))];
        code.push(...back, ...own);
        code.push(...home(code.length));
        code.push(...back);
        const stop = gap + code.length;
        code.push(0xcc, ...own);
        code.push(...home(code.length));
        host.write(gap, Uint8Array.from(code));
        const over = [0xe9, ...offset(gap - (at + 5))];
        host.write(at, Uint8Array.from([...over, ...new Array(own.length - 5).fill(0x90)]));
        stops.set(stop, { probe, at });
        say(`probe: ${nameOf(probe)} (${hex(at)}), its code at ${hex(gap)}, over ${own.length} bytes`);
    };

    return {
        /** A module was mapped and bound, none of its code run. @param {number} base @param {string} name */
        mapped(base, name){
            for (const probe of asked.probes ?? [])
            {
                if (probe.module.toLowerCase() === name.toLowerCase())
                {
                    try
                    {
                        place(probe, base);
                    }
                    catch (e){
                        say(`PROBE NOT PLACED: ${probe.module}+${hex(probe.at)}: ${e}`);
                    }
                }
            }
        },
        /**
         * A fault of the running thread's: whether it is a probe's stop, its report told, after which
         * the program stands.
         *
         * @param {{ vector: number, eip: number, address?: number }} fault
         */
        stopped(fault){
            const stop = fault.vector === 3
                ? stops.get(wholeAddress(fault.eip - 1)) ?? stops.get(wholeAddress(fault.eip)) : undefined;
            if (stop === undefined)
            {
                return false;
            }
            const { probe, at } = stop;
            if (probe.from === undefined)
            {
                const its = expression(/** @type {string} */ (probe.value));
                report(`the probe at ${nameOf(probe)}: it is ${hex(valueOf(its))}`, at,
                    its.through ? Number(host.registers()[its.held]) + its.past : null, valueOf(its));
                return true;
            }
            const from = Number(valueOf(expression(probe.from)));
            const length = Number(valueOf(expression(/** @type {string} */ (probe.bytes))))
                * (probe.scale ?? 1);
            dirty(nameOf(probe), at, from, length);
            return true;
        },
        /**
         * A fault the program may catch: told, and whether it stands at it.
         *
         * @param {{ vector: number, eip: number, address?: number, errorCode: number | null }} fault
         */
        faulted(fault){
            const module = host.moduleOf(fault.eip);
            // A null looked through is a program's own way to ask in code it made itself.
            const told = asked.faults && (fault.vector === 14 || fault.vector === 13)
                && (module !== null || (fault.address ?? 0) >= PAGE);
            if (told && reports < 4)
            {
                const stands = module !== null && asked.standsIn !== undefined
                    && module.name.toLowerCase() === asked.standsIn.toLowerCase();
                report(`vector ${fault.vector} ${(fault.errorCode ?? 0) & 2 ? 'writing' : 'reading'
                } ${hex(fault.address ?? 0)}`, fault.eip);
                return stands;
            }
            return false;
        },
    };
}
