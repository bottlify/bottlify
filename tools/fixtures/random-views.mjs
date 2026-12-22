/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Random programs over one file, its handle and its views, with what Windows
 * shows them: the file is one array every view and handle reads and writes, and a
 * copy-on-write view's written page is a copy taken as it is first written.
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
 * The file, a program over it, the words its journal should hold and the file as
 * the program leaves it. Between a store through one view and a use of another
 * the program sleeps: views agree at the edges of a turn, not within one.
 *
 * @param {number} seed @param {number} [length]  how many random steps
 */
export function randomViews(seed, length = 150){
    const random = randomOf(seed);
    const size = [0x1000 + random(0xe000), 0x10000 + random(0x20000), 0x60000 + random(0x90000)][
        random(3)] & ~3;
    const file = patterned(size).slice();
    const at = new DataView(file.buffer);
    const original = file.slice();
    /** @type {{ name: string, offset: number, span: number, access: number,
     *     copies: Map<number, DataView> }[]} */
    const views = [];
    /** @type {Step[]} */
    const steps = [
        { call: 'CreateFileA', with: [{ text: 'C:\\data.bin' }, 0xc0000000 | 0, 7, 0, 3, 0, 0],
            into: 'f' },
        { call: 'CreateFileMappingA', with: [{ of: 'f' }, 0, 4, 0, 0, 0], into: 's' }];
    /** @type {number[]} */
    const sees = [];
    /** The view last stored through, until a turn passed. @type {string | null} */
    let stored = null;
    /** Pages most of it happens in, so what one does another meets. */
    const busy = Array.from({ length: 3 }, ()=>random(Math.ceil(size / PAGE)) * PAGE);
    /** A word's place in a view, some at its pages' edges.
     * @param {{ offset: number, span: number }} view */
    const place = view=>{
        const met = busy[random(3)] - view.offset;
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
    /** A handle's word at a random place. */
    const seek = ()=>{
        const to = place({ offset: 0, span: size });
        steps.push({ call: 'SetFilePointer', with: [{ of: 'f' }, to, 0, 0] });
        return to;
    };
    const actions = {
        map(){
            if (views.length === 5)
            {
                return;
            }
            const offset = random(Math.ceil(size / GRANULE)) * GRANULE;
            const span = random(2) ? size - offset
                : Math.min(size - offset, (1 + random(0x30000 / 4)) * 4);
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
                at.setUint32(view.offset + to, value, true);
                stored = view.name;
                return;
            }
            const page = Math.floor(to / PAGE);
            if (!view.copies.has(page))
            {
                const copy = new Uint8Array(PAGE);
                copy.set(file.subarray(view.offset + page * PAGE,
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
                ?? at.getUint32(view.offset + from, true));
        },
        read(){
            const from = seek();
            steps.push({ call: 'ReadFile', with: [{ of: 'f' }, { to: 'v:word' }, 4,
                { to: 'done' }, 0] }, { note: 'word' });
            sees.push(at.getUint32(from, true));
        },
        write(){
            const to = seek();
            const value = random(2 ** 31);
            steps.push({ call: 'MulDiv', with: [value, 1, 1], into: 'put' },
                { call: 'WriteFile', with: [{ of: 'f' }, { to: 'v:put' }, 4, { to: 'done' }, 0] });
            at.setUint32(to, value, true);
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
    actions.map();
    for (let step = 0; step < length; step++)
    {
        weighed[random(weighed.length)]();
    }
    return { original, steps, sees, left: file };
}
