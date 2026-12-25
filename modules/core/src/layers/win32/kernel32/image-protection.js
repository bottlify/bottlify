/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The protection each page of a mapped image has, as Windows' loader gives
 * it: the headers read-only, each section by its characteristics, a page no
 * section covers closed. Read from the image's own headers where it lies in
 * memory, so what a program finds there is what VirtualQuery answers.
 */

import { putPageRun } from './page-runs.js';

const PAGE_SIZE = 4096;

/** @typedef {{ from: number, to: number, protect: number }} ImageRun */
/** @param {ImageRun} run */
const protection = run=>run.protect;
/** @param {number} from @param {number} to @param {number} protect */
const makeRun = (from, to, protect)=>({ from, to, protect });

const PAGE_NOACCESS = 0x01;
const PAGE_READONLY = 0x02;
const PAGE_READWRITE = 0x04;
const PAGE_WRITECOPY = 0x08;
const PAGE_EXECUTE = 0x10;
const PAGE_EXECUTE_READ = 0x20;
const PAGE_EXECUTE_READWRITE = 0x40;
const PAGE_EXECUTE_WRITECOPY = 0x80;

/** What a whole image is mapped with, VirtualQuery's AllocationProtect for it. */
export const IMAGE_ALLOCATION_PROTECT = PAGE_EXECUTE_WRITECOPY;

const IMAGE_SCN_MEM_SHARED = 0x10000000;
const IMAGE_SCN_MEM_EXECUTE = 0x20000000;
const IMAGE_SCN_MEM_READ = 0x40000000;
const IMAGE_SCN_MEM_WRITE = 0x80000000;

/** A section header: VirtualSize at 8, VirtualAddress at 12, Characteristics at 36. */
const SECTION_HEADER_SIZE = 40;

/**
 * The page protection a section's characteristics give it. A writable
 * section is copy-on-write unless it is shared: the image's pages belong to
 * every process that maps it until one writes.
 *
 * @param {number} characteristics
 */
export function sectionProtection(characteristics){
    const execute = (characteristics & IMAGE_SCN_MEM_EXECUTE) !== 0;
    const read = (characteristics & IMAGE_SCN_MEM_READ) !== 0;
    const write = (characteristics & IMAGE_SCN_MEM_WRITE) !== 0;
    const shared = (characteristics & IMAGE_SCN_MEM_SHARED) !== 0;
    if (write)
    {
        return execute ? (shared ? PAGE_EXECUTE_READWRITE : PAGE_EXECUTE_WRITECOPY)
            : (shared ? PAGE_READWRITE : PAGE_WRITECOPY);
    }
    if (execute)
    {
        return read ? PAGE_EXECUTE_READ : PAGE_EXECUTE;
    }
    return read ? PAGE_READONLY : PAGE_NOACCESS;
}

/** What a section says of its pages, by its place in the header. */
const SECTION_WORDS = [8, 12, 16, 36];

/**
 * What an image's headers say of its pages: SizeOfImage, SizeOfHeaders and each section's
 * VirtualSize, VirtualAddress, SizeOfRawData and Characteristics, at the same offsets in both
 * widths. Answers how many words, 0 where the bytes are no image's headers.
 *
 * @param {Headers} guest @param {number} base @param {number[]} words  filled from its start
 */
function readHeaders(guest, base, words){
    if (guest.u16(base) !== 0x5a4d)
    {
        return 0;
    }
    const nt = base + guest.u32(base + 0x3c);
    if (guest.u32(nt) !== 0x00004550)
    {
        return 0;
    }
    const sections = guest.u16(nt + 6);
    const table = nt + 24 + guest.u16(nt + 20);
    words[0] = guest.u32(nt + 24 + 56);
    words[1] = guest.u32(nt + 24 + 60);
    let count = 2;
    for (let index = 0; index < sections; index++)
    {
        for (let which = 0; which < SECTION_WORDS.length; which++)
        {
            words[count++] = guest.u32(table + index * SECTION_HEADER_SIZE
                + SECTION_WORDS[which]);
        }
    }
    return count;
}

/** The headers read last, by every caller: a program asks of the same images over and over.
 * @type {number[]} */
const read = [];

/** @typedef {Pick<import('../../../system/port.js').Port, 'u16' | 'u32'>} Headers */
/**
 * An image's pages, and the header words they were made of.
 *
 * @typedef {{ size: number, runs: ImageRun[], words: number[] }} ImageLayout
 */

/**
 * The image at `base` as runs of pages and their protections, in order from
 * the base to the end of its SizeOfImage; null where the bytes there are no
 * image's headers (a packer that wiped its own, a block not yet filled).
 *
 * @param {Headers} guest
 * @param {number} base
 * @param {ImageLayout | null} [last]  what was answered of this base before, answered again
 *     while the headers say the same
 * @returns {ImageLayout | null}
 */
export function imageLayout(guest, base, last = null){
    const count = readHeaders(guest, base, read);
    const size = count === 0 ? 0 : roundUp(read[0]);
    if (size === 0)
    {
        return null;
    }
    if (last !== null && sameWords(last.words, count))
    {
        return last;
    }
    const words = read.slice(0, count);
    // Start with just the headers and the gap. A sparse image with a
    // distant section needs no intervening page table.
    const headers = Math.min(size, roundUp(Math.max(words[1], 1)));
    const runs = [makeRun(0, headers, PAGE_READONLY)];
    if (headers < size)
    {
        runs.push(makeRun(headers, size, PAGE_NOACCESS));
    }
    for (let at = 2; at < count; at += SECTION_WORDS.length)
    {
        const [virtualSize, address, rawSize, characteristics] = words.slice(at);
        const length = roundUp(virtualSize || rawSize);
        const first = address - address % PAGE_SIZE;
        const end = Math.min(size, first + length);
        putPageRun(runs, first, end, sectionProtection(characteristics), protection, makeRun);
    }
    return { size, runs, words };
}

/** Whether the headers read last are these. @param {number[]} words @param {number} count */
function sameWords(words, count){
    let at = words.length === count ? 0 : -1;
    while (at >= 0 && at < count && words[at] === read[at])
    {
        at++;
    }
    return at === count;
}

/** @param {number} value */
function roundUp(value){
    return Math.ceil(value / PAGE_SIZE) * PAGE_SIZE;
}
