"""learn.sh find decision lines (pointer, hidden count, length) + learn.sh decide + stats warning. Hermetic."""
import datetime, json, os, re, shutil, subprocess, tempfile, unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

LEARN = Path(__file__).resolve().parent.parent / "bin" / "learn.sh"
LONG = "walrus " + "x" * 260 + " rejected: redis " + "y" * 200
DECISIONS = f"""---
id: decisions
---
# Decisions
- D-0001 2026-01-01 [[files]] cleaner runs hourly, deletes files after 10 minutes
- D-0002 2026-01-02 [[files]] upload limit is 4 MB; supersedes the hourly run of D-0001
- D-0003 2026-01-03 [[auth]] giraffe token lives 1 hour
- D-0004 2026-01-04 [[auth]] session store moves to postgres. REPLACES D-0003 and D-0005
- D-0005 2026-01-05 [[auth]] zebra cookie
- D-0006 2026-01-06 [[auth]] penguin login; superseded by D-0007
- D-0007 2026-01-07 [[auth]] single sign on
- D-0008 2026-01-08 [[jobs]] otter queue
- D-0009 2026-01-09 [[jobs]] the new helper replaces a loop. Same file as D-0008
- D-0010 2026-01-10 [[jobs]] retry twice, replaces the cron (see D-0008)
- D-0011 2026-01-11 [[mail]] badger digest weekly
- D-0011 2026-01-11 [[push]] badger push daily
- D-0012 2026-01-12 [[mail]] digest monthly, supersedes D-0011
- D-0013 2026-01-13 [[mail]] digest off, supersedes D-0012
- D-0014 2026-01-14 [[misc]] {LONG}
- D-0015 2026-01-15 [[many]] falcon one
- D-0016 2026-01-16 [[many]] falcon two
- D-0017 2026-01-17 [[many]] falcon three
- D-0018 2026-01-18 [[many]] falcon four
"""


class Decisions(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp()).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.L = self.tmp / "repo" / ".learning"
        self.L.mkdir(parents=True)
        (self.tmp / ".claude").mkdir()
        self.f = self.L / "DECISIONS.md"
        self.f.write_text(DECISIONS)
        self.env = dict(os.environ, HOME=str(self.tmp), LEARNING_DIR=str(self.L))
        self.env.pop("LEARNING_CALLER", None)

    def learn(self, *args, stdin=""):
        return subprocess.run(["bash", str(LEARN), *args], cwd=self.L.parent, env=self.env, input=stdin, capture_output=True, text=True)

    def dec(self, *terms):
        return [l for l in self.learn("find", *terms).stdout.splitlines() if l.startswith("DEC")]

    def test_changed_decision_names_the_newer_one_with_its_text(self):
        self.assertEqual([
            "DEC - D-0001 2026-01-01 [[files]] cleaner runs hourly, deletes files after 10 minutes",
            "DEC   -> changed by D-0002 2026-01-02 [[files]] upload limit is 4 MB; supersedes the hourly run of D-0001",
        ], self.dec("cleaner"))

    def test_superseded_by_on_the_old_line_points_forward(self):
        self.assertEqual("DEC   -> changed by D-0007 2026-01-07 [[auth]] single sign on", self.dec("penguin")[1])

    def test_pointer_needs_an_older_number_right_after_the_word(self):
        self.assertEqual(2, len(self.dec("giraffe")), "D-0004 replaces D-0003")
        self.assertEqual(1, len(self.dec("zebra")), "D-0004 cannot change the later D-0005")
        self.assertEqual(1, len(self.dec("otter")), "ordinary 'replaces' sentences near D-0008")

    def test_both_lines_of_a_double_number_point_through_the_whole_chain(self):
        out = self.dec("badger")
        self.assertEqual(["D-0011", "D-0012", "D-0013", "D-0011", "D-0012", "D-0013"], [re.search(r"D-\d+", l).group() for l in out])
        self.assertEqual(2, sum("off, supersedes" in l for l in out) + sum(l.endswith("D-0013 (shown above)") for l in out))

    def test_hidden_equal_matches_are_counted(self):
        self.put(*["[[many]] falcon"] * 5)
        self.assertEqual(5, len(self.dec("falcon")), "all shown: no count line")
        self.put(*["[[many]] falcon"] * 6)
        out = self.dec("falcon")
        self.assertEqual(["D-0006", "D-0005", "D-0004", "D-0003", "D-0002"], [l[6:12] for l in out[:5]])
        self.assertEqual(["DEC 5 of 6 equal matches shown, add a word"], out[5:])

    def test_line_is_cut_at_320_so_the_rejected_part_shows(self):
        [l] = self.dec("walrus")
        self.assertIn("rejected: redis", l)
        self.assertEqual(len("DEC ") + 320, len(l))

    def test_decide_appends_the_next_number_after_the_highest(self):
        self.f.write_text(self.f.read_text().rstrip("\n"))  # no newline at the end: lines must not join
        today = datetime.date.today().isoformat()
        r = self.learn("decide", stdin="[[auth]] keep `$(id)` as text; rejected: eval\n\n[[jobs]] second\n")
        self.assertEqual((0, f"- D-0019 {today} [[auth]] keep `$(id)` as text; rejected: eval\n- D-0020 {today} [[jobs]] second\n"), (r.returncode, r.stdout))
        self.assertEqual(DECISIONS + r.stdout, self.f.read_text())

    def test_decide_refuses_a_line_without_a_module_and_writes_nothing(self):
        for text in ("", "[[auth]] good line\nno module here\n"):
            r = self.learn("decide", stdin=text)
            self.assertNotEqual(0, r.returncode)
            self.assertIn("nothing saved", r.stderr)
        self.assertEqual(DECISIONS, self.f.read_text())

    def test_parallel_decides_never_share_a_number(self):
        with ThreadPoolExecutor(8) as pool:
            done = list(pool.map(lambda i: self.learn("decide", f"[[jobs]] writer {i}"), range(16)))
        self.assertEqual([0] * 16, [r.returncode for r in done])
        new = [int(n) for n in re.findall(r"^- D-(\d+) .*writer", self.f.read_text(), re.M)]
        self.assertEqual(list(range(19, 35)), new)

    def put(self, *texts):
        self.f.write_text("".join(f"- D-{i:04d} 2026-01-01 {t}\n" for i, t in enumerate(texts, 1)))

    def test_every_change_word_and_id_list_counts_and_all_changes_are_named(self):
        self.put("[[a]] aardvark", "[[a]] bison", "[[a]] supersedes D-0001, D-0002 for refunds", "[[a]] correcting D-0003",
                 "[[a]] correction to D-0003", "[[a]] amends D-0003", "[[a]] narrows D-0003")
        for old, n in (("aardvark", 1), ("bison", 2)):
            self.assertEqual([f"DEC - D-000{n} 2026-01-01 [[a]] {old}", "DEC   -> also changed by D-0003, D-0004",
                              "DEC   -> changed by D-0005 2026-01-01 [[a]] correction to D-0003",
                              "DEC   -> changed by D-0006 2026-01-01 [[a]] amends D-0003",
                              "DEC   -> changed by D-0007 2026-01-01 [[a]] narrows D-0003"], self.dec(old))

    def test_number_must_be_a_whole_id_within_60_characters(self):
        for text, lines in (("replaces " + "x" * 59 + " D-0001", 2), ("replaces " + "x" * 60 + " D-0001", 1),
                            ("replaces card-0001", 1), ("supersedes the prod-1 rule of D-0001", 2)):
            self.put("[[a]] aardvark", "[[a]] " + text)
            self.assertEqual(lines, len(self.dec("aardvark")), text)

    def test_superseded_by_a_double_number_shows_both_lines(self):
        self.f.write_text("- D-0001 2026-01-01 [[a]] aardvark, superseded by D-0002\n"
                          "- D-0002 2026-01-02 [[a]] one\n- D-0002 2026-01-02 [[b]] two\n")
        self.assertEqual(["one", "two"], [l.split()[-1] for l in self.dec("aardvark")[1:]])

    def test_change_that_is_a_hit_itself_is_not_printed_twice(self):
        self.put("[[a]] aardvark bison", "[[a]] aardvark, supersedes D-0001")
        self.assertEqual("DEC   -> changed by D-0002 (shown below)", self.dec("aardvark", "bison")[1])
        self.assertEqual("DEC   -> changed by D-0002 (shown above)", self.dec("aardvark")[2])

    def raw(self, *args, stdin=b"", learn=LEARN, **env):
        env = dict(self.env, LC_ALL="en_US.UTF-8", **env)
        return subprocess.run(["bash", str(learn), *args], cwd=self.L.parent, env=env, input=stdin, capture_output=True)

    def test_broken_character_in_the_file_hides_no_decision(self):
        self.f.write_bytes(b"- D-0001 2026-01-01 [[a]] tiger one\n- D-0002 2026-01-02 [[a]] tiger caf\xe9\n- D-0003 2026-01-03 [[a]] tiger three\n")
        out = self.raw("find", "tiger").stdout
        self.assertEqual([b"D-0003", b"D-0002", b"D-0001"], re.findall(rb"^DEC - (D-\d+)", out, re.M))

    def test_cut_never_splits_a_character(self):
        for pad in range(3):
            self.put("[[a]] tiger " + "x" * pad + "\u2192" * 200)
            [l] = [l for l in self.raw("find", "tiger").stdout.decode("utf-8").splitlines() if l.startswith("DEC")]
            self.assertGreater(len(l.encode()), 310)

    def test_decide_bad_input_writes_nothing(self):
        for text in (b"[[a]] first\n[[a]] caf\xe9 second\n[[a]] third\n", b"[[a]]   \n", b"[[]] x\n"):
            r = self.raw("decide", stdin=text)
            self.assertNotEqual(0, r.returncode, text)
            self.assertIn(b"nothing saved", r.stderr)
        self.assertEqual(DECISIONS, self.f.read_text())

    def test_decide_drops_a_pasted_number_and_date(self):
        self.assertRegex(self.learn("decide", "- D-0002 2020-01-01 [[a]] pasted").stdout, r"^- D-0019 20\d\d-\d\d-\d\d \[\[a\]\] pasted\n$")
        self.assertNotIn("2020-01-01", self.f.read_text())

    def test_decide_fails_loudly_when_the_file_cannot_be_written(self):
        self.f.chmod(0o444)
        r = self.learn("decide", "[[a]] x")
        self.assertNotEqual(0, r.returncode)
        self.assertIn("nothing saved", r.stderr)

    def test_decide_without_lockf_uses_flock_or_refuses(self):
        copy = self.tmp / "learn.sh"
        copy.write_text(LEARN.read_text().replace("/usr/bin/lockf", "/nonexistent/lockf"))
        if not shutil.which("flock"):
            r = self.raw("decide", "[[a]] x", learn=copy)
            self.assertNotEqual(0, r.returncode)
            self.assertIn(b"nothing saved", r.stderr)
        stub = self.tmp / "bin" / "flock"
        stub.parent.mkdir()
        stub.write_text(f'#!/bin/bash\necho "$1 $2 $3" > "{self.tmp}/called"\nexec "${{@:4}}"\n')
        stub.chmod(0o755)
        r = self.raw("decide", "[[a]] x", learn=copy, PATH=f"{stub.parent}:{os.environ['PATH']}")
        self.assertEqual((0, f"-w 25 {self.L}/.build.lock\n"), (r.returncode, (self.tmp / "called").read_text()))
        self.assertIn("- D-0019 ", self.f.read_text())

    def test_stats_warns_about_missing_finds_only_when_there_are_none(self):
        now = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        ev = lambda kind, i: json.dumps({"ts": now, "ev": kind, "sid": f"s{i}", "root": "/r", "cwd": "/r", "hits": 1, "bytes": 1})
        m = self.tmp / ".claude" / "learning-metrics.jsonl"
        m.write_text("\n".join(ev("find", i) for i in range(6)) + "\n")
        self.assertIn("verdict: healthy", self.learn("stats").stdout)
        m.write_text("\n".join(ev("session-start", i) for i in range(6)) + "\n")
        self.assertIn("LOW on-demand", self.learn("stats").stdout)


if __name__ == "__main__":
    unittest.main()
