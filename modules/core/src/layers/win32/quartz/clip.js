/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a filter graph plays, as the media layer hands it over: the graph's
 * window and its source filter both read one, so it is described once here.
 */

/**
 * @typedef {Object} VideoClip
 * @property {number} width
 * @property {number} height
 * @property {number} fps
 * @property {number} frameCount
 * @property {boolean} hasVideo
 * @property {boolean} hasAudio
 * @property {number} sampleRate  The film's own rate, not the device's.
 * @property {number} channels
 * @property {() => 'frame' | 'wait' | 'end'} decode
 *           The picture, by one frame. 'wait': the file's bytes are on their
 *           way, and the film stands still until a later call.
 * @property {() => 'audio' | 'wait' | 'end'} decodeAudio
 *           The sound, on its own and by as much as the decoder holds: a file
 *           may lay its sound out seconds behind its picture, and it is read as
 *           far ahead as a device needs without decoding the picture there.
 * @property {() => Uint8Array | null} frame
 *           The current frame as BGRA. A view into the decoder's own memory,
 *           valid until the next call into it.
 * @property {(consume?: (samples: Int16Array) => void) => Int16Array | null} readAudio
 *           Lend PCM to a synchronous sink or return an owned block. Older
 *           readers may always return a block. Null when nothing is left.
 * @property {() => void} close
 */

/** @typedef {(samples: Int16Array, film: number, rate: number, channels: number)
 *     => void} FilmAudio */

export {};
