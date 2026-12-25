/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The processor's machine as its layer lays it out and as whoever describes it before
 * a process exists asks: a run's own thread, which may never load the layer.
 */

import { runsJavaScriptCore } from './internal/gc-nudge.js';

/**
 * Guest RAM when nobody says otherwise. A gigabyte, because a program of this
 * era that loads a level allocates several hundred megabytes and a machine
 * with less turns that into an out-of-memory failure it reports as its own.
 * V8 pays only for what the guest touches; JavaScriptCore for the memory's length, so
 * half of it there (`roadmap/decisions.md` A341).
 *
 * @param {boolean} [byLength]
 */
export const defaultMemorySize = (byLength = runsJavaScriptCore())=>(byLength ? 512 : 1024) << 20;

/** The most executors a process has: an x86 affinity mask has 32 bits, a processor each. */
export const MAX_EXECUTORS = 32;

/**
 * The processors a process is told the machine has, under `config`: one for
 * each executor. The cpu layer answers this (`processors`), and whoever
 * describes the machine before a process exists -- the run's registry -- asks
 * it here.
 *
 * @param {{ executors?: number } | undefined} config
 * @returns {number}
 */
export function processorsFor(config){
    return Math.min(MAX_EXECUTORS, Math.max(1, config?.executors ?? 1));
}

/**
 * Where the first thread's stack pointer starts and where the stub table sits
 * below it, unless the configuration says otherwise. The span between the end
 * of the table and the stack pointer is all the stack the first thread can
 * have there.
 */
export const DEFAULT_INITIAL_STACK = 0x300000;
export const DEFAULT_THUNK_BASE = 0x100000;
// A 64-bit program with Steam's client registered past 16384 stubs; twice that
// still leaves the first thread a megabyte and a half under 0x300000.
export const DEFAULT_THUNK_CAPACITY = 32768 * 16;

/**
 * The rate cork's time-stamp counter advances at, in MHz, which is the speed
 * the machine reports everywhere else too -- the registry's `~MHz` and CPUID
 * leaves 0x15 and 0x16 -- because a program turns rdtsc deltas into seconds with it. A
 * machine's era is read off this figure: a program that finds 1 GHz picks the
 * settings it ships for the slowest machine it supports.
 */
export const CORK_TSC_MHZ = 3000;
