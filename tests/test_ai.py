import os
import sys
import unittest
import urllib.error
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import ai_jobs
import llm
import sanitize
from common import hide_nsfw_icons, icon_key, nsfw_icon_keys
from sanitize import clean_app, src_hash

ORDER = {
    "order": ["gemini:g1", "openrouter:a/b:free", "openrouter:c/d:free"],
    "moderation": "openrouter:m/safety:free",
}
KEYS = {"GEMINI_API_KEY": "x", "OPENROUTER_API_KEY": "y"}
GOOD = '{"subtitle": "s", "category": "games"}'
SCHEMA = {"subtitle": "str", "category": sorted(sanitize.CATEGORIES)}


def http(code):
    return urllib.error.HTTPError("https://x.example", code, "err", {}, None)


class RouterTest(unittest.TestCase):
    def setUp(self):
        llm.busy.clear()
        mock.patch.object(llm, "config", return_value=ORDER).start()
        mock.patch.dict(os.environ, KEYS).start()
        mock.patch.object(llm, "TOKENLAB_GAP", 0).start()

    def tearDown(self):
        mock.patch.stopall()

    def test_falls_back_in_order_and_remembers_busy(self):
        seen = []

        def fake(spec, *_):
            seen.append(spec)
            raise http(503)

        def fake_group(specs, *_):
            seen.append(list(specs))
            if len(seen) == 2:
                raise http(429)
            return "hello", specs[-1]

        with mock.patch.object(llm, "call", fake), mock.patch.object(llm, "call_group", fake_group):
            self.assertIsNone(llm.ask("t", "s", "u"))
            self.assertEqual(llm.busy, {"gemini:g1", "openrouter:a/b:free", "openrouter:c/d:free"})
            llm.busy.discard("openrouter:c/d:free")
            llm.busy.add("openrouter:a/b:free")
            self.assertEqual(llm.ask("t", "s", "u"), None)  # c/d alone goes to call(), which is busy again
        self.assertEqual(
            seen, ["gemini:g1", ["openrouter:a/b:free", "openrouter:c/d:free"], "openrouter:c/d:free"]
        )

    def test_skips_providers_without_a_key(self):
        seen = []
        one = {"order": ["gemini:g1", "openrouter:a/b:free"], "moderation": ""}
        with (
            mock.patch.object(llm, "config", return_value=one),
            mock.patch.dict(os.environ, {"GEMINI_API_KEY": ""}),
            mock.patch.object(llm, "call", lambda spec, *_: seen.append(spec) or "ok"),
        ):
            llm.ask("t", "s", "u")
        self.assertEqual(seen, ["openrouter:a/b:free"])

    def test_never_calls_a_paid_openrouter_model(self):
        paid = {"order": ["openrouter:a/b"], "moderation": ""}
        with (
            mock.patch.object(llm, "config", return_value=paid),
            mock.patch.object(llm, "call", side_effect=AssertionError("paid model called")),
            mock.patch.object(llm, "call_group", side_effect=AssertionError("paid model called")),
            mock.patch.object(llm, "post", side_effect=AssertionError("paid model called")),
        ):
            self.assertIsNone(llm.ask("t", "s", "u"))

    def test_token_lab_goes_out_alone_to_its_own_address(self):
        cfg = {"order": ["tokenlab:Big-1", "openrouter:a/b:free"], "moderation": ""}
        sent = []

        def fake_post(url, headers, body):
            sent.append((url, headers, body))
            return {"choices": [{"message": {"content": "hello"}}]}

        with (
            mock.patch.object(llm, "config", return_value=cfg),
            mock.patch.dict(os.environ, {"AMD_TOKENLAB_API_KEY": "z"}),
            mock.patch.object(llm, "post", fake_post),
        ):
            self.assertEqual(llm.ask("t", "s", "u"), "hello")
        url, headers, body = sent[0]
        self.assertEqual(url, llm.TOKENLAB_URL)
        self.assertEqual(headers, {"Authorization": "Bearer z"})
        self.assertEqual(body["model"], "Big-1")
        self.assertNotIn("models", body)
        self.assertEqual(llm.last_model, "tokenlab:Big-1")

    def test_token_lab_is_skipped_without_its_key(self):
        cfg = {"order": ["tokenlab:Big-1", "gemini:g1"], "moderation": ""}
        seen = []
        with (
            mock.patch.object(llm, "config", return_value=cfg),
            mock.patch.dict(os.environ, {"AMD_TOKENLAB_API_KEY": ""}),
            mock.patch.object(llm, "call", lambda spec, *_: seen.append(spec) or "ok"),
        ):
            llm.ask("t", "s", "u")
        self.assertEqual(seen, ["gemini:g1"])

    def test_a_refused_token_lab_key_skips_all_its_models_for_the_run(self):
        cfg = {"order": ["tokenlab:Big-1", "tokenlab:Big-2", "gemini:g1"], "moderation": ""}
        seen = []

        def fake(spec, *_):
            seen.append(spec)
            if spec.startswith("tokenlab:"):
                raise http(401)
            return "hello"

        with (
            mock.patch.object(llm, "config", return_value=cfg),
            mock.patch.dict(os.environ, {"AMD_TOKENLAB_API_KEY": "z"}),
            mock.patch.object(llm, "call", fake),
        ):
            self.assertEqual(llm.ask("t", "s", "u"), "hello")
            self.assertEqual(llm.ask("t", "s", "u"), "hello")
        self.assertEqual(seen, ["tokenlab:Big-1", "gemini:g1", "gemini:g1"])
        self.assertEqual(llm.busy, {"tokenlab:Big-1", "tokenlab:Big-2"})

    def test_a_refused_key_elsewhere_skips_nothing(self):
        with (
            mock.patch.object(llm, "call", side_effect=http(403)),
            mock.patch.object(llm, "call_group", side_effect=http(401)),
        ):
            self.assertIsNone(llm.ask("t", "s", "u"))
        self.assertEqual(llm.busy, set())

    def test_schema_rejects_a_bad_category_then_retries_once(self):
        replies = iter(['{"subtitle": "s", "category": "nonsense"}', "```json\n" + GOOD + "\n```"])
        prompts = []

        def fake(spec, system, user, _):
            prompts.append(user)
            return next(replies)

        with mock.patch.object(llm, "call", fake):
            data = llm.ask("t", "s", "u", SCHEMA)
        self.assertEqual(data["category"], "games")
        self.assertIn("rejected", prompts[1])

    def test_schema_gives_up_after_one_retry_per_model(self):
        bad = '{"subtitle": "s", "category": "nope"}'
        with (
            mock.patch.object(llm, "call", return_value=bad) as call,
            mock.patch.object(llm, "call_group", side_effect=lambda specs, *_: (bad, specs[0])) as group,
        ):
            self.assertIsNone(llm.ask("t", "s", "u", SCHEMA))
        # gemini: 2 tries; group: 2 tries, then 2 more for the remaining model alone
        self.assertEqual(call.call_count, 2 + 2)
        self.assertEqual(group.call_count, 2)


class ModerateTest(unittest.TestCase):
    """The unsafe-post check keeps working when its safety model is retired (it answered 404 from
    November to December 2026 and every run stopped at the same post)."""

    SAFETY = ORDER["moderation"]

    def setUp(self):
        llm.busy.clear()
        self.saved, self.reports = {}, []
        now = ai_jobs.datetime.datetime.now(ai_jobs.datetime.timezone.utc)
        self.new = now.isoformat()
        self.old = (now - ai_jobs.datetime.timedelta(days=3)).isoformat()
        copies = mock.Mock(service_key=lambda ref: "k")
        mock.patch.dict(sys.modules, {"copy_builds_to_s3": copies}).start()
        mock.patch.object(llm, "config", return_value=ORDER).start()
        mock.patch.object(ai_jobs, "load", self.load).start()
        mock.patch.object(ai_jobs, "save", self.saved.__setitem__).start()
        mock.patch.object(ai_jobs, "rest", self.rest).start()

    def tearDown(self):
        mock.patch.stopall()
        llm.busy.clear()

    @staticmethod
    def load(name, default):
        return (
            {"url": "https://ref.supabase.co"} if name.endswith("project.json") else {"moderate_last_id": 2}
        )

    def rest(self, url, key, route, body=None, method="GET"):
        if method == "POST":
            self.reports.append((body["p_post_id"], body["p_label"]))
            return None
        return self.posts

    def run_with(self, answers, posts, gone=True):
        """answers: task -> reply; the safety model answers 404 when gone"""
        self.posts, self.asked = posts, []

        def ask(task, system, user, schema=None, max_tokens=800):
            self.asked.append(task)
            if task == "moderate" and gone:
                llm.busy.add(self.SAFETY)
                return None
            return answers.get(task)

        with mock.patch.object(llm, "ask", ask), mock.patch("builtins.print"):
            return ai_jobs.moderate(200)

    def post(self, n, **more):
        return {"id": n, "body": "text", "hidden": False, "created_at": self.new, **more}

    def test_retired_safety_model_does_not_stop_the_checks(self):
        answers = {"safety": {"unsafe": True, "category": "threat"}}
        code = self.run_with(answers, [self.post(3), self.post(4)])
        self.assertEqual(code, 0)
        self.assertEqual(self.reports, [(3, "threat"), (4, "threat")])
        self.assertEqual(self.saved["ai/state.json"]["moderate_last_id"], 4)
        self.assertEqual(self.asked.count("moderate"), 1)  # the retired model is asked once a run

    def test_safe_post_is_still_checked_for_spam(self):
        answers = {"safety": {"unsafe": False, "category": ""}, "spam": {"spam": True, "reason": "ad"}}
        self.run_with(answers, [self.post(3)])
        self.assertEqual(self.reports, [(3, "Spam: ad")])

    def test_working_safety_model_is_used_alone(self):
        verdict = "User Safety: unsafe\nSafety Categories: Harassment"
        self.run_with({"moderate": verdict}, [self.post(3)], gone=False)
        self.assertEqual((self.asked, self.reports), (["moderate"], [(3, "Harassment")]))
        self.run_with({}, [self.post(3)], gone=False)  # an empty reply means safe
        self.assertEqual(self.asked, ["moderate", "spam"])

    def test_waiting_posts_are_kept_and_fail_the_run_after_a_day(self):
        self.assertEqual(self.run_with({}, [self.post(3)]), 0)
        self.assertEqual(self.saved["ai/state.json"]["moderate_last_id"], 2)
        self.assertEqual(self.run_with({}, [self.post(3, created_at=self.old)]), 1)


class PacingTest(unittest.TestCase):
    def setUp(self):
        self.now = 100.0
        self.slept = []

        def sleep(seconds):
            self.slept.append(round(seconds, 3))
            self.now += seconds

        mock.patch.object(llm.time, "monotonic", lambda: self.now).start()
        mock.patch.object(llm.time, "sleep", sleep).start()
        mock.patch.object(llm, "tokenlab_next", 0.0).start()

    def tearDown(self):
        mock.patch.stopall()

    def test_token_lab_requests_keep_their_distance(self):
        def fake_post(*_):
            self.now += 1.0  # the request itself takes a second
            return {"ok": True}

        with mock.patch.object(llm, "post", fake_post):
            for _ in range(3):
                llm.post_tokenlab({}, {})
        self.assertEqual(self.slept, [2.2, 2.2])  # nothing before the first, then the rest of the gap

    def test_a_token_lab_429_gets_one_retry_after_the_named_pause(self):
        answers = [
            urllib.error.HTTPError("https://x.example", 429, "busy", {"Retry-After": "1"}, None),
            {"ok": 1},
        ]

        def fake_post(*_):
            answer = answers.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer

        with mock.patch.object(llm, "post", fake_post):
            self.assertEqual(llm.post_tokenlab({}, {}), {"ok": 1})
        self.assertEqual(self.slept, [1.0, 2.2])  # the named pause, then the rest of the gap
        with (
            mock.patch.object(llm, "post", side_effect=[http(429), http(429)]),
            self.assertRaises(urllib.error.HTTPError),
        ):
            llm.post_tokenlab({}, {})
        with (
            mock.patch.object(llm, "post", side_effect=http(500)) as post,
            self.assertRaises(urllib.error.HTTPError),
        ):
            llm.post_tokenlab({}, {})
        self.assertEqual(post.call_count, 1)


class CandidatesTest(unittest.TestCase):
    def test_new_candidates_come_from_each_provider_in_turn(self):
        found = ["tokenlab:T1", "tokenlab:T2", "tokenlab:T3", "openrouter:o1:free", "gemini:g9"]
        self.assertEqual(
            ai_jobs.pick_new(found, 4, 0), ["tokenlab:T1", "openrouter:o1:free", "gemini:g9", "tokenlab:T2"]
        )
        self.assertEqual(ai_jobs.pick_new(found, 2, 1), ["tokenlab:T2", "openrouter:o1:free"])
        self.assertEqual(ai_jobs.pick_new(found, 9, 2)[0], "tokenlab:T3")
        self.assertEqual(sorted(ai_jobs.pick_new(found, 9, 2)), sorted(found))
        self.assertEqual(ai_jobs.pick_new(found, 0, 0), [])
        self.assertEqual(ai_jobs.pick_new([], 4, 0), [])

    def test_every_new_token_lab_model_is_tested_beside_the_usual_eight(self):
        current = ["gemini:g1", "openrouter:a/b:free"]
        found = [f"tokenlab:T{i}" for i in range(10)] + [f"openrouter:o{i}:free" for i in range(9)]
        chosen = ai_jobs.choose(current, found, 0)
        self.assertEqual(chosen[:2], current)
        self.assertEqual(chosen[2:10], [f"tokenlab:T{i}" for i in range(8)])
        self.assertEqual(chosen[10:], [f"openrouter:o{i}:free" for i in range(6)])
        self.assertEqual(ai_jobs.choose(current, [], 0), current)

    def test_a_model_that_answers_nothing_is_dropped_after_three_items(self):
        items = [
            {"name": f"App {i}", "description": "A game.", "expected_category": "games"} for i in range(20)
        ]
        good = {"subtitle": "s", "description": "d", "features": [], "category": "games", "tags": []}
        with mock.patch.object(llm, "ask", return_value=None) as ask:
            self.assertEqual(ai_jobs.score("tokenlab:Dead", items), 0)
        self.assertEqual(ask.call_count, ai_jobs.GIVE_UP)
        with mock.patch.object(llm, "ask", side_effect=[None, None, good] + [None] * 17) as ask:
            self.assertEqual(ai_jobs.score("tokenlab:Slow-start", items), round(3 / 60, 3))
        self.assertEqual(ask.call_count, 20)

    def test_a_new_order_always_keeps_a_gemini_model(self):
        ranked = ["tokenlab:a", "tokenlab:b", "tokenlab:c", "openrouter:o:free", "gemini:g2", "gemini:g1"]
        self.assertEqual(ai_jobs.best_four(ranked), ["tokenlab:a", "tokenlab:b", "tokenlab:c", "gemini:g2"])
        mixed = ["tokenlab:a", "gemini:g1", "tokenlab:b", "tokenlab:c", "gemini:g2"]
        self.assertEqual(ai_jobs.best_four(mixed), mixed[:4])
        self.assertEqual(
            ai_jobs.best_four(["tokenlab:a", "openrouter:o:free"]), ["tokenlab:a", "openrouter:o:free"]
        )

    def test_token_lab_models_are_listed_only_with_its_key(self):
        asked = []

        def fake_get(url, headers=None):
            asked.append((url, headers))
            if url == llm.TOKENLAB_MODELS_URL:
                return {"data": [{"id": "Big-1"}, {"id": "Small-2"}]}
            raise urllib.error.URLError("offline")

        with mock.patch.object(ai_jobs, "get_json", fake_get):
            with mock.patch.dict(os.environ, {"AMD_TOKENLAB_API_KEY": "z", "GEMINI_API_KEY": ""}):
                self.assertEqual(ai_jobs.free_models(), ["tokenlab:Big-1", "tokenlab:Small-2"])
            self.assertEqual(asked[0], (llm.TOKENLAB_MODELS_URL, {"Authorization": "Bearer z"}))
            asked.clear()
            with mock.patch.dict(os.environ, {"AMD_TOKENLAB_API_KEY": "", "GEMINI_API_KEY": ""}):
                self.assertEqual(ai_jobs.free_models(), [])
            self.assertNotIn(llm.TOKENLAB_MODELS_URL, [url for url, _ in asked])


class GroupTest(unittest.TestCase):
    def setUp(self):
        llm.busy.clear()
        mock.patch.object(llm, "config", return_value=ORDER).start()
        mock.patch.dict(os.environ, {**KEYS, "GEMINI_API_KEY": ""}).start()

    def tearDown(self):
        mock.patch.stopall()

    @staticmethod
    def reply(text, model="a/b:free"):
        return {"model": model, "choices": [{"message": {"content": text}}]}

    def test_two_openrouter_specs_go_out_as_one_request(self):
        bodies = []

        def fake(url, headers, body):
            bodies.append(body)
            return self.reply("hello")

        with mock.patch.object(llm, "post", fake):
            self.assertEqual(llm.ask("t", "s", "u"), "hello")
        self.assertEqual(len(bodies), 1)
        self.assertEqual(bodies[0]["models"], ["a/b:free", "c/d:free"])
        self.assertNotIn("model", bodies[0])

    def test_last_model_comes_from_the_response(self):
        with mock.patch.object(llm, "post", return_value=self.reply("hello", "c/d:free")):
            llm.ask("t", "s", "u")
        self.assertEqual(llm.last_model, "openrouter:c/d:free")
        with mock.patch.object(llm, "post", return_value=self.reply("hello", "other/x")):
            llm.ask("t", "s", "u")
        self.assertEqual(llm.last_model, "openrouter:other/x")

    def test_a_429_marks_every_model_in_the_group_busy(self):
        with mock.patch.object(llm, "post", side_effect=http(429)) as post:
            self.assertIsNone(llm.ask("t", "s", "u"))
            self.assertIsNone(llm.ask("t", "s", "u"))
        self.assertEqual(llm.busy, {"openrouter:a/b:free", "openrouter:c/d:free"})
        self.assertEqual(post.call_count, 1)

    def test_groups_hold_at_most_three_models(self):
        five = {"order": [f"openrouter:m{i}/x:free" for i in range(5)], "moderation": ""}
        bodies = []

        def fake(url, headers, body):
            bodies.append(body["models"])
            raise http(503)

        with mock.patch.object(llm, "config", return_value=five), mock.patch.object(llm, "post", fake):
            llm.ask("t", "s", "u")
        self.assertEqual([len(b) for b in bodies], [3, 2])

    def test_a_model_that_answers_badly_twice_is_dropped_from_the_group(self):
        bodies = []

        def fake(url, headers, body):
            bodies.append(body)
            if "models" in body:
                return self.reply('{"subtitle": "s", "category": "nope"}', "a/b:free")
            return self.reply(GOOD, "c/d:free")

        with mock.patch.object(llm, "post", fake):
            data = llm.ask("t", "s", "u", SCHEMA)
        self.assertEqual(data["category"], "games")
        self.assertEqual(len(bodies), 3)
        self.assertEqual(bodies[0]["models"], ["a/b:free", "c/d:free"])
        self.assertEqual(bodies[2]["model"], "c/d:free")
        self.assertNotIn("models", bodies[2])
        self.assertEqual(llm.last_model, "openrouter:c/d:free")

    def test_a_single_spec_order_sends_a_model_body(self):
        one = {"order": ["openrouter:a/b:free"], "moderation": ""}
        bodies = []

        def fake(url, headers, body):
            bodies.append(body)
            return self.reply("hello")

        with mock.patch.object(llm, "config", return_value=one), mock.patch.object(llm, "post", fake):
            self.assertEqual(llm.ask("t", "s", "u"), "hello")
        self.assertEqual(bodies[0]["model"], "a/b:free")
        self.assertNotIn("models", bodies[0])


class OverlayTest(unittest.TestCase):
    def setUp(self):
        self.app = {
            "name": "Foo",
            "bundleIdentifier": "com.example.foo",
            "developerName": "Dev",
            "localizedDescription": "spam.com | Foo IPA (No Ads)",
            "category": "other",
            "iconURL": "https://example.com/i.png",
        }
        self.versions = [
            {"version": "1", "date": "2025-01-01", "size": 1, "downloadURL": "https://example.com/a.ipa"}
        ]
        plain = clean_app(self.app, self.versions)
        self.hash = src_hash(plain["name"], plain["localizedDescription"], plain["category"])

    def tearDown(self):
        sanitize.AI_LISTINGS = {}
        sanitize.AI_EXTRAS.clear()

    def entry(self, **extra):
        return {
            "src_hash": self.hash,
            "subtitle": "A foo game",
            "description": "Foo is a game.",
            "features": ["No Ads"],
            "category": "games",
            "tags": ["foo"],
            **extra,
        }

    def test_matching_hash_applies(self):
        sanitize.AI_LISTINGS = {"com.example.foo": self.entry()}
        out = clean_app(self.app, self.versions)
        self.assertEqual(out["subtitle"], "A foo game")
        self.assertEqual(out["localizedDescription"], "Foo is a game.")
        self.assertEqual(out["category"], "games")
        self.assertNotIn("features", out)
        self.assertEqual(sanitize.AI_EXTRAS["com.example.foo"]["features"], ["No Ads"])
        self.assertEqual(
            sanitize.validate({"name": "n", "identifier": "i", "nsfw": False, "apps": [out]}), []
        )

    def test_changed_source_ignores_the_listing(self):
        sanitize.AI_LISTINGS = {"com.example.foo": self.entry()}
        out = clean_app({**self.app, "localizedDescription": "New text"}, self.versions)
        self.assertEqual(out["localizedDescription"], "New text")
        self.assertNotIn("com.example.foo", sanitize.AI_EXTRAS)

    def test_bad_category_is_not_applied(self):
        sanitize.AI_LISTINGS = {"com.example.foo": self.entry(category="nonsense")}
        self.assertEqual(clean_app(self.app, self.versions)["category"], "other")


class EmbedTest(unittest.TestCase):
    def setUp(self):
        mock.patch.dict(os.environ, KEYS).start()

    def tearDown(self):
        mock.patch.stopall()

    def test_batches_of_100_and_one_retry_on_429(self):
        calls = []

        def fake(url, headers, body):
            calls.append(len(body["requests"]))
            if len(calls) == 1:
                raise http(429)
            self.assertEqual(body["requests"][0]["outputDimensionality"], 4)
            return {"embeddings": [{"values": [1.0, 0, 0, 0]} for _ in body["requests"]]}

        with mock.patch.object(llm, "post", fake):
            out = llm.embed([f"t{i}" for i in range(150)], dims=4, pause=0)
        self.assertEqual(len(out), 150)
        self.assertEqual(calls, [100, 100, 50])

    def test_gives_up_after_a_second_busy_answer_or_without_a_key(self):
        with mock.patch.object(llm, "post", side_effect=http(503)):
            self.assertIsNone(llm.embed(["a"], pause=0))
        with mock.patch.dict(os.environ, {"GEMINI_API_KEY": ""}):
            self.assertIsNone(llm.embed(["a"]))

    def test_quantize_round_trip_and_top_k(self):
        vec = [0.5, -0.25, 0.125, 0.0, 1.0]
        scale, data = ai_jobs.quantize(vec)
        for a, b in zip(ai_jobs.dequantize(scale, data), vec, strict=True):
            self.assertAlmostEqual(a, b, delta=0.01)
        vectors = {
            "a": [1, 0, 0],
            "b": [0.9, 0.1, 0],
            "c": [0.8, 0.5, 0],
            "d": [0, 0, 1],
            "e": [1, 0, 0],
        }
        result, dups = ai_jobs.top_similar(vectors, k=2, duplicate_at=0.97)
        self.assertNotIn("a", result["a"])
        self.assertEqual(len(result["a"]), 2)
        self.assertEqual(result["a"][0], "e")  # the identical vector comes first
        for bid, others in result.items():
            self.assertNotIn(bid, others)
        self.assertEqual([(x, y) for x, y, _ in dups], [("a", "e"), ("a", "b"), ("b", "e")])
        self.assertTrue(all(x != y for x, y, _ in dups))

    def test_embed_text_prefers_a_matching_listing(self):
        app = {
            "bundleIdentifier": "x.y",
            "name": "N",
            "category": "games",
            "subtitle": "old",
            "localizedDescription": "d",
        }
        entry = {
            "src_hash": src_hash("N", "d", "games"),
            "subtitle": "new",
            "description": "clean",
            "category": "utilities",
        }
        self.assertEqual(ai_jobs.embed_text(app, {"x.y": entry}), "N. utilities. new. clean")
        entry["src_hash"] = "stale"
        self.assertEqual(ai_jobs.embed_text(app, {"x.y": entry}), "N. games. old. d")


class ImagesTest(unittest.TestCase):
    def setUp(self):
        llm.busy.clear()
        mock.patch.object(llm, "config", return_value={"order": ["openrouter:a/b:free", "gemini:g1"]}).start()
        mock.patch.dict(os.environ, KEYS).start()

    def tearDown(self):
        mock.patch.stopall()

    def test_only_gemini_models_see_images_and_status_is_validated(self):
        seen = []

        def fake(spec, *_):
            seen.append(spec)
            if len(seen) == 1:
                return '{"status": "weird", "note": "x"}'
            return '{"status": "nsfw", "note": "x"}'

        with mock.patch.object(llm, "call_image", fake):
            out = llm.ask_image("images", "s", "u", "image/png", b"x", ai_jobs.IMAGE_SCHEMA)
        self.assertEqual(out["status"], "nsfw")
        self.assertEqual(seen, ["gemini:g1", "gemini:g1"])  # a bad status gets one retry

    def test_download_failure_is_broken_without_a_model_call(self):
        with (
            mock.patch.object(ai_jobs, "fetch_image", return_value=(None, "download answered 404")),
            mock.patch.object(llm, "ask_image") as ask,
        ):
            entry = ai_jobs.check_image("https://x.example/i.png")
        self.assertEqual((entry["status"], entry["note"]), ("broken", "download answered 404"))
        ask.assert_not_called()

    def test_fetch_rejects_other_types_and_big_files(self):
        class Resp:
            def __init__(self, mime, size):
                self.headers = {"Content-Type": mime}
                self.size = size

            def read(self, n):
                return b"x" * min(n, self.size)

            def __enter__(self):
                return self

            def __exit__(self, *_):
                return False

        with mock.patch("urllib.request.urlopen", return_value=Resp("text/html; charset=utf-8", 5)):
            self.assertIsNone(ai_jobs.fetch_image("https://x.example/a")[0])
        with mock.patch("urllib.request.urlopen", return_value=Resp("image/png", 3 * 1024 * 1024)):
            self.assertIsNone(ai_jobs.fetch_image("https://x.example/a")[0])
        with mock.patch("urllib.request.urlopen", return_value=Resp("image/webp", 10)):
            self.assertEqual(ai_jobs.fetch_image("https://x.example/a")[0], "image/webp")

    def test_nsfw_icon_gets_the_placeholder_and_the_app_stays(self):
        ph = "https://s.example/assets/app-placeholder.png"
        apps = [
            {"bundleIdentifier": "a", "iconURL": "https://x.example/bad.png"},
            {"bundleIdentifier": "b", "iconURL": "https://x.example/fine.png"},
            {"bundleIdentifier": "c", "iconURL": "https://x.example/orig.png"},
        ]
        keys = {icon_key("https://x.example/bad.png"), icon_key("https://s.example/icons/c.jpg")}
        n = hide_nsfw_icons(apps, ph, keys, {"https://x.example/orig.png": "https://s.example/icons/c.jpg"})
        self.assertEqual(n, 2)
        self.assertEqual([a["iconURL"] for a in apps], [ph, "https://x.example/fine.png", ph])
        rows = {"k1": {"status": "nsfw"}, "k2": {"status": "ok"}, "k3": {"status": "broken"}}
        with mock.patch("common.load_json", return_value=rows):
            self.assertEqual(nsfw_icon_keys(), {"k1"})


if __name__ == "__main__":
    unittest.main()
