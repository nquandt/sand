| view/profile | first bottom render, cold (ms) | first bottom render, warm (ms) | load 5,000 + render (ms) | of it: fetch + reduce (ms) | heap (MB) | draft long tasks (count) | draft worst long task (ms) | draft worst frame (ms) | tool-phase worst long task (ms) | tool-phase worst frame (ms) | scroll p50 | scroll p95 | scroll p99 | scroll frames > 50 ms | live text correct + at bottom | reached top |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| react/desktop | 296 | 126 | 220 | 101 | 19 | 0.0 | 0.0 | 11 | 0.0 | 30 | 10 | 10 | 20 | 0.0 | yes | yes |
| react/4x | 1121 | 449 | 874 | 316 | 19 | 0.0 | 0.0 | 50 | 0.0 | 40 | 20 | 90 | 110 | 382 | yes | yes |
| react/6x | 1869 | 704 | 1352 | 481 | 19 | 1.0 | 69 | 90 | 60 | 60 | 30 | 140 | 180 | 653 | yes | yes |
| react-lite/desktop | 163 | 88 | 137 | 90 | 17 | 0.0 | 0.0 | 14 | 0.0 | 10 | 10 | 10 | 10 | 0.0 | yes | yes |
| react-lite/4x | 744 | 211 | 513 | 298 | 17 | 0.0 | 0.0 | 30 | 0.0 | 40 | 10 | 40 | 50 | 48 | yes | yes |
| react-lite/6x | 1218 | 344 | 897 | 489 | 17 | 0.0 | 0.0 | 50 | 0.0 | 60 | 20 | 80 | 100 | 411 | yes | yes |
| solid/desktop | 156 | 77 | 134 | 87 | 16 | 0.0 | 0.0 | 10 | 0.0 | 10 | 10 | 10 | 10 | 0.0 | yes | yes |
| solid/4x | 675 | 228 | 530 | 315 | 16 | 0.0 | 0.0 | 20 | 0.0 | 20 | 10 | 30 | 40 | 9.0 | yes | yes |
| solid/6x | 1100 | 387 | 827 | 502 | 16 | 0.0 | 0.0 | 50 | 0.0 | 34 | 10 | 60 | 80 | 193 | yes | yes |
