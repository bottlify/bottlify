/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { bufferReaching } from '@bottlify/cellar';
import { GuestSpan, putBytes } from '../../../system/byte-source.js';
import { ByteRange } from '../../../system/byte-range.js';
import { splitFrames } from '../asi/mp3.js';
import { LAYER3_STATE_BYTES } from '../asi/layer3.js';
import { parseWave } from './riff.js';

/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */

/** One hold per loaded wave, downloaded item or playing voice. */
export class Wave {
    /**
     * @param {WaveStore} owner @param {Uint8Array} samples
     * @param {{ sampleRate: number, channels: number }} format
     */
    constructor(owner, samples, format){
        this.owner = owner;
        this.samples = samples;
        this.sampleRate = format.sampleRate;
        this.channels = format.channels;
        this.references = 1;
        /** @type {Wave | null} */
        this.previous = null;
        /** @type {Wave | null} */
        this.next = owner.first;
        if (this.next)
        {
            this.next.previous = this;
        }
        owner.first = this;
    }

    keep(){
        if (!this.references)
        {
            throw new Error('DirectMusic: a wave was already returned');
        }
        this.references++;
        return this;
    }

    release(){
        if (this.references && --this.references === 0)
        {
            this.owner.give(this);
        }
    }
}

/**
 * The run's placer uses spans for small ranges and pages for large ones.
 * Only live allocations are listed, for exit without COM Release.
 */
export class WaveStore {
    /** @param {Run | undefined} run @param {import('../asi/layer3.js').DecodeLayer3} decode */
    constructor(run, decode){
        this.run = run;
        this.decode = decode;
        /** @type {Wave | null} */
        this.first = null;
        this.bytes = 0;
    }

    /** @param {Wave} wave */
    give(wave){
        if (wave.previous)
        {
            wave.previous.next = wave.next;
        }
        else
        {
            this.first = wave.next;
        }
        if (wave.next)
        {
            wave.next.previous = wave.previous;
        }
        wave.previous = wave.next = null;
        this.bytes -= wave.samples.length;
        this.run?.give(wave.samples.byteOffset);
    }

    dispose(){
        while (this.first)
        {
            this.first.references = 0;
            this.give(this.first);
        }
        this.run = undefined;
    }

    /**
     * The file belongs to a loader that frees it as soon as we return.
     * Retain only the PCM payload. For MPEG the final range is the decoder's
     * destination, and its temporary state goes back before the first play.
     *
     * @param {import('../../../system/byte-source.js').ByteSource} file
     * @param {(detail: string) => void} report
     */
    read(file, report){
        const wav = parseWave(file);
        if (!wav)
        {
            return null;
        }
        const { data, formatTag } = wav;
        const frames = formatTag === 0x50 || formatTag === 0x55 ? splitFrames(data) : null;
        const bytes = frames ? frames.reduce((sum, { header })=>
            sum + 2 * header.samples * header.channels, 0)
            : wav.format === 'pcm' && wav.bitsPerSample === 16 ? data.length : 0;
        if (!bytes)
        {
            report(`no decoder for wave tag 0x${formatTag.toString(16)} or no samples`);
            return { wave: null };
        }
        const run = this.run;
        if (!run)
        {
            throw new RangeError('DirectMusic: no run memory for a wave');
        }
        const at = run.place(bytes, { name: 'dmusic' });
        try
        {
            const samples = new Uint8Array(bufferReaching(run.memory, at + bytes), at, bytes);
            if (frames)
            {
                const scratch = new ByteRange(run);
                const stateAt = run.place(LAYER3_STATE_BYTES, { name: 'dmusic' });
                try
                {
                    const buffer = bufferReaching(run.memory, stateAt + LAYER3_STATE_BYTES);
                    const state = new Uint8Array(buffer, stateAt, LAYER3_STATE_BYTES);
                    state.fill(0);
                    const pcm = new Int16Array(samples.buffer, at, bytes / 2);
                    let cursor = 0;
                    for (const { offset, header } of frames)
                    {
                        const count = header.samples * header.channels;
                        // Layer III consumes one frame at a time. Only a
                        // straddling frame needs linearisation in Cellar.
                        let frame = data instanceof GuestSpan
                            ? data.guest.contiguous(data.address + offset, header.length)
                            : data.subarray(offset, offset + header.length);
                        if (!frame)
                        {
                            scratch.reserve(header.length);
                            frame = scratch.bytes.subarray(0, header.length);
                            putBytes(frame, 0, data, offset, header.length);
                        }
                        const into = pcm.subarray(cursor, cursor + count);
                        if (!this.decode(state, frame, 0, header.length, into))
                        {
                            into.fill(0);
                            report('a frame of a wave decoded as silence');
                        }
                        cursor += count;
                    }
                }
                finally
                {
                    scratch.dispose();
                    run.give(stateAt);
                }
            }
            else
            {
                putBytes(samples, 0, data);
            }
            const wave = new Wave(this, samples, frames ? frames[0].header : wav);
            this.bytes += bytes;
            return { wave };
        }
        catch (e){
            run.give(at);
            throw e;
        }
    }
}
