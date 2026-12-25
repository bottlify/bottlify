/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { RUN_HOLDER, openAccount, openCharge } from '@bottlify/cellar';

/**
 * What a byte of a translated module held costs the tab, its own included:
 * the engine's copy and metadata, the compiled machine code, and the
 * translator's records of its regions on the JavaScript heap, each measured
 * apart (`roadmap/decisions.md` A245).
 */
export const TRANSLATION_WEIGHT = 4;

/** The run's charge for the modules kept for its processes, by its tab's account. @type {WeakMap<object, ReturnType<typeof openCharge>>} */
const sharedCharges = new WeakMap();

/**
 * What the translator's modules kept for every process of a run are taken from:
 * the run's own part of the tab's account (`RUN_HOLDER`), one charge for the
 * run, so its processes share one keeping and another run on the same store
 * keeps its own (`sharedModulesOf`).
 *
 * @param {import('../../cache/account.js').RunAccounts} budget  the run's (`memoryBudget`)
 */
export function runSharedCharge(budget){
    let charge = sharedCharges.get(budget.tab);
    if (charge === undefined)
    {
        charge = openCharge(openAccount(budget.tab, { holder: RUN_HOLDER }), 'translation',
            TRANSLATION_WEIGHT);
        sharedCharges.set(budget.tab, charge);
    }
    return charge;
}
