import contextlib
import io
import json
import os
import tempfile
import unittest
import unittest.mock
from types import SimpleNamespace

import triage


class NormaliseOnetapTest(unittest.TestCase):
    def test_maps_the_fields_a_judge_reads(self):
        payload = {"vacancies": [{
            "id": "abc",
            "title": "Backend Engineer",
            "companyName": "Acme",
            "cities": [{"name": "Berlin"}, {"name": "Munich"}],
            "workplaceType": ["REMOTE"],
            "salary": {"min": 5000, "max": 7000, "currency": "eur", "period": "MONTH", "id": "x"},
            "descriptionText": "Build services.",
            "link": "https://onetap.work/job/abc/",
            "source": {"sitemapJobPostingIndexingSourceData": {"name": "Indeed"}},
        }]}
        [rec] = triage.normalise_onetap(payload)
        self.assertEqual(rec["ref"], "onetap:abc")
        self.assertEqual(rec["source"], "onetap")
        self.assertEqual(rec["company"], "Acme")
        self.assertEqual(rec["location"], "Berlin, Munich")
        self.assertEqual(rec["salary"], {"min": 5000, "max": 7000, "currency": "eur", "period": "MONTH"})
        self.assertEqual(rec["board"], "Indeed")

    def test_accepts_a_bare_list_and_missing_optionals(self):
        [rec] = triage.normalise_onetap([{"id": "z"}])
        self.assertEqual(rec["ref"], "onetap:z")
        self.assertIsNone(rec["location"])
        self.assertIsNone(rec["salary"])
        self.assertEqual(rec["keywords"], [])


class NormaliseLinkedinTest(unittest.TestCase):
    def test_readable_posting_carries_hints_not_tags_as_facts(self):
        payload = {"jobs": [{
            "ok": True, "job_id": "111", "title": "Dev", "company": "Acme",
            "location": "Berlin", "description": "text", "link": "https://www.linkedin.com/jobs/view/111",
            "salary_hints": ["EUR 5000 - 6000 per month"], "seniority": "Associate",
        }]}
        [rec] = triage.normalise_linkedin(payload)
        self.assertEqual(rec["ref"], "linkedin:111")
        self.assertIsNone(rec["workplace"])
        self.assertIsNone(rec["salary"])
        self.assertEqual(rec["salary_hints"], ["EUR 5000 - 6000 per month"])
        self.assertEqual(rec["seniority_tag"], "Associate")
        self.assertNotIn("unreadable", rec)

    def test_unreadable_posting_stays_visible(self):
        [rec] = triage.normalise_linkedin([{"ok": False, "job_id": "222", "error": "gone"}])
        self.assertEqual(rec["ref"], "linkedin:222")
        self.assertEqual(rec["unreadable"], "gone")
        self.assertIsNone(rec["description"])


class FoldAndQuotesTest(unittest.TestCase):
    def test_fold_drops_case_diacritics_and_the_polish_l(self):
        self.assertEqual(triage.fold("  Źdźbło  Zażółć\n GĘŚLĄ "), "zdzblo zazolc gesla")

    def test_fold_unifies_curly_quotes(self):
        self.assertEqual(triage.fold("“x” ‘y’ ’z"), "\"x\" 'y' 'z")

    def test_quotes_in_finds_quoted_fragments(self):
        reason = "Gate 1 - Framework X is the frontend: 'Framework X is the frontend'."
        self.assertEqual(triage.quotes_in(reason), ["framework x is the frontend"])

    def test_quotes_in_splits_on_ellipsis_and_drops_short_fragments(self):
        reason = 'Gate 3 - "must work on site ... five days a week" and "ok"'
        self.assertEqual(triage.quotes_in(reason), ["must work on site", "five days a week"])

    def test_quotes_in_ignores_apostrophes_inside_words(self):
        self.assertEqual(triage.quotes_in("The company's stack isn't a fit"), [])


class OnetapPagesTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def page(self, name, ids, cursor):
        path = os.path.join(self.tmp.name, name)
        with open(path, "w") as f:
            json.dump({"vacancies": [{"id": i} for i in ids], "nextCursor": cursor}, f)
        return path

    def test_every_page_becomes_one_list_and_a_repeat_is_kept_once(self):
        first = self.page("p1.json", ["a", "b"], "c1")
        last = self.page("p2.json", ["b", "c"], None)
        refs = [r["ref"] for r in triage.onetap_pages([last, first])]
        self.assertEqual(sorted(refs), ["onetap:a", "onetap:b", "onetap:c"])

    def test_refuses_when_the_last_page_was_never_fetched(self):
        first = self.page("p1.json", ["a"], "c1")
        second = self.page("p2.json", ["b"], "c2")
        with self.assertRaises(SystemExit) as stop:
            triage.onetap_pages([first, second])
        self.assertIn("nextCursor", str(stop.exception))

    def test_one_complete_page_and_a_single_path_still_work(self):
        only = self.page("p1.json", ["a"], None)
        self.assertEqual([r["ref"] for r in triage.onetap_pages(only)], ["onetap:a"])


class MergeTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.batch = os.path.join(self.dir, "batch.json")
        self.out = os.path.join(self.dir, "verdicts.json")
        items = [
            {"ref": "onetap:1", "title": "Dev", "location": "Berlin",
             "description": "The team works in Framework X for the whole frontend."},
            {"ref": "onetap:2", "title": "Dev", "location": "Berlin", "description": "Plain text."},
        ]
        with open(self.batch, "w") as f:
            json.dump({"items": items}, f)

    def write_verdicts(self, name, verdicts):
        with open(os.path.join(self.dir, name), "w") as f:
            json.dump(verdicts, f)

    def run_merge(self, partial=False):
        args = SimpleNamespace(batch=self.batch, dir=self.dir, out=self.out, partial=partial)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            triage.cmd_merge(args)
        return json.loads(buf.getvalue())

    def test_clean_merge_writes_the_verdicts(self):
        self.write_verdicts("v_000.json", [
            {"ref": "onetap:1", "verdict": "NOT_INTERESTED",
             "reason": "Gate 1 - Framework X: 'works in Framework X for the whole frontend'."},
            {"ref": "onetap:2", "verdict": "SAVED", "reason": "Fits."},
        ])
        report = self.run_merge()
        self.assertEqual(report["problems"], [])
        self.assertEqual(report["recheck"], [])
        self.assertEqual(report["counts"]["SAVED"], 1)
        with open(self.out) as f:
            self.assertEqual(len(json.load(f)), 2)

    def test_a_posting_without_a_verdict_stops_the_merge(self):
        self.write_verdicts("v_000.json", [{"ref": "onetap:2", "verdict": "SAVED", "reason": "Fits."}])
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.run_merge()
        self.assertFalse(os.path.exists(self.out))

    def test_partial_lists_the_unjudged_and_still_checks_the_quotes(self):
        self.write_verdicts("v_000.json", [
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": "Gate 2 - 'invented line'."},
        ])
        report = self.run_merge(partial=True)
        self.assertEqual(report["unjudged"], ["onetap:1"])
        self.assertEqual(report["problems"], [])
        self.assertEqual([r["ref"] for r in report["recheck"]], ["onetap:2"])
        with open(self.out) as f:
            self.assertEqual([v["ref"] for v in json.load(f)], ["onetap:2"])

    def test_partial_still_refuses_a_posting_judged_twice(self):
        verdict = {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."}
        self.write_verdicts("v_000.json", [verdict])
        self.write_verdicts("v_001.json", [verdict])
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.run_merge(partial=True)

    def test_a_posting_judged_twice_stops_the_merge(self):
        verdict = {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."}
        self.write_verdicts("v_000.json", [verdict, {"ref": "onetap:2", "verdict": "SAVED", "reason": "Fits."}])
        self.write_verdicts("v_001.json", [verdict])
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.run_merge()

    def test_undecided_needs_a_question_and_rejection_needs_a_reason(self):
        self.write_verdicts("v_000.json", [
            {"ref": "onetap:1", "verdict": "UNDECIDED"},
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED"},
        ])
        with contextlib.redirect_stdout(io.StringIO()), self.assertRaises(SystemExit):
            self.run_merge()

    def test_a_quote_missing_from_the_posting_goes_to_recheck(self):
        self.write_verdicts("v_000.json", [
            {"ref": "onetap:1", "verdict": "NOT_INTERESTED",
             "reason": "Gate 1 - 'requires ten years of Cobol experience'."},
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": "Gate 2 - not a fit"},
        ])
        report = self.run_merge()
        why = {r["ref"]: r["why"] for r in report["recheck"]}
        self.assertEqual(why["onetap:1"], "quote not in the posting")
        self.assertEqual(why["onetap:2"], "no quote")

    def test_quote_matching_ignores_case_and_diacritics(self):
        self.write_verdicts("v_000.json", [
            {"ref": "onetap:1", "verdict": "NOT_INTERESTED",
             "reason": "Gate 1 - 'WORKS IN FRAMEWORK X FOR THE WHOLE FRONTEND'."},
            {"ref": "onetap:2", "verdict": "SAVED", "reason": "Fits."},
        ])
        self.assertEqual(self.run_merge()["recheck"], [])


class RouteTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.verdicts = os.path.join(self.tmp.name, "verdicts.json")
        self.batch = os.path.join(self.tmp.name, "batch.json")
        with open(self.batch, "w") as f:
            json.dump({"items": [{"ref": "onetap:9", "unreadable": "posting removed"}]}, f)

    def run_route(self, verdicts, saved_only=False):
        with open(self.verdicts, "w") as f:
            json.dump(verdicts, f)
        args = SimpleNamespace(verdicts=self.verdicts, batch=self.batch, only=None,
                               apply_linkedin=False, dry_run=False,
                               dismiss_rejections=False, write_ledger=False,
                               saved_only=saved_only)
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            triage.cmd_route(args)
        return json.loads(out.getvalue()), err.getvalue()

    def test_final_verdicts_are_written(self):
        result, _ = self.run_route([
            {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."},
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": "Gate 1 - Java only."},
        ])
        items = result["onetap_bulk_update_applications"]["items"]
        self.assertEqual([i["vacancyId"] for i in items], ["1", "2"])
        self.assertEqual(result["dropped"], [])

    def test_an_unreadable_onetap_posting_is_not_written(self):
        # onetap's bulk_update_applications has no UNREADABLE status and rejects
        # the whole call over one such item.
        result, err = self.run_route([
            {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."},
            {"ref": "onetap:9", "verdict": "UNREADABLE"},
        ])
        items = result["onetap_bulk_update_applications"]["items"]
        self.assertEqual([i["vacancyId"] for i in items], ["1"])
        self.assertEqual([u["ref"] for u in result["onetap_unreadable"]], ["onetap:9"])
        self.assertEqual(result["counts"]["onetap_unreadable"], 1)
        self.assertIn("onetap:9", err)

    def test_route_only_emits_statuses_onetap_accepts(self):
        onetap_statuses = {"NOT_INTERESTED", "SAVED", "APPLIED", "REJECTED", "TEST_TASK",
                           "INTERVIEW", "OFFER_MADE", "HIRED", "ARCHIVED"}
        result, _ = self.run_route([
            {"ref": f"onetap:{i}", "verdict": v, "reason": "Gate 1 - reason."}
            for i, v in enumerate(triage.FINAL_VERDICTS)
        ])
        for item in result["onetap_bulk_update_applications"]["items"]:
            self.assertIn(item["status"], onetap_statuses)

    def test_saved_only_writes_the_keepers_and_reports_the_rest(self):
        result, _ = self.run_route([
            {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."},
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": "Gate 1 - Java only."},
            {"ref": "onetap:9", "verdict": "UNREADABLE"},
            {"ref": "linkedin:5", "verdict": "SAVED", "reason": "Fits."},
            {"ref": "linkedin:6", "verdict": "NOT_INTERESTED", "reason": "Gate 3 - on-site."},
        ], saved_only=True)
        items = result["onetap_bulk_update_applications"]["items"]
        self.assertEqual([(i["vacancyId"], i["status"]) for i in items], [("1", "SAVED")])
        self.assertEqual([a["action"] for a in result["linkedin_actions"]], ["save"])
        self.assertEqual(len(result["linkedin_create_custom_vacancy"]), 1)
        withheld = {w.get("vacancyId") or w.get("linkedin_job_id"): w["status"] for w in result["withheld"]}
        self.assertEqual(withheld, {"2": "NOT_INTERESTED", "6": "NOT_INTERESTED"})
        # onetap has no UNREADABLE status in any mode: it is reported, never written.
        self.assertEqual([u["ref"] for u in result["onetap_unreadable"]], ["onetap:9"])
        self.assertEqual(result["counts"]["linkedin_dismissals"], 0)

    def test_without_saved_only_nothing_is_withheld(self):
        result, _ = self.run_route([
            {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": "Gate 1 - Java only."},
        ])
        self.assertNotIn("withheld", result)
        self.assertEqual(len(result["onetap_bulk_update_applications"]["items"]), 1)

    def test_undecided_and_unknown_verdicts_are_never_written(self):
        result, err = self.run_route([
            {"ref": "onetap:1", "verdict": "UNDECIDED", "question": "Is hybrid in Gdansk ok?"},
            {"ref": "onetap:2", "verdict": "MAYBE", "reason": "Unsure."},
            {"ref": "linkedin:3", "verdict": None, "reason": "Unsure."},
        ])
        self.assertEqual(result["onetap_bulk_update_applications"]["items"], [])
        self.assertEqual(result["linkedin_create_custom_vacancy"], [])
        self.assertNotIn("ledger_pending", result)
        self.assertEqual([u["ref"] for u in result["undecided"]], ["onetap:1"])
        self.assertEqual([d["ref"] for d in result["dropped"]], ["onetap:2", "linkedin:3"])
        self.assertIn("onetap:2", err)
        self.assertIn("linkedin:3", err)

    def test_an_empty_or_placeholder_note_stops_the_route(self):
        for note in ("", "   ", "PLACEHOLDER", "tbd", "TODO: check", "undecided for now",
                     "not a verdict"):
            with self.subTest(note=note):
                with self.assertRaises(SystemExit) as stop:
                    self.run_route([
                        {"ref": "onetap:1", "verdict": "SAVED", "reason": "Fits."},
                        {"ref": "onetap:2", "verdict": "NOT_INTERESTED", "reason": note},
                    ])
                self.assertIn("onetap:2", str(stop.exception))

    def test_a_note_is_not_refused_for_a_word_that_only_contains_a_marker(self):
        result, _ = self.run_route([
            {"ref": "onetap:1", "verdict": "NOT_INTERESTED", "reason": "Gate 1 - Todoist API stack."},
        ])
        self.assertEqual(len(result["onetap_bulk_update_applications"]["items"]), 1)


class GatewayTest(unittest.TestCase):
    JOBLEADS = {"id": "jl", "title": "Dev", "companyName": "Acme",
                "applyTarget": {"url": "https://www.jobleads.com/pl/job/x", "kind": "source"}}
    DIRECT = {"id": "dr", "title": "Dev", "companyName": "Acme",
              "applyTarget": {"url": "https://acme.example/apply", "kind": "direct"}}

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)

    def run_batch(self, vacancies):
        src = os.path.join(self.tmp.name, "onetap.json")
        out = os.path.join(self.tmp.name, "batch.json")
        with open(src, "w") as f:
            json.dump({"vacancies": vacancies}, f)
        args = SimpleNamespace(onetap=src, linkedin=None, out=out)
        with contextlib.redirect_stderr(io.StringIO()):
            triage.cmd_batch(args)
        with open(out) as f:
            return json.load(f), out

    def test_host_of(self):
        for url, host in [
            ("https://www.JobLeads.com/pl/job/x?y=1", "jobleads.com"),
            ("https://jobleads.com:8443/a", "jobleads.com"),
            ("jobleads.com/a", "jobleads.com"),
            ("https://de.jobleads.com/a", "de.jobleads.com"),
            ("", None), (None, None), ("http://[bad", None),
        ]:
            with self.subTest(url=url):
                self.assertEqual(triage.host_of(url), host)

    def test_shipped_gateways_file_is_valid_and_lists_jobleads(self):
        self.assertIn("jobleads.com", [g["host"] for g in triage.load_gateways()])

    def test_a_broken_gateways_file_stops_the_run(self):
        path = os.path.join(self.tmp.name, "g.json")
        for text in ("not json", '{"host": "x"}', '[{"host": "x", "action": "skip"}]'):
            with self.subTest(text=text):
                with open(path, "w") as f:
                    f.write(text)
                with self.assertRaises(SystemExit):
                    triage.load_gateways(path)

    def test_normalise_carries_the_apply_target_and_tolerates_its_absence(self):
        [rec] = triage.normalise_onetap([self.JOBLEADS])
        self.assertEqual((rec["apply_url"], rec["apply_kind"]),
                         ("https://www.jobleads.com/pl/job/x", "source"))
        [old] = triage.normalise_onetap([{"id": "old"}])
        self.assertIsNone(old["apply_url"])

    def test_a_subdomain_matches_its_parent_but_a_lookalike_does_not(self):
        gws = triage.load_gateways()
        sub = {"apply_url": "https://de.jobleads.com/x"}
        fake = {"apply_url": "https://notjobleads.com/x"}
        self.assertIsNotNone(triage.gateway_for(sub, gws))
        self.assertIsNone(triage.gateway_for(fake, gws))

    def test_batch_moves_gateways_aside_and_keeps_the_direct_copy(self):
        batch, _ = self.run_batch([self.JOBLEADS, self.DIRECT, {"id": "old"}])
        self.assertEqual([i["source_id"] for i in batch["items"]], ["dr", "old"])
        self.assertEqual(batch["to_judge"], 2)
        [g] = batch["gateway_skipped"]
        self.assertEqual((g["ref"], g["gateway"], g["host"]),
                         ("onetap:jl", "jobleads.com", "jobleads.com"))

    def test_route_archives_gateway_skips_with_a_note(self):
        _, batch_path = self.run_batch([self.JOBLEADS, self.DIRECT])
        verdicts = os.path.join(self.tmp.name, "v.json")
        with open(verdicts, "w") as f:
            json.dump([{"ref": "onetap:dr", "verdict": "SAVED", "reason": "Fits."}], f)
        args = SimpleNamespace(verdicts=verdicts, batch=batch_path, only=None,
                               apply_linkedin=False, dry_run=False,
                               dismiss_rejections=False, write_ledger=False)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            triage.cmd_route(args)
        result = json.loads(out.getvalue())
        items = {i["vacancyId"]: i for i in result["onetap_bulk_update_applications"]["items"]}
        self.assertEqual(items["jl"]["status"], "ARCHIVED")
        self.assertIn("gateway: jobleads.com, skipped by policy", items["jl"]["notes"])
        self.assertEqual(items["dr"]["status"], "SAVED")
        self.assertEqual(result["counts"]["gateway_archived"], 1)

    def test_a_save_only_run_withholds_the_gateway_archives(self):
        _, batch_path = self.run_batch([self.JOBLEADS, self.DIRECT])
        verdicts = os.path.join(self.tmp.name, "v.json")
        with open(verdicts, "w") as f:
            json.dump([{"ref": "onetap:dr", "verdict": "SAVED", "reason": "Fits."}], f)
        args = SimpleNamespace(verdicts=verdicts, batch=batch_path, only=None,
                               apply_linkedin=False, dry_run=False,
                               dismiss_rejections=False, write_ledger=False,
                               saved_only=True)
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            triage.cmd_route(args)
        result = json.loads(out.getvalue())
        self.assertEqual([(i["vacancyId"], i["status"])
                          for i in result["onetap_bulk_update_applications"]["items"]],
                         [("dr", "SAVED")])
        self.assertEqual([(w["vacancyId"], w["status"]) for w in result["withheld"]],
                         [("jl", "ARCHIVED")])
        self.assertEqual(result["counts"]["gateway_archived"], 0)


class ReportTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.real = os.path.join(self.tmp.name, "real-data")
        os.makedirs(self.real)
        self.link = os.path.join(self.tmp.name, "data")
        os.symlink(self.real, self.link)
        self.env = unittest.mock.patch.dict(os.environ, {triage.data_dir.ENV_VAR: self.link})
        self.env.start()
        self.addCleanup(self.env.stop)
        self.src = os.path.join(self.tmp.name, "report.md")

    def write_report(self, text):
        with open(self.src, "w") as f:
            f.write(text)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            triage.cmd_report(SimpleNamespace(source=self.src))
        return out.getvalue().strip().removeprefix("report written to ")

    def test_writes_through_the_real_path_and_numbers_a_second_run(self):
        first = self.write_report("# Run 1")
        second = self.write_report("# Run 2")
        self.assertTrue(first.startswith(os.path.realpath(self.real)))
        self.assertRegex(os.path.basename(first), r"^\d{4}-\d{2}-\d{2}-vacancies\.md$")
        self.assertRegex(os.path.basename(second), r"^\d{4}-\d{2}-\d{2}-vacancies-2\.md$")
        with open(second) as f:
            self.assertEqual(f.read(), "# Run 2\n")

    def test_an_empty_report_is_refused(self):
        with self.assertRaises(SystemExit):
            self.write_report("  \n")


class SourcesTest(unittest.TestCase):
    def test_every_source_has_a_normaliser(self):
        self.assertEqual(set(triage.SOURCES), {"linkedin", "onetap"})


class BatchLinkedInDefaultTest(unittest.TestCase):
    """`batch --linkedin` with no path reads the snapshot of the last collect."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = unittest.mock.patch.dict(os.environ, {triage.data_dir.ENV_VAR: self.tmp.name})
        env.start()
        self.addCleanup(env.stop)

    def batch(self, *argv):
        out = os.path.join(self.tmp.name, "batch.json")
        code = 0
        with unittest.mock.patch.object(triage.sys, "argv",
                                        ["triage.py", "batch", *argv, "-o", out]), \
                contextlib.redirect_stderr(io.StringIO()):
            try:
                triage.main()
            except SystemExit as e:
                code = e.code
        return code, out

    def test_reads_the_collect_snapshot(self):
        d = os.path.join(self.tmp.name, "cache", "linkedin-collect")
        os.makedirs(d)
        with open(os.path.join(d, "linkedin.json"), "w") as f:
            json.dump({"jobs": [{"job_id": "7", "ok": True, "title": "Dev",
                                 "company": "Acme", "description": "x"}]}, f)
        code, out = self.batch("--linkedin")
        self.assertEqual(code, 0)
        with open(out) as f:
            self.assertEqual([i["ref"] for i in json.load(f)["items"]], ["linkedin:7"])

    def test_no_snapshot_points_at_collect_status(self):
        code, _ = self.batch("--linkedin")
        self.assertIn("collect-status", code)


if __name__ == "__main__":
    unittest.main()
