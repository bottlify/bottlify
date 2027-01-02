/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createWriteStamps } from '../../remote/write-stamps.js';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { threadCpuMs } from '../../../../../../../tools/fixtures/cpu-time.mjs';
import { SOURCE_SHA256 } from '../../../../system/byte-spans.bytes.js';
import { createSpanSets } from '../../../../system/byte-spans.js';
import { testRun } from '../../../cpu/testing.fixture.js';
import { Unsent, WRITTEN_SPANS, changedSpans, unsentOf, writtenSpans as spansFound }
    from './changed.js';

const sets = createSpanSets(testRun);
/** @param {import('./changed.js').Watch} watch @param {number} base @param {number} length
 * @param {boolean} [all] */
const watched = (watch, base, length, all = false)=>({ watch,
    dirty: unsentOf(watch, base, length, all) });

/** What `writtenSpans` found, as a list of its own. @param {Parameters<typeof spansFound>} args */
const writtenSpans = (...args)=>{
    const count = spansFound(...args);
    return Array.from(WRITTEN_SPANS.subarray(0, count));
};
/** @param {number} count @param {Int32Array} [list] */
const found = (count, list = WRITTEN_SPANS)=>Array.from(list.subarray(0, count));

test('a draw takes the pages written straight into its spans', async t=>{
    const run = await createMemory({ memory: { hot: 8 << 20 } });
    t.after(()=>run.close());
    const stamps = createWriteStamps(run);
    const base = 0x10000;
    const length = 32 * 4096;
    const tracked = watched(stamps.watch(base, length), base, length);
    const draw = ()=>{
        stamps.mark(base, length);
        spansFound(tracked, 0, length);
    };
    const made = await bytesPerCall(draw);
    assert.deepEqual(found(2), [0, length]);
    stamps.mark(base + 4096, 1);
    assert.deepEqual(writtenSpans(tracked, 0, length), [4096, 8192]);
    assert.deepEqual(writtenSpans(tracked, 0, length), []);
    const high = 2 ** 32 + base;
    const wide = watched(stamps.watch(high, length), high, length);
    stamps.mark(high + 8192, 1);
    assert.deepEqual(writtenSpans(wide, 0, length), [8192, 12288]);
    assert.deepEqual(writtenSpans(tracked, 0, length), []);
    stamps.close();
    assert.ok(made < 12, `${made} bytes a draw`);
});

/**
 * The same answer byte by byte: every changed byte is in a span, and a span
 * reaches no further than the four-byte words its first and last changes
 * lie in.
 *
 * @param {Uint8Array} now @param {Uint8Array} was @param {number[]} spans @param {number} gap
 */
const holds = (now, was, spans, gap)=>{
    const covered = new Uint8Array(now.length);
    for (let index = 0; index < spans.length; index += 2)
    {
        const [start, end] = [spans[index], spans[index + 1]];
        assert.ok(start < end && end <= now.length);
        const firstChange = [0, 1, 2, 3].map(step=>start + step)
            .find(at=>at < end && now[at] !== was[at]);
        assert.ok(firstChange !== undefined, 'a span starts within a word of a change');
        const lastChange = [1, 2, 3, 4].map(step=>end - step)
            .find(at=>at >= start && now[at] !== was[at]);
        assert.ok(lastChange !== undefined, 'and ends within one');
        if (index > 0)
        {
            assert.ok(start - spans[index - 1] >= 1, 'spans are apart and in order');
        }
        covered.fill(1, start, end);
        // A span is not carried across an equal run longer than the gap:
        // eight words tested at once still end one where a word would.
        let equal = 0;
        for (let at = start; at < end; at++)
        {
            equal = now[at] === was[at] ? equal + 1 : 0;
            assert.ok(equal <= gap + 8, `an equal run of ${equal} inside a span, gap ${gap}`);
        }
    }
    for (let at = 0; at < now.length; at++)
    {
        if (now[at] !== was[at])
        {
            assert.equal(covered[at], 1, `byte ${at} changed and is in no span`);
        }
    }
};

test('the spans cover every changed byte and only runs that start and end on one', ()=>{
    let seed = 7;
    const random = ()=>{
        seed = (seed * 1103515245 + 12345) >>> 0;
        return seed / 0x100000000;
    };
    /** @type {number[]} */
    const reused = [];
    for (let round = 0; round < 3000; round++)
    {
        // Lengths and offsets that are and are not on four-byte boundaries.
        const length = Math.floor(random() * 700);
        const offset = Math.floor(random() * 5);
        const memory = new Uint8Array(length + 16);
        const sent = new Uint8Array(length + 16);
        for (let at = 0; at < memory.length; at++)
        {
            memory[at] = sent[at] = Math.floor(random() * 256);
        }
        const changes = Math.floor(random() * 6);
        for (let change = 0; change < changes; change++)
        {
            const from = Math.floor(random() * Math.max(1, length));
            const run = Math.floor(random() * (random() < 0.5 ? 6 : 120));
            for (let at = from; at < Math.min(length, from + run); at++)
            {
                memory[offset + at] ^= 1 + Math.floor(random() * 255);
            }
        }
        const now = memory.subarray(offset, offset + length);
        const was = sent.subarray(offset, offset + length);
        const gap = [4, 16, 64][round % 3];
        const spans = changedSpans(now, was, gap);
        holds(now, was, spans, gap);
        assert.equal(changedSpans(now, was, gap, reused), reused);
        assert.deepEqual(reused, spans);
    }
});

test('equal runs answer no span; one change answers one span around it', ()=>{
    const a = new Uint8Array(4096);
    const b = new Uint8Array(4096);
    assert.deepEqual(changedSpans(a, b), []);
    a[1001] = 9;
    a[1010] = 9;
    assert.deepEqual(changedSpans(a, b), [1000, 1012], 'near changes are one span, in words');
    a[3000] = 1;
    assert.deepEqual(changedSpans(a, b), [1000, 1012, 3000, 3004], 'far ones are two');
});

test('an equal run of whole eight-word blocks ends a span as the words one by one would', ()=>{
    const now = new Uint8Array(256);
    const was = new Uint8Array(256);
    // Changes in words 0 and 40, everything between equal and block aligned.
    now[0] = 1;
    now[160] = 1;
    assert.deepEqual(changedSpans(now, was, 64), [0, 4, 160, 164]);
    assert.deepEqual(changedSpans(now, was, 256), [0, 164], 'and keeps it within the gap');
});

test('a block changed inside a span ends the span at its last change, not at the block\'s end',
    ()=>{
        const now = new Uint8Array(256);
        const was = new Uint8Array(256);
        // Words 0 and 9 changed: the block of words 8-15 differs at its second word only.
        now[0] = 1;
        now[36] = 1;
        assert.deepEqual(changedSpans(now, was, 64), [0, 40]);
    });

/** A seeded generator of integers below `n`. @param {number} seed */
const seededBelow = seed=>{
    let state = seed >>> 0;
    return (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % n;
    };
};

/** The runs of ones in `[from, to)` of a list of zeros and ones. @param {Uint8Array} bytes
 * @param {number} [from] @param {number} [to] */
const runsOf = (bytes, from = 0, to = bytes.length)=>{
    const runs = [];
    for (let at = from; at < to; at++)
    {
        if (bytes[at] === 1)
        {
            const start = at;
            while (at < to && bytes[at] === 1)
            {
                at++;
            }
            runs.push(start, at);
        }
    }
    return runs;
};

test('sets of spans answer every question the same bytes one by one do, over seeded steps', ()=>{
    for (let seed = 1; seed <= 60; seed++)
    {
        const below = seededBelow(seed);
        const length = 1 + below(600);
        const [one, other] = [1, 2].map(()=>new Unsent(sets, 0, length, false));
        const [its, others] = [new Uint8Array(length), new Uint8Array(length)];
        for (let step = 0; step < 300; step++)
        {
            const from = below(length);
            const to = Math.min(length, from + below(below(2) === 0 ? 12 : length));
            const kind = below(6);
            const said = `seed ${seed} step ${step}: ${kind} of [${from}, ${to})`;
            if (kind < 2)
            {
                one.add(from, to);
                its.fill(1, from, Math.max(from, to));
            }
            else if (kind < 4)
            {
                assert.deepEqual(found(one.take(from, to), sets.found), runsOf(its, from, to),
                    said);
                its.fill(0, from, Math.max(from, to));
            }
            else if (kind === 4)
            {
                one.give(other, from, to);
                for (let at = from; at < to; at++)
                {
                    others[at] |= its[at];
                    its[at] = 0;
                }
            }
            else
            {
                const first = (/** @type {number} */ is)=>{
                    const at = its.subarray(from, Math.max(from, to)).indexOf(is);
                    return at < 0 ? to : from + at;
                };
                assert.equal(one.find(from, to, true), first(1), said);
                assert.equal(one.find(from, to, false), first(0), said);
                assert.equal(one.clearFrom(from), its[from] === 1 ? from
                    : its.lastIndexOf(1, from) + 1, said);
            }
            assert.equal(one.size, runsOf(its).length / 2, said);
            assert.equal(other.size, runsOf(others).length / 2, said);
        }
        assert.deepEqual(found(one.take(0, length), sets.found), runsOf(its));
        assert.deepEqual(found(other.take(0, length), sets.found), runsOf(others));
    }
});

test('sets the run has no room for hold what they did and more, never less', ()=>{
    for (const rooms of [0, 1, 2])
    {
        let left = rooms;
        const short = createSpanSets({ memory: testRun.memory,
            place: (bytes, options)=>{
                assert.equal(options.wait, false, 'a draw waits for no room');
                // A chunk holds some sets lengthened a few times.
                return left-- > 0 ? testRun.place(bytes) : -1;
            } });
        for (let seed = 1; seed <= 20; seed++)
        {
            const below = seededBelow(seed);
            const length = 4000;
            const [one, other] = [new Unsent(short, 0, length, false),
                new Unsent(short, 0, length, false)];
            const [its, others] = [new Uint8Array(length), new Uint8Array(length)];
            for (let step = 0; step < 600; step++)
            {
                const from = below(length);
                const to = Math.min(length, from + 1 + below(9));
                const kind = below(8);
                if (kind < 5)
                {
                    one.add(from, to);
                    its.fill(1, from, to);
                }
                else if (kind < 7)
                {
                    const said = new Uint8Array(length);
                    const spans = found(one.take(from, to), short.found);
                    for (let k = 0; k < spans.length; k += 2)
                    {
                        assert.ok(spans[k] >= from && spans[k + 1] <= to, 'of what was asked');
                        said.fill(1, spans[k], spans[k + 1]);
                    }
                    assert.ok(its.subarray(from, to).every((is, k)=>is <= said[from + k]));
                    its.fill(0, from, to);
                }
                else
                {
                    one.give(other, from, to);
                    its.subarray(from, to).forEach((is, k)=>{
                        others[from + k] |= is;
                    });
                    its.fill(0, from, to);
                }
            }
            for (const [set, bytes] of /** @type {[Unsent, Uint8Array][]} */ (
                [[one, its], [other, others]]))
            {
                const said = new Uint8Array(length);
                const spans = found(set.take(0, length), short.found);
                for (let k = 0; k < spans.length; k += 2)
                {
                    said.fill(1, spans[k], spans[k + 1]);
                }
                assert.ok(bytes.every((is, k)=>is <= said[k]), `seed ${seed}: one was lost`);
            }
        }
        assert.ok(left < 0, 'refused');
    }
});

test('the sets\' bytes are built from their source as it is', ()=>{
    const source = ['lib.rs', 'set.rs'].map(name=>readFileSync(new URL(
        `../../../../system/byte-spans-rust/${name}`, import.meta.url), 'utf8')
        .replaceAll('\r\n', '\n')).join('');
    assert.equal(createHash('sha256').update(source).digest('hex'), SOURCE_SHA256,
        'node modules/core/scripts/build-rust-bytes.mjs');
});

/**
 * `writtenSpans` byte by byte, the reference the page marks are held to: a
 * byte is unsent from a write to its page until a range sends it, and a range
 * sends each run of unsent bytes it reaches.
 *
 * @param {{ watch: import('./changed.js').Watch,
 *     unsent: Uint8Array }} tracked
 * @param {number} base @param {number} length @param {number} from @param {number} to
 */
const spansByByte = (tracked, base, length, from, to)=>{
    if (to <= from)
    {
        return [];
    }
    for (const page of tracked.watch.take(base + from, to - from))
    {
        tracked.unsent.fill(1, Math.max(0, page * 4096 - base),
            Math.min(length, (page + 1) * 4096 - base));
    }
    /** @type {number[]} */
    const spans = [];
    for (let at = from; at < to; at++)
    {
        if (tracked.unsent[at] === 0)
        {
            continue;
        }
        let end = at;
        while (end < to && tracked.unsent[end] === 1)
        {
            end++;
        }
        spans.push(at, end);
        tracked.unsent.fill(0, at, end);
        at = end;
    }
    return spans;
};

/**
 * A write watch over a buffer's pages fed the same writes as another: what
 * each take answers is the pages written since that watch last took them.
 *
 * @param {number} base @param {number} length
 */
const pagesWatch = (base, length)=>{
    /** @type {Set<number>} */
    const written = new Set();
    return {
        /** @param {number} page */
        write: page=>written.add(page),
        watch: {
            sets,
            /** @param {number} address @param {number} bytes */
            take(address, bytes){
                const pages = [];
                const last = Math.min(Math.floor((address + bytes - 1) / 4096),
                    Math.floor((base + length - 1) / 4096));
                for (let page = Math.floor(address / 4096); page <= last; page++)
                {
                    if (written.delete(page))
                    {
                        pages.push(page);
                    }
                }
                return pages;
            },
        },
    };
};

test('written spans with page marks are the unsent bytes a draw reaches, over seeded draws',
    ()=>{
        for (let seed = 1; seed <= 60; seed++)
        {
            const below = seededBelow(seed);
            // A buffer off a page boundary or on one, of a few pages to a few hundred.
            const base = 0x400000 + below(64) * 4096 + (below(2) === 0 ? 0 : below(4096));
            const length = 1 + below(below(2) === 0 ? 3 << 12 : 600 << 12);
            const firstPage = base >>> 12;
            const pageCount = ((base + length - 1) >>> 12) - firstPage + 1;
            const dynamic = below(2) === 0;
            const one = pagesWatch(base, length);
            const two = pagesWatch(base, length);
            const marked = watched(one.watch, base, length, !dynamic);
            const asked = { watch: two.watch,
                unsent: new Uint8Array(length).fill(dynamic ? 0 : 1) };
            for (let step = 0; step < 200; step++)
            {
                for (let writes = below(4); writes > 0; writes--)
                {
                    const page = firstPage + below(pageCount);
                    one.write(page);
                    two.write(page);
                }
                const from = below(length);
                const to = Math.min(length, from + 1 + below(below(3) === 0 ? length : 20000));
                assert.deepEqual(writtenSpans(marked, from, to),
                    spansByByte(asked, base, length, from, to),
                    `seed ${seed} step ${step}: [${from}, ${to}) of ${length} at ${base}`);
            }
            assert.equal(marked.dirty.size, runsOf(asked.unsent).length / 2, `seed ${seed}`);
        }
    });

test('written spans end at the buffer\'s end when a draw names bytes past it', ()=>{
    // MinIndex and NumVertices may reach past a buffer, and its last page is
    // the next data's too: a span past the end was copied past the end of the
    // buffer's copy, and the device that played the frame stopped for good.
    const base = 0x400100;
    const length = 60;
    const one = pagesWatch(base, length);
    const marked = watched(one.watch, base, length, false);
    one.write(base >>> 12);
    assert.deepEqual(writtenSpans(marked, 0, 120), [0, 60]);
});

test('written spans of a buffer past 4 GiB are its own pages, by their whole numbers', ()=>{
    // A 64-bit process's buffer: its pages were cut to their low dword's and
    // matched no page the watch answered.
    const base = 2 ** 32 + 0x400100;
    const length = 0x3000;
    const one = pagesWatch(base, length);
    const marked = watched(one.watch, base, length, false);
    one.write(Math.floor(base / 4096) + 1);
    assert.deepEqual(writtenSpans(marked, 0, length), [0xf00, 0x1f00]);
});

test('written spans are found with nothing allocated a call', async()=>{
    // Every draw from a watched buffer asks: a list of spans, a set of a run's two ends and
    // a for-of over the watch's pages were a draw's garbage. Ranges of whole pages: a page
    // sent in part keeps a list of its parts until the rest is sent, which is state.
    const base = 0x400000;
    const length = 0x8000;
    const first = base / 4096;
    /** A watch that answers into lists of its own, one a count, as the write clock does. */
    const lists = Array.from({ length: 9 }, (_, count)=>new Array(count).fill(0));
    let writes = 0;
    /** The pages written and not taken yet, a bit a page. */
    let unread = 0;
    /** @param {number} address @param {number} bytes */
    const take = (address, bytes)=>{
        let count = 0;
        for (let page = address >>> 12; page < (address + bytes + 4095) >>> 12; page++)
        {
            count += (unread >>> (page - first)) & 1;
        }
        const pages = lists[count];
        count = 0;
        for (let page = address >>> 12; page < (address + bytes + 4095) >>> 12; page++)
        {
            if ((unread & (1 << (page - first))) !== 0)
            {
                unread &= ~(1 << (page - first));
                pages[count++] = page;
            }
        }
        return pages;
    };
    const marked = watched({ take, sets }, base, length);
    const draw = ()=>{
        writes++;
        unread |= (1 << (writes % 8)) | (1 << ((writes * 3) % 8));
        const from = (writes % 6) * 4096;
        spansFound(marked, from, from + 0x2000);
        spansFound(marked, 0, length);
    };
    for (let k = 0; k < 100; k++)
    {
        draw();
    }
    assert.ok(spansFound(marked, 0, length) === 0, 'all of it sent');
    unread = 1 << 5;
    assert.equal(spansFound(marked, 0, length), 2);
    assert.deepEqual(found(2), [0x5000, 0x6000], 'the page written is found');
    const bytes = await bytesPerCall(draw);
    assert.ok(bytes <= 8, `${bytes.toFixed(1)} bytes a draw's two looks, 8 at most`);
});

test('written spans over thousands of pages sent in part, in reverse order, cost n log n', ()=>{
    // A dynamic buffer read in small ranges from its end down, then drawn whole: each
    // page keeps the part sent of it, and a look that walked or sorted every part held
    // for each range or page was quadratic in them.
    const PAGES = 32768;
    const base = 0x10000000;
    const length = PAGES * 4096;
    const none = /** @type {number[]} */ ([]);
    const marked = watched({ take: ()=>none, sets }, base, length, true);
    const began = threadCpuMs();
    for (let page = PAGES - 1; page >= 0; page--)
    {
        assert.equal(spansFound(marked, page * 4096 + 256, page * 4096 + 512), 2);
    }
    const count = spansFound(marked, 0, length);
    const took = threadCpuMs() - began;
    let bytes = 0;
    for (let k = 0; k < count; k += 2)
    {
        assert.ok(k === 0 || WRITTEN_SPANS[k] >= WRITTEN_SPANS[k - 1], 'in order');
        bytes += WRITTEN_SPANS[k + 1] - WRITTEN_SPANS[k];
    }
    assert.equal(bytes, length - PAGES * 256, 'all of it but the parts sent');
    assert.equal(spansFound(marked, 0, length), 0, 'all of it sent');
    // Quadratic, the walk took 4.8 s of processor time on a 4-core VM; n log n, under 0.1 s.
    assert.ok(took < 2000, `${took.toFixed(0)} ms of processor time for ${PAGES} pages`);
});
