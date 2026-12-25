# A walk in Doom 3 by keys

`route.json` is the way, points of the floor; `nav.py` and `path.py` made it from the level's own `.aas48`.
`walk-by-keys.py` holds the page's code: it presses `F8` (`getviewpos`) four times a second, reads the
player's place and yaw off the `debug` event, and holds the arrows to the next point.

Command line: `+set win_outputDebugString 1 +set com_skipIntroVideos 1 +set r_fullscreen 0 +bind F8 getviewpos
+bind F10 god +bind F11 "trigger postinvasion_security_relay" +bind F9 "trigger trigger_relay_104"
+map game/demo_mc_underground`

By the clock from the first place told (the level is on): 2 s `F10`; 20 s `F11`, then `F9` (they open the
two security doors), and the walk; 80 s it stands.
