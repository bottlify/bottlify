/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The .btl bundle format: what a writer and a reader have to agree on -- the
 * header's magic, size and versions, the block codecs, and the checksum a
 * block is stored with. Published as `@bottlify/core/bundle` for whoever
 * writes a bundle, in a browser or on a host; the engine reads bundles with
 * the same constants, so the two cannot drift apart. The zstd decoder is the
 * engine's own, for a page reading a bundle's blocks itself: a browser
 * decompresses deflate and not zstd. A bundle whose bytes arrive out of order
 * is written in place (`bundle-in-place.js`), and one kept in the origin's files, or what lies
 * beside it, replaces the old one whole (`replacePlaced`). A range is fetched into the
 * places its bytes go (`bundle-fetch.js`). Reading and writing files on a
 * host is `@bottlify/core/bundle/node`.
 */

export {
    MAGIC, HEADER_SIZE, FORMAT_VERSION, READABLE_VERSIONS, Codec, DEFAULT_BLOCK_SIZE, openBundle,
    withManifest,
}
    from './layers/filesystem/internal/bundle/format.js';
export { crc32 } from './system/hash.js';
export { blockCacheName } from './layers/filesystem/internal/bundle/saved.js';
export { bundleResidency, cachedBundle } from './bundle-saved.js';
export { decompressZstd } from './zstd.js';
export { finishBundle, placeFiles } from './bundle-in-place.js';
export { replacePlaced } from './system/opfs-file.js';
export { blobFetcher, pour, rangeFetcher } from './bundle-fetch.js';
