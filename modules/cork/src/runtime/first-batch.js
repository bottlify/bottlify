/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * first-batch - regions formed for the first time on a translator, their callees with them
 * (`first-form.js`), and made the jobs of a batch it then emits as any other (`relinkBatch`).
 *
 * What it asks of the runtime it reads in the run's memory with nothing locked, as the program
 * runs and the engine's thread publishes: the code's bytes and its pages' flags, the marks of
 * code that ran, the pages of the threads' stacks, and what the running regions hold
 * (`held-reader.js`). Any of them may change as it reads: the engine takes a region only of
 * the bytes there when the answer comes, and the rest chooses how much one region holds.
 */

import { hexOf, hexWord } from '../hash.js';
import { KeptList, ListsByLength } from '../kept-list.js';
import { createClaims } from './claims.js';
import { NO_FACTS } from './region-facts.js';
import { KeptView, bytesAt, wordsAt } from './kept-view.js';
import { atWorkspaceEnd } from '../emit/workspace.js';
import { KeySet } from './key-set.js';
import { keyOf, ANY_TOP } from './entries.js';
import { createHeldReader } from './held-reader.js';
import { pageFlagsAt } from './layout.js';
import { inRuns } from './page-runs.js';
import { GUEST_PAGE, PageFlag } from './pages.js';
import { eachCall, hasX87 } from './summary-words.js';
import { BLOCKS } from './region-words.js';
import { BatchStarts, startAt } from './batch-starts.js';

/** A page code is never formed on. */
const SHUT = PageFlag.VOLATILE | PageFlag.INACCESSIBLE | PageFlag.NO_EXECUTE;
const LOW_PAGES = 2 ** 32 / GUEST_PAGE;

/**
 * Where the program's marks lie, each null where none are kept: `seen` a byte per four of code,
 * wrapping, not zero where the interpreters jumped there; `stacks` the threads' stacks' pages, a
 * bit each or as runs (`page-runs.js`); `claimed` the entries formed and not published
 * (`claims.js`), with this batch's ticket and those of the batches out before it.
 * @typedef {{ buffer: ArrayBufferLike, seen: { at: number, mask: number } | null,
 *     stacks: { at: number } | { runs: readonly number[] } | null,
 *     claimed: { buffer: ArrayBufferLike, at: number, length: number, ticket: number,
 *         before: number[] } | null }} Marks
 */
/**
 * What of the runtime a translator forms by: `held` null where code may be translated more than
 * once; `stubs` the pages on which only what is entered there forms; `fresh` how a callee added
 * here is compiled; `most` the regions a batch may hold.
 * @typedef {Marks & { held: import('./held-reader.js').HeldTables | null, stubs: number[],
 *     fresh: CompiledAs, most: number,
 *     switchOnce?: boolean }} Around
 */
/**
 * How a region is compiled; its x87 parts are for a region that has some.
 * @typedef {Pick<import('./emit-jobs.js').RelinkJob, 'checked' | 'precision' | 'floats'
 *     | 'frameFallback' | 'ownWindows'>} CompiledAs
 */
/**
 * An address to form a region at. `registers`: the program's own, by number, null past 4 GiB;
 * `again`: of a region that runs, what it is formed again for, `copies` as it has them.
 * @typedef {CompiledAs & { entry: number, entryTop: number, seam?: number,
 *     registers?: (number | null)[], again?: import('./first-form.js').Again,
 *     copies?: boolean }} FirstJob
 */
/** By call, the callees a region formed again could not take, with why (`formAgain`).
 * @typedef {[number, number[], string][]} Missed */
/**
 * What came of one: the region's summary and its hash's two words, or why there is none,
 * `covered` by another of the batch, or of another not published yet, `nothing` to translate
 * there, or `unformed` where no callee it was to be formed again with could be.
 * @typedef {{ entry: number, entryTop: number, high: number, low: number, x87: boolean,
 *     missed?: Missed, summary: import('./summary.js').RegionSummary, stops?: number[],
 *     bases?: [number, number][], refused: [string, number][] }
 *     | { entry: number, entryTop: number, missed?: Missed,
 *         none: 'covered' | 'nothing' | 'unformed' | 'room' }} First
 */
/** What the engine's thread is told of a batch: each region, and how many stops they were given
 * at code that never ran, and at code others hold.
 * @typedef {{ firsts: First[], stops: { unrun: number, held: number } }} Formed */

/** @param {CompiledAs} as @param {boolean} x87 @returns {CompiledAs} */
export const compiledAs = ({ checked, precision, floats, frameFallback, ownWindows }, x87)=>({
    checked: x87 && checked === true, frameFallback, ownWindows,
    ...x87 ? { precision, floats } : {} });

/** The keys a region formed has entries at.
 * @param {{ summary: import('./summary.js').RegionSummary, entryTop: number, x87: boolean }}
 *     first @param {(key: number) => void} each */
export const eachKey = ({ summary, entryTop, x87 }, each)=>
    eachStart(summary, x87 ? entryTop : ANY_TOP, each);

/** @param {import('./summary.js').RegionSummary} summary @param {number} top
 * @param {(key: number) => void} each */
function eachStart(summary, top, each){
    for (let i = 0; i < summary[BLOCKS]; i++)
    {
        each(keyOf(startAt(summary, i), top));
    }
}

/** `maps`: reads the images'; `former`: the forming in Rust, asked first.
 * @typedef {{ maps?: import('@bottlify/cellar').Reader | null,
 *     former?: import('../emit-rust-former.js').RustFormer | null }} Helped */
/**
 * The regions of `jobs` and the callees they bring, in order; and of those formed, the jobs a
 * batch emits them by (`from`: which of `firsts` each is) and the pages it reads.
 * @param {import('./first-forming.js').FirstForming | null} forming  for what the Rust leaves
 * @param {{ jobs: FirstJob[], ram: import('./emit-jobs.js').RelinkPages, around: Around,
 *     form: Parameters<typeof import('../region.js').formRegion>[2] } & Helped} request
 * @param {(index: number) => void} [progress]
 * @returns {Formed & { jobs: import('./emit-jobs.js').RelinkJob[], from: number[],
 *     pages: number[], over: import('./emit-jobs.js').Over }} */
export function formBatchBy(forming, request, progress = undefined){
    const { claimed } = request.around;
    const claims = claimed === null ? null
        : claimsOf(CLAIMED.of(claimed.buffer, claimed.at, claimed.length));
    try
    {
        BATCH.begin(forming, request, claims);
        return BATCH.form(progress);
    }
    finally
    {
        BATCH.end();
        claims?.formed(/** @type {NonNullable<typeof claimed>} */ (claimed).ticket);
    }
}

/**
 * What the regions of a batch will have entries at, what it was asked for, the pages it read and
 * those of stubs: a thread forms one batch at a time, and each takes the last one's room.
 */
const COVERED = new BatchStarts(), ASKED = new KeySet(), PAGES = new KeySet(),
    STUBS = new KeySet();
/** The entries of the last batch's formed on a stub's page or a stack's. @type {Set<number>} */
const ALONE = new Set();
/** @type {[string, number][]} */
const NO_REFUSED = [];

/** What is told of a region made and the job it is emitted by, in one: a batch's are the next
 * one's too, as a translator writes the first out and emits by the second before it.
 * @typedef {Extract<First, { high: number }> & import('./emit-jobs.js').RelinkJob
 *     & { formable: number[], room: { formable: ListsByLength<number>,
 *         stops: ListsByLength<number> } }} Made */
/** @returns {Made} */
const newRecord = ()=>({ entry: 0, entryTop: 0, high: 0, low: 0,
    get hash(){ return hexOf(this.high, this.low); }, x87: false, summary: NO_SUMMARY,
    refused: NO_REFUSED, copies: false, checked: false, formable: [],
    room: { formable: new ListsByLength(), stops: new ListsByLength() }, frameFallback: undefined,
    ownWindows: undefined, precision: undefined, floats: undefined, stops: undefined,
    bases: undefined, missed: undefined, targets: undefined });
const NO_SUMMARY = new Uint32Array(0);
/** Which of a batch's a region left out is. */
const LEFT_OUT = -1;
/** @type {Made[]} */
const RECORDS = [];
/** The jobs of callees, by their place in the batch. @type {FirstJob[]} */
const CALLEES = [];

/** Pages in a row, a `PageSet` or as the Rust has them.
 * @typedef {{ size: number, at(i: number): number }} Pages */
const NO_BYTES = new Uint8Array(0);

/** What a batch reads the run's memory through. */
const CODE = new KeptView(bytesAt), MARKS = new KeptView(bytesAt), STACKS = new KeptView(wordsAt),
    CLAIMED = new KeptView(wordsAt);
/** Those of the last batch. @type {Claims | null} */
let lastClaims = null;
atWorkspaceEnd(()=>{
    lastClaims = null;
});
/** @param {Int32Array} words @returns {Claims} */
const claimsOf = words=>(lastClaims?.words === words ? lastClaims
    : lastClaims = createClaims(words));

/** @typedef {Parameters<typeof formBatchBy>[1]} Request */
/** @typedef {ReturnType<typeof createClaims>} Claims */

/**
 * The batch a thread forms now: one at a time, so what forming asks (`open`, `translatable`) is
 * made once a thread, not as closures of every batch, which JavaScriptCore compiles anew too.
 * Between batches it holds no more of the run's memory than its views (`KeptView`).
 */
export class Batch {
    /** @type {Request | null} */
    request = null;
    /** @type {Claims | null} */
    claims = null;
    ticket = 0;
    /** The run's memory, and where the flags of the code's pages begin in it.
     * @type {Uint8Array} */
    bytes = NO_BYTES;
    flags = 0;
    /** The marks of code that ran, null where none are kept (`Marks`). @type {Uint8Array | null} */
    marks = null;
    marksMask = 0;
    /** The stacks' pages, as runs or as bits (`Marks`). @type {readonly number[] | null} */
    runs = null;
    /** @type {Int32Array | null} */
    words = null;
    /** @type {import('./first-form.js').Running | null} */
    running = null;
    /** The jobs asked for, and the callees they bring. @type {KeptList<FirstJob>} */
    all = new KeptList();
    /** What came of each. @type {KeptList<First>} */
    firsts = new KeptList();
    /** The jobs a batch emits those formed by, and which of `firsts` each is.
     * @type {KeptList<Made>} */
    made = new KeptList();
    /** @type {KeptList<number>} */
    from = new KeptList();
    /** @type {KeptList<number>} */
    pages = new KeptList();
    /** As its answer gives them, the next batch's too. */
    lists = { firsts: /** @type {ListsByLength<First>} */ (new ListsByLength()),
        made: /** @type {ListsByLength<import('./emit-jobs.js').RelinkJob>} */ (
            new ListsByLength()),
        from: /** @type {ListsByLength<number>} */ (new ListsByLength()),
        pages: /** @type {ListsByLength<number>} */ (new ListsByLength()) };
    /** The stops its regions were given (`Formed`). */
    stops = { unrun: 0, held: 0 };
    // The place being formed.
    /** @type {FirstJob | null} */
    job = null;
    entry = 0;
    onStubs = false;
    apart = false;
    /** Good until the next batch's.
     * @type {Formed & { jobs: import('./emit-jobs.js').RelinkJob[], from: number[],
     *     pages: number[], over: import('./emit-jobs.js').Over }} */
    answer = { firsts: [], jobs: [], from: [], pages: [], stops: this.stops,
        over: { formed: undefined, held: undefined } };
    /** Of each job made, where the Rust holds its region and the bytes of its code: 0 where it is
     * to form it again, nothing where it did not form it. The last batch's stay
     * till the next. @type {(number | undefined)[]} */
    held = [];
    /** Asked before the JavaScript, null where it does not form as this batch asks.
     * @type {NonNullable<Helped['former']> | null} */
    former = null;
    /** How many of those made another has whole. */
    absorbed = 0;
    /** @type {import('./first-forming.js').FirstForming | null} */
    forming = null;

    /** @param {import('./first-forming.js').FirstForming | null} forming
     * @param {Request} request @param {Claims | null} claims */
    begin(forming, request, claims){
        const { jobs, ram, form, around } = request;
        const { held, seen, stacks, switchOnce } = around;
        this.request = request;
        this.claims = claims;
        this.former = request.former?.beginFirst(ram, form, around) ? request.former : null;
        this.ticket = around.claimed?.ticket ?? 0;
        this.bytes = CODE.of(ram.buffer, 0, ram.buffer.byteLength);
        this.flags = pageFlagsAt(ram) + ram.codeBase / GUEST_PAGE;
        this.marks = seen === null ? null
            : MARKS.of(around.buffer, seen.at, seen.mask + 1);
        this.marksMask = seen?.mask ?? 0;
        this.runs = stacks !== null && 'runs' in stacks ? stacks.runs : null;
        this.words = stacks !== null && 'at' in stacks
            ? STACKS.of(around.buffer, stacks.at, LOW_PAGES / 32) : null;
        this.running = held === null ? null : createHeldReader(held, switchOnce);
        this.forming = forming;
        forming?.begin(this, request);
        for (let i = 0; i < jobs.length; i++)
        {
            this.all.push(jobs[i]);
        }
        this.stops.unrun = this.stops.held = 0;
        COVERED.clear();
        ASKED.clear();
        this.absorbed = 0;
        PAGES.clear();
        STUBS.clear();
        for (let i = 0; i < around.stubs.length; i++)
        {
            STUBS.add(around.stubs[i]);
        }
        for (let i = 0; i < jobs.length; i++)
        {
            ASKED.add(keyOf(jobs[i].entry, jobs[i].entryTop));
        }
    }

    /** Lets go of the batch: a memory it read would live for as long as the thread is idle. */
    end(){
        this.request = this.claims = this.marks = this.words = this.runs = null;
        this.former = null;
        this.forming?.end();
        this.forming = this.running = this.job = null;
        this.bytes = NO_BYTES;
        this.all.clear();
        this.firsts.clear();
        this.made.clear();
        this.from.clear();
        this.pages.clear();
    }

    /** Whether the program jumped there, asked where marks are kept. @param {number} address */
    ran = address=>/** @type {Uint8Array} */ (this.marks)[address >>> 2 & this.marksMask] > 0;

    /** @param {number} page */
    onStack(page){
        const { runs, words } = this;
        return page < LOW_PAGES && (runs !== null ? inRuns(runs, page)
            : words !== null && (words[page >>> 5] & 1 << (page & 31)) !== 0);
    }

    /** Whether code is formed on the page there at all. @param {number} address */
    open(address){
        return (this.bytes[this.flags + (address >>> 12)] & SHUT) === 0;
    }

    /** Whether code run at the entry being formed may bring in code at `address` (`bringsIn`,
     * variants.js). @param {number} address */
    brings(address){
        return !this.onStack(address >>> 12) || this.onStack(this.entry >>> 12);
    }

    /** Whether the region being formed may have code there. @param {number} address */
    translatable = address=>(this.onStubs
        ? address >>> 12 === this.entry >>> 12 && this.open(address)
        : !STUBS.has(address >>> 12) && this.open(address) && this.brings(address));

    /** @param {number} key */
    taken(key){
        return COVERED.has(key) || this.claims !== null && this.claims.taken(key, this.ticket);
    }

    /** @param {number} callee */
    askedOrHeld(callee){
        const { running } = this;
        for (let top = 0; top < 8; top++)
        {
            if (ASKED.has(keyOf(callee, top))
                || running !== null && running.holderAt(callee, top) !== NO_FACTS)
            {
                return true;
            }
        }
        return false;
    }

    /** @param {number} callee @param {number} top */
    addCallee = (callee, top)=>{
        const { fresh, most } = /** @type {Request} */ (this.request).around;
        // At one top alone, as the engine's thread batches it (`formOn`).
        if (this.all.length < most && (this.marks === null || this.ran(callee))
            && !this.askedOrHeld(callee) && this.open(callee) && this.brings(callee))
        {
            ASKED.add(keyOf(callee, top));
            const job = CALLEES[this.all.length] ??= { entry: 0, entryTop: 0 };
            job.entry = callee;
            job.entryTop = top;
            job.checked = fresh.checked;
            job.precision = fresh.precision;
            job.floats = fresh.floats;
            job.frameFallback = fresh.frameFallback;
            job.ownWindows = fresh.ownWindows;
            this.all.push(job);
        }
    };

    /** That of the region made next. */
    record(){
        return RECORDS[this.made.length] ??= newRecord();
    }

    /**
     * A region the batch makes: what is told of it, the job it is emitted by and its pages.
     * @param {number} index  its job's
     * @param {Pick<import('../region.js').Region, 'hash' | 'stops' | 'bases'>
     *     & { refused?: Map<string, number>, high?: number, low?: number }} region
     * @param {Pages} reads @param {Pages} formable
     * @param {import('./summary.js').RegionSummary} summary
     * @param {Missed} [missed]
     */
    keep(index, region, reads, formable, summary, missed = undefined){
        const { stops: given, bases, refused } = region;
        const job = this.all.items[index];
        const { entry, entryTop } = job;
        const x87 = hasX87(summary);
        for (let i = 0; i < reads.size; i++)
        {
            PAGES.add(reads.at(i)) && this.pages.push(reads.at(i));
        }
        const at = this.made.length;
        this.held[2 * at] = this.held[2 * at + 1] = undefined;
        const one = this.record();
        one.entry = entry;
        one.entryTop = entryTop;
        one.high = region.high ?? hexWord(region.hash, 0);
        one.low = region.low ?? hexWord(region.hash, 8);
        one.x87 = x87;
        one.summary = summary;
        one.refused = refused === undefined || refused.size === 0 ? NO_REFUSED : [...refused];
        one.copies = job.copies === true;
        one.checked = x87 && job.checked === true;
        one.frameFallback = job.frameFallback;
        one.ownWindows = job.ownWindows;
        one.precision = x87 ? job.precision : undefined;
        one.floats = x87 ? job.floats : undefined;
        one.stops = given === undefined ? undefined : one.room.stops.sized(given.length);
        for (let i = 0; i < (given?.length ?? 0); i++)
        {
            /** @type {number[]} */ (one.stops)[i] = /** @type {number[]} */ (given)[i];
        }
        one.bases = bases;
        one.missed = missed;
        one.targets = job.again?.targets;
        one.formable = one.room.formable.sized(formable.size);
        for (let i = 0; i < formable.size; i++)
        {
            one.formable[i] = formable.at(i);
        }
        this.firsts.push(one);
        this.from.push(index);
        this.made.push(one);
    }

    /** What is had by a region's summary: its calls' callees are asked for, its places its own.
     * @param {number} entryTop @param {import('./summary.js').RegionSummary} summary */
    covers(entryTop, summary){
        eachCall(summary, entryTop, this.addCallee);
        const top = hasX87(summary) ? entryTop : ANY_TOP;
        this.absorbed += COVERED.add(summary, top, this.made.length);
        const { claims, ticket } = this;
        const starts = claims === null ? 0 : summary[BLOCKS];
        for (let i = 0; i < starts; i++)
        {
            claims?.claim(keyOf(startAt(summary, i), top), ticket);
        }
    }

    /** Leaves out a region made: another answers for its address. @param {number} at */
    leaveOut(at){
        const { made, from, firsts } = this;
        const { entry, entryTop } = made.items[at];
        firsts.items[from.items[at]] = { entry, entryTop, none: 'covered' };
        // Its place goes with the others' (`closeUp`).
        from.items[at] = LEFT_OUT;
    }

    /** The regions made that are not left out, one after another. */
    closeUp(){
        const { made, from, held } = this;
        let left = 0;
        for (let i = 0; i < made.length; i++)
        {
            if (from.items[i] !== LEFT_OUT)
            {
                made.items[left] = made.items[i];
                from.items[left] = from.items[i];
                held[2 * left] = held[2 * i];
                held[2 * left + 1] = held[2 * i + 1];
                left++;
            }
        }
        made.cut(left);
        from.cut(left);
    }

    /** The region at the place being formed, by the Rust: false where it leaves it.
     * @param {number} index */
    byFormer(index){
        const { former, stops } = this;
        const { entry, entryTop, seam, registers } = /** @type {FirstJob} */ (this.job);
        if (former === null || !former.first(entry, entryTop, seam, registers))
        {
            return false;
        }
        const { region } = former;
        stops.unrun += region.unrun;
        stops.held += region.held;
        if (region.empty)
        {
            this.firsts.push({ entry, entryTop, none: 'nothing' });
            return true;
        }
        const summary = former.summary(this.record().summary);
        this.covers(entryTop, summary);
        this.keepFormer(index, former, summary);
        return true;
    }

    /** Whether the Rust had no room to form the last. */
    lacksRoom(){
        return this.former?.region.roomless === true;
    }

    /** The region there formed again, by the Rust: false where it leaves it.
     * @param {number} index @param {NonNullable<FirstJob['again']>} again */
    againByFormer(index, again){
        const { former } = this;
        const { entry, entryTop } = /** @type {FirstJob} */ (this.job);
        const made = former?.again(entry, entryTop, again) ?? null;
        if (former === null || made === null)
        {
            return false;
        }
        const { taken, missed } = made;
        taken ? this.keepFormer(index, former, former.summary(this.record().summary), missed)
            : this.firsts.push({ entry, entryTop, none: 'unformed', missed });
        return true;
    }

    /** `keep` of the region the Rust formed last, which holds it to emit it.
     * @param {number} index @param {NonNullable<Helped['former']>} former
     * @param {import('./summary.js').RegionSummary} summary @param {Missed} [missed] */
    keepFormer(index, former, summary, missed = undefined){
        const { region } = former;
        this.keep(index, region, region.reads, region.formable, summary, missed);
        this.held[2 * this.made.length - 1] = region.bytes;
        this.held[2 * this.made.length - 2] = former.hold();
    }

    /** @param {((index: number) => void) | undefined} progress
     * @returns {ReturnType<typeof formBatchBy>} */
    form(progress){
        const { all, firsts, claims, forming } = this;
        // Emptied, a set makes itself a table anew, empty as it was too.
        ALONE.size > 0 && ALONE.clear();
        for (let index = 0; index < all.length; index++)
        {
            progress?.(index);
            const job = this.job = all.items[index];
            const { entry, entryTop, again } = job;
            this.entry = entry;
            // One formed again runs, and takes the place of itself alone.
            if (again === undefined
                && (this.taken(keyOf(entry, ANY_TOP)) || this.taken(keyOf(entry, entryTop))))
            {
                firsts.push({ entry, entryTop, none: 'covered' });
                continue;
            }
            this.onStubs = STUBS.has(entry >>> 12);
            // One on a stub's page or a stack's may bring in other pages than the rest: what was
            // found of a callee for them is not so for it.
            this.apart = this.onStubs || this.onStack(entry >>> 12);
            this.apart && ALONE.add(entry);
            if (again !== undefined)
            {
                if (this.againByFormer(index, again))
                {
                    continue;
                }
                if (forming === null)
                {
                    firsts.push({ entry, entryTop, none: this.lacksRoom() ? 'room' : 'unformed' });
                    continue;
                }
                forming.again(index, again);
                continue;
            }
            if (this.byFormer(index))
            {
                continue;
            }
            if (forming === null)
            {
                // The former said why (`note`).
                firsts.push({ entry, entryTop, none: this.lacksRoom() ? 'room' : 'nothing' });
                continue;
            }
            forming.first(index);
        }
        for (let i = 0; this.absorbed > 0 && i < this.made.length; i++)
        {
            COVERED.whole[i] === 1 && this.leaveOut(i);
        }
        this.absorbed > 0 && this.closeUp();
        const before = this.request?.around.claimed?.before;
        if (claims !== null && before !== undefined && before.length > 0)
        {
            this.giveWay(claims, before);
        }
        const { lists } = this;
        const { answer } = this;
        answer.firsts = lists.firsts.of(firsts);
        answer.jobs = lists.made.of(this.made);
        answer.from = lists.from.of(this.from);
        answer.pages = lists.pages.of(this.pages);
        answer.over.formed = forming?.over(ALONE);
        answer.over.held = this.former === null ? undefined : this.held;
        return answer;
    }

    /** Leaves out the regions whose address a batch before this one has: that one answers for it.
     * @param {Claims} claims @param {number[]} before  the tickets of those batches */
    giveWay(claims, before){
        const { all, made, from, firsts, ticket } = this;
        claims.await(before);
        for (let i = 0; i < made.length; i++)
        {
            const { entry, entryTop } = made.items[i];
            const at = from.items[i];
            const first = firsts.items[at];
            if ('none' in first || all.items[at].again !== undefined
                || !claims.taken(keyOf(entry, ANY_TOP), ticket)
                && !claims.taken(keyOf(entry, entryTop), ticket))
            {
                continue;
            }
            const { summary } = first, top = first.x87 ? entryTop : ANY_TOP;
            for (let k = 0; k < summary[BLOCKS]; k++)
            {
                claims.release(keyOf(startAt(summary, k), top), ticket);
            }
            this.leaveOut(i);
        }
        this.closeUp();
    }
}

const BATCH = new Batch();
