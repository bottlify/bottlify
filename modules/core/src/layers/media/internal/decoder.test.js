/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { decoderSession } from './decoder.js';
import { FILMS, decoderFor, fileOver, films, played } from '../../../../test/fixtures/films/films.js';

/**
 * A film's file whose blocks come only when fetched, no more than `keep` of them
 * here at once.
 *
 * @param {Uint8Array} bytes
 * @param {{ block?: number, keep?: number, blind?: boolean, piece?: number,
 *     fails?: (block: number) => boolean }} [options]
 *     `blind`: it cannot say what is missing before it is read.
 */
function fetched(bytes, { block = 4096, keep = Infinity, blind = false, piece = Infinity,
    fails } = {})
{
    /** @type {Set<number>} */
    const here = new Set();
    /** @type {unknown[]} */
    const lost = [];
    const counts = { fetches: 0, closed: 0, lost };
    /** @param {number} offset @param {number} length */
    const missing = (offset, length)=>{
        /** @type {number[]} */
        const blocks = [];
        const end = Math.min(bytes.length, offset + length);
        for (let at = Math.floor(offset / block); at * block < end; at++)
        {
            if (!here.has(at))
            {
                blocks.push(at);
            }
        }
        return blocks.length ? blocks : null;
    };
    return { counts, file: {
        size: bytes.length,
        /** @param {number} offset @param {Uint8Array} into */
        read(offset, into){
            const count = Math.min(into.length, piece, bytes.length - offset);
            const blocks = missing(offset, count);
            if (blocks)
            {
                throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks });
            }
            into.set(bytes.subarray(offset, offset + count));
            return count;
        },
        ...(blind ? {} : { missing }),
        /** @param {number[]} blocks */
        async fetch(blocks){
            counts.fetches++;
            await Promise.resolve();
            for (const at of blocks)
            {
                if (fails?.(at))
                {
                    throw new Error('network gone');
                }
                here.add(at);
                if (here.size > keep)
                {
                    here.delete(/** @type {number} */ (here.values().next().value));
                }
            }
        },
        /** @param {unknown} error */
        lost: error=>counts.lost.push(error),
        close: ()=>{
            counts.closed++;
        },
    } };
}

/**
 * A complete, minimal WAV: the smallest real container this build can open, and
 * enough to prove the whole path -- demux, decode, resample, hand back PCM --
 * without a fixture in the repository.
 *
 * @param {Int16Array} samples @param {number} rate
 * @returns {Uint8Array}
 */
function wav(samples, rate){
    const data = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    const file = new Uint8Array(44 + data.length);
    const header = new DataView(file.buffer);
    const ascii = (/** @type {number} */ at, /** @type {string} */ text)=>{
        for (let i = 0; i < text.length; i++)
        {
            file[at + i] = text.charCodeAt(i);
        }
    };
    ascii(0, 'RIFF');
    header.setUint32(4, 36 + data.length, true);
    ascii(8, 'WAVEfmt ');
    header.setUint32(16, 16, true);        // fmt chunk size
    header.setUint16(20, 1, true);         // PCM
    header.setUint16(22, 1, true);         // mono
    header.setUint32(24, rate, true);
    header.setUint32(28, rate * 2, true);  // bytes per second
    header.setUint16(32, 2, true);         // block align
    header.setUint16(34, 16, true);        // bits per sample
    ascii(36, 'data');
    header.setUint32(40, data.length, true);
    file.set(data, 44);
    return file;
}

test('a file the build cannot make sense of is refused by name', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    await assert.rejects(
        ()=>decoder.openFile(fileOver(new Uint8Array(4096).fill(0x5a))),
        /not recognised|neither video nor audio/);
});

test('a file FFmpeg complains of is refused, the complaint taken off its hands', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    // Its samples before what describes them.
    const file = wav(new Int16Array(64), 22050);
    const shuffled = file.slice();
    shuffled.set(file.subarray(36), 12);
    await assert.rejects(()=>decoder.openFile(fileOver(shuffled)), /media: the container was not recognised/);
});

test('an empty file is refused rather than opened', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    await assert.rejects(()=>decoder.openFile(fileOver(new Uint8Array(0))), /media:/);
});

test('a clip reports what it holds, and hands back every sample of it', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const samples = Int16Array.from({ length: 400 }, (_, i)=>(i * 37) % 4096 - 2048);
    const clip = await decoder.openFile(fileOver(wav(samples, 8000)));

    assert.equal(clip.hasAudio, true);
    assert.equal(clip.hasVideo, false);
    assert.equal(clip.sampleRate, 8000);
    assert.equal(clip.channels, 1);
    assert.equal(clip.frame(), null);

    /** @type {number[]} */
    const decoded = [];
    let status = '';
    for (let guard = 0; guard < 64 && status !== 'end'; guard++)
    {
        status = clip.decodeAudio();
        const pcm = clip.readAudio();
        if (pcm)
        {
            decoded.push(...pcm);
        }
    }
    // Whatever was still held when the stream ended is still ours to take.
    const tail = clip.readAudio();
    if (tail)
    {
        decoded.push(...tail);
    }

    assert.equal(status, 'end');
    assert.deepEqual(decoded, [...samples]);
    assert.equal(clip.decode(), 'end', 'a file with no picture has no frame to give');

    clip.close();
    assert.throws(()=>clip.decode(), /closed clip/);
    assert.throws(()=>clip.decodeAudio(), /closed clip/);
});

test('every film decodes, frame for frame and sample for sample, as the build before', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    for (const [name, bytes, film] of await films())
    {
        assert.deepEqual((await played(await decoder.openFile(fileOver(bytes)))).film, film, name);
        for (const piece of [1, 7, 4093])
        {
            const { file } = fetched(bytes, { piece, block: bytes.length });
            await file.fetch([0]);
            assert.deepEqual((await played(await decoder.openFile(file))).film, film,
                `${name}, ${piece} bytes a read`);
        }
    }
    assert.equal(decoder.diagnostics().reopened, 0, 'nothing was missing');
});

test('a film whose blocks are fetched as it plays is the same film', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    for (const [name, bytes, film] of await films())
    {
        const ahead = fetched(bytes);
        const clip = await decoder.openFile(ahead.file);
        const before = decoder.diagnostics().reopened;
        assert.deepEqual((await played(clip)).film, film, name);
        assert.equal(decoder.diagnostics().reopened, before, `${name}: looked for ahead`);
        assert.equal(ahead.counts.closed, 1);

        // Unable to say what is missing: every miss is met inside the decoder.
        const blind = fetched(bytes, { blind: true });
        const again = await played(await decoder.openFile(blind.file));
        assert.deepEqual(again.film, film, `${name}, blind`);
        assert.deepEqual(blind.counts.lost, []);
        assert.equal(blind.counts.closed, 1);
    }
    assert.ok(decoder.diagnostics().reopened > 0, 'a miss inside a call was met');
    assert.equal(decoder.diagnostics().heapBytes, 0);
});

test('a film plays on while its next stretch comes, and stands still only without it', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    // A sound of 6 MiB; what is asked for comes when `arrive` is called.
    const bytes = wav(new Int16Array(3 << 20).fill(5), 44100);
    const { file, counts } = fetched(bytes, { block: 65536 });
    /** @type {(() => void)[]} */
    const asked = [];
    let held = false;
    const clip = await decoder.openFile({ ...file, fetch: async(/** @type {number[]} */ blocks)=>{
        if (held)
        {
            await new Promise(resolve=>asked.push(()=>resolve(null)));
        }
        await file.fetch(blocks);
    } });
    const turn = ()=>new Promise(resolve=>setImmediate(resolve));
    const step = ()=>{
        const status = clip.decodeAudio();
        return [status, clip.readAudio()?.length ?? 0];
    };
    while (step()[0] === 'wait')
    {
        await turn();
    }
    held = true;
    let alone = 0;
    for (let [status, length] = step(); status === 'audio'; [status, length] = step())
    {
        alone += Number(length) * 2;
        await turn();
    }
    assert.ok(alone >= 2 ** 19, `${alone} bytes played with the next stretch on its way`);
    assert.equal(asked.length, 1, 'asked for once');
    assert.equal(step()[0], 'wait');
    held = false;
    asked[0]();
    await turn();
    assert.equal(step()[0], 'audio', 'on again');
    clip.close();
    assert.equal(decoder.diagnostics().reopened, 0);
    assert.deepEqual(counts.lost, []);
});

test('a miss that comes back after every fetch ends the film rather than hold it', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const [, bytes] = (await films()).filter(([name])=>name === 'media.wmv')[0];
    const { file, counts } = fetched(bytes, { blind: true });
    const from = Math.floor(bytes.length * 0.75);
    const clip = await decoder.openFile({ ...file, read(/** @type {number} */ offset,
        /** @type {Uint8Array} */ into)
    {
        if (offset + into.length > from)
        {
            throw Object.assign(new Error('absent'), { code: 'BLOCK_MISS', blocks: [0] });
        }
        return file.read(offset, into);
    } });
    const { frames } = (await played(clip)).film;
    assert.ok(frames > 0 && frames < 30, `${frames} frames`);
    assert.match(String(counts.lost[0]), /do not stay in the run's cache/);
});

test('a film that cannot be read on ends there and says so, once a reading', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const [, bytes, film] = (await films()).filter(([name])=>name === 'media.wmv')[0];
    const cut = Math.floor(bytes.length * 0.75 / 4096);
    const { file, counts } = fetched(bytes, { blind: true, fails: block=>block >= cut });
    const ended = (await played(await decoder.openFile(file))).film;
    assert.ok(ended.frames > 0 && ended.frames < film.frames, `${ended.frames} frames`);
    assert.deepEqual(counts.lost.map(error=>/** @type {Error} */ (error).message),
        ['network gone', 'network gone']);
    assert.equal(counts.closed, 1);
});

test('the decoder holds what it decodes, whatever the size of the film', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    /** @type {number[]} */
    const heaps = [];
    for (const size of [8, 3000])
    {
        // Sound of any length, none of it anywhere: a file past 2 GiB is read
        // at offsets no 32-bit number holds.
        const head = wav(new Int16Array(0), 44100);
        const total = size * 2 ** 20;
        new DataView(head.buffer).setUint32(4, total - 8, true);
        new DataView(head.buffer).setUint32(40, total - 44, true);
        let furthest = 0;
        const clip = await decoder.openFile({ size: total, close(){},
            read(/** @type {number} */ offset, /** @type {Uint8Array} */ into){
                const count = Math.min(into.length, total - offset);
                into.fill(0, 0, count);
                into.set(head.subarray(offset, offset + count));
                furthest = Math.max(furthest, offset + count);
                return count;
            } });
        for (let step = 0; step < 40; step++)
        {
            clip.decodeAudio();
            clip.readAudio();
        }
        assert.ok(furthest >= 40 * 2 ** 18 || size === 8, `read to ${furthest}`);
        heaps.push(decoder.diagnostics().heapBytes);
        clip.close();
    }
    assert.equal(heaps[1], heaps[0]);
    assert.ok(heaps[0] < 8 * 2 ** 20, `${heaps[0]} bytes for a sound alone`);
});

test('a failed read or closing the owner mid-open leaves no open clip and no open file', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const session = decoderSession(decoder);
    const bytes = wav(new Int16Array(64), 22050);
    const gone = fetched(bytes, { fails: ()=>true });
    await assert.rejects(session.openFile(gone.file), /network gone/);
    const closing = fetched(bytes);
    const opening = session.openFile(closing.file);
    session.closeAll();
    await assert.rejects(opening, /closed during open/);
    const broken = { ...fileOver(bytes), closed: 0, close(){
        this.closed++;
    }, read(){
        throw new Error('device');
    } };
    await assert.rejects(session.openFile(broken), /device/);
    // Two blocks kept of the four an open looks at by turns.
    const small = fetched(new Uint8Array(await readFile(new URL('program.mpg', FILMS))),
        { keep: 2, block: 16384 });
    await assert.rejects(session.openFile(small.file), /do not stay in the run's cache/);
    assert.equal(small.counts.closed, 1);
    assert.deepEqual([gone.counts.closed, closing.counts.closed, broken.closed], [1, 1, 1]);
    assert.equal(decoder.diagnostics().clips, 0);
    (await session.openFile(fileOver(bytes))).close();
    assert.equal(decoder.diagnostics().clips, 0);

    const late = fetched(bytes, { blind: true });
    const clip = await session.openFile(late.file);
    session.closeAll();
    clip.close();
    assert.equal(late.counts.closed, 1, 'closed once');
});

test('a decoded clip is counted, and closeAll lets go of it', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const clip = await decoder.openFile(fileOver(wav(new Int16Array(64), 22050)));
    assert.equal(decoder.diagnostics().clips, 1);
    clip.decodeAudio();
    assert.ok(clip.audioPending() > 0, 'the samples are waiting to be taken');

    decoder.closeAll();
    assert.equal(decoder.diagnostics().clips, 0);
});

test('with no clip open the decoder holds no memory, and the next film decodes the same', async t=>{
    const decoder = await decoderFor(t);
    if (!decoder)
    {
        return;
    }
    const samples = Int16Array.from({ length: 1 << 21 }, (_, i)=>i * 37);
    const bytes = wav(samples, 44100);
    const heap = ()=>decoder.diagnostics().heapBytes;
    /** @param {any} clip */
    const firstSamples = clip=>{
        clip.decodeAudio();
        return clip.readAudio();
    };
    const first = await decoder.openFile(fileOver(bytes));
    const heard = firstSamples(first);
    assert.deepEqual(heard, samples.subarray(0, heard.length));
    const { file } = fetched(bytes, { block: bytes.length });
    const second = await decoder.openFile({ ...file, async fetch(/** @type {number[]} */ blocks){
        first.close();
        assert.ok(heap() > 0, 'an open under way keeps the instance it opens in');
        await file.fetch(blocks);
    } });
    assert.ok(heap() > 0);
    second.close();
    second.close();
    assert.equal(heap(), 0, 'nothing is kept after the last close');

    await assert.rejects(()=>decoder.openFile(fileOver(new Uint8Array(4096).fill(0x5a))), /media:/);
    assert.equal(heap(), 0, 'nor after a file refused');
    const third = await decoder.openFile(fileOver(bytes));
    assert.throws(()=>first.decodeAudio(), /closed clip/);
    assert.throws(()=>first.readAudio(), /closed clip/);
    assert.deepEqual(firstSamples(third), heard);
    third.close();
    assert.equal(heap(), 0);
    assert.equal(decoder.diagnostics().opened, 3, 'the counts go on over every instance');
});

test('clips belong to the machine, the instance to the run', async t=>{
    const instance = await decoderFor(t);
    if (!instance)
    {
        return;
    }
    const first = decoderSession(instance);
    const clip = await first.openFile(fileOver(wav(new Int16Array(64), 22050)));
    clip.decodeAudio();
    assert.ok(clip.audioPending() > 0, 'the first machine decoded it');
    assert.equal(instance.diagnostics().opened, 1, 'the instance counted the clip');
    assert.equal(instance.diagnostics().clips, 1);

    // What a machine holds is its clips: dropping them leaves the instance --
    // its counters and its memory -- for whoever holds it next.
    first.closeAll();
    assert.equal(instance.diagnostics().clips, 0, 'the machine closed its clip');
    assert.equal(instance.diagnostics().opened, 1, 'the instance kept its count');
    assert.throws(()=>clip.decode(), /closed clip/);

    const second = decoderSession(instance);
    assert.equal(second.instance(), instance, 'both machines share one instance');
    await second.openFile(fileOver(wav(new Int16Array(32), 22050)));
    assert.equal(instance.diagnostics().opened, 2, 'the count continues, not starts over');
    assert.equal(instance.diagnostics().clips, 1, 'the second machine still opens');

    second.closeAll();
    assert.equal(instance.diagnostics().clips, 0);
});

test('a synchronous audio sink borrows the decoder block and a failing sink releases it',
    async t=>{
        const decoder = await decoderFor(t);
        if (!decoder)
        {
            return;
        }
        const samples = new Int16Array(64).fill(601);
        const file = wav(samples, 22050);
        for (const fail of [true, false])
        {
            const clip = await decoder.openFile(fileOver(file));
            clip.decodeAudio();
            let called = 0;
            const take = ()=>clip.readAudio((/** @type {Int16Array} */ pcm)=>{
                called++;
                assert.equal(pcm.buffer.byteLength, decoder.diagnostics().heapBytes);
                assert.deepEqual(pcm, samples);
                if (fail)
                {
                    throw new Error('device stopped');
                }
            });
            if (fail)
            {
                assert.throws(take, /device stopped/);
            }
            else
            {
                assert.equal(take(), null);
            }
            assert.equal(called, 1);
            assert.equal(clip.audioPending(), 0);
            clip.close();
        }
        assert.equal(decoder.diagnostics().clips, 0);
    });
