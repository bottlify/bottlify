/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the workers of a WebKit page stand (Linux): each one's wait in the kernel, and its stack
 * by gdb. WebKit's debugger is not to be reached from outside, and the word of an `Atomics.wait`
 * is not told: the thread sleeps on a place of the engine's own.
 *
 * Nothing is put into the page: a timer in a worker turns its event loop, and cures the very
 * hang looked for, a `waitAsync` whose wake the engine lost.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';

/** The name WebKit gives a page's worker threads, cut to the kernel's fifteen letters. */
const WORKER = /^WebCore: Worker/;
/** Frames told of a stack, those of the system's libraries at its top left out. */
const TOLD = 7;

/** What a thread does by its syscall (`/proc/PID/task/TID/syscall`), x86-64. @param {string} said */
export function waitOf(said){
    const [call, , , , timeout] = said.trim().split(/\s+/);
    return call === 'running' ? 'RUNS'
        : call === '202' ? `sleeps on a futex, ${/^0x0$/.test(timeout ?? '0x0') ? 'no deadline'
            : 'with a deadline'}`
            : ['7', '271', '23', '232', '281'].includes(call ?? '') ? 'in its event loop'
                : call === undefined || call === '' ? 'not told' : `in system call ${call}`;
}

/**
 * The stacks of gdb's `thread apply all bt`, by the thread's number in the system.
 * @param {string} text @returns {Map<number, string[]>}
 */
export function stacksOf(text){
    /** @type {Map<number, string[]>} */
    const found = new Map();
    for (const part of text.split(/^Thread \d+ /m).slice(1))
    {
        const id = Number(/LWP (\d+)/.exec(part)?.[1]);
        const frames = [...part.matchAll(/^#\d+ +(?:0x[0-9a-f]+ in )?(.+?) \(/gm)]
            .map(match=>match[1].replace(/\(.*$/, ''));
        const from = frames.findIndex(name=>!/^(\?\?|__|syscall|poll|ppoll|pthread_|clone|futex)/
            .test(name));
        found.set(id, frames.slice(Math.max(from, 0), Math.max(from, 0) + TOLD));
    }
    return found;
}

/** @param {string} path */
const read = path=>{
    try
    {
        return readFileSync(path, 'utf8');
    }
    catch {
        // It ended, or is not ours to read.
        return '';
    }
};

/**
 * A line of each worker of the page's process. The process stands still for about a second.
 * @param {number} pid @returns {string[]}
 */
export function workersOf(pid){
    const workers = readdirSync(`/proc/${pid}/task`).map(Number)
        .filter(id=>WORKER.test(read(`/proc/${pid}/task/${id}/comm`)))
        .map(id=>({ id, wait: waitOf(read(`/proc/${pid}/task/${id}/syscall`)) }));
    /** @type {Map<number, string[]>} */
    let stacks = new Map();
    let none = '';
    try
    {
        stacks = stacksOf(execFileSync('gdb', ['-nx', '-batch', '-p', String(pid), '-ex',
            'set print frame-arguments none', '-ex', 'thread apply all bt 40'],
        { encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] }));
    }
    catch (e){
        none = `: gdb gave no stack (${e instanceof Error ? e.message.split('\n')[0] : e})`;
    }
    return workers.map(({ id, wait })=>`worker ${id}: ${wait}${none}${
        stacks.has(id) ? `; ${stacks.get(id)?.join(' < ')}` : ''}`);
}
