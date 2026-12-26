/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { NoRoom, grainsOf } from '@bottlify/cellar';
import { PIECE_SIZE, SMALLEST_PIECE, bytesOf } from './memory-store.js';
import { createMemoryStore } from './memory-store.fixture.js';
import { createPageFile, createPageFileStore } from './page-file.js';
import { assembled } from './read-into.fixture.js';
import { pieceSpace } from './page-space.fixture.js';
import { bodiesFile, readMapped, writeMapped } from '../../../system/laid-image.js';
import { cacheSpace } from '../../cache/module.js';

/** A seeded generator (mulberry32): the same programs every run. @param {number} seed */
function random(seed){
    let state = seed >>> 0;
    return ()=>{
        state = (state + 0x6d2b79f5) >>> 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Bytes compared by their digest: a deep comparison of a mebibyte is seconds. @param {Uint8Array} bytes */
const digest = bytes=>`${bytes.length}:${createHash('sha1').update(bytes).digest('hex')}`;

/**
 * The page file's bodies in the cache and, apart, the memory it holds for the
 * pieces being written (`w...`): both under `pages/`.
 *
 * @param {any} keeper
 */
const pagesOf = keeper=>{
    const all = keeper.under('pages/');
    const held = keeper.under('pages/w');
    return { bodies: all.bodies - held.bodies, bytes: all.bytes - held.bytes,
        heldPieces: held.bodies, heldBytes: held.bytes };
};

/** @param {() => any} action */
const answer = action=>{
    try
    {
        const result = action();
        return result instanceof Uint8Array ? { bytes: digest(result) } : { result };
    }
    catch (e){
        return { error: /** @type {any} */ (e).code ?? /** @type {any} */ (e).message };
    }
};

/** A block of the source's: a miss names those a read lacks. */
const BLOCK = 256 << 10;

/**
 * A source of three files whose blocks are here only once fetched, as a bundle's are.
 *
 * @param {() => number} next
 */
function missingSource(next){
    const shipped = [90001, PIECE_SIZE, 3 * PIECE_SIZE + 4567].map((size, file)=>({
        path: `Shipped\\${file}`,
        bytes: new Uint8Array(size).map((_, at)=>(at * 7 + (at >>> 8) + file) & 0xff),
    }));
    /** @type {Set<string>} */
    const here = new Set();
    let misses = 0;
    /** @type {any} */
    const source = {
        list: ()=>shipped.map(({ path, bytes })=>({ path, directory: false, size: bytes.length })),
        /** @param {string} path */
        stat: path=>({ directory: false,
            size: shipped.find(one=>one.path === path)?.bytes.length ?? 0 }),
        /** @param {string} path @param {number} offset @param {number} length */
        read(path, offset, length){
            const blocks = [];
            for (let at = Math.floor(offset / BLOCK); at * BLOCK < offset + length; at++)
            {
                if (!here.has(`${path}:${at}`))
                {
                    blocks.push(`${path}:${at}`);
                }
            }
            if (blocks.length > 0)
            {
                misses++;
                throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks });
            }
            return /** @type {any} */ (shipped.find(one=>one.path === path)).bytes
                .slice(offset, offset + length);
        },
    };
    /** @template T @param {() => T} action @returns {T} */
    const fetchedAgain = action=>{
        for (;;)
        {
            try
            {
                return action();
            }
            catch (e){
                if (/** @type {any} */ (e).code !== 'BLOCK_MISS')
                {
                    throw e;
                }
                /** @type {any} */ (e).blocks.forEach((/** @type {string} */ block)=>here.add(block));
            }
        }
    };
    for (let file = 0; file < shipped.length; file++)
    {
        if (next() < 0.5)
        {
            here.add(`${shipped[file].path}:0`);
        }
    }
    return { source, shipped, here, fetchedAgain, misses: ()=>misses };
}

/**
 * Runs one seeded program of creates, writes, reads, truncations, deletions,
 * renames and contents handed between two stores against both arms, and
 * holds every answer, every listing and every file's bytes equal.
 *
 * @param {number} seed @param {number} workingBytes @param {number} steps
 * @param {{ budget?: number }} [cache]
 */
async function differential(seed, workingBytes, steps, cache){
    const next = random(seed);
    const pick = (/** @type {number} */ n)=>Math.floor(next() * n);
    const memory = [createMemoryStore(), createMemoryStore()];
    const { keeper, space } = await pieceSpace(cacheSpace, cache);
    let closed = 0;
    const pageFile = createPageFile(space, { workingBytes, onClosed: ()=>closed++ });
    const paged = [createPageFileStore(pageFile), createPageFileStore(pageFile)];
    const names = ['a', 'b', 'c', 'd\\x', 'd\\y', 'e\\f\\g'];
    const directories = ['d', 'e', 'e\\f'];
    const { source, shipped, here, fetchedAgain } = missingSource(next);
    /** @type {{ memory: any, paged: any, bytes: string }[]} */
    const handed = [];
    /** A length: mostly a guest's small writes, now and then a piece or more. */
    const lengthOf = ()=>{
        const kind = pick(10);
        return kind < 6 ? pick(5000) : kind < 9 ? pick(70000) : pick(PIECE_SIZE + 300000);
    };
    /** Where: inside the first piece, across a boundary, or well past it. */
    const offsetOf = ()=>{
        const kind = pick(4);
        return kind === 0 ? pick(9000) : kind === 1 ? PIECE_SIZE - pick(3000)
            : kind === 2 ? pick(3 * PIECE_SIZE) : 2 * PIECE_SIZE + pick(5000);
    };
    for (let step = 0; step < steps; step++)
    {
        const side = pick(2);
        const name = names[pick(names.length)];
        const operation = pick(15);
        /** @type {(store: any, arm: number) => any} */
        let action;
        /** @type {string} */
        let label;
        if (operation < 4)
        {
            const offset = offsetOf();
            const bytes = new Uint8Array(lengthOf());
            let word = (next() * 4294967296) >>> 0;
            for (let at = 0; at < bytes.length; at++)
            {
                word ^= word << 13;
                word ^= word >>> 17;
                word ^= word << 5;
                bytes[at] = word;
            }
            label = `write ${name} ${offset} ${bytes.length}`;
            action = store=>store.write(name, offset, bytes);
        }
        else if (operation < 7)
        {
            const offset = offsetOf();
            const length = lengthOf();
            label = `read ${name} ${offset} ${length}`;
            action = store=>store.read(name, offset, length);
        }
        else if (operation === 7)
        {
            const size = pick(3) === 0 ? 0 : offsetOf();
            label = `truncate ${name} ${size}`;
            action = store=>store.truncate(name, size);
        }
        else if (operation === 8)
        {
            label = `remove ${name}`;
            action = store=>store.remove(name);
        }
        else if (operation === 9)
        {
            const directory = directories[pick(directories.length)];
            label = `mkdir ${directory}`;
            action = store=>store.mkdir(directory);
        }
        else if (operation === 10)
        {
            const to = names[pick(names.length)];
            label = `move ${name} ${to}`;
            action = store=>store.move(name, to);
        }
        else if (operation === 11)
        {
            label = `stat ${name}`;
            action = store=>store.stat(name);
        }
        else if (operation === 12)
        {
            // Handed out, and kept to be taken in elsewhere later: what one
            // store answers must not move with the other's writes.
            label = `contents ${name}`;
            const taken = { memory: /** @type {any} */ (null), paged: /** @type {any} */ (null),
                bytes: '' };
            action = (store, arm)=>{
                const contents = store.contents(name);
                taken[arm === 0 ? 'memory' : 'paged'] = contents;
                taken.bytes = digest(fetchedAgain(()=>bytesOf(contents)));
                return contents.size;
            };
            const before = handed.length;
            queueCheck(()=>{
                if (taken.memory && taken.paged)
                {
                    handed.push(taken);
                }
                return handed.length - before;
            });
        }
        else if (operation === 13)
        {
            // Laid over a file of a source, which hands a miss for what is not here: the
            // reference copies it whole.
            const { path, bytes } = shipped[pick(shipped.length)];
            const size = pick(3) === 0 ? pick(bytes.length) : bytes.length;
            const whole = pick(4) === 0;
            label = `over ${name} ${path} ${size}${whole ? ', brought in' : ''}`;
            action = store=>{
                store.over(name, source, path, size);
                if (whole)
                {
                    store.bringIn(name);
                }
            };
        }
        else
        {
            const which = handed[pick(handed.length)];
            if (!which)
            {
                continue;
            }
            label = `adopt ${name}`;
            action = (store, arm)=>{
                const contents = arm === 0 ? which.memory : which.paged;
                assert.equal(digest(bytesOf(contents)), which.bytes,
                    `seed ${seed} step ${step}: contents handed out changed after`);
                store.adoptContents(name, contents);
            };
            if (pick(3) === 0)
            {
                // Released once taken in: the copy stays the store's.
                queueCheck(()=>{
                    which.paged.paged.release();
                    handed.splice(handed.indexOf(which), 1);
                    return 0;
                });
            }
        }
        const expected = answer(()=>fetchedAgain(()=>action(memory[side], 0)));
        // What the reference fetched is no help to the other, and some of it goes.
        for (const block of [...here].filter(()=>pick(2) === 0))
        {
            here.delete(block);
        }
        const actual = answer(()=>fetchedAgain(()=>action(paged[side], 1)));
        runChecks();
        assert.deepEqual(actual, expected, `seed ${seed} step ${step}: ${label}`);
        for (const arm of [0, 1])
        {
            assert.deepEqual(paged[arm].list(), memory[arm].list(),
                `seed ${seed} step ${step}: listing after ${label}`);
        }
        assert.ok(pageFile.workingBytes() <= Math.max(workingBytes, PIECE_SIZE),
            `seed ${seed} step ${step}: ${pageFile.workingBytes()} held past the bound`);
    }
    for (const arm of [0, 1])
    {
        for (const entry of memory[arm].list().filter(listed=>!listed.directory))
        {
            fetchedAgain(()=>paged[arm].read(entry.path, 0, entry.size));
            assert.equal(digest(paged[arm].read(entry.path, 0, entry.size)),
                digest(memory[arm].read(entry.path, 0, entry.size)), `seed ${seed}: ${entry.path}`);
            for (const store of [paged[arm], memory[arm]])
            {
                const from = Math.floor(entry.size / 3);
                assert.equal(digest(assembled(store, entry.path, from, entry.size).bytes),
                    digest(memory[arm].read(entry.path, from, entry.size)),
                    `seed ${seed}: ${entry.path} by readInto`);
            }
        }
    }
    const counts = { ...pageFile.diagnostics(), keeper: keeper.figures() };
    // Ended, not dropped: Node 22 and 24 run no finalizer of the process again once a registry
    // with a dead target is collected before its turn, and the finalizers' own tests below
    // need them.
    for (const { paged: contents } of handed)
    {
        contents.paged.release();
    }
    pageFile.close();
    assert.equal(closed, 1, `seed ${seed}: closed once every snapshot was released`);
    return counts;
}

/** @type {(() => unknown)[]} */
const checks = [];
/** @param {() => unknown} check */
const queueCheck = check=>checks.push(check);
const runChecks = ()=>{
    for (const check of checks.splice(0))
    {
        check();
    }
};

test('seeded programs answer alike on the store in memory and on the page file', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        await differential(seed, 8 << 20, 220);
    }
});

// Twelve seeds in one test ran past the time a test may take, so three a test. Each seed is
// held to a twelfth of the totals once asked of all twelve (500 put, 100 cold), so they still hold.
for (let first = 101; first <= 112; first += 3)
{
    test('they answer alike when nothing is held being written and the cache sends pieces to its '
        + `disk (seeds ${first}-${first + 2})`, async()=>{
        for (let seed = first; seed < first + 3; seed++)
        {
            const counts = await differential(seed, 0, 220, { budget: 4 << 20 });
            assert.ok(counts.put > 41, `seed ${seed}: ${counts.put} pieces put in the cache`);
            assert.ok(counts.keeper.cooled > 8,
                `seed ${seed}: ${counts.keeper.cooled} bodies went cold to the disk`);
            assert.ok(counts.keeper.raised > 0,
                `seed ${seed}: ${counts.keeper.raised} brought back from it`);
        }
    });
}

test('what is held in memory stays within the bound being written; the rest are the cache\'s '
    + 'bodies, read in place', async()=>{
    // Held memory takes segments of its own: one of the three the budget
    // holds is the pieces being written, the rest bodies.
    const { keeper, space } = await pieceSpace(cacheSpace, { budget: 24 << 20,
        segmentBytes: 8 << 20 });
    const bound = 4 * PIECE_SIZE;
    const pageFile = createPageFile(space, { workingBytes: bound });
    const store = createPageFileStore(pageFile);
    const chunk = new Uint8Array(32 * 1024);
    for (let at = 0; at < 64 * PIECE_SIZE; at += chunk.length)
    {
        chunk.fill((at / chunk.length) & 0xff);
        store.write('setup.cab', at, chunk);
        assert.ok(pageFile.workingBytes() <= bound);
    }
    assert.equal(store.heldBytes?.(), pageFile.workingBytes());
    const kept = pagesOf(keeper);
    assert.equal(kept.bodies, 64 - 4, 'each piece written out a body of the cache');
    assert.equal(kept.bytes, 60 * PIECE_SIZE);
    assert.equal(kept.heldBytes, pageFile.workingBytes(), 'the pieces being written held there');
    assert.equal(pageFile.diagnostics().put, 60, 'each put once, not once a write');
    assert.equal(pageFile.diagnostics().workingPeak, bound + PIECE_SIZE,
        'the most held at once: one past the bound, before the oldest is put');
    assert.ok(keeper.figures().cooled > 40, 'past the budget the cache sent them to its disk');
    assert.deepEqual([...store.read('setup.cab', 5 * PIECE_SIZE + 32 * 1024 - 1, 2)],
        [(5 * 32 + 0) & 0xff, (5 * 32 + 1) & 0xff]);
    // Written again, pieces the cache holds come back into memory: each piece
    // is in one place, never both, so every byte of the file is held once.
    for (let index = 0; index < 64; index += 3)
    {
        store.write('setup.cab', index * PIECE_SIZE + 7, Uint8Array.of(1));
        assert.equal(keeper.under('pages/').bytes, 64 * PIECE_SIZE,
            `piece ${index} written again: held once`);
    }
});

test('a piece one write fills whole is put in the cache from where its bytes lie, nothing of it '
    + 'held in memory; one filled a write at a time is held until put', async()=>{
    const { keeper, space } = await pieceSpace(cacheSpace, { budget: 16 << 20 });
    const pageFile = createPageFile(space, { workingBytes: 8 * PIECE_SIZE });
    const store = createPageFileStore(pageFile);
    // A file laid down whole - a session's file restored, a copy - in one write.
    const whole = Uint8Array.from({ length: 4 * PIECE_SIZE + 100 }, (_, at)=>(at * 7) & 0xff);
    store.write('lib.dll', 0, whole);
    assert.equal(pageFile.diagnostics().workingPieces, 1,
        'only the piece the write did not fill is held');
    assert.equal(pagesOf(keeper).bodies, 4, 'the four whole pieces are bodies at once');
    assert.deepEqual(store.read('lib.dll', 0, whole.length), whole, 'read back as written');
    // Written into again, a whole piece comes back into memory as before.
    store.write('lib.dll', PIECE_SIZE + 3, Uint8Array.of(9));
    assert.equal(store.read('lib.dll', PIECE_SIZE + 3, 1)[0], 9);
    assert.deepEqual([pagesOf(keeper).bodies, pagesOf(keeper).heldPieces,
        pageFile.diagnostics().workingPieces], [3, 2, 2], 'every piece in one place');
});

test('room made for a refused write is held for it: others take what is free meanwhile', t=>{
    t.mock.timers.enable({ apis: ['setTimeout'] });
    // Room as the run has it: none free, what the programs' frames give asked for as urgent.
    let free = 0;
    let frames = 3;
    let held = 0;
    const space = /** @type {any} */ ({ put: ()=>false, drop(){}, with: ()=>undefined,
        hold: (/** @type {string} */ _name, /** @type {number} */ length, /** @type {any} */ how)=>{
            if (free === 0 && how?.urgent && frames > 0)
            {
                frames--;
                free++;
            }
            if (free === 0)
            {
                return null;
            }
            free--;
            held++;
            return { bytes: new Uint8Array(length), release: ()=>{
                held--;
                free++;
            } };
        } });
    const store = createPageFileStore(createPageFile(space, { workingBytes: 8 * PIECE_SIZE }));
    store.write('a.bin', 0, new Uint8Array(0));
    const bytes = new Uint8Array(4096).fill(7);
    assert.throws(()=>store.write('a.bin', 0, bytes), { code: 'DISK_FULL' });
    assert.equal(store.makeRoom?.(), true);
    free = 0; // Another had all that was free by the time the write comes again.
    store.write('a.bin', 0, bytes);
    assert.deepEqual(store.read('a.bin', 0, 4096), bytes);
    assert.equal(held, 1, 'the piece written, and nothing kept beside it');
    // The writer ended before its write: the room is not kept from others for good.
    [free, frames] = [0, 1];
    assert.throws(()=>store.write('a.bin', PIECE_SIZE, bytes), { code: 'DISK_FULL' });
    assert.equal(store.makeRoom?.(), true);
    assert.equal(held, 2);
    t.mock.timers.tick(1000);
    assert.equal(held, 1, 'given back');
});

test('once the cache has no room to hold a piece, a write is a full disk: refused whole, said '
    + 'once, the file as it was; room let go of, writes go on', async()=>{
    // No disk: the cache's memory is all it has, as a run with no folder. Room
    // for two pieces, each a segment of its own, beside the shared spare.
    const { keeper, space } = await pieceSpace(cacheSpace, { budget: 4 * PIECE_SIZE,
        segmentBytes: 2 * PIECE_SIZE, disk: false });
    /** @type {Error[]} */
    const said = [];
    const pageFile = createPageFile(space, { workingBytes: PIECE_SIZE,
        onFailure: error=>said.push(error) });
    const store = createPageFileStore(pageFile);
    // Each piece a half at a time, the second half reaching into the next
    // piece: a write that needs two pieces held.
    const half = PIECE_SIZE / 2;
    /** @type {any} */
    let refused = null;
    let written = 0;
    store.write('big.bin', 0, new Uint8Array(0));
    for (let index = 0; index < 8 && !refused; index++)
    {
        const at = index * PIECE_SIZE + half;
        const before = store.read('big.bin', 0, at + PIECE_SIZE);
        try
        {
            store.write('big.bin', at, new Uint8Array(PIECE_SIZE).fill(index + 1));
            written = index + 1;
        }
        catch (e){
            refused = e;
            assert.deepEqual(store.read('big.bin', 0, at + PIECE_SIZE), before,
                'nothing of the refused write landed');
        }
    }
    assert.equal(refused?.code, 'DISK_FULL');
    assert.ok(written >= 1, `${written} writes before the disk was full`);
    const size = store.stat('big.bin')?.size;
    assert.throws(()=>store.write('big.bin', 0, new Uint8Array(3 * PIECE_SIZE).fill(7)),
        { code: 'DISK_FULL' });
    assert.equal(store.stat('big.bin')?.size, size, 'the size as it was');
    const saidFull = ()=>said.filter(error=>/** @type {any} */ (error).code === 'DISK_FULL').length;
    assert.equal(saidFull(), 0, 'not said while room may still be made');
    assert.equal(pageFile.makeRoom(), false, 'none can be');
    // A write that may take the programs' frames, with none to take: refused for good, and said.
    for (let ask = 0; ask < 2; ask++)
    {
        assert.throws(()=>store.write('big.bin', 0, new Uint8Array(3 * PIECE_SIZE), true),
            { code: 'DISK_FULL' });
    }
    assert.equal(saidFull(), 1, 'a full disk said once');
    assert.ok(keeper.under('pages/').bytes <= 4 * PIECE_SIZE, 'nothing held past the budget');
    // The file goes: its bodies and held memory with it, and the next file's
    // pieces are held and put again.
    store.remove('big.bin');
    for (let at = 0; at < 3 * PIECE_SIZE; at += half)
    {
        store.write('next.bin', at, new Uint8Array(half).fill(5));
    }
    assert.equal(pageFile.workingBytes(), PIECE_SIZE, 'within the bound again');
    assert.equal(pagesOf(keeper).bytes, 2 * PIECE_SIZE, 'the rest put in the cache');
    assert.equal(store.read('next.bin', 2 * PIECE_SIZE + 3, 1)[0], 5);
});

test('a file removed lets its bodies go, and the cache holds nothing of it', async()=>{
    const { keeper, space } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space, { workingBytes: 2 * PIECE_SIZE });
    const store = createPageFileStore(pageFile);
    const piece = new Uint8Array(PIECE_SIZE).fill(7);
    for (let round = 0; round < 5; round++)
    {
        for (let index = 0; index < 8; index++)
        {
            store.write(`temp${round}.tmp`, index * PIECE_SIZE, piece);
        }
        store.remove(`temp${round}.tmp`);
    }
    assert.equal(keeper.under('pages/').bodies, 0);
    assert.equal(pageFile.workingBytes(), 0, 'a file removed holds nothing');
});

test('a small file costs a small body, not a whole piece', async()=>{
    const { keeper, space } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space, { workingBytes: 0 });
    const store = createPageFileStore(pageFile);
    for (let index = 0; index < 100; index++)
    {
        store.write(`small${index}.ini`, 0, new Uint8Array(300).fill(index));
    }
    assert.equal(keeper.under('pages/').bytes, 100 * grainsOf(1), 'a grain each');
    assert.deepEqual([...store.read('small42.ini', 299, 2)], [42]);
});

test('contents handed out keep their bytes, and are copied a piece at a time, not whole', async()=>{
    const { space } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space, { workingBytes: 0 });
    const store = createPageFileStore(pageFile);
    store.write('save.dat', 0, new Uint8Array(3 * PIECE_SIZE).fill(1));
    const contents = /** @type {any} */ (store.contents)?.('save.dat');
    store.write('save.dat', PIECE_SIZE + 5, Uint8Array.of(2));
    assert.equal(pageFile.diagnostics().copied, 1, 'only the piece written was copied');
    assert.equal(contents.paged.piece(1)[5], 1, 'the contents are what they were');
    assert.equal(store.read('save.dat', PIECE_SIZE + 5, 1)[0], 2);
    contents.paged.release();
    store.write('save.dat', PIECE_SIZE + 6, Uint8Array.of(3));
    assert.equal(pageFile.diagnostics().copied, 1, 'released, nothing more is copied');
    assert.throws(()=>contents.paged.read(0, 1), /released/);
});

test('a cold piece refused room to come back is asked for again once a piece being written is put',
    async()=>{
        const { space } = await pieceSpace(cacheSpace);
        let refusals = 0;
        /** Whether the cache has none: until something held is put. */
        let roomless = false;
        const narrow = { ...space,
            look: (/** @type {string} */ key)=>(roomless ? 'cold' : space.look(key)),
            /** @type {typeof space.with} */
            with(key, read, options){
                if (roomless)
                {
                    refusals++;
                    // As Cellar ends a wait for room, after a second.
                    throw new NoRoom(key, PIECE_SIZE, 'held');
                }
                return space.with(key, read, options);
            },
            /** @type {typeof space.put} */
            put(...body){
                roomless = false;
                return space.put(...body);
            } };
        /** @type {Error[]} */
        const said = [];
        const pageFile = createPageFile(narrow, { onFailure: error=>said.push(error) });
        const store = createPageFileStore(pageFile);
        store.write('first.bin', 0, new Uint8Array(PIECE_SIZE).fill(7));
        // A whole piece is put at once, one written in part held.
        store.write('second.bin', 0, new Uint8Array(100).fill(8));
        roomless = true;
        assert.equal(store.read('first.bin', 9, 1)[0], 7);
        assert.equal(refusals, 1);
        assert.deepEqual(said, []);
        assert.equal(store.read('second.bin', 9, 1)[0], 8);
    });

test('a put refused while its writer\'s bytes are lent waits for room once they are back; refused'
    + ' then too it is said, and not waited for again at every write', async()=>{
    const { space } = await pieceSpace(cacheSpace, { budget: 64 * PIECE_SIZE, disk: false });
    let room = true;
    let waited = 0;
    const put = space.put.bind(space);
    // Room there is only for who may wait for it.
    space.put = (key, bytes, how)=>{
        waited += how?.urgent ? 1 : 0;
        return how?.urgent === true && room && put(key, bytes);
    };
    /** @type {string[]} */
    const said = [];
    const pageFile = createPageFile(space, { workingBytes: PIECE_SIZE,
        onFailure: error=>said.push(error.message) });
    const store = createPageFileStore(pageFile);
    // Half a piece at a time: what is written whole is never held.
    const half = new Uint8Array(PIECE_SIZE / 2).fill(7);
    const write = (/** @type {number} */ index)=>store.write('save', index * half.length, half);
    for (let index = 0; index < 20; index++)
    {
        write(index);
        store.putOwed?.();
        assert.ok(pageFile.workingBytes() <= 2 * PIECE_SIZE, `${pageFile.workingBytes()} held`);
    }
    // By a writer that does not say so, at the end of its call.
    write(20);
    write(22);
    await null;
    assert.ok(pageFile.workingBytes() <= 2 * PIECE_SIZE);
    assert.deepEqual(said, []);
    room = false;
    waited = 0;
    for (let index = 24; index < 64; index++)
    {
        write(index);
        store.putOwed?.();
    }
    assert.equal(waited, 1, 'one wait, not one a write');
    assert.equal(said.length, 1);
    assert.match(said[0], /no room for what the program wrote/);
});

/** A page file whose cache makes no room while a write is under way (`inWrite`), as where all of
 * the memory is the writer's own. */
const roomBetweenWrites = async()=>{
    const { space } = await pieceSpace(cacheSpace, { budget: 64 * PIECE_SIZE, disk: false });
    const state = { inWrite: false, holdRefused: 0 };
    const [read, hold] = [space.with.bind(space), space.hold.bind(space)];
    space.with = (key, use, options)=>{
        if (state.inWrite)
        {
            throw new NoRoom(key, PIECE_SIZE, 'nothing');
        }
        return read(key, use, options);
    };
    space.hold = (key, length, how)=>(state.inWrite && state.holdRefused-- > 0 ? null
        : hold(key, length, how));
    // All a store has is on the disk by now.
    space.look = ()=>'cold';
    const store = createPageFileStore(createPageFile(space));
    /** A write made again as its caller does: how often. @param {number} at
     * @param {Uint8Array} bytes */
    const written = (at, bytes)=>{
        for (let tries = 1; tries < 5; tries++)
        {
            state.inWrite = true;
            const { error } = answer(()=>store.write('save', at, bytes));
            state.inWrite = false;
            if (error === undefined)
            {
                return tries;
            }
            assert.equal(error, 'DISK_FULL');
            assert.equal(store.makeRoom?.(true), true);
        }
        return -1;
    };
    return { store, state, written };
};

test('a write over a piece on the disk goes on in the copy made of it between two tries', async()=>{
    const { store, written } = await roomBetweenWrites();
    const bytes = Uint8Array.from({ length: PIECE_SIZE }, (_, at)=>at * 7 >>> 3);
    store.write('save', 0, bytes);
    assert.equal(written(5000, Uint8Array.of(1, 2, 3)), 2);
    bytes.set([1, 2, 3], 5000);
    assert.deepEqual(Buffer.compare(store.read('save', 0, PIECE_SIZE), bytes), 0);
});

test('a write that makes a piece longer goes on where the piece itself was put for the room',
    async()=>{
        const { store, state, written } = await roomBetweenWrites();
        const half = Uint8Array.from({ length: PIECE_SIZE / 2 }, (_, at)=>at * 5 >>> 2);
        store.write('save', 0, half);
        state.holdRefused = 1;
        assert.equal(written(half.length, half), 2);
        assert.equal(Buffer.compare(store.read('save', 0, PIECE_SIZE),
            Buffer.concat([half, half])), 0);
    });

test('in a cache and a disk with room for a few, every write lands whole or is a full disk, '
    + 'and what landed reads back or is said lost', async()=>{
    // Room for a few pieces (each a segment of its own) and a disk of one.
    const { space } = await pieceSpace(cacheSpace,
        { budget: 6 * PIECE_SIZE, segmentBytes: 2 * PIECE_SIZE, quota: PIECE_SIZE + 65536 });
    /** @type {Error[]} */
    const said = [];
    const pageFile = createPageFile(space, { workingBytes: PIECE_SIZE,
        onFailure: error=>said.push(error) });
    const store = createPageFileStore(pageFile);
    /** @type {number[]} */
    const landed = [];
    for (let index = 0; index < 10; index++)
    {
        try
        {
            store.write(`big${index}.bin`, 0, new Uint8Array(PIECE_SIZE).fill(index + 1));
            landed.push(index);
        }
        catch (e){
            assert.equal(/** @type {any} */ (e).code, 'DISK_FULL');
            assert.equal(store.stat(`big${index}.bin`)?.size, 0, 'nothing of it kept');
        }
    }
    assert.ok(landed.length >= 3, `${landed.length} landed`);
    assert.ok(landed.length < 10, 'the cache could not take them all');
    // A piece the full disk took cannot come back while the cache's memory
    // is all only copies the disk will not take: a read refused, said once,
    // never other bytes.
    let unread = 0;
    for (const index of landed)
    {
        try
        {
            assert.equal(store.read(`big${index}.bin`, 9, 1)[0], index + 1);
        }
        catch (e){
            assert.match(/** @type {Error} */ (e).message, /no room to bring back/);
            unread++;
        }
    }
    assert.ok(unread < landed.length, 'what is in memory reads back');
    assert.equal(said.filter(error=>/no room to bring back/.test(error.message)).length,
        unread > 0 ? 1 : 0, 'a piece not brought back said once');
    const figures = pageFile.diagnostics();
    assert.equal(figures.unreadPieces, unread);
    assert.match(figures.unread ?? '', unread > 0 ? /no room to bring back/ : /^$/,
        'why, not hidden by how many');
});

test('a file laid over a source\'s holds the pieces written and no more; one a miss or a full disk'
    + ' stopped is as it was', async()=>{
    const { space } = await pieceSpace(cacheSpace, { budget: 4 * PIECE_SIZE,
        segmentBytes: 2 * PIECE_SIZE, disk: false });
    const pageFile = createPageFile(space, { workingBytes: PIECE_SIZE });
    const store = createPageFileStore(pageFile);
    const { source, shipped, fetchedAgain, misses } = missingSource(()=>1);
    const { path, bytes } = shipped[2];
    store.over('big.pak', source, path, bytes.length);
    assert.equal(misses(), 0, 'nothing read');
    assert.equal(pageFile.workingBytes(), 0, 'nothing held');
    assert.throws(()=>store.write('big.pak', PIECE_SIZE + 5, Uint8Array.of(1)),
        { code: 'BLOCK_MISS' });
    assert.equal(pageFile.workingBytes(), 0, 'nor by a write a miss stopped');
    fetchedAgain(()=>store.write('big.pak', PIECE_SIZE + 5, Uint8Array.of(1)));
    assert.equal(pageFile.workingBytes(), PIECE_SIZE, 'the piece written alone');
    const expected = bytes.slice();
    expected[PIECE_SIZE + 5] = 1;
    // A disk with no room left: a write is refused, and the file reads as it did.
    let full = false;
    for (let at = 0; at < 16 && !full; at++)
    {
        full = answer(()=>store.write('other', at * PIECE_SIZE + 9, new Uint8Array(9))).error
            === 'DISK_FULL';
    }
    assert.ok(full, 'the disk fills');
    assert.equal(answer(()=>fetchedAgain(()=>store.write('big.pak', 5, Uint8Array.of(1)))).error,
        'DISK_FULL');
    assert.equal(digest(fetchedAgain(()=>store.read('big.pak', 0, bytes.length))),
        digest(expected));
    // Cut inside a source's piece and grown again: zeroes past the cut, nothing read for it.
    const asked = misses();
    store.truncate('big.pak', 9);
    store.truncate('big.pak', 20);
    assert.equal(misses(), asked, 'a cut reads nothing');
    assert.deepEqual([...fetchedAgain(()=>store.read('big.pak', 7, 13))],
        [...bytes.subarray(7, 9), ...new Uint8Array(11)]);
    store.remove('big.pak');
    store.remove('other');
    assert.equal(pageFile.workingBytes(), 0);
});

test('a snapshot is read by its place alone, on any thread, as the file was: its own pieces, holes'
    + ' and what is a source\'s still', async()=>{
    const { space, keeper } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space);
    const store = createPageFileStore(pageFile);
    const { source, shipped, fetchedAgain } = missingSource(()=>1);
    const { path, bytes } = shipped[2];
    // The source's blocks as a bundle's lie: bodies by number, a quarter of a piece each.
    const under = { space: 'blocks', prefix: 'b/', firstBlock: 3, blockSize: BLOCK,
        size: bytes.length, atOnce: true, missing: [] };
    source.placeOf = ()=>under;
    store.over('big.pak', source, path, bytes.length);
    fetchedAgain(()=>store.write('big.pak', PIECE_SIZE + 5, Uint8Array.of(1, 2, 3)));
    store.truncate('big.pak', 3 * PIECE_SIZE);
    store.write('big.pak', 5 * PIECE_SIZE + 9, Uint8Array.of(4));
    const size = /** @type {{ size: number }} */ (store.stat('big.pak')).size;
    const was = fetchedAgain(()=>store.read('big.pak', 0, size));

    const contents = store.contents?.('big.pak');
    const place = contents?.paged?.place?.();
    assert.ok(place);
    // Told in words, as another thread hears of it.
    const words = new Int32Array(512);
    const layout = { base: 0x10000, size: 0x10000, runs: [], delta: 0, relocations: null,
        imageBaseAt: -1, width: /** @type {4} */ (4), writable: [] };
    assert.ok(writeMapped(words, 7, 500, { layout, place }) > 0);
    const told = readMapped(words, 7).place;
    const below = bodiesFile({ with: (name, read)=>{
        const at = (Number(name.slice(2)) - 3) * BLOCK;
        return read(bytes.subarray(at, at + BLOCK));
    } }, /** @type {any} */ (told.under));
    const file = bodiesFile(space, told, undefined, false, undefined, below);
    const read = ()=>{
        const out = new Uint8Array(size);
        assert.equal(file.read(0, out), true);
        return digest(out);
    };
    assert.equal(read(), digest(was));
    // Written over, cut and gone, the file is another; the snapshot is not.
    store.write('big.pak', PIECE_SIZE, new Uint8Array(PIECE_SIZE).fill(9));
    store.write('big.pak', 5 * PIECE_SIZE, Uint8Array.of(8));
    assert.equal(read(), digest(was));
    store.remove('big.pak');
    assert.equal(read(), digest(was));
    contents?.paged?.release();
    assert.equal(keeper.under('pages/').bodies, 0, 'its pieces and its list are let go of');
});

test('a snapshot with a piece no thread can read at once has no place', async()=>{
    const { space } = await pieceSpace(cacheSpace);
    const store = createPageFileStore(createPageFile(space));
    const { source, shipped } = missingSource(()=>1);
    const { path, bytes } = shipped[0];
    store.over('a', source, path, bytes.length);
    const size = bytes.length;
    for (const [place, cut] of /** @type {[any, number][]} */ ([[null, size],
        [{ atOnce: false, blockSize: BLOCK, size }, size],
        [{ atOnce: true, blockSize: 300_000, size }, size],
        // Zeroes past the cut, where the source has bytes.
        [{ atOnce: true, blockSize: BLOCK, size }, size - 1]]))
    {
        source.placeOf = ()=>place;
        store.truncate('a', cut);
        store.truncate('a', size);
        const contents = store.contents?.('a');
        assert.equal(contents?.paged?.place?.(), null, JSON.stringify(place));
        contents?.paged?.release();
    }
});

test('growing a shared piece allocates only its final size and preserves the snapshot', async()=>{
    const { space } = await pieceSpace(cacheSpace);
    const pageFile = createPageFile(space, { workingBytes: 0 });
    const store = createPageFileStore(pageFile);
    store.write('a', 0, Uint8Array.of(3));
    const contents = store.contents?.('a');
    const before = pageFile.diagnostics().holds;
    store.write('a', SMALLEST_PIECE, Uint8Array.of(5));
    assert.equal(pageFile.diagnostics().holds, before + 1);
    assert.deepEqual(contents?.paged?.read(0, 3), Uint8Array.of(3));
    assert.deepEqual(store.read('a', 0, 2), Uint8Array.of(3, 0));
    assert.deepEqual(store.read('a', SMALLEST_PIECE, 1), Uint8Array.of(5));
    contents?.paged?.release();
});

for (const shared of [false, true])
{
    test(`a failed read while ${shared ? 'copying' : 'growing'} returns the new hold`, async t=>{
        const { keeper, space } = await pieceSpace(cacheSpace);
        const pageFile = createPageFile(space, { workingBytes: 0 });
        const store = createPageFileStore(pageFile);
        store.write('a', 0, Uint8Array.of(3));
        const contents = shared ? store.contents?.('a') : null;
        const read = space.with;
        const fault = t.mock.method(space, 'with', (/** @type {any[]} */ ...args)=>{
            if (pagesOf(keeper).heldBytes)
            {
                throw new Error('source unavailable');
            }
            return Reflect.apply(read, space, args);
        });
        const offset = shared ? 0 : SMALLEST_PIECE;
        assert.throws(()=>store.write('a', offset, Uint8Array.of(9)), /source unavailable/);
        fault.mock.restore();
        assert.equal(pageFile.workingBytes(), 0);
        assert.equal(pagesOf(keeper).heldBytes, 0);
        assert.deepEqual(store.read('a', 0, 2), Uint8Array.of(3));
        store.write('a', offset, Uint8Array.of(5));
        assert.deepEqual(store.read('a', offset, 1), Uint8Array.of(5));
        if (contents?.paged)
        {
            assert.deepEqual(contents.paged.read(0, 2), Uint8Array.of(3));
            contents.paged.release();
        }
    });
}

test('an unfinished sparse snapshot releases exactly the pieces it held', async t=>{
    const { keeper, space } = await pieceSpace(cacheSpace);
    let closed = 0;
    const pageFile = createPageFile(space, { workingBytes: 0, onClosed: ()=>closed++ });
    const store = createPageFileStore(pageFile);
    store.write('a', 0, Uint8Array.of(3));
    store.write('a', 2 * PIECE_SIZE, Uint8Array.of(5));
    const hold = t.mock.method(pageFile, 'hold');
    hold.mock.mockImplementationOnce(()=>{ throw Error('cannot hold'); }, 1);
    assert.throws(()=>store.contents?.('a'), /cannot hold/);
    hold.mock.restore();
    store.truncate('a', 0);
    assert.equal(pagesOf(keeper).bodies, 0);
    pageFile.close();
    assert.equal(closed, 1);
});

test('a failing release does not strand later pieces or keep the page file open', async t=>{
    const { keeper, space } = await pieceSpace(cacheSpace);
    let closed = 0;
    const pageFile = createPageFile(space, { workingBytes: 0, onClosed: ()=>closed++ });
    const store = createPageFileStore(pageFile);
    store.write('a', 0, Uint8Array.of(3));
    store.write('a', 2 * PIECE_SIZE, Uint8Array.of(5));
    const contents = store.contents?.('a');
    store.truncate('a', 0);
    pageFile.close();
    const release = pageFile.release;
    t.mock.method(pageFile, 'release').mock.mockImplementationOnce(piece=>{
        release(piece);
        throw Error('releasing failed');
    });
    assert.throws(()=>contents?.paged?.release(), /snapshot release failed/);
    assert.equal(pagesOf(keeper).bodies, 0);
    assert.equal(closed, 1);
    contents?.paged?.release();
    assert.equal(closed, 1);
});

const collectSnapshots = async()=>{
    const { setFlagsFromString } = await import('node:v8');
    const { runInNewContext } = await import('node:vm');
    setFlagsFromString('--expose-gc');
    const collect = runInNewContext('gc');
    await new Promise(resolve=>setImmediate(resolve));
    collect();
    await new Promise(resolve=>setImmediate(resolve));
};

test('a detached read keeps a snapshot alive and dropping it lets the page file close', async()=>{
    const { space } = await pieceSpace(cacheSpace);
    let closed = 0;
    const pageFile = createPageFile(space, { workingBytes: 0, onClosed: ()=>closed++ });
    const giveRead = ()=>{
        const store = createPageFileStore(pageFile);
        store.write('a', 2 * PIECE_SIZE, Uint8Array.of(9));
        return store.contents?.('a').paged?.read;
    };
    await (async()=>{
        const read = giveRead();
        pageFile.close();
        await collectSnapshots();
        assert.equal(closed, 0);
        assert.deepEqual(read?.(2 * PIECE_SIZE, 1), Uint8Array.of(9));
    })();
    for (let turn = 0; turn < 12; turn++)
    {
        if (closed)
        {
            break;
        }
        await collectSnapshots();
    }
    assert.equal(closed, 1);
    pageFile.close();
    assert.equal(closed, 1);
});

test('a release failure in a finalizer reports the loss and closes the page file', async t=>{
    const { keeper, space } = await pieceSpace(cacheSpace);
    let closed = 0;
    /** @type {Error[]} */
    const failures = [];
    /** @type {(string | undefined)[]} */
    const levels = [];
    const pageFile = createPageFile(space, { workingBytes: 0, onClosed: ()=>closed++,
        onFailure: (error, level)=>{
            failures.push(error);
            levels.push(level);
        } });
    const store = createPageFileStore(pageFile);
    store.write('a', 0, Uint8Array.of(3));
    store.write('a', 2 * PIECE_SIZE, Uint8Array.of(5));
    store.contents?.('a');
    store.truncate('a', 0);
    pageFile.close();
    const release = pageFile.release;
    t.mock.method(pageFile, 'release').mock.mockImplementationOnce(piece=>{
        release(piece);
        throw Error('cannot drop page');
    });
    for (let turn = 0; turn < 12; turn++)
    {
        if (closed)
        {
            break;
        }
        await collectSnapshots();
    }
    assert.equal(closed, 1);
    assert.deepEqual(levels, ['loss']);
    assert.ok(failures[0] instanceof AggregateError);
    assert.match(failures[0].errors[0].message, /cannot drop page/);
    assert.equal(pagesOf(keeper).bodies, 0);
    assert.equal(pageFile.diagnostics().outstanding, 0);
});

test('the page file is done once the contents a save still reads are released', async()=>{
    const { space } = await pieceSpace(cacheSpace);
    let closed = 0;
    const pageFile = createPageFile(space, { workingBytes: 0, onClosed: ()=>closed++ });
    const store = createPageFileStore(pageFile);
    store.write('a', 0, new Uint8Array(10000).fill(9));
    const contents = /** @type {any} */ (store.contents)?.('a');
    pageFile.close();
    assert.equal(closed, 0, 'a save under way reads to the end');
    assert.equal(contents.paged.read(9999, 1)[0], 9);
    contents.paged.release();
    assert.equal(closed, 1);
});
