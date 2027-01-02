/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Who of a process's threads runs, where each stands, for how long it runs and what its slice
 * is counted as, and what is due when: decided in Rust (`sched-rust/lib.rs`) over the run's
 * memory. Here is what hands it the threads, which are objects to the rest of the scheduler,
 * and reads its answers.
 */

import { bufferReaching } from '@bottlify/cellar';
import { createAmong } from './among.js';
import { ThreadState, absolutePriority } from './thread-state.js';
import { createRustDeadlines } from './rust-deadlines.js';
import { ASK, CHOICE, ENDS, FLAG, HEAD, NEXT, PLACE, RECENT_TURNS, ROW, SECONDS, SUMS,
    closedKernel, schedKernelOf } from './sched-kernel.js';
import { KeptList } from '../../../system/kept-list.js';
import { UPTIME_MS } from '../../../system/guest-time.js';

/** What `slices.of` is given of a slice: the guest's ms to the soonest deadline, the host's it took
 * and when it began, the addresses it ran from and to, and the instructions it was given. */
export const [CLEAR, HELD, BEGAN, FROM, TO, ASKED] = [0, 1, 2, 3, 4, 5];
/** @type {any[]} */
const NONE = [];
/** Of a process of one executor. */
const ALONE = Object.freeze({ open: ()=>NONE, processors: ()=>1, canOpen: ()=>false, wall: ()=>0,
    byNeed: false });
/** Places given by the run together. */
const TOGETHER = 32;
/** A state's number in a place, and the three fields `changed` is told of. */
const STATES = Object.freeze({ [ThreadState.READY]: 0, [ThreadState.RUNNING]: 1,
    [ThreadState.BLOCKED]: 2, [ThreadState.TERMINATED]: 3 });
const STATE_OF = Object.keys(STATES);
const [STATE, AWAITING, SUSPENDED] = [0, 1, 2];

/** Where a thread's place is: `place` by its word in the run's memory, and the same at `at` of
 * `words`. Given back, it is a copy of its own, which the report and a late write have. */
class Seat {
    /** @param {Uint32Array} words @param {number} at @param {number} slot
     * @param {{ changed: (thread: any, field: string, value: any) => void }} queue  told of a
     *     state by whoever sets it */
    constructor(words, at, slot, queue){
        this.queue = queue;
        this.words = words;
        this.at = at;
        this.place = words.byteOffset / 4 + at;
        this.slot = slot;
        this.live = true;
    }

    /** @param {number} word */
    get(word){
        return this.words[this.at + word];
    }

    /** @param {number} flag */
    has(flag){
        return (this.words[this.at + PLACE.FLAGS] & flag) !== 0;
    }

    /** A flag that no list follows. @param {number} flag @param {boolean} on */
    put(flag, on){
        const at = this.at + PLACE.FLAGS;
        this.words[at] = this.words[at] & ~flag | (on ? flag : 0);
    }
}

/** @param {number} flag @returns {PropertyDescriptor} */
const flagged = flag=>({ configurable: true, enumerable: true, // cold: once a flag.
    /** @this {any} */
    get(){ return this.seat.has(flag); },
    /** @this {any} @param {boolean} on */
    set(on){ this.seat.put(flag, on); } });
/** What of a thread's record its place has. */
const SEATED = { state: { configurable: true, enumerable: true,
    /** @this {any} */
    get(){ return STATE_OF[this.seat.get(PLACE.STATE)]; },
    /** @this {any} @param {string} state */
    set(state){ this.seat.queue.changed(this, 'state', state); } },
shortWait: flagged(FLAG.SHORT_WAIT), stoodWoken: flagged(FLAG.STOOD_WOKEN),
rejoined: flagged(FLAG.REJOINED), hostContinues: flagged(FLAG.CONTINUES),
away: flagged(FLAG.AWAY), gaveTurn: flagged(FLAG.GAVE_TURN),
takesTurn: flagged(FLAG.TAKES_TURN), boosted: flagged(FLAG.BOOSTED),
ranHere: flagged(FLAG.RAN_HERE), crossSeen: flagged(FLAG.CROSS_SEEN),
boosts: { configurable: true, enumerable: true,
    /** @this {any} */
    get(){ return this.seat.get(PLACE.BOOSTS); } } };

/**
 * @param {{ run: import('../../../system/slot-rows.js').Run,
 *     numbers: (thread: any) => Float64Array, columns: Record<string, number>,
 *     clock: Float64Array, starvation: number,
 *     quantum: number, soloQuantum: number, turnMs: number, quantumMs: number, leadMs: number,
 *     boostMs: number, executors?: import('./among.js').Executors }} how  the numbers of a
 *     thread's row, where each is in it, and the guest's time; the rest as the scheduler's
 *     options say
 */
export function createScheduling({ run, numbers, columns, clock, starvation, quantum, soloQuantum,
    turnMs, quantumMs, leadMs, boostMs, executors = ALONE })
{
    for (const [name, at] of Object.entries(ROW))
    {
        if (columns[name] !== at)
        {
            throw new Error(`kernel: a row has ${name} at ${columns[name]}, and lib.rs at ${at}`);
        }
    }
    const { memory } = run;
    let kernel = schedKernelOf(memory);
    /** What the run placed, given back at the end. @type {number[]} */
    const placements = [];
    /** @param {number} count @returns {Uint32Array} */
    const placed = count=>{
        const at = run.place(count * 4, { name: 'queue' });
        placements.push(at);
        return new Uint32Array(bufferReaching(memory, at + count * 4), at, count).fill(0);
    };
    let own = placed(HEAD.WORDS);
    const head = own.byteOffset / 4;
    let fractions = new Float64Array(own.buffer, own.byteOffset, HEAD.WORDS / 2);
    const settings = { STARVATION: starvation, QUANTUM_MS: quantumMs, LEAD_MS: leadMs,
        BOOST_MS: boostMs, QUANTUM: quantum, SOLO_QUANTUM: soloQuantum, TURN_MS: turnMs };
    for (const [name, value] of Object.entries(settings))
    {
        fractions[CHOICE[/** @type {keyof typeof settings} */ (name)] / 2] = value;
    }

    /** The pieces of places, and by slot who sits there. @type {Uint32Array[]} */
    const pieces = [];
    /** @type {any[]} */
    const seated = [];
    /** @type {number[]} */
    const spare = [];
    /** Those that ended and whose places are read or written yet. @type {any[]} */
    const ended = [];
    /** @type {Map<number, any>} */
    const byId = new Map();

    const taking = new KeptList();
    const passedOver = new KeptList();
    /** Whether `taking` is as it stands. */
    let read = false;
    /** @param {KeptList<any>} list @param {number} first @param {number} next */
    const readOut = (list, first, next)=>{
        // Over what it held: one emptied lets its store go, and 150 bytes are made at the next.
        const was = list.count;
        list.count = 0;
        for (let place = own[first]; place !== 0;)
        {
            const thread = threadAt(place);
            list.push(thread);
            place = thread.seat.get(next);
        }
        for (let at = list.count; at < was; at++)
        {
            list.items[at] = null;
        }
    };
    /** The pieces are few: a process of a hundred threads has four.
     * @param {number} place @returns {any} */
    const threadAt = place=>{
        for (let piece = 0; piece < pieces.length; piece++)
        {
            const at = place - pieces[piece].byteOffset / 4;
            if (at >= 0 && at < TOGETHER * PLACE.WORDS)
            {
                return seated[piece * TOGETHER + at / PLACE.WORDS];
            }
        }
        throw new Error(`kernel: no thread has the place ${place}`);
    };

    /** @param {any} thread */
    const leaves = thread=>{
        const { seat } = thread;
        among.leaves(seat.place);
        seat.words = seat.words.slice(seat.at, seat.at + PLACE.WORDS); // cold: as it ends.
        seat.at = 0;
        seat.place = 0;
        seated[seat.slot] = null;
        spare.push(seat.slot);
    };
    /** Gives back the places of threads that ended: read till the choice after the end, written
     * till the slice is accounted for. */
    const release = ()=>{
        for (let at = ended.length - 1; at >= 0; at--)
        {
            if (!ended[at].seat.has(FLAG.ON_SLICE))
            {
                leaves(ended[at]);
                ended[at] = ended[ended.length - 1];
                ended.pop();
            }
        }
    };
    const among = createAmong({ executors, kernel: ()=>kernel, placed, head, clock, numbers,
        threadAt, release });
    /** @param {any} thread @param {number} field @param {number} value */
    const tell = (thread, field, value)=>{
        read = false;
        if (kernel.changed(head, thread.seat.place, field, value) === 1)
        {
            thread.seat.live = false;
            byId.delete(thread.id); // cold: as it ends.
            ended.push(thread);
        }
    };

    /** Until when its threads wait, and when its timers fire. */
    const waits = createRustDeadlines(run);
    const timers = createRustDeadlines(run);

    /** How many slices, those past their length, and the longest: its instructions, where it ended
     * and began, and its thread's id, -1 for none; then by how many others could have run during
     * one, to three, the time and the instructions: what a second executor would have had to run
     * is what lies past the first. Asked at every frame, so one record. */
    const summed = { turns: 0, overruns: 0, worst: 0, worstAt: 0, worstFrom: 0, worstOn: -1,
        ms: [0, 0, 0, 0], instructions: [0, 0, 0, 0] };
    /** What a BUSY at `at` of `words` has of the last ten seconds any slice began in.
     * @param {Uint32Array} words @param {number} at */
    const inWindow = (words, at)=>{
        const last = own[SUMS.BETWEEN];
        const its = words[at];
        const ms = new Float64Array( // cold: for a report.
            words.buffer, words.byteOffset + (at + 2) * 4, SECONDS);
        let sum = 0;
        for (let second = Math.max(its - SECONDS, last - SECONDS, 0); second < its; second++)
        {
            sum += ms[second % SECONDS];
        }
        return sum;
    };

    const queue = {
        /** Those ready or running that no suspension and no host call holds, in order: read in
         * place, and not across a change of any thread. @returns {Readonly<KeptList<any>>} */
        taking(){
            if (!read)
            {
                read = true;
                readOut(taking, HEAD.TAKING, NEXT.TAKING);
            }
            return taking;
        },
        /** Those resumed and suspended again without a slice between.
         * @returns {Readonly<KeptList<any>>} */
        passedOver(){
            // Asked at every slice, and nearly always none.
            if (own[HEAD.PASSED] !== 0 || passedOver.count !== 0)
            {
                readOut(passedOver, HEAD.PASSED, NEXT.PASSED);
            }
            return passedOver;
        },
        /** Puts a new thread at the back. @param {any} thread */
        join(thread){
            if (spare.length === 0)
            {
                for (let slot = TOGETHER - 1; slot >= 0; slot--)
                {
                    spare.push(pieces.length * TOGETHER + slot);
                }
                pieces.push(placed(TOGETHER * PLACE.WORDS));
            }
            const slot = /** @type {number} */ (spare.pop());
            const words = pieces[Math.floor(slot / TOGETHER)];
            const at = slot % TOGETHER * PLACE.WORDS;
            const seat = new Seat(words, at, slot, queue); // cold: a thread is made.
            words.fill(0, at, at + PLACE.WORDS);
            words[at + PLACE.STATE] = STATES[/** @type {keyof typeof STATES} */ (thread.state)];
            words[at + PLACE.LEVEL] = absolutePriority(thread.priority);
            words[at + PLACE.ROW] = numbers(thread).byteOffset / 4;
            words[at + PLACE.ID] = thread.id;
            const { affinityMask: mask } = thread;
            words[at + PLACE.MASK] = mask ?? 0;
            words[at + PLACE.FLAGS] = (thread.awaitingHost === true ? FLAG.HELD : 0)
                | (thread.suspendCount > 0 ? FLAG.SUSPENDED : 0)
                | (mask === undefined || mask === null ? 0 : FLAG.MASKED);
            seated[slot] = thread;
            byId.set(thread.id, thread);
            Object.defineProperty(thread, 'seat', { value: seat });
            Object.defineProperties(thread, SEATED);
            read = false;
            kernel.join(head, seat.place);
        },
        /** A field of a thread's record written. One that has no place yet or ended is no matter
         * of the queue. @param {any} thread @param {string} field @param {any} value */
        changed(thread, field, value){
            const { seat } = thread;
            if (seat === undefined || !seat.live)
            {
                return;
            }
            if (field === 'state')
            {
                tell(thread, STATE, STATES[/** @type {keyof typeof STATES} */ (value)]);
            }
            else if (field === 'awaitingHost')
            {
                tell(thread, AWAITING, value === true ? 1 : 0);
            }
            else if (field === 'suspendCount')
            {
                tell(thread, SUSPENDED, value > 0 ? 1 : 0);
            }
            else if (field === 'priority')
            {
                kernel.level(head, seat.place, absolutePriority(value));
            }
            else
            {
                kernel.mask(head, seat.place, value === undefined || value === null ? 0 : 1,
                    value ?? 0);
            }
        },
        /** Whether it was resumed since it last ran. @param {any} thread @param {boolean} yes */
        resumed(thread, yes){
            const { seat } = thread;
            if (seat.live && seat.has(FLAG.RESUMED) !== yes)
            {
                read = false;
                kernel.flag(head, seat.place, FLAG.RESUMED, yes ? 1 : 0);
            }
        },
        /** How many are ready. */
        ready: ()=>own[HEAD.READY],
        /** How many are ready by their state, whatever holds them. */
        standing: ()=>own[HEAD.STANDING],
        /** @param {any} thread */
        isReady: thread=>thread.seat.has(FLAG.TAKES)
            && thread.seat.get(PLACE.STATE) === STATES.ready,
        // What a record says, for a turn: read of the record it is a read of its table's row.
        /** @param {any} thread @returns {string} */
        state: thread=>STATE_OF[thread.seat.get(PLACE.STATE)],
        /** Whether a host call holds it. @param {any} thread */
        isHeld: thread=>thread.seat.has(FLAG.HELD),
        /** The other executor its slice is out on, 0 for none. @param {any} thread */
        on: thread=>thread.seat.get(PLACE.ON),
        /** @param {any} thread @param {number} index */
        puts(thread, index){
            thread.seat.words[thread.seat.at + PLACE.ON] = index;
        },
        /** The processors it may run on; undefined, every one. @param {any} thread
         * @returns {number | undefined} */
        mask: thread=>(thread.seat.live && thread.seat.has(FLAG.MASKED)
            ? thread.seat.get(PLACE.MASK) : undefined),
        /** The live thread of an id, or null. @param {number} id */
        named: id=>byId.get(id) ?? null,
        /** How many live threads' masks name a processor. @param {number} index */
        naming: index=>own[HEAD.NAMED + index],
        /** How many name it and no other. @param {number} index */
        pinnedTo: index=>own[HEAD.PINNED + index],
        /** Forgets every thread and gives the memory back: the scheduler ends. */
        dispose(){
            for (let slot = 0; slot < seated.length; slot++)
            {
                if (seated[slot])
                {
                    seated[slot].seat.live = false;
                    leaves(seated[slot]);
                }
            }
            ended.length = 0;
            byId.clear();
            // What is called late answers of no thread and writes nothing (`closedKernel`).
            kernel = closedKernel(kernel);
            own = new Uint32Array(HEAD.WORDS); // cold: it ends.
            slices.of = new Float64Array(slices.of.length); // cold: with it.
            fractions = new Float64Array(HEAD.WORDS / 2); // cold: with it.
            read = false;
            placements.forEach(at=>run.give(at));
            waits.dispose();
            timers.dispose();
            among.close();
            placements.length = 0;
        },
    };

    const choice = {
        /**
         * The thread to run of the ready `candidates`: the highest priority, the queue's order
         * among equals, one passed over too long first of all.
         * @param {any[]} candidates  in the queue's order
         */
        pick(candidates){
            if (candidates.length === 1 && own[HEAD.RAISED] === 0 && ended.length === 0)
            {
                // No other to weigh it against, and no boost to end.
                return candidates[0];
            }
            for (let at = 0; at < candidates.length; at++)
            {
                candidates[at].seat.put(FLAG.OFFERED, true);
            }
            const next = threadAt(kernel.pick(head, clock[UPTIME_MS]));
            for (let at = 0; at < candidates.length; at++)
            {
                candidates[at].seat.put(FLAG.OFFERED, false);
            }
            if (ended.length > 0)
            {
                release();
            }
            return next;
        },
        /**
         * The same of all that are ready, `processor` being the only one open: null where none is,
         * and undefined where a mask keeps one from it or, where one more `asks`, several are
         * ready: who chooses looks at each then.
         * @param {number} processor @param {boolean} asks
         * @returns {any | null | undefined}
         */
        next(processor, asks){
            const place = kernel.next(head, processor, asks ? 1 : 0, clock[UPTIME_MS]);
            if (place === ASK)
            {
                return undefined;
            }
            if (ended.length > 0)
            {
                release();
            }
            return place === 0 ? null : threadAt(place);
        },
        /** It waits from the host's `at` till `due` of the guest's time, Infinity for no end, and
         * `gives` its turn away as it does. @param {any} thread @param {number} due
         * @param {number} at @param {boolean} gives */
        blocks(thread, due, at, gives){
            read = false;
            fractions[HEAD.AT / 2] = at;
            fractions[HEAD.DUE / 2] = due;
            if (kernel.blocks(head, thread.seat.place, waits.place(), thread.waitId,
                clock[UPTIME_MS], gives ? 1 : 0) < 0)
            {
                throw new RangeError(`deadline id ${thread.waitId} is not claimed`);
            }
        },
        /** Its wait was ended at the host's `at`, by `current` or by nobody: which count its
         * length is of, and `OUTRANKS`. @param {any} thread @param {number} at
         * @param {any} current */
        wakes(thread, at, current){
            read = false;
            fractions[HEAD.AT / 2] = at;
            return kernel.wakes(head, thread.seat.place, waits.place(), thread.waitId,
                clock[UPTIME_MS], current === null ? 0 : current.seat.place);
        },
        /** To the back of the queue, its quantum whole again: what it had is used, or given away.
         * @param {any} thread */
        giveWay(thread){
            read = false;
            kernel.give_way(head, thread.seat.place);
        },
        /** The place of a thread whose wait has ended (A311). @param {any} thread */
        rejoin(thread){
            read = false;
            kernel.rejoin(head, thread.seat.place);
        },
        /** Those that are back have had as much as their equals, before one of them runs. */
        settle: ()=>kernel.settle(head),
        /** A new thread has had as much as its equals. @param {any} thread */
        begins: thread=>kernel.begins(head, thread.seat.place),
        /** Whether its boost lasts. @param {any} thread */
        isRaised: thread=>own[HEAD.RAISED] !== 0 && own[HEAD.RAISED] === thread.seat.place,
        /** Whether a ready thread would be chosen before the one that runs. @param {any} thread */
        outranked: thread=>kernel.outranked(head, thread.seat.place, clock[UPTIME_MS]) === 1,
        /** Turns given to a thread because it had been passed over too long. */
        boosts: ()=>own[CHOICE.BOOSTS],
        /** What became of turns a host call's answer could have continued. */
        hostTurns: ()=>({ // cold: for the report.
            continued: own[CHOICE.CONTINUED], outranked: own[CHOICE.OUTRANKED],
            starved: own[CHOICE.STARVED], late: own[CHOICE.LATE] }),
        /** The processor's ms the raised had, and their raises by end: used up, ended as it
         * waited, or by another's raise while the host still owed an answer. */
        raises: ()=>({ // cold: for the report.
            ms: fractions[CHOICE.RAISED_MS / 2], used: own[CHOICE.USED],
            waited: own[CHOICE.WAITED], replaced: own[CHOICE.REPLACED] }),
    };

    const slices = {
        /** What is told of a slice: a fraction or an address handed over is an object made. */
        of: fractions.subarray(CHOICE.SLICE / 2, CHOICE.SLICE / 2 + 6),
        /**
         * Its slice here begins: `before` leaves the processor, who stands ready beside it is
         * known, and by its rate and the soonest deadline the instructions it is given.
         * @param {any} thread @param {any} before  who had the processor, or null
         * @param {number} how  `BEGINS`
         */
        opens(thread, before, how){
            read = false;
            return kernel.opens(head, thread.seat.place, before === null ? 0 : before.seat.place,
                waits.place(), timers.place(), clock[UPTIME_MS], how);
        },
        /** Whether it is alone on the machine, with no deadline near: as it began. */
        isSolo: ()=>own[HEAD.SOLO] !== 0,
        /** How long those ready stood beside slices and it was not told, in ms: told now. */
        stoodFor(){
            const stood = fractions[HEAD.STOOD_FOR / 2];
            fractions[HEAD.STOOD_FOR / 2] = 0;
            return stood;
        },
        /** Whether another executor would have freed one of those. */
        needed: ()=>own[HEAD.NEEDS] !== 0,
        /** The times `closes` said are to be told. @param {number} which */
        told: which=>fractions[HEAD.TELLS / 2 + which],
        /**
         * Its slice is over, all of `of` told but how far the deadline was: its rates, what it had
         * and may still give its visits, and, where it runs on, its place among the ready.
         * @param {any} thread @param {number} instructions
         * @param {number} did  with its work past them
         * @param {number} crossed  its calls into the host in it
         * @param {number} how  `ENDS`
         * @param {number} at  the host's time now
         * @returns {number} `SAYS`
         */
        closes(thread, instructions, did, crossed, how, at){
            read = false;
            // Its end, a slice's elsewhere too: `of` has what it ran of the time.
            fractions[HEAD.AT / 2] = at;
            if ((how & ENDS.ELSEWHERE) === 0 && own[HEAD.STAND] !== 0
                && ((how & ENDS.LOOKS) !== 0 || own[HEAD.STAND] !== own[HEAD.STOOD_BESIDE])
                && !thread.seat.has(FLAG.GAVE_TURN))
            {
                // Whom another executor would free is looked at (`stood_by`).
                among.looks();
            }
            return kernel.closes(head, among.block(), thread.seat.place, instructions, did,
                slices.of[ASKED], crossed, clock[UPTIME_MS], how);
        },

        // For a report, all of it read where it lies.
        /** The processor time of all slices, ms. */
        cpuMs: ()=>fractions[SUMS.CPU / 2],
        /** How long a thread ran in the last ten seconds any ran in. @param {any} thread */
        busyMs: thread=>inWindow(thread.seat.words, thread.seat.at + PLACE.BUSY),
        /** And how long none did, between two slices. */
        betweenMs: ()=>inWindow(own, SUMS.BETWEEN),
        /** What slices came to (`summed`), as it is now: read before it is asked again. */
        sums(){
            summed.turns = fractions[SUMS.TURNS / 2];
            summed.overruns = fractions[SUMS.OVERRUNS / 2];
            summed.worst = fractions[SUMS.WORST / 2];
            summed.worstAt = fractions[SUMS.WORST_AT / 2];
            summed.worstFrom = fractions[SUMS.WORST_FROM / 2];
            summed.worstOn = fractions[SUMS.WORST_ON / 2] - 1;
            for (let beside = 0; beside < 4; beside++)
            {
                summed.ms[beside] = fractions[SUMS.BESIDE_MS / 2 + beside];
                summed.instructions[beside] = fractions[SUMS.BESIDE_RAN / 2 + beside];
            }
            return summed;
        },
        /** Where the heaviest slice since this was last asked began. */
        heaviestFrom(){
            const from = fractions[SUMS.HEAVIEST_FROM / 2];
            fractions[SUMS.HEAVIEST / 2] = 0;
            fractions[SUMS.HEAVIEST_FROM / 2] = 0;
            return from;
        },
        /** The slices kept that ended after `since`, the oldest first: their thread's id, how long
         * each took and the time before it. @param {number} since
         * @param {(id: number, ms: number, outside: number) => void} visit */
        endedSince(since, visit){
            for (let turn = 0; turn < RECENT_TURNS; turn++)
            {
                // The next to be written over is the oldest.
                const at = SUMS.RECENT / 2 + (own[SUMS.RECENT - 2] + turn) % RECENT_TURNS * 4;
                if (fractions[at + 2] > since)
                {
                    visit(fractions[at], fractions[at + 1], fractions[at + 3]);
                }
            }
        },
    };
    return { queue, choice, slices, waits, timers, among };
}

/** @typedef {ReturnType<typeof createScheduling>} Scheduling */
