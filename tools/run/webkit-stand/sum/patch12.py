# A run with its sound playing: the speaker opened as a page opens it, its worklet drained by WebKit's own output (no device here: a sink that keeps the clock).
import sys
q = sys.argv[1] + '/tools/run/webkit.mjs'; w = open(q).read()
def one(a, b):
    global w; assert w.count(a) == 1, a; w = w.replace(a, b)
one("const { createApp } = await import(/** @type {any} */ ('/dist/core.js'));", "const { createApp, openSpeaker } = await import(/** @type {any} */ ('/dist/core.js')); const speaker = openSpeaker({ worklet: '/dist/worklet.js' }); say({ count: { who: 'speaker', ready: await speaker.ready(5000), state: speaker.state() } });")
one("cpu: { cores: executors }, ", "cpu: { cores: executors }, audio: speaker.audioOptions(), ")
one("        app.on('loss',", "        speaker.connect(app); setInterval(()=>say({ count: { who: 'speaker', state: speaker.state(), time: speaker.context.currentTime, at: Date.now() } }), 20000);\n        app.on('loss',")
one("[`--features=${FEATURES", "['--autoplay-policy=allow', `--features=${FEATURES")
open(q, 'w').write(w)
