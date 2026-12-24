/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Random programs over one file, its handles and its views, in one process or in
 * two, with what Windows shows them: the file is one array every view and handle
 * reads and writes, and a copy-on-write view's written page is a copy taken as it
 * is first written.
 */

import { patterned } from './file-programs.mjs';

/** @typedef {import('./file-programs.mjs').Step} Step */

const PAGE = 4096;
const GRANULE = 0x10000;
/** Each access a view is mapped with, FILE_MAP_*. */
const COPY = 1;
const WRITE = 2;
const READ = 4;

/** Numbers under `most`, the same for one seed. @param {number} seed */
function randomOf(seed){
    let state = Math.imul(seed, 0x9e3779b1) | 1;
    return (/** @type {number} */ most)=>{
        state ^= state << 13;
        state ^= state >>> 17;
        state ^= state << 5;
        return (state >>> 0) % most;
    };
}

/**
 * One file as Windows keeps it, a single array of bytes that every handle and view of every
 * process reads and writes.
 *
 * @param {(most: number) => number} random
 */
function modelOf(random){
    const size = [0x1000 + random(0xe000), 0x10000 + random(0x20000), 0x60000 + random(0x90000)][
        random(3)] & ~3;
    let bytes = patterned(size).slice();
    return {
        original: bytes.slice(),
        /** The file now. */
        bytes: ()=>bytes,
        size: ()=>bytes.length,
        /** @param {number} from */
        word: from=>new DataView(bytes.buffer).getUint32(from, true),
        /** @param {number} to @param {number} value */
        store: (to, value)=>new DataView(bytes.buffer).setUint32(to, value, true),
        /** Its end moved: what it grows by is zeroes. @param {number} length */
        resize(length){
            const next = new Uint8Array(length);
            next.set(bytes.subarray(0, length));
            bytes = next;
        },
        /** Pages most of it happens in, so what one does another meets. */
        busy: Array.from({ length: 3 }, ()=>random(Math.ceil(size / PAGE)) * PAGE),
    };
}

/**
 * One process over the file: the steps of its program, a random one at a time, and the words
 * its journal should hold. Between a store through one view and a use of another it sleeps:
 * views agree at the edges of a turn, not within one.
 *
 * @param {(most: number) => number} random @param {ReturnType<typeof modelOf>} model
 */
function processOver(random, model){
    /** @type {{ name: string, offset: number, span: number, access: number,
     *     copies: Map<number, DataView> }[]} */
    const views = [];
    /** @type {Step[]} */
    const steps = [];
    /** @type {number[]} */
    const sees = [];
    /** What its section reaches: the file's size as it was made; 0 for none. */
    let section = 0;
    /** The view last stored through, until a turn passed. @type {string | null} */
    let stored = null;
    /** A word's place in a view, some at its pages' edges.
     * @param {{ offset: number, span: number }} view */
    const place = view=>{
        const met = model.busy[random(3)] - view.offset;
        const page = random(4) && met >= 0 && met < view.span ? met
            : random(Math.ceil(view.span / PAGE)) * PAGE;
        const within = [0, PAGE - 4, random(PAGE / 4) * 4][random(3)];
        return Math.min(page + within, view.span - 4);
    };
    /** @param {string} name */
    const using = name=>{
        if (stored !== null && stored !== name)
        {
            steps.push({ call: 'Sleep', with: [1] });
            stored = null;
        }
    };
    /** @param {number} to */
    const seek = to=>{
        steps.push({ call: 'SetFilePointer', with: [{ of: 'f' }, to, 0, 0] });
        return to;
    };
    /** A handle's word at a random place. */
    const seekWord = ()=>seek(place({ offset: 0, span: model.size() }));
    const actions = {
        map(){
            if (views.length === 5 || section === 0)
            {
                return;
            }
            const offset = random(Math.ceil(section / GRANULE)) * GRANULE;
            const span = random(2) ? section - offset
                : Math.min(section - offset, (1 + random(0x30000 / 4)) * 4);
            const access = [COPY, WRITE, WRITE, READ][random(4)];
            const name = `v${steps.length}`;
            using(name);
            steps.push({ call: 'MapViewOfFile', with: [{ of: 's' }, access, 0, offset, span],
                into: name });
            views.push({ name, offset, span, access, copies: new Map() });
        },
        unmap(){
            if (views.length > 0)
            {
                const [view] = views.splice(random(views.length), 1);
                using(view.name);
                steps.push({ call: 'UnmapViewOfFile', with: [{ of: view.name }] });
                stored = null;
            }
        },
        poke(){
            const view = views[random(views.length || 1)];
            if (!view || view.access === READ)
            {
                return;
            }
            using(view.name);
            const to = place(view);
            const value = random(2 ** 31);
            steps.push({ poke: view.name, at: to, value });
            if (view.access === WRITE)
            {
                model.store(view.offset + to, value);
                stored = view.name;
                return;
            }
            const page = Math.floor(to / PAGE);
            if (!view.copies.has(page))
            {
                const copy = new Uint8Array(PAGE);
                copy.set(model.bytes().subarray(view.offset + page * PAGE,
                    view.offset + (page + 1) * PAGE));
                view.copies.set(page, new DataView(copy.buffer));
            }
            /** @type {DataView} */ (view.copies.get(page)).setUint32(to % PAGE, value, true);
        },
        peek(){
            const view = views[random(views.length || 1)];
            if (!view)
            {
                return;
            }
            using(view.name);
            const from = place(view);
            steps.push({ peek: view.name, at: from });
            sees.push(view.copies.get(Math.floor(from / PAGE))?.getUint32(from % PAGE, true)
                ?? model.word(view.offset + from));
        },
        read(){
            const from = seekWord();
            steps.push({ call: 'ReadFile', with: [{ of: 'f' }, { to: 'v:word' }, 4,
                { to: 'done' }, 0] }, { note: 'word' });
            sees.push(model.word(from));
        },
        write(){
            const to = seekWord();
            const value = random(2 ** 31);
            steps.push({ call: 'MulDiv', with: [value, 1, 1], into: 'put' },
                { call: 'WriteFile', with: [{ of: 'f' }, { to: 'v:put' }, 4, { to: 'done' }, 0] });
            model.store(to, value);
        },
        flush(){
            const view = views[random(views.length || 1)];
            if (view)
            {
                const from = random(Math.ceil(view.span / PAGE)) * PAGE;
                steps.push({ call: 'FlushViewOfFile', with: [{ of: view.name, plus: from },
                    random(2) ? 0 : 1 + random(3 * PAGE)] });
            }
        },
    };
    const weighed = [actions.map, actions.unmap, actions.flush, actions.read, actions.write,
        ...new Array(4).fill(actions.poke), ...new Array(5).fill(actions.peek)];
    return {
        steps, sees, actions,
        views: ()=>views.length,
        /** The turn passed to another: what was stored is in every view when it is back. */
        passed: ()=>{ stored = null; },
        open: ()=>steps.push({ call: 'CreateFileA', into: 'f',
            with: [{ text: 'C:\\data.bin' }, 0xc0000000 | 0, 7, 0, 3, 0, 0] }),
        /** A section of the file as long as it is now, in place of the one it had. */
        section(){
            if (section !== 0)
            {
                steps.push({ call: 'CloseHandle', with: [{ of: 's' }] });
            }
            section = model.size();
            steps.push({ call: 'CreateFileMappingA', with: [{ of: 'f' }, 0, 4, 0, 0, 0],
                into: 's' });
        },
        /** Every view unmapped, and with `section` the section closed. @param {boolean} whole */
        release(whole){
            while (views.length > 0)
            {
                actions.unmap();
            }
            if (whole && section !== 0)
            {
                steps.push({ call: 'CloseHandle', with: [{ of: 's' }] });
                section = 0;
            }
        },
        /** The file's end moved to `length`, `refused` where a view of any process is of what
         * goes. @param {number} length @param {boolean} refused */
        end(length, refused){
            seek(length);
            steps.push({ call: 'SetEndOfFile', with: [{ of: 'f' }], into: 'end' },
                { note: 'end' });
            sees.push(refused ? 0 : 1);
            if (!refused)
            {
                model.resize(length);
            }
        },
        random(){
            weighed[random(weighed.length)]();
        },
    };
}

/**
 * The file, a program over it, the words its journal should hold and the file as
 * the program leaves it.
 *
 * @param {number} seed @param {number} [length]  how many random steps
 */
export function randomViews(seed, length = 150){
    const random = randomOf(seed);
    const model = modelOf(random);
    const one = processOver(random, model);
    one.open();
    one.section();
    one.actions.map();
    for (let step = 0; step < length; step++)
    {
        one.random();
    }
    return { original: model.original, steps: one.steps, sees: one.sees, left: model.bytes() };
}

/** Where the second program of a pair is, and leaves its journal. */
export const OTHER = { path: 'C:\\other.exe', journal: 'C:\\other.bin' };

/**
 * `randomViews` for two processes taking turns over the file, each with a handle, a section
 * and views of its own, one of them growing the file or cutting it between turns; the first
 * starts the second (`OTHER`). `apart`: processes that agree only on what is unmapped and
 * mapped anew, as in workers of their own, so each unmaps its views before it hands over.
 *
 * @param {number} seed @param {{ apart?: boolean, turns?: number, length?: number }} [options]
 */
export function randomPair(seed, { apart = false, turns = 16, length = 12 } = {}){
    const random = randomOf(seed);
    const model = modelOf(random);
    const pair = [processOver(random, model), processOver(random, model)];
    /** What happened to the file's end. */
    const ends = { grown: 0, cut: 0, refused: 0 };
    const names = ['Local\\first_turn', 'Local\\second_turn'];
    for (const one of pair)
    {
        names.forEach((name, turn)=>one.steps.push({ call: 'CreateEventA',
            with: [0, 0, 0, { text: name }], into: `turn${turn}` }));
    }
    /** @param {number} turn */
    const wait = turn=>pair[turn].steps.push({ call: 'WaitForSingleObject',
        with: [{ of: `turn${turn}` }, -1] });
    pair[0].steps.push({ call: 'CreateProcessA', with: [{ text: OTHER.path }, 0, 0, 0, 0, 0, 0, 0,
        { to: 'v:start' }, { to: 'v:made' }], into: 'ok' });
    wait(1);
    let turn = 0;
    const pass = ()=>{
        if (apart)
        {
            pair[turn].release(false);
        }
        pair[turn].passed();
        pair[turn].steps.push({ call: 'SetEvent', with: [{ of: `turn${1 - turn}` }] });
        turn = 1 - turn;
    };
    /** Hands over, and the turn is waited for again. */
    const handOver = ()=>{
        const from = turn;
        pass();
        wait(from);
    };
    for (let k = 0; k < 2; k++)
    {
        pair[turn].open();
        pair[turn].section();
        handOver();
    }
    for (let round = 0; round < turns; round++)
    {
        const one = pair[turn];
        const kind = random(6);
        if (kind === 0)
        {
            one.end(model.size() + (1 + random(0x5000)) * 4, false);
            ends.grown++;
            one.release(true);
            one.section();
        }
        else if (kind === 1 && model.size() > 0x2000)
        {
            // Cut for good once neither has a view or a section of it.
            one.release(true);
            handOver();
            pair[turn].release(true);
            handOver();
            one.end((0x400 + random(model.size() / 4 - 0x400)) * 4, false);
            ends.cut++;
            one.section();
            handOver();
            pair[turn].section();
            handOver();
        }
        else if (kind === 2)
        {
            if (pair[0].views() + pair[1].views() === 0)
            {
                one.actions.map();
            }
            one.end(4, true);
            ends.refused++;
        }
        for (let step = 0; step < length; step++)
        {
            one.random();
        }
        handOver();
    }
    // Each ends once the other is done: the first last, waiting for it.
    pass();
    pass();
    pair[0].steps.push({ call: 'WaitForSingleObject', with: [{ of: 'made' }, -1] });
    return { original: model.original, ends,
        programs: pair.map(({ steps, sees })=>({ steps, sees })), left: model.bytes() };
}
