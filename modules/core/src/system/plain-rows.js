/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Rows of numbers that one thread alone reads and writes, in the run's memory where it has one: a
 * number is a cell of 64 bits, read and written as it lies. A table other threads read too is
 * Cellar's (`openTable`), which looks at each number it is given and stores it whole; each place
 * that writes one had those looks compiled into it, half a megabyte of them in Safari for the
 * handles alone.
 */

import { bufferReaching } from '@bottlify/cellar';

/** @typedef {Pick<import('@bottlify/cellar').MemoryHandle, 'memory' | 'place' | 'give'>} Run */

/** The bytes of such rows. @param {number} rows @param {number} width */
export const plainBytes = (rows, width)=>rows * width * 8;

/**
 * Zeros, `rows` times `width` of them: the cell of a column is at `row * width + column`. Who
 * asked gives the placement back, at `byteOffset`, where there is a run.
 *
 * @param {Run | undefined} run @param {number} rows @param {number} width
 * @param {number} [at]  its placement, where the caller made it
 * @returns {Float64Array}
 */
export function plainRows(run, rows, width,
    at = run?.place(plainBytes(rows, width), { name: 'rows' }))
{
    const count = rows * width;
    return run === undefined || at === undefined ? new Float64Array(count)
        : new Float64Array(bufferReaching(run.memory, at + count * 8), at, count).fill(0);
}
