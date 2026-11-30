/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The names a bundle's block cache (`cache.js`) keeps its blocks under. What
 * it left in the origin's store is read by `bundle-saved.js`, beside the
 * facade.
 */

/**
 * What every bundle's blocks are kept under: the first part of their names in
 * the run's cache, and the directory of the origin's file system the layout
 * before it kept them in, one keeper a bundle (`storage-budget.js`).
 */
export const BLOCK_DIRECTORY = 'blocks';

/**
 * The name a bundle's blocks are kept under: its id and the fingerprint of its
 * index, so a bundle packed again starts a cache of its own.
 *
 * @param {string} id  @param {string} fingerprint
 */
export const blockCacheName = (id, fingerprint)=>`${id}-${fingerprint}`;

/**
 * A bare file name: the origin's file system refuses a name with a separator
 * in it, and a bundle's id is not ours to vet.
 *
 * @param {string} name
 */
export const fileNameOf = name=>name.replace(/[^A-Za-z0-9._-]/g, '_');

/**
 * The names a bundle's blocks are kept under in the run's cache
 * (`cache.js`): `blocks/<name>/`, the name made a bare one, as a bundle's id
 * is not ours to vet.
 *
 * @param {string} name  the cache's (`blockCacheName`)
 */
export const blockPrefixOf = name=>`${BLOCK_DIRECTORY}/${fileNameOf(name)}/`;

