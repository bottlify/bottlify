# What the thread that asks pays to compile a translator's module

For reading, not to be landed. From the repository's root, node 24:

    node --import ./modules/cork/src/testing/workspace.preload.js tools/run/data-once/module-probe/make.mjs
    node tools/run/data-once/module-probe/serve.cjs

Then open http://localhost:8099/?n=7 in the browser; the numbers show there and are printed by the
server, a JSON line a module size. `&calls=0` leaves out the first calls, which end headless Chrome.
In ms, [median, most]: `sync` `new WebAssembly.Module`; `asyncCall` how long `WebAssembly.compile`
holds the caller; `asyncGap` the longest the thread was away until it answered; `asyncMs` till then.
`shared` from shared memory, `own` from an array. `firstCalls`: each function called once, and again.
