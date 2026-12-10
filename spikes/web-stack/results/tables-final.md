Chromium 159.0.8154.6, 5 runs, median. Measured 2026-11-25T05:01:54.587Z.

### Desktop (1280x900, no throttle)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 500 | 296 | 163 | 156 |
| First render at the bottom, warm (ms) | - | 126 | 88 | 77 |
| Load 5,000 items + render (ms) | ≤ 500 | 220 | 137 | 134 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 101 | 90 | 87 |
| - of it: render to the bottom (ms) | - | 119 | 47 | 47 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 0.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 50 | 11 | 14 | 10 |
| Drafts: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 30 | 10 | 10 |
| Scroll: frame p50 (ms) | - | 10 | 10 | 10 |
| Scroll: frame p95 (ms) | ≤ 17 | 10 | 10 | 10 |
| Scroll: frame p99 (ms) | ≤ 33 | 20 | 10 | 10 |
| Scroll: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Scroll: frames over 50 ms (% of frames) | ≤ 1 | 0.0 | 0.0 | 0.0 |
| Scroll: steps of 800 px to the top (count) | - | 1852 | 1897 | 1897 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |

### Phone emulation (390x844, DPR 3, touch, CPU throttle 4x)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 1000 | 1121 (over) | 744 | 675 |
| First render at the bottom, warm (ms) | - | 449 | 211 | 228 |
| Load 5,000 items + render (ms) | ≤ 1500 | 874 | 513 | 530 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 316 | 298 | 315 |
| - of it: render to the bottom (ms) | - | 568 | 214 | 215 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 0.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 100 | 50 | 30 | 20 |
| Drafts: frames over 50 ms (count) | - | 0.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 0.0 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 40 | 40 | 20 |
| Scroll: frame p50 (ms) | - | 20 | 10 | 10 |
| Scroll: frame p95 (ms) | ≤ 33 | 90 (over) | 40 (over) | 30 |
| Scroll: frame p99 (ms) | ≤ 50 | 110 (over) | 50 (over) | 40 |
| Scroll: frames over 50 ms (count) | - | 382 | 48 | 9.0 |
| Scroll: frames over 50 ms (% of frames) | ≤ 5 | 17 (over) | 2.1 | 0.4 |
| Scroll: steps of 800 px to the top (count) | - | 2197 | 2292 | 2291 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |

### Phone emulation (390x844, DPR 3, touch, CPU throttle 6x)

| Measurement | Target | react | react-lite | solid |
| --- | --- | --- | --- | --- |
| First render at the bottom, cold (ms) | ≤ 1500 | 1869 (over) | 1218 | 1100 |
| First render at the bottom, warm (ms) | - | 704 | 344 | 387 |
| Load 5,000 items + render (ms) | ≤ 2000 | 1352 | 897 | 827 |
| - of it: fetch + parse 13 MB + reduce (ms) | - | 481 | 489 | 502 |
| - of it: render to the bottom (ms) | - | 846 | 376 | 325 |
| JS heap after load, after GC (MB) | ≤ 50 | 19 | 17 | 16 |
| Drafts: long tasks (count) | - | 1.0 | 0.0 | 0.0 |
| Drafts: worst long task (ms) | ≤ 100 | 69 | 0.0 | 0.0 |
| Drafts: worst frame (ms) | ≤ 100 | 90 | 50 | 50 |
| Drafts: frames over 50 ms (count) | - | 4.0 | 0.0 | 0.0 |
| Tool calls (100 events): worst long task (ms) | ≤ 100 | 60 | 0.0 | 0.0 |
| Tool calls: worst frame (ms) | - | 60 | 60 | 34 |
| Scroll: frame p50 (ms) | - | 30 | 20 | 10 |
| Scroll: frame p95 (ms) | ≤ 33 | 140 (over) | 80 (over) | 60 (over) |
| Scroll: frame p99 (ms) | ≤ 50 | 180 (over) | 100 (over) | 80 (over) |
| Scroll: frames over 50 ms (count) | - | 653 | 411 | 193 |
| Scroll: frames over 50 ms (% of frames) | ≤ 5 | 30 (over) | 18 (over) | 8.4 (over) |
| Scroll: steps of 800 px to the top (count) | - | 2197 | 2292 | 2291 |
| Live text correct, all code blocks, view at the bottom | yes | yes (5 of 5) | yes (5 of 5) | yes (5 of 5) |
| Scroll reached the top | yes | yes | yes | yes |
| Page errors | 0 | 0 | 0 | 0 |
