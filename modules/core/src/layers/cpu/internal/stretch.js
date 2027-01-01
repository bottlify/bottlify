/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * stretch - a piece of a program's run recorded so that its own code runs again with nothing
 * of the engine around it: the guest's memory and registers where it begins, then what the
 * host did to them at each crossing. A bare host plays it (`playStretch`), the program meeting
 * each crossing in the order and at the address it did: for judging the translator on a real
 * title's code. It holds one executor's run on the guest's own clock (`clock: 'virtual'`),
 * where the host changes the program's memory at crossings alone.
 */

import { utf8 } from '../../../system/text.js';

/**
 * What stopped the guest at an entry of the journal; an entry's value is the trap's, the fault's
 * address, or whether another thread went on after a cut. A turn ends where the host had the
 * guest leave, at a crossing or a halt, which is one place in any code. Not by a count: code
 * translated and interpreted count some instructions otherwise, and so do two translators.
 */
const Stop = Object.freeze({ TRAP: 1, FAULT: 2, END: 3, CUT: 4 });
/** What the host did before the guest went on. */
const Did = Object.freeze({ REGISTERS: 1, WRITE: 2, FILL: 3, BACK: 4, UNBACK: 5, ACCESS: 6,
    PRESENT: 7, LEFT: 8, SUM: 9 });
/** The records' version, by the program's width: one of another is not read, but a 32-bit one of
 * a version before that has no cut told in its own way, back to the first that could be. */
const VERSION = { 32: 4, 64: 5 };
const OLDEST = 2;
/** An entry at the most: how it stopped, its value, the instructions (low and high), EIP. The
 * value and EIP may be addresses: a word each in a 32-bit program's record, two in a 64-bit's. */
const ENTRY_BYTES = 28;
const PAGE = 4096;
/** A slice given past a turn's budget, to its next crossing, and one played. */
const TURN = 1e6;
/**
 * How long past its budget a turn may go without a crossing before it is cut: a wait in the
 * program's own loop, which may store at every turn, so a play stops at that very turn. The
 * last `WATCHED` instructions are interpreted, and the record has the thread's state at the cut
 * and what tells it from the loop's other turns (`header.cutAt`): which of its bytes had other
 * values there, and where some turn's were the same which of the memory's. The play goes on an
 * instruction at a time until those meet.
 */
const PATIENCE = 2e7;
/** How many instructions before a cut are watched, at the least. A play looks for the cut within
 * half of them by its own count, two translators counting some instructions otherwise: whatever
 * its loop still has to change till then is among what was seen to. */
const WATCHED = 3e5;
/** How far past where a crossing was recorded the program may run without meeting it, the two
 * counts being no more than near each other. */
const LATE = 1e8;
const FRAME = 65536;
/** The page flags that close a page to the program (`PageFlag.INACCESSIBLE`). */
const CLOSED = 1;

/**
 * The fields that may stand otherwise at a cut where they are the same at every turn of the loop:
 * an SSE register may hold what lay under esp, which a call done as its operation leaves
 * otherwise than the program's own (`helpers.js`), and the address before EIP is the tier's.
 */
const EXCUSED = new Set(['previousIp', 'xmm']);
const EMPTY_X87 = 'an empty x87 register';

/** What of a record hangs on the program's width: its state's bytes, and its addresses' words. */
class Form {
    /** @param {32 | 64} bits */
    constructor(bits){
        this.long = bits === 64;
        this.version = VERSION[bits];
        const word = bits / 8;
        /**
         * The fields of the state block that are the program's, by the name a layout gives them
         * and their bytes. A tree whose block lies otherwise plays the same record.
         * @type {[string, number][]}
         */
        this.fields = [['regs', this.long ? 128 : 32], ['eip', word], ['previousIp', word],
            ['eflags', word], ['x87', 128], ['x87Top', 1], ['x87Empty', 1], ['x87Control', 2],
            ['x87Status', 2], ['x87Exact', 1], ['xmm', this.long ? 256 : 128], ['mxcsr', 4],
            ['fsBase', word], ...this.long ? /** @type {[string, number][]} */ ([['gsBase', word]])
                : [], ['stackLo', 4], ['stackHi', 4], ['stackSafe', 4], ['stackRoom', 4]];
        /** The field each byte of the state is of. @type {string[]} */
        this.fieldOf = this.fields.flatMap(([name, bytes])=>new Array(bytes).fill(name));
        this.bytes = this.fieldOf.length + 3 & ~3;
        const at = (/** @type {string} */ name)=>this.fieldOf.indexOf(name);
        this.at = { esp: 4 * word, x87: at('x87'), empty: at('x87Empty'), exact: at('x87Exact'),
            stackLow: at('stackLo'), stackHigh: at('stackHi') };
    }

    /**
     * By what name a byte of a state is excused so, or null: of the two fields, or of an x87
     * register its tag calls empty, or of the quadword beside one that holds none (`x87Exact`).
     * A program sees the last through MMX alone, whose registers these are, so they are kept,
     * put back, and asked for where they tell.
     *
     * @param {Uint8Array} state @param {number} k
     */
    excuse(state, k){
        const field = this.fieldOf[k];
        if (field !== 'x87')
        {
            return EXCUSED.has(field) ? field : null;
        }
        const at = k - this.at.x87;
        const bit = 1 << (at >> 4);
        return ((at & 8) !== 0 ? (state[this.at.exact] & bit) === 0
            : (state[this.at.empty] & bit) !== 0) ? EMPTY_X87 : null;
    }

    /** The state's bytes that are always asked for, as one mark. @param {Uint8Array} state */
    markOf(state){
        return String.fromCharCode(...state.filter((_, k)=>this.excuse(state, k) === null));
    }

    /** Where the thread's stack begins and ends, and its esp. @param {Uint8Array} state */
    stackOf(state){
        const view = new DataView(state.buffer, state.byteOffset, state.byteLength);
        return { low: view.getUint32(this.at.stackLow, true),
            high: view.getUint32(this.at.stackHigh, true), esp: view.getUint32(this.at.esp, true)
                + (this.long ? view.getUint32(this.at.esp + 4, true) * 2 ** 32 : 0) };
    }

    /** @param {number} value  a trap's or a fault's, as a record holds it */
    address(value){
        return this.long ? value : value >>> 0;
    }

    /** @param {any} host  its EIP */
    eip(host){
        return this.long ? Number(host.readReg64('rip')) : host.readReg32('eip') >>> 0;
    }

    /** @param {any} host  the program's state, the fields one after another
     * @param {Uint8Array} into */
    read(host, into){
        // Folds the flags a region left as a record into their word.
        host.getEflags();
        const block = host.block();
        const layout = host.blockLayout();
        let at = 0;
        for (const [name, bytes] of this.fields)
        {
            const from = layout[name] ?? -1;
            from < 0 ? into.fill(0, at, at + bytes)
                : into.set(block.subarray(from, from + bytes), at);
            at += bytes;
        }
        return into;
    }

    /** @param {any} host @param {Uint8Array} state */
    write(host, state){
        host.getEflags();
        const block = host.block();
        const layout = host.blockLayout();
        let at = 0;
        for (const [name, bytes] of this.fields)
        {
            const to = layout[name] ?? -1;
            if (to >= 0)
            {
                block.set(state.subarray(at, at + bytes), to);
            }
            at += bytes;
        }
        // Through the host, which keeps more of them than the block says.
        this.long ? host.writeReg64('rip', host.readReg64('rip'))
            : host.writeReg32('eip', host.readReg32('eip'));
    }
}

const FORMS = { 32: new Form(32), 64: new Form(64) };
/** The form of a program's record, by what its host was made as. @param {{ bits?: number }} config */
const formOf = ({ bits })=>FORMS[bits === 64 ? 64 : 32];

/**
 * The stacks of the threads that stopped, which a sum leaves out: a routine the translator
 * knows runs as one operation and never writes its frame, so other code finds other leftovers.
 */
class Stacks {
    constructor(){
        /** @type {Map<number, number>} */
        this.ends = new Map();
    }

    /** @param {{ low: number, high: number }} stack  of the thread that stopped */
    stopped({ low, high }){
        this.ends.set(low, high);
    }

    /** Zeroes what a frame's bytes hold of them. @param {number} frame @param {Uint8Array} bytes */
    clear(frame, bytes){
        const at = frame * FRAME;
        for (const [low, end] of this.ends)
        {
            if (low < at + FRAME && end > at)
            {
                bytes.fill(0, Math.max(0, low - at), Math.min(FRAME, end - at));
            }
        }
    }
}

/** Bytes and words appended, in pieces that are never copied to grow. */
class Journal {
    /** @param {boolean} [long]  an address takes two words */
    constructor(long = false){
        this.long = long;
        /** @type {Uint8Array[]} */
        this.pieces = [];
        this.piece = new Uint8Array(1 << 22);
        this.view = new DataView(this.piece.buffer);
        this.at = 0;
    }

    /**
     * Has room for so many bytes in one piece; answers where they go.
     * @param {number} count
     */
    room(count){
        if (this.at + count > this.piece.length)
        {
            this.pieces.push(this.piece.subarray(0, this.at));
            this.piece = new Uint8Array(Math.max(1 << 22, count));
            this.view = new DataView(this.piece.buffer);
            this.at = 0;
        }
        return this.at;
    }

    /** @param {number[]} values  as 32-bit words */
    words(...values){
        this.room(values.length * 4);
        for (const value of values)
        {
            this.view.setUint32(this.at, value >>> 0, true);
            this.at += 4;
        }
    }

    /** @param {number[]} values  as addresses of the program, low word first */
    addresses(...values){
        for (const value of values)
        {
            this.long ? this.words(value, value / 2 ** 32) : this.words(value);
        }
    }

    /** What the host did to a stretch of the memory. @param {number} did @param {number} at
     * @param {number} to  its end, or its length */
    deed(did, at, to){
        this.words(did);
        this.addresses(at, to);
    }

    /** @param {Uint8Array} bytes  padded to a word */
    put(bytes){
        this.room(bytes.length + 3 & ~3);
        this.piece.set(bytes, this.at);
        this.at += bytes.length + 3 & ~3;
    }

    done(){
        this.pieces.push(this.piece.subarray(0, this.at));
        return this.pieces;
    }
}

/**
 * The page flags of every page of the space, a byte each.
 * @param {any} host @param {any} engine
 */
const pageFlagsOf = (host, engine)=>new Uint8Array(host.wasmMemory().buffer,
    engine.pageFlagsAt(host.stateLayout()), host.frameCount() * FRAME / PAGE);

/** @param {any} host */
function* backedFrames(host){
    for (let frame = 0; frame < host.frameCount(); frame++)
    {
        if (host.backed(frame))
        {
            yield frame;
        }
    }
}

/** What tells an address from the one some 4 GiB before it, which a sum would weigh the same. */
const FAR_WEIGHT = 0x3c6ef372;

/**
 * A sum of the guest's memory as it is now, the same whether a page of zeros is there or not.
 * @param {any} host @param {Stacks} stacks
 */
function sumOf(host, stacks){
    let sum = 0;
    for (const frame of backedFrames(host))
    {
        const bytes = host.readPhysical(frame * FRAME, FRAME, true).slice();
        stacks.clear(frame, bytes);
        const held = new Uint32Array(bytes.buffer);
        const first = frame * held.length * 2 + 1 + (frame >>> 16) * FAR_WEIGHT;
        for (let at = 0; at < held.length; at++)
        {
            if (held[at] !== 0)
            {
                sum = sum + Math.imul(held[at], first + at * 2) >>> 0;
            }
        }
    }
    return sum;
}

/**
 * A sum of some of the guest's bytes as they are now.
 * @param {any} host @param {number[]} ranges  where each begins and how many, by turns
 */
function sumAt(host, ranges){
    let sum = 0;
    for (let i = 0; i < ranges.length; i += 2)
    {
        const held = host.readPhysical(ranges[i], ranges[i + 1], true);
        const first = ranges[i] * 2 + 1 + Math.floor(ranges[i] / 2 ** 32) * FAR_WEIGHT;
        for (let k = 0; k < held.length; k++)
        {
            sum = sum + Math.imul(held[k] + 1, first + k * 2) >>> 0;
        }
    }
    return sum;
}

/**
 * Bytes of the memory as ranges for `sumAt`, but for what lies in the thread's stack under
 * esp: a routine the translator knows leaves other bytes there (`Stacks`). On a stack of the
 * program's own, whose end nothing says, none is left out.
 *
 * @param {Set<number>} bytes @param {{ low: number, high: number, esp: number }} stack
 */
function rangesOf(bytes, { low, high, esp }){
    const free = esp > low && esp <= high ? esp : low;
    /** @type {number[]} */
    const ranges = [];
    let end = -1;
    for (const byte of [...bytes].filter(at=>at < low || at >= free).sort((a, b)=>a - b))
    {
        if (byte === end)
        {
            ranges[ranges.length - 1]++;
        }
        else
        {
            ranges.push(byte, 1);
        }
        end = byte + 1;
    }
    return ranges;
}

/** The host's own ways to store into the guest's memory: the bytes' address, and how many.
 * @type {Record<string, (args: any[]) => [number, number]>} */
const STORES = {
    writePhysical: ([at, bytes, from = 0, length = bytes.length - from])=>[at, length],
    writeData: ([at, bytes, from = 0, length = bytes.length - from])=>[at, length],
    writePhysicalInto: ([at, length])=>[at, length],
    moveData: ([to, , length])=>[to, length],
    writeU32Data: ([at])=>[at, 4],
    wrote: ([at, length])=>[at, length],
    markWritten: ([at, length])=>[at, length],
};

/**
 * @typedef {{ header: any, image: Uint8Array[], journal: Uint8Array[],
 *     ticks: Uint8Array[] }} Stretch
 */
/**
 * Has `host` able to record stretches of its run, before it has run or been given handlers: from
 * the first turn past `from` of the guest's instructions on. `proof`: a sum of the memory at
 * every so many traps, which finds a store of the host's no way recorded here saw.
 *
 * @param {any} host @param {any} engine  cork's module
 * @param {Record<string, any>} config  what a bare host is made as to play it
 * @returns {{ record: (asked: { instructions: number, from?: number, proof?: number })
 *     => Promise<Stretch>, end: () => void }}  end: the run is over
 */
export function stretchRecorder(host, engine, config){
    const form = formOf(config);
    let armed = false;
    /** @type {{ from: number, instructions: number, proof: number,
     *     done: (record: Stretch) => void, failed: (error: Error) => void } | null} */
    let asked = null;
    /** The host's milliseconds: when the stretch began, and those spent running the program. */
    let beganAt = 0;
    let guestMs = 0;
    let enteredAt = 0;
    /** Slices entered and not left: more than one, and a crossing runs one of its own. */
    let slices = 0;
    let traps = 0;
    /** While a turn's end is watched: how many instructions it is, the memory's bytes that took
     * another value, and the state's, by their place in it, from one arrival to another at the
     * place it began. */
    let watching = false;
    let watched = 0;
    /** @type {Set<number>} */
    const stored = new Set();
    /** @type {Set<number>} */
    const tells = new Set();
    /** The marks of the arrivals, and whether the last one's was another's before it. A play
     * meets no turn but one of these. @type {Set<string>} */
    const marks = new Set();
    let alike = true;
    let place = 0;
    const arrived = new Uint8Array(form.bytes);
    const again = new Uint8Array(form.bytes);
    /** @param {number} address @param {number} length @param {() => boolean} store */
    const storeSeen = (address, length, store)=>{
        if (!watching || !own.backed(Math.floor(address / FRAME))
            || !own.backed(Math.floor((address + length - 1) / FRAME)))
        {
            store();
            return;
        }
        const was = own.readPhysical(address, length, true).slice();
        store();
        const is = own.readPhysical(address, length, true);
        for (let k = 0; k < length; k++)
        {
            if (was[k] !== is[k])
            {
                stored.add(address + k);
            }
        }
    };
    host.watchStores(storeSeen);
    /** Runs on to the last arrival at the place it begins at past `WATCHED` instructions, an
     * instruction at a time, or until the guest leaves. */
    const watchEnd = ()=>{
        watching = true;
        place = form.eip(own);
        marks.add(form.markOf(form.read(host, arrived)));
        for (let more = 1; more > 0 && watched < 2 * WATCHED;)
        {
            more = own.runSlice(1, true);
            watched += more;
            if (left)
            {
                return;
            }
            if (form.eip(own) === place)
            {
                form.read(host, again).forEach((byte, k)=>byte === arrived[k] || tells.add(k));
                const mark = form.markOf(again);
                alike = marks.has(mark);
                marks.add(mark);
                if (watched >= WATCHED)
                {
                    return;
                }
            }
        }
    };
    const stacks = new Stacks();
    const before = new Uint8Array(form.bytes);
    const after = new Uint8Array(form.bytes);
    const words = [before, after].map(bytes=>new Uint32Array(bytes.buffer));
    /** @type {Journal} */
    let journal;
    /** What each `rdtsc` answered. @type {Journal} */
    let ticks;
    /** @type {any} */
    let header;
    /** @type {Uint8Array[]} */
    let image;
    const own = { ...host };
    /** Where the last entry's value lies, if it is a cut. */
    let switched = { view: new DataView(new ArrayBuffer(0)), at: -1 };
    /** The turn's budget is spent: it ends at its next crossing. */
    let ending = false;
    /** The host had the guest leave at the last crossing. */
    let left = false;

    const begin = ()=>{
        journal = new Journal(form.long);
        ticks = new Journal();
        const pages = new Journal();
        const flags = pageFlagsOf(host, engine);
        /** @type {number[]} */
        const frames = [];
        /** @type {number[]} */
        const closed = [];
        for (const frame of backedFrames(host))
        {
            frames.push(frame);
            const bytes = own.readPhysical(frame * FRAME, FRAME, true);
            for (let at = 0; at < FRAME; at += PAGE)
            {
                const page = (frame * FRAME + at) / PAGE;
                if ((flags[page] & CLOSED) !== 0)
                {
                    closed.push(page);
                }
                const held = bytes.subarray(at, at + PAGE);
                if (held.some((/** @type {number} */ byte)=>byte !== 0))
                {
                    pages.words(page);
                    pages.put(held);
                }
            }
        }
        for (const one of lent)
        {
            one.held = own.readPhysical(one.at, one.held.length, true).slice();
        }
        beganAt = enteredAt = performance.now();
        guestMs = 0;
        traps = 0;
        header = { version: form.version, presents: 0, cuts: 0, cutAt: [], config, frames, closed,
            state: [...form.read(host, before)], began: own.instructionCount() };
        image = pages.done();
        armed = true;
    };
    /** The stretch asked for is given up. @param {string} why */
    const fail = why=>{
        asked?.failed(new Error(`stretch: not measured, ${why}${armed
            ? `, after ${own.instructionCount() - header.began} instructions` : ''}`));
        armed = false;
        asked = null;
    };
    const stop = (/** @type {number} */ how, value = 0)=>{
        if (!armed)
        {
            return;
        }
        const count = own.instructionCount() - header.began;
        const now = performance.now();
        guestMs += now - enteredAt;
        stacks.stopped(form.stackOf(form.read(host, before)));
        const valueAt = journal.room(ENTRY_BYTES) + 4;
        journal.words(how);
        journal.addresses(value);
        journal.words(count % 2 ** 32, count / 2 ** 32);
        journal.addresses(form.eip(own));
        const { proof, instructions, done } = /** @type {NonNullable<typeof asked>} */ (asked);
        switched = { view: journal.view, at: how === Stop.CUT ? valueAt : -1 };
        if (how === Stop.CUT)
        {
            header.cuts++;
            // Of a place not met again no byte is known to tell nothing. What may be stale tells
            // only where some other turn is the same without it, and so does the memory: what a
            // known routine left under esp is a frame's of its own later, never written yet.
            const met = form.eip(own) === place && watched > 0;
            const stores = met && alike ? rangesOf(stored, form.stackOf(before)) : [];
            header.cutAt.push({ state: [...before], watched, stores, sum: sumAt(own, stores),
                tells: met ? [...tells].filter(k=>alike || form.excuse(before, k) === null)
                    : [...before.keys()] });
        }
        if (count >= instructions)
        {
            armed = false;
            asked = null;
            header.instructions = count;
            header.ms = { all: now - beganAt, guest: guestMs };
            done({ header, image, journal: journal.done(), ticks: ticks.done() });
        }
        else if (proof > 0 && how === Stop.TRAP && ++traps % proof === 0)
        {
            journal.words(Did.SUM, sumOf(host, stacks));
        }
    };
    /** The host is done: what it did goes into the entry. crossed: at a crossing, not between
     * turns. */
    const resume = (/** @type {boolean} */ crossed)=>{
        if (!armed)
        {
            // Between turns alone: at a crossing a region has not counted its own yet.
            if (asked !== null && !crossed && slices <= 1 && own.instructionCount() >= asked.from)
            {
                begin();
            }
            return;
        }
        lentWrites();
        form.read(host, after);
        const [was, is] = words;
        const changed = is.reduce((sum, word, at)=>sum + Number(word !== was[at]), 0);
        if (changed > 0)
        {
            if (switched.at >= 0)
            {
                switched.view.setUint32(switched.at, 1, true);
            }
            // After a cut all of them: the play may have cut a turn of the loop elsewhere.
            const whole = switched.at >= 0;
            journal.words(Did.REGISTERS, whole ? is.length : changed);
            is.forEach((word, at)=>{
                if (whole || word !== was[at])
                {
                    journal.words(at, word);
                }
            });
        }
        // A slice's start clears what is left of the turn before.
        left = crossed && (own.stopRequested() || own.halted());
        if (left)
        {
            journal.words(Did.LEFT);
        }
        journal.words(0);
        enteredAt = performance.now();
    };

    // Each dword is recorded by the long way.
    host.storeWords = ()=>false;
    for (const [name, where] of Object.entries(STORES))
    {
        host[name] = (/** @type {any[]} */ ...args)=>{
            const answer = own[name](...args);
            if (armed)
            {
                const [at, length] = where(args);
                journal.deed(Did.WRITE, at, length);
                journal.put(own.readPhysical(at, length, true));
            }
            return answer;
        };
    }
    /** @param {number} at @param {number} value @param {number} length */
    host.fillData = (at, value, length)=>{
        own.fillData(at, value, length);
        if (armed)
        {
            journal.words(Did.FILL);
            journal.addresses(at);
            journal.words(value);
            journal.addresses(length);
        }
    };
    for (const [name, did] of /** @type {const} */ ([['back', Did.BACK], ['unback', Did.UNBACK]]))
    {
        /** @param {number} low @param {number} high @param {any[]} rest */
        host[name] = (low, high, ...rest)=>{
            const answer = own[name](low, high, ...rest);
            if (armed)
            {
                journal.deed(did, low, high);
            }
            return answer;
        };
    }
    // A file's pages are given with what the file has there now.
    for (const name of ['source', 'mapFile'])
    {
        /** @param {number} low @param {number} high @param {any[]} rest */
        host[name] = (low, high, ...rest)=>{
            const answer = own[name](low, high, ...rest);
            if (armed && answer !== false)
            {
                journal.deed(Did.BACK, low, high);
                for (let at = low; at < high; at += FRAME)
                {
                    const length = Math.min(FRAME, high - at);
                    journal.deed(Did.WRITE, at, length);
                    journal.put(own.readPhysical(at, length, true));
                }
            }
            return answer;
        };
    }
    /** @param {number} at @param {number} length @param {boolean} open */
    host.pageAccess = (at, length, open)=>{
        const answer = own.pageAccess(at, length, open);
        if (armed)
        {
            journal.deed(Did.ACCESS, at, length);
            journal.words(Number(open));
        }
        return answer;
    };
    // The guest's clock moves at crossings alone: a read of the counter credits nothing.
    host.useGuestClock = (/** @type {() => number} */ read)=>own.useGuestClock(read, null);
    host.mirrorTicks = ()=>{};
    // Read by the program's own code, between crossings: by the order they were asked in.
    /** @param {(budget?: number) => number} read @param {number} [budget] */
    const keepTsc = (read, budget)=>{
        const count = read(budget);
        if (armed)
        {
            ticks.words(count % 2 ** 32, count / 2 ** 32);
        }
        return count;
    };
    host.answerTsc(keepTsc);
    // A page another thread reads where it lies would be closed in the image, and a store that
    // waits for it a fault of the program's: told no store is tested, a reader takes a copy.
    host.storesTested = ()=>false;
    /** A frame was shown: a mark among the deeds of the crossing that showed it. */
    host.presented = ()=>{
        if (armed)
        {
            journal.words(Did.PRESENT);
            header.presents++;
        }
    };
    /** Words the engine stores in with nobody told, as the guest last found them.
     * @type {{ at: number, held: Uint8Array }[]} */
    const lent = [];
    host.wordsLent = (/** @type {number} */ at, /** @type {number} */ length)=>{
        lent.push({ at, held: own.readPhysical(at, length, true).slice() });
    };
    const lentWrites = ()=>{
        for (const one of lent)
        {
            const now = own.readPhysical(one.at, one.held.length, true).slice();
            const [is, was] = [now, one.held].map(bytes=>new Uint32Array(bytes.buffer));
            is.forEach((value, word)=>{
                if (value !== was[word])
                {
                    journal.deed(Did.WRITE, one.at + word * 4, 4);
                    journal.words(value);
                }
            });
            one.held = now;
        }
    };
    const crossing = (/** @type {number} */ how, /** @type {(value: any) => any} */ handler,
        /** @type {(value: any) => number} */ said)=>(/** @type {any} */ value)=>{
        stop(how, said(value));
        const answer = handler(value);
        if (ending)
        {
            own.stop();
        }
        resume(true);
        return answer;
    };
    host.onTrap = (/** @type {(value: number) => any} */ handler)=>
        own.onTrap(crossing(Stop.TRAP, handler, value=>value));
    host.onFault = (/** @type {(fault: any) => boolean} */ handler)=>
        own.onFault(crossing(Stop.FAULT, handler, fault=>fault.address ?? 0));
    host.runSlice = (/** @type {number} */ budget)=>{
        if (slices > 0 && armed)
        {
            fail('a slice inside a crossing is not recorded');
        }
        slices++;
        resume(false);
        try
        {
            let ran = own.runSlice(budget);
            const within = ran + PATIENCE;
            for (let more = ran; more > 0 && ran < within; ran += more)
            {
                if (!armed || left || own.halted())
                {
                    break;
                }
                ending = true;
                more = own.runSlice(TURN);
            }
            if (armed && !left && !own.halted())
            {
                ending = true;
                watchEnd();
            }
            return ran + watched;
        }
        finally
        {
            ending = watching = false;
            stop(left || own.halted() ? Stop.END : Stop.CUT);
            stored.clear();
            tells.clear();
            marks.clear();
            watched = 0;
            slices--;
        }
    };
    /** @type {ReturnType<typeof stretchRecorder>['record']} */
    const record = ({ instructions, from = 0, proof = 0 })=>new Promise((done, failed)=>{
        if (asked !== null)
        {
            throw new Error('stretch: one is being recorded');
        }
        if (!(instructions > 0))
        {
            throw new Error(`stretch: of ${instructions} instructions`);
        }
        asked = { from, instructions, proof, done, failed };
    });
    return { record, end: ()=>fail('the run ended first') };
}

/**
 * A record as the pieces of one file: the length of its header, the header (JSON, with the
 * pieces' lengths), the pieces.
 * @param {Stretch} record @returns {Uint8Array[]}
 */
export function packStretch({ header, image, journal, ticks }){
    const lengths = (/** @type {Uint8Array[]} */ pieces)=>pieces.map(piece=>piece.length);
    const text = JSON.stringify({ ...header, image: lengths(image), journal: lengths(journal),
        ticks: lengths(ticks) });
    // Spaces to a whole word, the pieces being read by words.
    const said = utf8.encode(text.padEnd(text.length + 3 & ~3));
    return [new Uint8Array(Uint32Array.of(said.length).buffer), said, ...image, ...journal,
        ...ticks];
}

/** A record read back from its file's bytes. @param {Uint8Array} bytes @returns {Stretch} */
export function openStretch(bytes){
    let at = 4 + new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true);
    const said = utf8.decode(bytes.subarray(4, at));
    const { image, journal, ticks, ...header } = JSON.parse(said);
    const cutsTold = header.cutAt?.length > 0;
    const { version, long } = formOf(header.config);
    if (header.version !== version && (header.version < OLDEST || header.version > version
        || cutsTold || long))
    {
        throw new Error(`stretch: not measured, a record of version ${header.version}${
            cutsTold ? ' with its cuts in another form' : ''}, not ${version}`);
    }
    const pieces = (/** @type {number[]} */ lengths)=>lengths.map(length=>{
        at += length;
        return bytes.subarray(at - length, at);
    });
    const opened = { header, image: pieces(image), journal: pieces(journal),
        ticks: pieces(ticks) };
    if (at !== bytes.length)
    {
        throw new Error('stretch: the record is cut short');
    }
    return opened;
}

/**
 * A record without the pages of its image the program never meets, most of a game's memory.
 * Its sums are of the memory as it was, and are to be made anew (`proof: 'anew'`).
 * @param {Stretch} record @param {Set<number>} touched @returns {Stretch}
 */
export function trimStretch({ header, image, journal, ticks }, touched){
    const kept = new Journal();
    for (const pages = new Reader(image); !pages.ended;)
    {
        const page = pages.word();
        const bytes = pages.take(PAGE);
        if (touched.has(page))
        {
            kept.words(page);
            kept.put(bytes);
        }
    }
    return { header, image: kept.done(), journal, ticks };
}

/** A record's words and bytes read in order, over its pieces. */
class Reader {
    /** @param {Uint8Array[]} pieces @param {boolean} [long]  an address takes two words */
    constructor(pieces, long = false){
        this.long = long;
        /** @type {Uint8Array[]} */
        this.pieces = pieces;
        this.piece = -1;
        this.at = 0;
        /** @type {Uint8Array} */
        this.bytes = new Uint8Array(0);
        /** @type {DataView} */
        this.view = new DataView(this.bytes.buffer);
        this.next();
    }

    next(){
        this.piece++;
        const held = this.pieces[this.piece] ?? new Uint8Array(0);
        this.bytes = held;
        this.view = new DataView(held.buffer, held.byteOffset, held.byteLength);
        this.at = 0;
    }

    get ended(){
        while (this.at >= this.bytes.length && this.piece < this.pieces.length)
        {
            this.next();
        }
        return this.piece >= this.pieces.length;
    }

    word(){
        if (this.at >= this.bytes.length && this.ended)
        {
            throw new Error('stretch: the record is cut short');
        }
        const value = this.view.getUint32(this.at, true);
        this.at += 4;
        return value;
    }

    /** An address of the program (`Journal.addresses`). */
    address(){
        return this.word() + (this.long ? this.word() * 2 ** 32 : 0);
    }

    /** @param {number} length */
    take(length){
        if (length === 0)
        {
            return new Uint8Array(0);
        }
        if (this.at >= this.bytes.length && this.ended)
        {
            throw new Error('stretch: the record is cut short');
        }
        const found = this.bytes.subarray(this.at, this.at + length);
        this.at += length + 3 & ~3;
        return found;
    }
}

/**
 * Plays a record on a bare host made as its `header.config` says: a crossing met elsewhere than
 * recorded is an error, no measurement. `sums`: how many it has; `excused`: fields a cut let by.
 * @param {any} host @param {Stretch} record
 * @param {{ crossed?: (instructions: number) => void, proof?: boolean | 'anew',
 *     touched?: Set<number> }} [how]  crossed: told after each crossing; proof: false, sums are
 *     not looked at, 'anew', made anew; touched: filled with the image's pages the program meets
 * @returns {{ instructions: number, crossings: number, sums: number, frames: number[],
 *     excused: string[] }}
 */
export function playStretch(host, { header, image, journal, ticks }, { crossed = ()=>{},
    proof = true, touched } = {})
{
    const form = formOf(header.config);
    const counts = new Reader(ticks);
    let ticked = 0;
    host.answerTsc(()=>{
        // Past the last crossing the program runs on to its turn's end: no part of it.
        ticked = counts.ended && deeds.ended ? ticked + 1 : counts.word() + counts.word() * 2 ** 32;
        return ticked;
    });
    for (const frame of header.frames)
    {
        host.back(frame * FRAME, (frame + 1) * FRAME);
    }
    /** The image's pages not met yet, of a play asked which are: closed until they are. */
    const unmet = new Set();
    for (const pages = new Reader(image); !pages.ended;)
    {
        const page = pages.word();
        host.writePhysical(page * PAGE, pages.take(PAGE));
        touched && unmet.add(page);
    }
    /** Whether a page was waited for: it is the program's from here on. */
    const metNow = (/** @type {number} */ page)=>{
        const was = unmet.delete(page);
        was && touched?.add(page);
        return was;
    };
    for (const page of header.closed)
    {
        metNow(page);
        host.pageAccess(page * PAGE, PAGE, false);
    }
    for (const page of unmet)
    {
        host.pageAccess(page * PAGE, PAGE, false);
    }
    const state = Uint8Array.from(header.state);
    const stateWords = new Uint32Array(state.buffer);
    form.write(host, state);
    host.publishGuestClock();

    const deeds = new Reader(journal, form.long);
    /** @type {number[]} */
    const frames = [];
    let crossings = 0;
    let sums = 0;
    /** The entry the guest is on its way to. */
    const next = { how: 0, value: 0, count: 0, eip: 0 };
    /** Where the play stands. over: past the last crossing; left: the host had the guest
     * leave at the crossing, and its turn ends there; opened: it stopped at a page of the
     * image just met, and goes on. */
    const at = { over: false, left: false, opened: false };
    /** The recorded count at the last crossing, and the play's own there. */
    let recorded = 0;
    let met = host.instructionCount();
    const read = ()=>{
        recorded = next.count;
        met = host.instructionCount();
        next.how = deeds.word();
        next.value = deeds.address();
        next.count = deeds.word() + deeds.word() * 2 ** 32;
        next.eip = deeds.address();
    };
    let cuts = 0;
    /** The cut that comes next, where the record has where it is.
     * @type {() => { state: number[], tells: number[], watched: number, stores: number[],
     *     sum: number }
     *     | undefined} */
    const cutNow = ()=>header.cutAt?.[cuts];
    /** The fields that stood otherwise at a cut and told nothing. @type {Set<string>} */
    const excused = new Set();
    /** Of a cut not met yet: the arrivals at its place, how many had all of its state that is
     * asked for, and of the one with the fewest bytes otherwise what those were. The memory is
     * summed for the first of these alone, and its ranges may be many. */
    const nearest = { arrivals: 0, alike: 0, bytes: Infinity, what: '' };
    /** The cut's state, and by byte what it is excused as: null where it is asked for. */
    const wanted = { cut: /** @type {any} */ (null), state: new Uint8Array(form.bytes),
        excused: /** @type {(string | null)[]} */ ([]) };
    /** Whether the guest stands at that cut. */
    const atCut = (/** @type {NonNullable<ReturnType<typeof cutNow>>} */ cut)=>{
        if (form.eip(host) !== next.eip)
        {
            return false;
        }
        form.read(host, state);
        if (wanted.cut !== cut)
        {
            const { tells } = cut;
            const own = Uint8Array.from(cut.state);
            // The address before EIP is the tier's, whatever the loop's turns say of it.
            Object.assign(wanted, { cut, state: own, excused: form.fieldOf.map((field, k)=>
                tells.includes(k) && field !== 'previousIp' ? null : form.excuse(own, k)) });
        }
        let told = 0;
        for (let k = 0; k < form.fieldOf.length; k++)
        {
            told += Number(state[k] !== wanted.state[k] && wanted.excused[k] === null);
        }
        nearest.arrivals++;
        nearest.alike += Number(told === 0);
        if (told < nearest.bytes)
        {
            nearest.bytes = told;
            nearest.what = `${ahead()} from the count${told === 0 ? ', the loop\'s memory other'
                : form.fieldOf.map((field, k)=>state[k] === wanted.state[k]
                    || wanted.excused[k] !== null ? '' : `, ${field}+${
                        k - form.fieldOf.indexOf(field)} ${state[k].toString(16)} for ${
                        wanted.state[k].toString(16)}`).join('')}`;
        }
        if (told > 0 || sumAt(host, cut.stores) !== cut.sum)
        {
            return false;
        }
        Object.assign(nearest, { arrivals: 0, alike: 0, bytes: Infinity });
        wanted.excused.forEach((name, k)=>state[k] === wanted.state[k]
            || excused.add(/** @type {string} */ (name)));
        return true;
    };
    /** How many instructions the entry is still away, by its own count. */
    const ahead = ()=>next.count - recorded - (host.instructionCount() - met);
    const parted = (/** @type {number} */ how, /** @type {number} */ value)=>new Error(
        `stretch: not measured, crossing ${crossings} was recorded as ${next.how} of 0x${
            next.value.toString(16)} at 0x${next.eip.toString(16)} after ${next.count
        } instructions, and met as ${how} of 0x${form.address(value).toString(16)} at 0x${
            form.eip(host).toString(16)}, ${-ahead()} past there${nearest.arrivals === 0
            ? '' : `; ${nearest.arrivals} arrivals at the place, ${nearest.alike
            } in its state, the nearest ${nearest.what}`}`);
    const stacks = new Stacks();
    const meet = (/** @type {number} */ how, /** @type {number} */ value)=>{
        if (proof)
        {
            stacks.stopped(form.stackOf(form.read(host, state)));
        }
        // Of a record from before cuts had their state, one the guest ran past: what the host did
        // there is done late, unless another thread was to go on.
        while (next.how === Stop.CUT && next.value === 0 && cutNow() === undefined && !at.over)
        {
            apply();
        }
        if (at.over)
        {
            // Past the stretch's end: the crossing is no part of it.
            return;
        }
        if (how !== next.how || form.address(value) !== next.value
            || form.eip(host) !== next.eip)
        {
            throw parted(how, value);
        }
    };
    const apply = ()=>{
        crossings++;
        cuts += Number(next.how === Stop.CUT);
        at.left = false;
        if (deeds.ended)
        {
            // The last crossing: what the host did there is the next stretch's.
            at.over = true;
            return;
        }
        for (let did = deeds.word(); did !== 0; did = deeds.word())
        {
            switch (did)
            {
                case Did.REGISTERS:
                    form.read(host, state);
                    for (let count = deeds.word(); count > 0; count--)
                    {
                        const word = deeds.word();
                        stateWords[word] = deeds.word();
                    }
                    form.write(host, state);
                    break;
                case Did.WRITE:
                {
                    const address = deeds.address();
                    host.writePhysical(address, deeds.take(deeds.address()));
                    break;
                }
                case Did.FILL:
                    host.fillData(deeds.address(), deeds.word(), deeds.address());
                    break;
                case Did.BACK:
                    host.back(deeds.address(), deeds.address());
                    break;
                case Did.UNBACK:
                    host.unback(deeds.address(), deeds.address());
                    break;
                case Did.ACCESS:
                {
                    const address = deeds.address();
                    const length = deeds.address();
                    for (let page = Math.floor(address / PAGE); page * PAGE < address + length;
                        page++)
                    {
                        metNow(page);
                    }
                    host.pageAccess(address, length, deeds.word() === 1);
                    break;
                }
                case Did.SUM:
                {
                    sums++;
                    const said = deeds.word();
                    const found = proof ? sumOf(host, stacks) : said;
                    if (proof === 'anew')
                    {
                        deeds.view.setUint32(deeds.at - 4, found, true);
                    }
                    else if (found !== said)
                    {
                        throw new Error(`stretch: the memory at crossing ${crossings} is not the`
                            + ` recorded one (sum ${found}, recorded ${said})`);
                    }
                    break;
                }
                case Did.LEFT:
                    at.left = true;
                    break;
                case Did.PRESENT:
                    frames.push(next.count);
                    break;
                default:
                    throw new Error(`stretch: the record says ${did}, which is nothing`);
            }
        }
        crossed(next.count);
        read();
    };
    const crossing = (/** @type {number} */ how, /** @type {number} */ value)=>{
        meet(how, value);
        if (!at.over)
        {
            apply();
        }
        // Up to a cut that comes next the slices are counted out.
        if (at.over || at.left || next.how === Stop.CUT)
        {
            host.stop();
        }
    };
    host.onTrap((/** @type {number} */ value)=>{
        crossing(Stop.TRAP, value);
    });
    host.onFault((/** @type {any} */ fault)=>{
        const page = Math.floor((fault.address ?? 0) / PAGE);
        if (metNow(page))
        {
            host.pageAccess(page * PAGE, PAGE, true);
            at.opened = true;
            return true;
        }
        crossing(Stop.FAULT, fault.address ?? 0);
        return true;
    });
    read();
    while (!at.over)
    {
        if (at.opened)
        {
            at.opened = false;
            host.setHaltedFlag(0);
        }
        if (at.left || host.halted())
        {
            if (next.how !== Stop.END || form.eip(host) !== next.eip)
            {
                throw parted(Stop.END, 0);
            }
            host.setHaltedFlag(0);
            apply();
            continue;
        }
        const cut = next.how === Stop.CUT ? cutNow() : undefined;
        // Whole: of half an instruction a slice makes none, for good.
        const near = Math.floor((cut?.watched ?? 0) / 2);
        if (next.how === Stop.CUT && (cut === undefined ? ahead() <= 0
            : ahead() <= near && atCut(cut)))
        {
            // The stopped thread's stack is one the sums leave out, as at a crossing.
            proof && stacks.stopped(form.stackOf(form.read(host, state)));
            apply();
            continue;
        }
        if (ahead() < -(cut === undefined ? LATE : near))
        {
            throw parted(Stop.CUT, 0);
        }
        host.setStopRequested(false);
        if (cut !== undefined && ahead() <= near)
        {
            host.runSlice(1, true);
            continue;
        }
        host.runSlice(next.how === Stop.CUT ? Math.min(TURN, ahead() - near) : TURN);
    }
    return { instructions: header.instructions, crossings, sums, frames, excused: [...excused] };
}
