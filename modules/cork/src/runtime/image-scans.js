/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * image-scans - which of the process's images are scanned, and when: one whose code runs hot on
 * any executor, once a process, on a translator nothing else is wanted of (`scan-job.js`), its
 * map kept in the run's cache (`code-maps.js`). Until it is there, and where it cannot be made,
 * code is formed as without one.
 */

import { PAGE_BYTES, bufferReaching } from '@bottlify/cellar';
import { knownBy } from './by-function.js';
import { SCAN_HOT, SCAN_TAKEN, codeMapKey, keepCodeMap } from './code-maps.js';
import { isCodeMap } from './code-map.js';
import { SCAN_GONE, SCAN_IDLE } from './scan-job.js';
import { sharesPages, spareCount } from './spare-pages.js';

/** The regions of an image an executor forms before it is worth a scan: most libraries of a
 * process never have so many. */
const HOT_REGIONS = 16;
/** What a scan is lent at once at least: it asks for its tables a piece at a time. */
const LENT_LEAST = 1 << 20;
/** How long a scan that failed waits for its next try, and how many tries it has. */
const AGAIN_MS = 5000, TRIES = 4;
/** How often, and how many times, a scan whose translator went is looked at for the end of the
 * turn it is in: a turn is a few milliseconds, and a worker ended is over within two seconds
 * (Chromium lets it end its task for so long). */
const LOOK_MS = 20, LOOKS = 150;

/**
 * An image a process mapped from its file, as the host tells of it: its addresses; its word of
 * `words`, which all executors share (`keepCodeMap`); the bits of `changed` (`isFiles`); whether
 * it is mapped; its file's place in the run's cache and the maps' names there; and on the
 * executor that can have it scanned, what brings back a block, answering whether it came.
 * @typedef {{ from: number, end: number, words: Int32Array, at: number, changed: Int32Array,
 *     live: () => boolean, shared?: import('@bottlify/cellar').SharedIndex,
 *     place?: import('./code-maps.js').BodiesPlace, maps?: import('./code-maps.js').CodeMaps,
 *     bring?: (key: string) => Promise<boolean> }} MappedImage
 */
/** @typedef {import('./state.js').Translator} Translator */
/** @typedef {import('./scan-job.js').ScanAnswer} ScanAnswer */

/**
 * @param {import('../emit/workspace.js').WorkspaceRun | null} run  whose pages a scan works in
 * @param {number} codeBase  what the images' addresses have over the regions'
 * @param {{ wanted: boolean, least: number }} by  whether regions are formed by the maps, and
 *     what a region's stops leave to others at least (`Known`)
 * @param {() => Translator | null} idle  a translator nothing is wanted of now
 */
export function createImageScans(run, codeBase, { wanted, least }, idle){
    /** @type {{ image: MappedImage, formed: number, tries: number, after: number }[]} */
    let images = [];
    /** @typedef {{ id: number, translator: Translator, lent: number[], bytes: number,
     *     guard: Int32Array | null, bring: NonNullable<MappedImage['bring']>,
     *     resolve: (map: Uint8Array | null) => void, reject: (why: Error) => void }} Scan
     *     `guard`: its word saying whether its translator is at it now */
    /** The scan under way. @type {Scan | null} */
    let scan = null;
    let scans = 0;
    /** `ms`: what the translators worked at scans; `heldMs`: the longest this thread was held
     * by one, keeping its map; `bytes`: of the maps; `keptBytes`: lent and never given back;
     * `away`: how often a map was asked for and not in memory, made still or on the disk. */
    const counts = { made: 0, failed: 0, why: '', lentMost: 0, ms: 0, heldMs: 0, bytes: 0,
        keptBytes: 0, away: 0 };

    /** @param {number[]} lent */
    const giveBack = lent=>{
        for (const at of lent.splice(0))
        {
            try
            {
                /** @type {NonNullable<typeof run>} */ (run).give(at);
            }
            catch (e){
                // A run closed meanwhile took its ranges with it.
                counts.why = String(e);
            }
        }
    };
    /**
     * Takes back what a scan was lent whose translator went: once it is in no turn, for it
     * begins none after; or, of a worker of this runtime's own, once that is surely ended, as
     * one ended in the middle of a turn never says it is out. That it writes no more by then is
     * seen in Node alone, in no browser yet. A pool's worker lives on: one never out of its turn
     * keeps it until this thread ends (the memory's repair).
     *
     * @param {Pick<Scan, 'lent' | 'guard' | 'bytes' | 'translator'>} gone
     * @param {number} [looks]
     */
    const takeBack = ({ lent, guard, bytes, translator }, looks = LOOKS)=>{
        if (guard === null || looks === 0 && translator.own === true
            || Atomics.compareExchange(guard, 0, SCAN_IDLE, SCAN_GONE) === SCAN_IDLE)
        {
            giveBack(lent);
        }
        else if (looks > 0)
        {
            setTimeout(takeBack, LOOK_MS, { lent, guard, bytes, translator }, looks - 1);
        }
        else
        {
            counts.keptBytes += bytes;
        }
    };
    /** @param {string} why */
    const end = why=>{
        const { translator, id, reject } = /** @type {NonNullable<typeof scan>} */ (scan);
        translator.adapter.post({ scan: id, stop: true }, []);
        reject(new Error(why));
    };
    /**
     * Lends the scan `bytes` more; none to spare, it ends. The range is placed, as it is held
     * for seconds: a page only taken has a program's frame whose home it is wait for it until
     * its commit is refused (`placeSpare`).
     * @param {number} bytes
     */
    const lend = bytes=>{
        const asked = /** @type {NonNullable<typeof scan>} */ (scan);
        const { translator, id, lent } = asked;
        const of = /** @type {NonNullable<typeof run>} */ (run);
        // The first range begins with the guard, a word on a boundary of its own.
        const ahead = asked.guard === null ? 8 : 0;
        const needed = Math.ceil((bytes + ahead) / PAGE_BYTES) * PAGE_BYTES;
        const share = spareCount(of.pages) * PAGE_BYTES;
        for (const length of new Set([Math.max(needed, LENT_LEAST), needed]))
        {
            const at = length > share ? -1 : of.place(length, { wait: false });
            if (at < 0)
            {
                continue;
            }
            lent.push(at);
            // Another thread may have grown the memory since this one saw its buffer.
            const buffer = bufferReaching(of.memory, at + length);
            if (ahead > 0)
            {
                asked.guard = new Int32Array(buffer, at, 1);
                Atomics.store(asked.guard, 0, SCAN_IDLE);
            }
            asked.bytes += length;
            counts.lentMost = Math.max(counts.lentMost, asked.bytes);
            translator.adapter.post({ scan: id, ...ahead > 0 ? { guard: asked.guard } : {},
                lent: new Uint8Array(buffer, at + ahead, length - ahead) }, []);
            return;
        }
        end(`no ${bytes} bytes to spare`);
    };
    /** Has the blocks brought back, one by one: a scan is in no hurry. @param {string[]} keys */
    const bring = async keys=>{
        const asked = /** @type {NonNullable<typeof scan>} */ (scan);
        for (const key of keys)
        {
            const came = await asked.bring(key).catch(()=>false);
            if (scan !== asked)
            {
                return;
            }
            if (!came)
            {
                end(`block ${key} did not come`);
                return;
            }
        }
        asked.translator.adapter.post({ scan: asked.id, go: true }, []);
    };
    /**
     * An image's map made on `translator`, lying in what the scan was lent until the caller's
     * turn is over.
     * @param {Translator} translator @param {MappedImage} image
     * @returns {Promise<Uint8Array | null>}
     */
    const scanned = (translator, { place, shared, bring: brings })=>new Promise((resolve, reject)=>{
        const id = ++scans;
        scan = { id, translator, lent: [], guard: null, bytes: 0, resolve, reject,
            bring: /** @type {NonNullable<typeof brings>} */ (brings) };
        translator.scanning = true;
        translator.adapter.post({ scan: id, place, shared }, []);
    });

    /** @param {number} entry  a region's address */
    const mappedAt = entry=>{
        const address = entry + codeBase;
        // Asked of every region formed: a loop makes no closure.
        for (let i = 0; i < images.length; i++)
        {
            const { image } = images[i];
            if (address >= image.from && address < image.end)
            {
                return images[i];
            }
        }
        return undefined;
    };

    return {
        /** An image is mapped. @param {MappedImage} image */
        mapped(image){
            if (!wanted)
            {
                return;
            }
            images = images.filter(one=>one.image.live());
            images.push({ image, formed: 0, tries: 0, after: 0 });
            // One an earlier run made, or another process, serves from the first region on.
            const key = image.place && codeMapKey(image.place);
            if (key !== undefined && image.maps !== undefined && image.maps.look(key) !== null)
            {
                Atomics.or(image.words, image.at, SCAN_TAKEN);
                // On the disk, it is asked back for the first batch.
                image.maps.with(key, ()=>true);
            }
        },
        /** A region is formed at `entry`. @param {number} entry */
        formed(entry){
            const one = mappedAt(entry);
            if (one !== undefined && ++one.formed === HOT_REGIONS && one.image.live())
            {
                Atomics.or(one.image.words, one.image.at, SCAN_HOT);
            }
        },
        /** Begins a scan, where one is due and a translator idle. */
        step(){
            if (scan !== null || images.length === 0 || !sharesPages(run))
            {
                return;
            }
            const due = images.find(({ image, tries, after })=>image.bring !== undefined
                && tries < TRIES && Atomics.load(image.words, image.at) === SCAN_HOT
                && image.live() && performance.now() >= after);
            const translator = due === undefined ? null : idle();
            if (due === undefined || translator === null)
            {
                return;
            }
            const { place, words, at } = due.image;
            const maps = /** @type {NonNullable<MappedImage['maps']>} */ (due.image.maps);
            keepCodeMap({ look: maps.look, put: (key, map)=>{
                const began = performance.now();
                const kept = maps.put(key, map);
                counts.heldMs = Math.max(counts.heldMs, performance.now() - began);
                counts.bytes += map.length;
                return kept;
            } }, /** @type {NonNullable<typeof place>} */ (place),
            ()=>scanned(translator, due.image), words, at).then(made=>{
                counts.made += made ? 1 : 0;
            }, e=>{
                due.tries++;
                due.after = performance.now() + AGAIN_MS;
                counts.failed++;
                counts.why = String(e?.message ?? e);
            });
        },
        /**
         * What `use` answers of the map of the image at `entry`, given null where there is
         * none, or none in memory now.
         *
         * @template T @param {number} entry @param {(known: import('./by-function.js').Known
         *     | null) => T} use
         * @returns {T}
         */
        known(entry, use){
            const image = mappedAt(entry)?.image;
            const taken = image !== undefined && image.live()
                && (Atomics.load(image.words, image.at) & SCAN_TAKEN) !== 0;
            /** @type {{ made: T } | undefined} */
            const answer = taken && image.place !== undefined ? image.maps?.with(
                codeMapKey(image.place), map=>(isCodeMap(map) ? { made:
                    use(knownBy(map, image.from, image.changed, codeBase, least)) } : undefined))
                : undefined;
            counts.away += taken && answer === undefined ? 1 : 0;
            return answer === undefined ? use(null) : answer.made;
        },
        /** The images whose maps a translator may find, as it is told of them. */
        told: ()=>images.filter(({ image })=>image.live()
            && (Atomics.load(image.words, image.at) & SCAN_TAKEN) !== 0).map(({ image })=>({
            from: image.from, end: image.end, changed: image.changed, place: image.place })),
        /** The run's cache those lie in. */
        cache: ()=>images.find(({ image })=>image.shared !== undefined)?.image.shared,
        /** What a translator says of its scan. @param {ScanAnswer} answer */
        answered({ scan: id, room, missing, end: ending, ms = 0 }){
            if (scan === null || scan.id !== id)
            {
                return;
            }
            if (room !== undefined)
            {
                try
                {
                    lend(room);
                }
                catch (e){
                    // What it was lent before goes back as it ends: no scan waits for ever.
                    end(String(e));
                }
            }
            else if (missing !== undefined)
            {
                bring(missing);
            }
            else if (ending !== undefined)
            {
                const { translator, resolve, reject } = scan;
                counts.ms += ms;
                translator.scanning = false;
                if ('map' in ending)
                {
                    // Kept as the promise's answer is taken, before the pages go back.
                    resolve(ending.map);
                }
                else
                {
                    reject(new Error(ending.why));
                }
                const done = scan;
                setTimeout(()=>{
                    if (scan === done)
                    {
                        giveBack(done.lent);
                        scan = null;
                    }
                }, 0);
            }
        },
        /** A translator is asked to go: its scan ends first. @param {Translator} translator */
        leaving(translator){
            if (scan?.translator === translator && translator.scanning)
            {
                end('the translator is called back');
            }
        },
        /** A translator went, its scan with it. @param {Translator} translator */
        lost(translator){
            if (scan?.translator === translator && translator.scanning)
            {
                const gone = scan;
                scan = null;
                translator.scanning = false;
                gone.reject(new Error('the translator went'));
                takeBack(gone);
            }
        },
        figures: ()=>({ ...counts, images: images.length, underWay: scan !== null }),
    };
}
