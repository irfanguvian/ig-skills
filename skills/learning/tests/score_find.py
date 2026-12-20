#!/usr/bin/env python3
"""Score `learn.sh find` against a fixed list of real searches with known right answers.

usage: score_find.py LIST.tsv [LEARN_SH]     run from the project; a list line is: terms<TAB>id id ...
Keep the list in the project's .learning/ (local only), never in this repo.
"""
import os, re, statistics, subprocess, sys, time
from pathlib import Path

rows = [l.split("\t") for l in Path(sys.argv[1]).read_text().splitlines() if l.strip() and not l.startswith("#")]
learn = sys.argv[2] if len(sys.argv) > 2 else str(Path(__file__).resolve().parent.parent / "bin" / "learn.sh")
env = dict(os.environ, LEARNING_CALLER="hook")  # a score run is not a lookup: keep it out of the metrics
got = want = size = node_only = 0
secs = []
for terms, ids in rows:
    start = time.time()
    out = subprocess.run(["bash", learn, "find", *terms.split()], capture_output=True, text=True, errors="replace", env=env).stdout
    secs.append(time.time() - start)
    size += len(out)
    shown = lambda text, i: re.search(r"(?<![\w-])%s(?![\w-])" % re.escape(i), text) is not None
    no_node = "\n".join(l for l in out.splitlines() if not l.startswith("NODE"))
    ids = ids.split()
    miss = [i for i in ids if not shown(out, i)]
    node_only += sum(shown(out, i) and not shown(no_node, i) for i in ids)
    want += len(ids); got += len(ids) - len(miss)
    print(f"{len(ids) - len(miss)}/{len(ids)}  {terms}" + (f"   missing: {' '.join(miss)}" if miss else ""))
print(f"score: {got}/{want}  only in NODE lines: {node_only}  avg size: {size // len(rows)}  median: {statistics.median(secs):.2f}s")
