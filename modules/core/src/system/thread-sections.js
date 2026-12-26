/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * This thread's sections of the run's frames: while it stands in one, no frame it may be reading
 * goes. Whoever waits for room leaves them all first, as the room is made of those very frames.
 */

/**
 * Hosts on this thread share one Cellar reader slot per space; only the outer trap may
 * relinquish it during a transfer, as a nested slice can still hold a translation. A wait
 * runs outside every section of the thread, so that frames can go: another process's too,
 * in whose host call this slice runs, or two threads so crossed hold the pages from each
 * other.
 */

/**
 * @typedef {{ quiet: import('@bottlify/cellar').Quiet, enter: () => void,
 *     single: () => boolean, leave: () => void, aside: () => void, back: () => void,
 *     outside: <T>(work: () => T, tells?: boolean) => T, close: () => void, holdTurn: () => void,
 *     endTurn: () => void, turnHeld: () => boolean, borrows: number, told?: () => void }} Section
 *     `outside` tells the gates (`told`) where asked to;
 *     `borrows`: how many hand the program's bytes out where they lie just now;
 *     `told`: a gate's, each time a wait for room or for another thread has left it
 */

/** This thread's sections, by quiet's memory and place. @type {WeakMap<object, Map<number, Section & { users: number }>>} */
const sections = new WeakMap();

/** @param {Section} one */
const asideOf = one=>one.aside();
/** @param {Section} one */
const backOf = one=>one.back();
/** @param {Section} one */
const toldOf = one=>one.told?.();

/**
 * This thread's section of the quiet at `at` of `memory`, opened at its first use.
 *
 * @param {WebAssembly.Memory} memory @param {number} at
 * @param {(at: number) => import('@bottlify/cellar').Quiet} open
 * @returns {Section}
 */
export function sectionOf(memory, at, open){
    const byAt = sections.get(memory) ?? new Map();
    sections.set(memory, byAt);
    const known = byAt.get(at);
    if (known !== undefined)
    {
        known.users++;
        return known;
    }
    const quiet = open(at);
    const slot = quiet.join();
    let depth = 0;
    /** Whether the section stands for this turn of the event loop alone (`holdTurn`). */
    let turn = false;
    const endTurn = ()=>{
        if (turn)
        {
            turn = false;
            section.leave();
        }
    };
    /** How deep the thread was in it at each `outside` under way. @type {number[]} */
    const asides = [];
    /** @type {Section & { users: number }} */
    const section = {
        quiet,
        users: 1,
        borrows: 0,
        single: ()=>depth === 1,
        // The host's own code outside a call of the program - a control painted after an await -
        // is in no section: one that uses a view on is, till its turn ends.
        holdTurn: ()=>{
            if (depth === 0)
            {
                turn = true;
                section.enter();
                queueMicrotask(endTurn);
            }
        },
        endTurn,
        turnHeld: ()=>turn,
        enter: ()=>{
            if (depth++ === 0)
            {
                quiet.enter(slot);
            }
        },
        leave: ()=>{
            if (--depth === 0)
            {
                quiet.leave(slot);
            }
        },
        aside: ()=>{
            asides.push(depth);
            if (depth > 0)
            {
                depth = 0;
                quiet.leave(slot);
            }
        },
        back: ()=>{
            const held = asides.pop() ?? 0;
            if (held > 0)
            {
                quiet.enter(slot);
                depth = held;
            }
        },
        outside: (work, tells = false)=>{
            byAt.forEach(asideOf);
            try
            {
                tells && byAt.forEach(toldOf);
                return work();
            }
            finally
            {
                byAt.forEach(backOf);
            }
        },
        close: ()=>{
            if (--section.users === 0)
            {
                endTurn();
                byAt.delete(at);
                quiet.close();
            }
        },
    };
    byAt.set(at, section);
    return section;
}

/**
 * `work` done with this thread in no section over `memory`, so any frame may go or move: the
 * caller holds no view and no place of the program's memory over it.
 *
 * @template T @param {WebAssembly.Memory} memory @param {() => T} work @returns {T}
 */
export function outsideSections(memory, work){
    const first = sections.get(memory)?.values().next().value;
    return first === undefined ? work() : first.outside(work, true);
}

/** Whether the program's bytes are lent out where they lie by this thread. @param {object} memory */
const lends = memory=>{
    for (const one of sections.get(memory)?.values() ?? [])
    {
        if (one.borrows > 0)
        {
            return true;
        }
    }
    return false;
};

/**
 * A wait for room, `work`: outside this thread's sections, but where it lends the program's bytes.
 *
 * @template T @param {WebAssembly.Memory} memory @param {() => T} work @returns {T}
 */
export const leavingFor = (memory, work)=>(lends(memory) ? work() : outsideSections(memory, work));

/**
 * `pages` for whoever is no space of frames and waits for room, the run's cache first of all:
 * asked from inside a section it would wait for what it holds itself, so it is asked outside.
 * But where the program's bytes are lent out (a file's write): their frame would go from under
 * the write, so it is refused as it stands, and who lent them makes the room with them back.
 *
 * @template {import('@bottlify/cellar').Pages} P @param {P} pages @returns {P}
 */
export const pagesOutside = pages=>Object.assign(Object.create(pages), {
    withRoom: (/** @type {[any, any, any, any?, any?, number?]} */ ...asked)=>
        leavingFor(pages.memory, ()=>pages.withRoom(...asked)) });
