#!/usr/bin/env node
/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Makes the films the video decoder is held to (`modules/core/test/fixtures/films/`)
 * and records what a reference build decodes them to (`films.json`): FFmpeg's own
 * test picture and a tone, in the containers a program shipped its films in. Bink
 * and Smacker have no free encoder and are not among them.
 *
 * The reference is a decoder that already ships, so that the next build is judged
 * by it: its `decoder.js` in a checkout of its commit, and its wasm. The recorded
 * one is the last to take a film whole, commit 9ba1be372 and the release
 * `video-decoder-6ae3a5b`.
 *
 * Usage: node tools/generators/films.mjs --reference <checkout> --wasm <video-decoder.wasm>
 *     [--record-only]
 */

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { played } from '../../modules/core/test/fixtures/films/films.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT = path.join(ROOT, 'modules/core/test/fixtures/films');

/** Each film's encoders, and what else its muxer is told. */
const FILMS = {
    'interleaved.avi': { video: 'msmpeg4', audio: 'libmp3lame' },
    'cinepak.avi': { video: 'cinepak', audio: 'adpcm_ms' },
    'silent.avi': { video: 'msvideo1', options: ['-pix_fmt', 'rgb555le'] },
    'program.mpg': { video: 'mpeg1video', audio: 'mp2', options: ['-r', '25', '-f', 'mpeg'] },
    'media.wmv': { video: 'wmv2', audio: 'wmav2' },
    'late-index.mov': { video: 'svq1', audio: 'pcm_s16le' },
    'flash.flv': { video: 'flv', audio: 'libmp3lame' },
    'theora.ogv': { video: 'libtheora', audio: 'libvorbis', options: ['-ac', '2'] },
};

/** @param {string} name */
const argument = name=>{
    const at = process.argv.indexOf(name);
    return at < 0 ? undefined : process.argv[at + 1];
};

/** @param {string} name @param {{ video: string, audio?: string, options?: string[] }} film */
function encode(name, { video, audio, options = [] }){
    const made = spawnSync('ffmpeg', ['-y', '-v', 'error',
        '-f', 'lavfi', '-i', 'testsrc=size=96x64:rate=15',
        ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=22050'] : []),
        '-t', '2', '-c:v', video, '-g', '10', ...(audio ? ['-c:a', audio, '-ac', '1'] : []),
        '-fflags', '+bitexact', '-flags', '+bitexact', '-map_metadata', '-1',
        ...options, path.join(OUT, name)], { encoding: 'utf8' });
    if (made.status !== 0)
    {
        throw new Error(`ffmpeg would not make ${name}: ${made.stderr ?? made.error}`);
    }
}

/**
 * An AVI with all its sound laid behind all its picture, which no muxer of
 * FFmpeg's writes and a decoder reads by turns at two places.
 *
 * @param {Buffer} avi
 */
function laidApart(avi){
    /** @param {number} from @param {number} to */
    const chunks = (from, to)=>{
        const found = [];
        for (let at = from; at + 8 <= to;)
        {
            const length = avi.readUInt32LE(at + 4);
            const end = at + 8 + length + (length & 1);
            found.push({ id: avi.toString('latin1', at, at + 4), at, length,
                bytes: avi.subarray(at, end) });
            at = end;
        }
        return found;
    };
    const parts = chunks(12, avi.length);
    const movi = parts.find(({ id, at })=>id === 'LIST'
        && avi.toString('latin1', at + 8, at + 12) === 'movi');
    const index = parts.find(({ id })=>id === 'idx1');
    if (!movi || !index)
    {
        throw new Error('the AVI has no movi list or no index');
    }
    const flags = new Map();
    for (let at = index.at + 8; at < index.at + 8 + index.length; at += 16)
    {
        flags.set(movi.at + 8 + avi.readUInt32LE(at + 8), avi.readUInt32LE(at + 4));
    }
    const laid = chunks(movi.at + 12, movi.at + 8 + movi.length)
        .sort((a, b)=>Number(a.id.slice(0, 2)) - Number(b.id.slice(0, 2)) || a.at - b.at);
    const entries = Buffer.alloc(index.length);
    let offset = 4;
    laid.forEach(({ id, at, length, bytes }, number)=>{
        entries.write(id, number * 16, 'latin1');
        entries.writeUInt32LE(flags.get(at) ?? 0, number * 16 + 4);
        entries.writeUInt32LE(offset, number * 16 + 8);
        entries.writeUInt32LE(length, number * 16 + 12);
        offset += bytes.length;
    });
    return Buffer.concat([avi.subarray(0, movi.at + 12), ...laid.map(({ bytes })=>bytes),
        avi.subarray(index.at, index.at + 8), entries]);
}

const reference = argument('--reference');
const wasm = argument('--wasm');
if (!reference || !wasm)
{
    console.error('usage: films.mjs --reference <checkout> --wasm <video-decoder.wasm>'
        + ' [--record-only]');
    process.exit(2);
}
mkdirSync(OUT, { recursive: true });
if (!process.argv.includes('--record-only'))
{
    for (const [name, film] of Object.entries(FILMS))
    {
        encode(name, film);
    }
    writeFileSync(path.join(OUT, 'apart.avi'),
        laidApart(readFileSync(path.join(OUT, 'interleaved.avi'))));
}
const { createDecoder } = await import(pathToFileURL(path.resolve(reference,
    'modules/core/src/layers/media/internal/decoder.js')).href);
const decoder = await createDecoder(readFileSync(wasm));
/** @type {Record<string, any>} */
const films = {};
for (const name of readdirSync(OUT).filter(file=>!/\.js(on)?$/.test(file)).sort())
{
    const bytes = readFileSync(path.join(OUT, name));
    films[name] = (await played(decoder.open(new Uint8Array(bytes)))).film;
    console.log(`${name}: ${bytes.length} bytes, ${films[name].frames} frames, ${
        films[name].samples} samples`);
}
writeFileSync(path.join(OUT, 'films.json'), `${JSON.stringify(films, null, 2)}\n`);
