# Calibrating the emission allocation gate

On 2026-12-20, Node 26.15.0 (V8 14.6.202.34-node.58), shared 8 GB arm64 Mac.
Run `node --max-old-space-size=512 tools/bench/emit-stages.mjs --check --json FILE`
in a **fresh process** for each reading. The corpus and translator are from c651fdc2f.
The 32-bit walk has 6,486 regions and 681 jobs, the 64-bit walk 3,258 and 543.
The translator did not change. Lower readings reflect the state in which V8 runs it.

## Where the variation comes from

The default three sweeps measure time. Most allocation rows had only one pass.
At 4,096 B between samples, the 64-bit encode median of 404 B over 3,258 regions
covers about 322 intervals. Emission covers about 139,000. These are scale estimates,
since object sizes and V8's site weights also matter. The small delivery rows get
six passes at 128 B instead of 256 B. Compilation and instantiation also use 128 B.

Sampling alone did not explain freshForm. On two unchanged x86 runs its total fell
from 17,145 to 13,531 B/job. The share charged to `region.js`'s `run` fell from 6,986
to 3,213. A separate relink probe with `--trace-opt --trace-deopt --trace-gc`
showed a major collection on stopping each profile. Both high and low x86 passes
had 11-13 scavenges. In nine x86 passes, all five in which V8 marked `run` for
Maglev optimisation measured 20,855-22,612 B/job. The other four measured
10,705-11,187. A forced collection before a pass still gave 20,855, and a
1,024 B sampling interval still gave 21,611.

Warm the same workload immediately before profiling. Keep unrecorded formation
in one profile so collections between chunks cannot interrupt it. Average the
three relink passes in one profile, counting sites and stages over the same passes.
Compilation gets three separate profiles without the extra warmup. Five passes
in one warm profile measured only 137 and 161 B/region at 64 bits as V8 reused
modules. Collection between profiles limits reuse but cannot guarantee a cache miss.

## Reading the thresholds

The baseline failed 3 of 10 times on freshForm or compilation. Across the other
rows the largest excess over budget was 3.08%. Rounding up to a whole percent
and reserving one more point gives 5%. The budgets for rows that settled lower
were tightened before validation. Times do not affect the verdict.

All ten validation processes passed. The highest reading relative to its new
budget was 2.15% over, for 32-bit fresh+copies. In ten separate test processes,
adding one two-element array per compiled region (64 B here) to the x64 corpus
moved 234.9-294.7 B/region to 330.9-348.5. All ten crossed the 296.46 limit.
The test compares with its local control to accommodate different V8 object sizes.
Reusing one process across experiments can hide the increase. In a separate
probe the fourth pair measured 224.8 and 287.2 B/region.

B/region or B/job, minimum / median / maximum (max/min minus one). The strict limit is budget times 1.05. The last two columns give the first whole extra measured byte that would cross the limit from the median and from the lowest reading. The latter trips all ten observed runs if added to each. Neither is a guarantee about unseen samples.

| Width.stage | Base ×10 | Patched ×10 | Limit | Δ median | Δ all |
| --- | --- | --- | --- | --- | --- |
| 32.decode | 23311.6 / 23571.7 / 23786.0 (2.04%) | 23455.5 / 23608.5 / 23677.6 (0.95%) | 25275.14 | 1667 | 1820 |
| 32.unrecorded | 19327.0 / 20793.4 / 21264.2 (10.02%) | 14350.8 / 14466.4 / 14535.9 (1.29%) | 16170.0 | 1704 | 1820 |
| 32.form | 41730.5 / 42906.6 / 43447.6 (4.11%) | 40476.4 / 40682.1 / 40960.0 (1.19%) | 43680.0 | 2998 | 3204 |
| 32.prepare | 10489.6 / 10642.3 / 10727.2 (2.27%) | 10452.4 / 10548.4 / 10626.6 (1.67%) | 11340.0 | 792 | 888 |
| 32.emit | 130578.0 / 132097.1 / 133245.6 (2.04%) | 117329.6 / 117826.7 / 118378.5 (0.89%) | 126000.0 | 8174 | 8671 |
| 32.encode | 390.4 / 403.1 / 463.7 (18.77%) | 360.4 / 380.3 / 390.3 (8.28%) | 483.0 | 103 | 123 |
| 32.compile | 272.8 / 282.4 / 296.9 (8.81%) | 257.5 / 285.6 / 290.1 (12.63%) | 303.33 | 18 | 46 |
| 32.instantiate | 3189.8 / 3198.5 / 3217.4 (0.87%) | 3149.2 / 3178.2 / 3191.1 (1.33%) | 3381.0 | 203 | 232 |
| 32.freshForm | 12943.2 / 13315.6 / 17820.6 (37.68%) | 10277.2 / 10604.6 / 10930.7 (6.36%) | 11760.0 | 1156 | 1483 |
| 32.fresh | 231040.4 / 233162.1 / 240780.2 (4.22%) | 196293.4 / 198852.0 / 200332.4 (2.06%) | 214200.0 | 15348 | 17907 |
| 32.replay | 9365.0 / 9671.2 / 10063.9 (7.46%) | 9353.7 / 9499.5 / 9741.0 (4.14%) | 10290.0 | 791 | 937 |
| 32.fresh+copies | 242300.0 / 245972.4 / 248048.7 (2.37%) | 210906.5 / 216125.2 / 220644.9 (4.62%) | 226800.0 | 10675 | 15894 |
| 32.replay+copies | 10291.9 / 10594.1 / 11129.8 (8.14%) | 10304.4 / 10367.8 / 10667.6 (3.52%) | 11340.0 | 973 | 1036 |
| 32.shared | 188721.1 / 190845.0 / 192634.8 (2.07%) | 187140.3 / 189346.5 / 190936.9 (2.03%) | 204750.0 | 15404 | 17610 |
| 32.answer | 93.0 / 96.5 / 99.8 (7.27%) | 95.3 / 96.3 / 96.9 (1.69%) | 107.1 | 11 | 12 |
| 32.worker | 353.5 / 358.9 / 363.8 (2.90%) | 350.9 / 354.2 / 358.4 (2.14%) | 382.94 | 29 | 33 |
| 32.executor | 3698.3 / 3718.4 / 3731.7 (0.90%) | 3715.5 / 3725.6 / 3747.2 (0.85%) | 3891.18 | 166 | 176 |
| 64.decode | 34708.4 / 35043.3 / 35456.6 (2.16%) | 34733.4 / 35091.9 / 35405.6 (1.94%) | 36540.0 | 1449 | 1807 |
| 64.unrecorded | 32654.8 / 33258.9 / 33495.5 (2.57%) | 23374.0 / 23687.3 / 23890.7 (2.21%) | 25830.0 | 2143 | 2456 |
| 64.form | 64328.7 / 64704.1 / 64938.8 (0.95%) | 61748.1 / 62349.7 / 62897.5 (1.86%) | 66150.0 | 3801 | 4402 |
| 64.prepare | 10045.6 / 10272.3 / 10441.7 (3.94%) | 10018.8 / 10220.1 / 10327.2 (3.08%) | 10920.0 | 700 | 902 |
| 64.emit | 172832.7 / 174814.9 / 175942.5 (1.80%) | 154077.2 / 154524.6 / 155574.9 (0.97%) | 165900.0 | 11376 | 11823 |
| 64.encode | 332.7 / 404.3 / 458.4 (37.80%) | 359.3 / 405.4 / 440.6 (22.64%) | 525.0 | 120 | 166 |
| 64.compile | 279.1 / 282.5 / 328.7 (17.77%) | 234.6 / 274.9 / 284.5 (21.27%) | 296.46 | 22 | 62 |
| 64.instantiate | 3205.6 / 3222.3 / 3247.7 (1.31%) | 3177.3 / 3199.0 / 3225.1 (1.50%) | 3412.5 | 214 | 236 |
| 64.freshForm | 16545.0 / 17343.2 / 24868.2 (50.31%) | 11614.1 / 11821.9 / 12125.7 (4.41%) | 13230.0 | 1409 | 1616 |
| 64.fresh | 214884.5 / 216988.3 / 224605.3 (4.52%) | 181804.2 / 183290.1 / 184506.8 (1.49%) | 197400.0 | 14110 | 15596 |
| 64.replay | 8527.0 / 8937.5 / 9233.9 (8.29%) | 8677.5 / 8832.9 / 8910.5 (2.68%) | 9870.0 | 1038 | 1193 |
| 64.fresh+copies | 224156.8 / 226021.3 / 228999.8 (2.16%) | 193762.4 / 194946.0 / 201835.9 (4.17%) | 208950.0 | 14005 | 15188 |
| 64.replay+copies | 9259.5 / 9667.4 / 10106.3 (9.15%) | 9300.7 / 9563.9 / 9832.9 (5.72%) | 11025.0 | 1462 | 1725 |
| 64.shared | 171162.0 / 173391.3 / 174193.6 (1.77%) | 170301.9 / 172735.1 / 174475.2 (2.45%) | 185850.0 | 13115 | 15549 |
| 64.answer | 158.7 / 163.8 / 168.8 (6.40%) | 160.5 / 163.8 / 168.1 (4.77%) | 178.5 | 15 | 19 |
| 64.worker | 372.8 / 391.9 / 400.3 (7.38%) | 374.1 / 378.2 / 391.6 (4.66%) | 408.33 | 31 | 35 |
| 64.executor | 3871.6 / 3902.5 / 3927.4 (1.44%) | 3891.1 / 3909.8 / 3924.9 (0.87%) | 4069.21 | 160 | 179 |
