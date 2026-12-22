# arm.sh <name> [game flags]: one run, the same second of the scene in each
A=$1; shift
(bash $S/m/codp.sh $A.log --run-seconds 400 --wait 600 --turns 1000000000 "$@" &)
timeout 150 python3 $S/m/no.py | tail -1; timeout 330 python3 $S/m/con.py 320 | tail -1; sleep 45
bash $S/m/cap.sh $A 20 | head -1
p(){ bash $S/m/fr.sh | grep -oE "^presents.*" | awk '{print $2}'; }; a=$(p); t=$(date +%s%N); python3 $S/m/sched.py 30; b=$(p); u=$(date +%s%N); python3 -c "print('frames a second, no probe on:',round(($b-$a)/(($u-$t)/1e9),2))"
curl -s -m 60 http://127.0.0.1:8099/stop >/dev/null; sleep 15
node $S/m/blame.mjs $S/tl/$A main | sed -n '/FRAME SEEN/,$p' | head -8; node $S/m/rate.mjs $S/tl/$A | sed -n '/RATE/,$p' | grep -E "main|thread-5|thread-4 engine"
