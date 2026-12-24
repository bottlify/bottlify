/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The films the video decoder is held to, beside this file (made by
 * `tools/generators/films.mjs`): what one decodes to, taken the same way from
 * any build of the decoder.
 */

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createDecoder } from '../../../src/layers/media/internal/decoder.js';

const ARTIFACT = process.env.BOTTLIFY_VIDEO_DECODER
    ?? new URL('../../../vendor/prebuilt/video-decoder.wasm', import.meta.url);
export const FILMS = new URL('./', import.meta.url);

/**
 * The decoder a test plays with. The binary is a build artifact and is not in git:
 * `npm run fetch:video-decoder` brings the one the lock names, and
 * BOTTLIFY_VIDEO_DECODER names another, a build not released yet. Without either,
 * or with one that reads no file, the test says so and does not run: null.
 *
 * @param {import('node:test').TestContext} t @returns {Promise<any>}
 */
export async function decoderFor(t){
    try
    {
        return await createDecoder(await readFile(ARTIFACT));
    }
    catch (e){
        const { code, message } = /** @type {NodeJS.ErrnoException} */ (e);
        if (process.env.BOTTLIFY_VIDEO_DECODER
            || (code !== 'ENOENT' && !/of an older build/.test(message)))
        {
            throw e;
        }
        t.skip(code === 'ENOENT' ? 'not run: video-decoder.wasm is absent, `npm run'
            + ' fetch:video-decoder`' : `not run: ${message}`);
        return null;
    }
}

/** @returns {Promise<[string, Uint8Array, any][]>} each film, its bytes and what it plays */
export const films = async()=>Promise.all(Object.entries(JSON.parse(
    await readFile(new URL('films.json', FILMS), 'utf8')))
    .map(async([name, film])=>[name, new Uint8Array(await readFile(new URL(name, FILMS))), film]));

/** A film's file whose bytes are all here. @param {Uint8Array} bytes @returns {import('../../../src/layers/media/internal/film-reading.js').FilmFile} */
export const fileOver = bytes=>({
    size: bytes.length,
    read(offset, into){
        const part = bytes.subarray(offset, offset + into.length);
        into.set(part);
        return part.length;
    },
    close(){},
});

/**
 * Every frame and every sample of a clip, the sound taken between frames as a
 * player takes it, and what the clip says of itself.
 *
 * @param {any} clip
 */
export async function played(clip){
    const { width, height, fps, frameCount, codec, fourcc, sampleRate, channels, hasVideo,
        hasAudio } = clip;
    const picture = createHash('sha1');
    const sound = createHash('sha1');
    let frames = 0;
    let samples = 0;
    let waits = 0;
    for (let more = true; more;)
    {
        const heard = hasAudio ? clip.decodeAudio() : 'end';
        const pcm = hasAudio ? clip.readAudio() : null;
        if (pcm)
        {
            sound.update(pcm);
            samples += pcm.length;
        }
        const seen = clip.decode();
        if (seen === 'frame')
        {
            picture.update(clip.frame());
            frames++;
        }
        if (heard === 'wait' || seen === 'wait')
        {
            waits++;
            await new Promise(resolve=>setImmediate(resolve));
        }
        more = heard !== 'end' || seen !== 'end' || pcm !== null;
    }
    clip.close();
    return { film: { width, height, fps, frameCount, codec, fourcc, sampleRate, channels, hasVideo,
        hasAudio, frames, samples, picture: picture.digest('hex'), sound: sound.digest('hex') },
    waits };
}
