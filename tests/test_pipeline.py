import json
import os
import re
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "scripts"))

import discover
import merge
from common import date_key, version_key
from sanitize import category, clean_app, clean_news, https, permissions, screenshots, skip_reason, validate

ICON = "https://example.com/icon.png"


def app(bid="com.example.app", version="1.0", date="2025-01-01", url=None, **extra):
    return {
        "name": "Example",
        "bundleIdentifier": bid,
        "developerName": "Dev",
        "localizedDescription": "An app.",
        "iconURL": ICON,
        "versions": [
            {
                "version": version,
                "date": date,
                "size": 100,
                "downloadURL": url or f"https://example.com/{bid}-{version}.ipa",
            }
        ],
        **extra,
    }


def merged(*sources, dead=frozenset()):
    loaded = [
        (f"https://src{i}.example/apps.json", {"name": f"S{i}", "apps": apps}, "ok", 0)
        for i, apps in enumerate(sources)
    ]
    best, _, stats, news, _ = merge.pick(loaded, dead)
    return merge.build(best, news, merge.OUTPUTS["source.json"], stats)


class VersionOrdering(unittest.TestCase):
    def test_version_key(self):
        self.assertGreater(version_key("1.10.0"), version_key("1.9.9"))
        self.assertGreater(version_key("v2.0 (45)"), version_key("2.0 (44)"))
        self.assertEqual(version_key("Latest"), ())

    def test_date_key_formats(self):
        self.assertEqual(date_key("2024-3-5"), "2024-03-05T00:00")
        self.assertEqual(date_key("2024-03-05T10:20:30Z"), "2024-03-05T10:20:30")
        self.assertEqual(date_key("March 5"), "")

    def test_apps_with_only_dead_links_are_recorded_as_gone(self):
        def src(url, link):
            app = {
                "name": "Lost App",
                "bundleIdentifier": "com.lost.app",
                "developerName": "Dev",
                "iconURL": "https://x.io/i.png",
                "versions": [{"version": "1.0", "date": "2026-01-01", "downloadURL": link, "size": 10}],
            }
            return url, {"name": "S", "apps": [app]}, "ok", 0

        dead = {"https://dead.io/x.ipa"}
        gone = {}
        best, *_ = merge.pick([src("a", "https://dead.io/x.ipa")], dead, gone)
        self.assertNotIn("com.lost.app", best)
        self.assertEqual(gone["com.lost.app"]["n"], "Lost App")
        gone = {}
        best, *_ = merge.pick(
            [src("a", "https://dead.io/x.ipa"), src("b", "https://ok.io/x.ipa")], dead, gone
        )
        self.assertIn("com.lost.app", best)  # a working copy elsewhere wins
        self.assertEqual(gone, {})

    def test_placeholder_dates_get_a_real_one(self):
        import sanitize
        from common import date_from_url, plausible_day

        self.assertFalse(plausible_day("2000-01-01"))
        self.assertFalse(plausible_day("1970-01-01"))
        self.assertFalse(plausible_day("2999-01-01"))
        self.assertTrue(plausible_day("2024-05-01T10:00:00Z"))
        self.assertEqual(date_from_url("https://x.io/AR.Translator._3.10_1737138371.ipa"), "2025-01-17")
        self.assertIsNone(date_from_url("https://x.io/App_v4_14_0.ipa"))

        sanitize.KNOWN_DATES = {
            "https://x.io/b.ipa": {"modified": "2024-03-02"},
            "https://x.io/c.ipa": {"seen": "2026-10-01"},
        }
        sanitize.UNDATED.clear()
        try:
            v = {"version": "1", "downloadURL": "https://x.io/a_1737138371.ipa", "date": "1970-01-01"}
            self.assertEqual(sanitize.clean_version(v)["date"], "2025-01-17")  # timestamp in the link
            v = {"version": "1", "downloadURL": "https://x.io/b.ipa", "date": "2000-01-01"}
            self.assertEqual(sanitize.clean_version(v)["date"], "2024-03-02")  # file's upload day
            v = {"version": "1", "downloadURL": "https://x.io/c.ipa", "date": "2000-01-01"}
            self.assertEqual(sanitize.clean_version(v)["date"], "2026-10-01")  # first seen, flagged
            self.assertEqual(sanitize.UNDATED, {"https://x.io/c.ipa"})
            v = {"version": "1", "downloadURL": "https://x.io/d.ipa", "date": "2023-06-01"}
            self.assertEqual(sanitize.clean_version(v)["date"], "2023-06-01")  # real dates untouched
        finally:
            sanitize.KNOWN_DATES = {}
            sanitize.UNDATED.clear()
            sanitize.REDATED.clear()

    def test_upload_day_from_last_modified(self):
        import check_links

        self.assertEqual(
            check_links.upload_day({"Last-Modified": "Wed, 12 Mar 2025 08:00:00 GMT"}), "2025-03-12"
        )
        self.assertIsNone(check_links.upload_day({}))

    def test_every_app_gets_a_real_subtitle(self):
        from sanitize import make_subtitle

        desc = (
            "from @riftysIPAlibrary |\n----------------\n📱 Lake: Coloring Book for Adults\n🆔 Bundle ID: x"
        )
        self.assertEqual(make_subtitle(desc, "Lake", "lifestyle", "Dev"), "Lake: Coloring Book for Adults")
        self.assertEqual(
            make_subtitle("Watch anime anywhere. Free!", "X", "entertainment", "Dev"), "Watch anime anywhere."
        )
        self.assertEqual(make_subtitle("", "AAI", "games", "Unknown developer"), "Game")
        self.assertEqual(make_subtitle("AAI", "AAI", "utilities", "Acme"), "Utility by Acme")

    def test_dead_icons_are_replaced(self):
        best = {
            "a": (0, {"iconURL": "https://dead.io/i.png"}, "s1"),
            "b": (0, {"iconURL": "https://dead.io/j.png"}, "s1"),
        }
        icons = {"a": ["https://dead.io/i.png", "https://ok.io/i.png"], "b": ["https://dead.io/j.png"]}
        dead = {"https://dead.io/i.png", "https://dead.io/j.png"}
        self.assertEqual(merge.fix_icons(best, icons, dead), 2)
        self.assertEqual(best["a"][1]["iconURL"], "https://ok.io/i.png")  # another source's icon
        self.assertEqual(best["b"][1]["iconURL"], merge.PLACEHOLDER_ICON)

    def test_links_ending_on_plain_http_count_as_dead(self):
        from unittest import mock

        import check_links

        class Resp:
            def __init__(self, url):
                self.url = url
                self.headers = {}

            def geturl(self):
                return self.url

            def read(self, n):
                return b"x"

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        with mock.patch.object(
            check_links.urllib.request, "urlopen", lambda req, timeout: Resp("http://cdn.io/a.png")
        ):
            self.assertEqual(check_links.status("https://cdn.io/a.png"), "dead")
        with mock.patch.object(
            check_links.urllib.request, "urlopen", lambda req, timeout: Resp("https://cdn.io/a.png")
        ):
            self.assertEqual(check_links.status("https://cdn.io/a.png"), "alive")

        def page(req, timeout):  # an error or landing page instead of the file
            r = Resp("https://host.io/404")
            r.headers = {"Content-Type": "text/html; charset=utf-8"}
            return r

        with mock.patch.object(check_links.urllib.request, "urlopen", page):
            self.assertEqual(check_links.status("https://host.io/download/1"), "dead")

    def test_letters_outside_ascii_are_escaped_and_never_count_against_the_host(self):
        from unittest import mock

        import check_links

        asked = []

        def urlopen(req, timeout):
            asked.append(req.full_url)
            raise UnicodeEncodeError("ascii", "é", 0, 1, "ordinal not in range")

        with mock.patch.object(check_links.urllib.request, "urlopen", urlopen):
            url = "https://host.io/a%20b/é–1.jpg?v=é&n=1"
            results = {url: check_links.check(url)[1]}
        self.assertEqual(asked[0], "https://host.io/a%20b/%C3%A9%E2%80%931.jpg?v=%C3%A9&n=1")
        self.assertEqual(results[url], "unknown")
        self.assertEqual(check_links.silent_hosts(results), set())

    def answer(self, head, get):
        """check_links.check for a host whose HEAD and GET raise these errors"""
        from unittest import mock

        import check_links

        def urlopen(req, timeout):
            raise head if req.get_method() == "HEAD" else get

        with mock.patch.object(check_links.urllib.request, "urlopen", urlopen):
            return check_links.check("https://host.io/a.ipa")[1], check_links.REASONS.get(
                "https://host.io/a.ipa"
            )

    def test_only_the_get_decides_when_a_host_mishandles_head(self):
        from urllib.error import HTTPError

        def http(code):
            return HTTPError("https://host.io/a.ipa", code, "", {}, None)

        for head in (400, 403, 404, 429, 500):
            self.assertEqual(self.answer(http(head), http(404)), ("dead", None), head)
        self.assertEqual(self.answer(http(404), http(403)), ("unknown", "HTTP 403"))
        self.assertEqual(self.answer(http(500), http(522)), ("unknown", "down: HTTP 522"))

    def test_a_host_that_no_longer_exists_is_dead(self):
        import socket
        from urllib.error import URLError

        gone = URLError(socket.gaierror(socket.EAI_NONAME, "Name or service not known"))
        self.assertEqual(self.answer(gone, gone), ("dead", None))
        # the machine's own DNS failing must not empty the store
        broken = URLError(socket.gaierror(socket.EAI_AGAIN, "Temporary failure in name resolution"))
        self.assertEqual(self.answer(broken, broken), ("unknown", "DNS lookup failed"))

    def test_icons_are_hosted_by_accretion(self):
        import io
        import tempfile
        from unittest import mock

        try:
            from PIL import Image
        except ImportError:
            self.skipTest("Pillow not installed")
        import icons

        png = io.BytesIO()
        Image.new("RGBA", (512, 400), (200, 30, 30, 128)).save(png, "PNG")
        jpeg = icons.shrink(png.getvalue())
        with Image.open(io.BytesIO(jpeg)) as im:
            self.assertEqual((im.format, im.size), ("JPEG", (180, 180)))

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(icons, "DIR", tmp):
            answers = {
                "https://a.io/ok.png": ("ok", jpeg),
                "https://a.io/gone.png": ("gone", None),
                "https://a.io/flaky.png": ("error", None),
            }
            with mock.patch.object(icons, "fetch", lambda url: answers[url]):
                self.assertEqual(
                    icons.mirror("https://a.io/ok.png")[1], icons.mirror_url(icons.key("https://a.io/ok.png"))
                )
                self.assertEqual(icons.mirror("https://a.io/gone.png")[1], icons.PLACEHOLDER_ICON)
                self.assertIsNone(icons.mirror("https://a.io/flaky.png")[1])  # keep the original link
            with mock.patch.object(
                icons, "fetch", lambda url: self.fail("cached icons are not fetched again")
            ):
                self.assertTrue(icons.mirror("https://a.io/ok.png")[1].startswith(icons.SITE + "/icons/"))

    def test_fallback_links_are_checked_before_publishing(self):
        def src(url, link, version):
            app = {
                "name": "App",
                "bundleIdentifier": "com.x.app",
                "developerName": "Dev",
                "iconURL": "https://x.io/i.png",
                "versions": [{"version": version, "date": "2026-01-01", "downloadURL": link, "size": 1}],
            }
            return url, {"name": "S", "apps": [app]}, "ok", 0

        # hand-picked source first (Core); its new copy was never checked and is dead
        loaded = [src("core", "https://gone.io/new.ipa", "2.0"), src("other", "https://ok.io/old.ipa", "1.0")]
        checked = {"https://ok.io/old.ipa": "alive"}
        asked = []

        def check_many(urls):
            asked.append(set(urls))
            return {u: "dead" if "gone.io" in u else "alive" for u in urls}

        dead, links = set(), {}
        full, core, _, _ = merge.pick_checked(loaded, 1, dead, checked, check_many, links)
        self.assertEqual(asked[0], {"https://gone.io/new.ipa"})  # only the unchecked link
        self.assertEqual(full[0]["com.x.app"][1]["versions"][0]["downloadURL"], "https://ok.io/old.ipa")
        self.assertNotIn("com.x.app", core[0])  # no working hand-picked copy: out of Core
        self.assertIn("https://gone.io/new.ipa", links)  # retested on later builds
        full, core, _, _ = merge.pick_checked(loaded, 1, set(), None, check_many, {})
        self.assertEqual(len(asked), 1)  # no link check this build: nothing extra tested

        # dead links found in the last allowed round are still left out
        asked.clear()
        fresh = {"https://ok.io/old.ipa": "alive"}
        full, core, _, _ = merge.pick_checked(loaded, 1, set(), fresh, check_many, {}, rounds=1)
        self.assertNotIn("com.x.app", core[0])
        self.assertEqual(full[0]["com.x.app"][1]["versions"][0]["downloadURL"], "https://ok.io/old.ipa")

    def test_versions_of_reads_legacy_and_v2(self):
        raw = {
            "version": "1.0",
            "versionDate": "2024-01-01",
            "downloadURL": "https://a/1.ipa",
            "versions": [{"version": "2.0", "date": "2025-01-01", "downloadURL": "https://a/2.ipa"}],
        }
        self.assertEqual([v["version"] for v in merge.versions_of(raw)], ["2.0", "1.0"])

    def test_dead_links_are_skipped(self):
        raw = app(version="2.0")
        raw["versions"].append({"version": "1.0", "date": "2024-01-01", "downloadURL": "https://a/1.ipa"})
        dead = {raw["versions"][0]["downloadURL"]}
        self.assertEqual([v["version"] for v in merge.versions_of(raw, dead)], ["1.0"])


class Merging(unittest.TestCase):
    def test_highest_version_wins(self):
        out = merged([app(version="1.0")], [app(version="1.2")], [app(version="1.1")])
        self.assertEqual(out["apps"][0]["version"], "1.2")
        self.assertEqual(validate(out), [])

    def test_tie_goes_to_newer_date_then_first_source(self):
        out = merged([app(date="2025-01-01")], [app(date="2025-02-01", url="https://b/x.ipa")])
        self.assertEqual(out["apps"][0]["downloadURL"], "https://b/x.ipa")
        out = merged([app(url="https://a/x.ipa")], [app(url="https://b/x.ipa")])
        self.assertEqual(out["apps"][0]["downloadURL"], "https://a/x.ipa")

    def test_one_entry_per_bundle_id(self):
        out = merged([app(), app(bid="com.other")], [app(), app(bid="com.third")])
        self.assertEqual([a["bundleIdentifier"] for a in out["apps"]].count("com.example.app"), 1)
        self.assertEqual(len(out["apps"]), 3)

    def test_accretion_ids_only_from_accretion_sources(self):
        owner = merge.RESERVED["io.github.getaccretion."]
        self.assertTrue(
            merge.reserved_by_other("io.github.getaccretion.Accretion", "https://evil.example/s.json")
        )
        self.assertFalse(merge.reserved_by_other("io.github.getaccretion.Accretion", owner))
        self.assertTrue(merge.reserved_by_other("io.github.accretionmods.x", owner))
        self.assertFalse(merge.reserved_by_other("com.example.app", "https://evil.example/s.json"))

    def test_featured_apps_exist(self):
        out = merged([app(bid=f"com.app{i}", date=f"2025-01-{i + 1:02d}") for i in range(15)])
        self.assertEqual(len(out["featuredApps"]), merge.MAX_FEATURED)
        self.assertEqual(out["featuredApps"][0], "com.app14")
        self.assertEqual(validate(out), [])


class Sanitizing(unittest.TestCase):
    def test_https_only(self):
        self.assertIsNone(https("http://example.com/a.ipa"))
        self.assertIsNone(https("ftp://example.com/a.ipa"))
        self.assertEqual(https(" https://example.com/a.ipa "), "https://example.com/a.ipa")

    def test_rejects_unusable_apps(self):
        self.assertIsNone(clean_app(app(), []))
        self.assertIsNone(clean_app(app(iconURL="http://x/icon.png"), app()["versions"]))
        self.assertIsNone(clean_app(app(bid="bad id"), app()["versions"]))
        bad_date = [{**app()["versions"][0], "date": "soon"}]
        self.assertIsNone(clean_app(app(), bad_date))

    def test_fills_and_normalises_fields(self):
        raw = app(category="Emulators", tintColor="#ff00aa", developerName="")
        raw["versions"][0]["size"] = "2048"
        out = clean_app(raw, raw["versions"])
        self.assertEqual(out["category"], "games")
        self.assertEqual(out["tintColor"], "FF00AA")
        self.assertEqual(out["developerName"], "Unknown developer")
        self.assertEqual(out["size"], 2048)
        self.assertEqual(out["downloadURL"], out["versions"][0]["downloadURL"])

    def test_category_guessed_when_missing(self):
        self.assertEqual(category(None, "YouTube Plus com.google.ios.youtube"), "photo-video")
        self.assertEqual(category("", "Delta emulator"), "games")
        self.assertEqual(category(None, "TrollStore helper"), "developer")
        self.assertEqual(category("social", "game"), "social")  # a real category always wins
        self.assertEqual(category(None, "Mainspring IPA MOD"), "other")

    def test_unknown_category(self):
        self.assertEqual(category("Weird Stuff"), "other")
        self.assertEqual(category("photo-video"), "photo-video")

    def test_news_never_notifies(self):
        item = clean_news({"title": "Hi", "identifier": "n1", "date": "2025-01-01", "notify": True}, set())
        self.assertFalse(item["notify"])
        self.assertIsNone(clean_news({"title": "No id", "date": "2025-01-01"}, set()))

    def test_validate_catches_problems(self):
        out = merged([app()])
        out["apps"].append(dict(out["apps"][0]))
        out["apps"][0] = {**out["apps"][0], "category": "nope"}
        errors = validate(out)
        self.assertTrue(any("duplicate" in e for e in errors))
        self.assertTrue(any("category" in e for e in errors))


class LinkChecks(unittest.TestCase):
    def test_grace_periods(self):
        import check_links

        self.assertEqual(check_links.dead_after({"fails": 1}), check_links.DEAD_AFTER)
        self.assertEqual(check_links.dead_after({"host_wide": True}), check_links.DEAD_AFTER_HOST_WIDE)
        self.assertGreater(check_links.DEAD_AFTER_HOST_WIDE, check_links.DEAD_AFTER)

    def run_check(self, source_urls, state, results, dead_hosts=(), curated=None):
        import tempfile
        from unittest import mock

        import check_links

        source = {"apps": [{"versions": [{"downloadURL": u} for u in source_urls]}]}
        files = {"source.json": source, "dead_links.json": state}
        if curated is not None:
            files["curated.json"] = curated
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.multiple(
                check_links,
                load_json=lambda name, default: files.get(name, default),
                read_list=lambda name: list(dead_hosts) if name == "dead_hosts.txt" else [],
                path=lambda name: os.path.join(tmp, name),
                check=lambda url: (url, results[url]),
            ),
        ):
            check_links.main()
            with open(os.path.join(tmp, "dead_links.json")) as f:
                return json.load(f)

    def test_dropped_links_are_retested_until_they_work(self):
        old = {"fails": 3, "first": "2026-10-01", "last": "2026-10-09"}
        state = {"https://a.io/back.ipa": old, "https://a.io/still.ipa": old, "https://a.io/flaky.ipa": old}
        out = self.run_check(
            ["https://a.io/ok.ipa"],  # dropped links are no longer in source.json, still retested
            state,
            {
                "https://a.io/ok.ipa": "alive",
                "https://a.io/back.ipa": "alive",
                "https://a.io/still.ipa": "dead",
                "https://a.io/flaky.ipa": "unknown",
            },
        )
        self.assertNotIn("https://a.io/back.ipa", out)  # works again: reinstated on this build
        self.assertEqual(out["https://a.io/still.ipa"]["fails"], 4)  # still broken: kept, retried
        self.assertEqual(out["https://a.io/flaky.ipa"], old)  # no clear answer: unchanged

    def test_confirmed_dead_hosts_need_a_real_file_to_come_back(self):
        urls = ["https://gone.io/a.ipa", "https://gone.io/b.ipa", "https://ok.io/c.ipa"]
        res = {
            "https://gone.io/a.ipa": "unknown",
            "https://gone.io/b.ipa": "alive",
            "https://ok.io/c.ipa": "unknown",
        }
        out = self.run_check(urls, {}, res, dead_hosts=["gone.io"])
        self.assertIn("https://gone.io/a.ipa", out)  # no clear answer from a confirmed-dead host
        self.assertNotIn("https://gone.io/b.ipa", out)  # a real file again: reinstated
        self.assertNotIn("https://ok.io/c.ipa", out)  # elsewhere, no clear answer changes nothing

    def test_a_host_that_is_down_is_dropped_after_two_days(self):
        from unittest import mock

        import check_links

        urls = [
            "https://down.io/a.ipa",
            "https://down.io/b.ipa",
            "https://picky.io/c.ipa",
            "https://mixed.io/d.ipa",
        ]
        res = {**dict.fromkeys(urls, "unknown"), "https://mixed.io/e.ipa": "alive"}
        why = {
            "https://down.io/a.ipa": "down: HTTP 522",
            "https://down.io/b.ipa": "down: TimeoutError",
            "https://picky.io/c.ipa": "HTTP 403",  # refuses the check, may well work for people
            "https://mixed.io/d.ipa": "down: HTTP 500",  # the host itself works
        }
        state = {}
        with mock.patch.dict(check_links.REASONS, why, clear=True):
            for _ in range(check_links.DEAD_AFTER_SILENT):
                self.assertFalse(any(v["fails"] >= check_links.dead_after(v) for v in state.values()))
                state = self.run_check([*urls, "https://mixed.io/e.ipa"], state, res)
            self.assertEqual(sorted(state), ["https://down.io/a.ipa", "https://down.io/b.ipa"])
            self.assertTrue(all(v["fails"] >= check_links.dead_after(v) for v in state.values()))
            # one link answers again: that one is back, and the rest start over
            res["https://down.io/a.ipa"] = "alive"
            self.assertEqual(self.run_check([*urls, "https://mixed.io/e.ipa"], state, res), {})

    def test_core_list_links_and_icons_are_checked_too(self):
        core = {
            "apps": [
                {
                    "iconURL": "https://gone.io/icon.png",
                    "versions": [{"downloadURL": "https://gone.io/a.ipa"}],
                }
            ]
        }
        out = self.run_check(
            ["https://ok.io/x.ipa"],
            {},
            {
                "https://ok.io/x.ipa": "alive",
                "https://gone.io/icon.png": "dead",
                "https://gone.io/a.ipa": "dead",
            },
            curated=core,
        )
        self.assertIn("https://gone.io/icon.png", out)
        self.assertIn("https://gone.io/a.ipa", out)

    def test_confirmed_dead_hosts_skip_the_host_wide_grace(self):
        urls = [f"https://{h}/{i}.ipa" for h in ("down.io", "gone.io") for i in range(60)]
        out = self.run_check(urls, {}, dict.fromkeys(urls, "dead"), dead_hosts=["Gone.io"])
        self.assertTrue(out["https://down.io/0.ipa"]["host_wide"])  # one more check first
        self.assertFalse(out["https://gone.io/0.ipa"]["host_wide"])  # confirmed: dropped now


class Growth(unittest.TestCase):
    def test_timeline_from_first_release_dates(self):
        import datetime as dt

        now = dt.datetime(2026, 10, 10, tzinfo=dt.timezone.utc)
        firsts = {
            "a": "2020-01-01T00:00",
            "b": "2026-03-05T00:00",
            "c": "2026-10-01T00:00",
            "d": "2030-01-01T00:00",
        }
        out = merge.timeline(now, firsts)
        self.assertEqual(len(out["timeline"]), 24)
        self.assertEqual(out["timeline"][0], {"month": "2024-11", "apps": 1})
        self.assertEqual(out["timeline"][-1], {"month": "2026-10", "apps": 4})  # future date counts as today
        self.assertEqual(out["new_30d"], 2)
        self.assertEqual(out["new_12m"], 3)

    def test_earliest_date_across_sources(self):
        old = app(version="1.0", date="2021-05-01")
        new = app(version="2.0", date="2025-05-01")
        loaded = [
            ("https://a/x.json", {"name": "A", "apps": [new]}, "ok", 0),
            ("https://b/x.json", {"name": "B", "apps": [old]}, "ok", 0),
        ]
        _, _, _, _, firsts = merge.pick(loaded, frozenset())
        self.assertEqual(firsts["com.example.app"][:10], "2021-05-01")

    def test_placeholder_dates_are_not_first_dates(self):
        real = app(version="2.0", date="2025-05-01")
        fake = app(version="1.0", date="2000-01-01", url="https://example.com/no-stamp-1.0.ipa")
        only_fake = app(bid="com.example.other", date="2000-01-01", url="https://example.com/other.ipa")
        loaded = [("https://a/x.json", {"name": "A", "apps": [real, fake, only_fake]}, "ok", 0)]
        _, _, _, _, firsts = merge.pick(loaded, frozenset())
        self.assertEqual(firsts["com.example.app"][:10], "2025-05-01")
        self.assertNotIn("com.example.other", firsts)

    def test_first_listed_keeps_known_days(self):
        best = {"a": None, "b": None}
        out = merge.first_listed(best, {"a": "2026-10-12", "gone": "2026-10-11"}, day="2026-10-20")
        self.assertEqual(out, {"a": "2026-10-12", "b": "2026-10-20", "gone": "2026-10-11"})

    def test_first_dates(self):
        opened = merge.STORE_OPENED
        firsts = {"old": "2021-05-01T00:00", "fresh": "2026-10-19T00:00", "relisted": "2026-10-15"}
        listed = {
            "old": opened,
            "fresh": "2026-10-18",
            "relisted": opened,
            "bare": opened,
            "late": "2026-10-16",
        }
        out, unknown = merge.first_dates(firsts, listed)
        self.assertEqual(out["old"], "2021-05-01")  # a real release date older than the store
        self.assertEqual(out["fresh"], "2026-10-18")  # listed before its oldest listed version
        self.assertEqual(out["late"], "2026-10-16")  # source lists only the newest version
        self.assertEqual(out["relisted"], opened)
        self.assertEqual(out["bare"], opened)
        self.assertEqual(unknown, {"relisted", "bare"})  # age unknown: not shown as new


class Cards(unittest.TestCase):
    def test_cards_are_valid_svg(self):
        import xml.etree.ElementTree as ET

        import card

        out = merged(
            [app(bid=f"com.app{i}", date=f"2025-01-{i + 1:02d}", category="games") for i in range(9)]
        )
        m = {
            "apps": 9,
            "curated_apps": 9,
            "sources": 1,
            "sources_total": 2,
            "sources_failed": 1,
            "sources_discovered": 1,
            "listings": 12,
            "duplicates": 3,
            "rejected": 1,
            "dead_links_removed": 0,
            "updated_7d": 2,
            "updated_30d": 5,
            "size_mb": 0.1,
            "curated_size_mb": 0.1,
            "updated": "2025-01-10 00:00 UTC",
            "categories": {"games": 9},
            "recent": [{"name": "A <&> B", "version": "1.0", "date": "2025-01-09"}],
        }
        for history in ([], [{"date": "2025-01-01", "apps": 5}, {"date": "2025-01-02", "apps": 9}]):
            for theme in card.THEMES.values():
                ET.fromstring(card.stats_card(m, history, theme))
                ET.fromstring(card.recent_card(m, theme))
        self.assertTrue(out["apps"])


class AltStoreSpec(unittest.TestCase):
    """Rules from https://faq.altstore.io/developers/make-a-source"""

    def test_source_level_fields(self):
        out = merged([app(bid=f"com.app{i}") for i in range(8)])
        self.assertIs(out["nsfw"], False)
        self.assertEqual(len(out["featuredApps"]), 5)
        self.assertEqual(validate(out), [])

    def test_nsfw_inherited_from_sources(self):
        loaded = [("https://a/x.json", {"name": "A", "nsfw": True, "apps": [app()]}, "ok", 0)]
        best, _, stats, news, _ = merge.pick(loaded, frozenset())
        self.assertIs(merge.build(best, news, merge.OUTPUTS["source.json"], stats)["nsfw"], True)

    def test_patreon_and_pal_apps_are_excluded(self):
        self.assertEqual(skip_reason(app(patreon={"pledge": 3})), "patreon")
        self.assertEqual(skip_reason(app(marketplaceID="123")), "pal")
        pal = app(url="https://x.example/app/manifest.json")
        self.assertEqual(skip_reason(pal), "pal")
        self.assertIsNone(skip_reason(app()))
        out = merged([app(bid="com.paid", patreon={}), app(bid="com.free")])
        self.assertEqual([a["bundleIdentifier"] for a in out["apps"]], ["com.free"])

    def test_screenshots_current_format(self):
        shots = screenshots(
            {
                "screenshots": {
                    "iphone": [
                        "https://x/1.png",
                        {"imageURL": "https://x/2.png", "width": 2556, "height": 1179},
                    ],
                    "ipad": [
                        {"imageURL": "https://x/3.png"},
                        {"imageURL": "https://x/4.png", "width": 1, "height": 2},
                    ],
                }
            }
        )
        self.assertEqual(shots["iphone"][0], "https://x/1.png")
        self.assertEqual(shots["ipad"], [{"imageURL": "https://x/4.png", "width": 1, "height": 2}])
        self.assertEqual(
            screenshots({"screenshotURLs": ["https://x/a.png", "http://x/b.png"]}), ["https://x/a.png"]
        )
        out = clean_app(app(screenshots=["https://x/1.png"]), app()["versions"])
        self.assertEqual(out["screenshots"], ["https://x/1.png"])
        self.assertEqual(out["screenshotURLs"], ["https://x/1.png"])

    def test_permissions_are_cleaned_not_guessed(self):
        self.assertEqual(
            permissions(
                {"entitlements": ["b", "a", 3], "privacy": {"NSCameraUsageDescription": "cam", "x": 1}}
            ),
            {"entitlements": ["a", "b"], "privacy": {"NSCameraUsageDescription": "cam"}},
        )
        self.assertEqual(
            permissions({"privacy": [{"name": "NSMicrophoneUsageDescription", "usageDescription": "mic"}]}),
            {"privacy": {"NSMicrophoneUsageDescription": "mic"}},
        )
        self.assertIsNone(permissions([{"type": "photos"}]))  # legacy 1.x list: dropped

    def test_news_caption_required(self):
        item = clean_news({"title": "Hi", "identifier": "n1", "date": "2025-01-01"}, set())
        self.assertEqual(item["caption"], "Hi")


class WebStore(unittest.TestCase):
    def test_shard_hash_matches_the_browser(self):
        import importlib.util

        # scripts/site.py shares its name with the stdlib "site" module, so load it by path
        spec = importlib.util.spec_from_file_location(
            "store_site", os.path.join(os.path.dirname(__file__), "..", "scripts", "site.py")
        )
        store = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(store)
        # Known FNV-1a 32-bit value; site/app.js implements the same function.
        self.assertEqual(store.fnv1a("a"), 0xE40C292C)
        self.assertLess(store.shard_of("com.example.app"), store.SHARDS)

    def test_subtitles_are_cut_at_a_word(self):
        import importlib.util

        spec = importlib.util.spec_from_file_location(
            "store_site", os.path.join(os.path.dirname(__file__), "..", "scripts", "site.py")
        )
        store = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(store)
        self.assertEqual(store.clip("Short one", 90), "Short one")
        long = "Control and manage a Commodore 64 from your phone"
        self.assertEqual(store.clip(long, 30), "Control and manage a…")
        self.assertLessEqual(len(store.clip("word " * 40, 90)), 90)
        self.assertEqual(store.clip("Averyveryverylongsingleword", 10), "Averyvery…")


class SitemapTest(unittest.TestCase):
    def load_site(self):
        import importlib.util

        # scripts/site.py shares its name with the stdlib "site" module, so load it by path
        spec = importlib.util.spec_from_file_location(
            "store_site", os.path.join(os.path.dirname(__file__), "..", "scripts", "site.py")
        )
        store = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(store)
        return store

    def test_lists_the_store_and_every_app_page_with_robots(self):
        import tempfile
        import xml.etree.ElementTree as ET

        store = self.load_site()
        apps = [
            {
                "bundleIdentifier": "com.a.one",
                "versions": [{"date": "2025-01-02T10:00:00"}, {"date": "2026-03-04"}],
            },
            {"bundleIdentifier": "com.b&two", "versions": [{"date": "bad"}]},
            {"bundleIdentifier": "com.c.three", "versions": []},
        ]
        with tempfile.TemporaryDirectory() as out:
            store.sitemap("https://getaccretion.github.io/", apps, out)
            ns = {"s": "http://www.sitemaps.org/schemas/sitemap/0.9"}
            rows = ET.parse(os.path.join(out, "sitemap.xml")).getroot().findall("s:url", ns)
            urls = [r.find("s:loc", ns).text for r in rows]
            lastmod = {r.find("s:loc", ns).text: r.find("s:lastmod", ns) for r in rows}
            with open(os.path.join(out, "robots.txt")) as f:
                robots = f.read()
        self.assertEqual(
            urls,
            [
                "https://getaccretion.github.io/",
                "https://getaccretion.github.io/install-without-computer.html",
                "https://getaccretion.github.io/app/com.a.one/",
                "https://getaccretion.github.io/app/com.c.three/",
            ],  # com.b&two is not a safe page name, so it has no page
        )
        self.assertEqual(lastmod["https://getaccretion.github.io/app/com.a.one/"].text, "2026-03-04")
        self.assertIsNone(lastmod["https://getaccretion.github.io/app/com.c.three/"])
        self.assertEqual(
            robots, "User-agent: *\nAllow: /\nSitemap: https://getaccretion.github.io/sitemap.xml\n"
        )

    def test_splits_into_an_index_above_the_limit(self):
        import tempfile

        store = self.load_site()
        apps = [{"bundleIdentifier": f"com.a.app{i}", "versions": []} for i in range(5)]
        with tempfile.TemporaryDirectory() as out, mock.patch.object(store, "SITEMAP_LIMIT", 3):
            store.sitemap("https://x.example", apps, out)
            with open(os.path.join(out, "sitemap.xml")) as f:
                index = f.read()
            files = sorted(f for f in os.listdir(out) if f.startswith("sitemap-"))
        self.assertIn("<sitemapindex", index)
        self.assertEqual(files, ["sitemap-1.xml", "sitemap-2.xml", "sitemap-3.xml"])


class AppPages(unittest.TestCase):
    """Accretion's own apps get a full, crawlable page; every other app keeps the forwarding one."""

    load_site = SitemapTest.load_site

    @staticmethod
    def app(bid="io.github.accretionmods.radio", **over):
        a = {
            "bundleIdentifier": bid,
            "name": "Radio+",
            "developerName": "AccretionMods",
            "subtitle": "Internet radio",
            "localizedDescription": "First paragraph.\n\nSecond line one\nline two",
            "category": "entertainment",
            "iconURL": "https://getaccretion.app/icons/abc.jpg",
            "screenshots": ["https://example.com/1.png", "http://example.com/2.png"],
            "versions": [
                {
                    "version": "1.2",
                    "date": "2026-10-01T10:00:00",
                    "size": 2_500_000,
                    "minOSVersion": "15.0",
                    "localizedDescription": "Fixes",
                },
                {"version": "1.1", "date": "2026-09-01"},
            ],
        }
        a.update(over)
        return a

    @staticmethod
    def json_ld(page, kind="SoftwareApplication"):
        data = json.loads(
            re.search(r'<script type="application/ld\+json">(.*?)</script>', page, re.S).group(1)
        )
        return next(n for n in data["@graph"] if n["@type"] == kind)

    def test_app_page_breadcrumb_icon_alt_and_similar_apps(self):
        import tempfile

        store = self.load_site()
        apps = [
            self.app("com.a.one", name="One", category="games"),
            self.app("com.a.two", name="Two", category="games"),
            self.app("com.a.three", name="Three", category="games"),
            self.app("com.b.util", name="Util", category="nonsense"),  # listed under Other
        ]
        with tempfile.TemporaryDirectory() as out, mock.patch.object(store, "OUT", out):
            store.share_pages(
                apps, {}, {}, "https://getaccretion.app", (), {"com.a.one": ["com.b.util", "gone.x"]}
            )
            with open(os.path.join(out, "app", "com.a.one", "index.html"), encoding="utf-8") as f:
                page = f.read()
        self.assertIn('alt="One icon"', page)
        self.assertIn('<a href="https://getaccretion.app/apps/games/">Games</a> › One', page)
        crumbs = self.json_ld(page, "BreadcrumbList")["itemListElement"]
        self.assertEqual([c["name"] for c in crumbs], ["Accretion", "Games", "One"])
        self.assertEqual(self.json_ld(page)["name"], "One")
        similar = page.split("<h2>Similar apps</h2>")[1]
        # the AI's pick first (unknown ids dropped), then the same category, never itself
        self.assertLess(similar.index("/app/com.b.util/"), similar.index("/app/com.a.two/"))
        self.assertIn("/app/com.a.three/", similar)
        self.assertNotIn("/app/com.a.one/", similar)
        self.assertNotIn("gone.x", similar)

    def test_category_pages_paginate_and_go_in_the_sitemap(self):
        import tempfile

        store = self.load_site()
        apps = []
        for n in range(201):
            a = self.app(f"com.g.app{n}", name=f"Game {n}")
            a["category"] = "games"
            a["versions"][0]["date"] = f"2026-01-{1 + n % 28:02d}"
            apps.append(a)
        apps.append(self.app("com.o.x", name="Odd"))
        apps[-1]["category"] = "weird"
        with tempfile.TemporaryDirectory() as out, mock.patch.object(store, "OUT", out):
            entries = store.category_pages(apps, "https://getaccretion.app/")
            urls = [u for u, _ in entries]
            self.assertEqual(
                urls,
                [
                    "https://getaccretion.app/apps/",
                    "https://getaccretion.app/apps/games/",
                    "https://getaccretion.app/apps/games/2/",
                    "https://getaccretion.app/apps/other/",
                ],
            )

            def read(*rel):
                with open(os.path.join(out, *rel, "index.html"), encoding="utf-8") as f:
                    return f.read()

            first, second, hub = read("apps", "games"), read("apps", "games", "2"), read("apps")
            store.sitemap("https://getaccretion.app", apps, out=out, extra=entries)
            with open(os.path.join(out, "sitemap.xml"), encoding="utf-8") as f:
                smap = f.read()
        self.assertEqual(first.count('<li><a href="/app/'), 200)
        self.assertEqual(second.count('<li><a href="/app/'), 1)
        self.assertIn('<a href="/apps/games/2/">Older →</a>', first)
        self.assertIn('<a href="/apps/games/">← Newer</a>', second)
        self.assertIn('<link rel="canonical" href="https://getaccretion.app/apps/games/2/">', second)
        self.assertIn('<a href="/apps/games/">Games</a> <span class="muted">201</span>', hub)
        self.assertNotIn("<script src", first)
        for u in urls:
            self.assertIn(f"<loc>{u}</loc>", smap)

    def test_ezoic_switch_off_by_default_and_on_for_every_page(self):
        import tempfile

        store = self.load_site()
        with mock.patch.dict(os.environ, {"EZOIC": ""}):
            self.assertFalse(store.ezoic_on())
        with mock.patch.dict(os.environ, {"EZOIC": "1"}):
            self.assertTrue(store.ezoic_on())
        off = store.app_page_html(self.app(), {}, "https://getaccretion.app")
        self.assertNotIn("ezojs", off)
        self.assertIn("adsbygoogle", off)  # own page keeps AdSense while the switch is off
        for bid in ("io.github.accretionmods.radio", "com.example.other"):  # own and catalogue pages
            page = store.app_page_html(self.app(bid), {}, "https://getaccretion.app", (), None, True)
            self.assertNotIn("adsbygoogle.js?client", page)
            self.assertEqual(page.count('<div class="ezoicad"></div>'), 2)
            csp = page.index(store.EZOIC_CSP)
            self.assertLess(csp, page.index("gatekeeperconsent.com/min.js"))  # CSP first, then Ezoic
            self.assertLess(
                page.index("gatekeeperconsent.com/min.js"), page.index("ezojs.com/ezoic/sa.min.js")
            )
        self.assertIn("script-src 'self' https:", store.EZOIC_CSP)  # Ezoic's partners: any https host
        self.assertIn("object-src 'none'", store.EZOIC_CSP)
        self.assertNotIn("unsafe", store.ADS_CSP + store.PLAIN_CSP)  # pages without Ezoic stay strict
        self.assertEqual(store.public_config("u", "k", ezoic=True)["ezoic"], "1")
        self.assertNotIn("ezoic", store.public_config("u", "k"))
        apps = [self.app(f"com.g.a{n}", category="games") for n in range(3)]
        with tempfile.TemporaryDirectory() as out, mock.patch.object(store, "OUT", out):
            store.category_pages(apps, "https://getaccretion.app", ezoic=True)
            with open(os.path.join(out, "apps", "games", "index.html"), encoding="utf-8") as f:
                cat = f.read()
        self.assertEqual(cat.count('<div class="ezoicad"></div>'), 2)
        self.assertIn("ezojs.com", cat)

    def test_ezoic_header_mode_keeps_adsense_and_places_no_spots(self):
        store = self.load_site()
        with mock.patch.dict(os.environ, {"EZOIC": "header"}):
            self.assertEqual(store.ezoic_mode(), "header")
            self.assertFalse(store.ezoic_on())
        for bid in ("io.github.accretionmods.radio", "com.example.other"):
            page = store.app_page_html(self.app(bid), {}, "https://getaccretion.app", (), None, "header")
            self.assertIn("ezojs.com/ezoic/sa.min.js", page)
            self.assertIn(store.EZOIC_CSP, page)
            self.assertNotIn('class="ezoicad"', page)
            self.assertEqual(
                "adsbygoogle.js?client" in page, bid.startswith("io.github.")
            )  # AdSense as before
        with open(
            os.path.join(os.path.dirname(__file__), "..", "site", "install-without-computer.html"),
            encoding="utf-8",
        ) as f:
            guide = store.ezoic_static(f.read(), full=False)
        self.assertIn("ezojs.com/ezoic/sa.min.js", guide)
        self.assertIn("adsbygoogle.js?client", guide)
        self.assertNotIn('class="ezoicad"', guide)

    def test_ezoic_static_pages_and_ads_txt(self):
        store = self.load_site()
        root = os.path.join(os.path.dirname(__file__), "..", "site")

        def page(name):
            with open(os.path.join(root, name), encoding="utf-8") as f:
                return store.ezoic_static(f.read())

        guide, privacy, home = page("install-without-computer.html"), page("privacy.html"), page("index.html")
        for text in (guide, privacy, home):
            self.assertNotIn("adsbygoogle.js?client", text)
            self.assertEqual(text.count("Content-Security-Policy"), 1)
            self.assertLess(text.index(store.EZOIC_CSP), text.index("gatekeeperconsent.com/min.js"))
        self.assertIn('<div class="ezoicad"></div>\n</main>', guide)
        self.assertNotIn('class="ezoicad"', home)  # the store places its own spot (social.js)
        self.assertIn('id="ad-slot"', home)
        managed = "ezoic.ai, 1, DIRECT\ngoogle.com, pub-4500603236648893, DIRECT, f08c47fec0942fa0\n"
        ours = (
            "google.com, pub-4500603236648893, DIRECT, f08c47fec0942fa0\n"
            "google.com, pub-1352971207491342, DIRECT, f08c47fec0942fa0\n"
        )
        merged = store.merge_ads_txt(managed, ours)
        self.assertEqual(merged.count("pub-4500603236648893"), 1)
        self.assertIn("pub-1352971207491342", merged)
        self.assertTrue(merged.startswith("ezoic.ai, 1, DIRECT\n"))

    def test_home_page_has_canonical_and_absolute_share_image(self):
        with open(os.path.join(os.path.dirname(__file__), "..", "site", "index.html"), encoding="utf-8") as f:
            home = f.read()
        self.assertIn('<link rel="canonical" href="https://getaccretion.app/">', home)
        self.assertIn(
            '<meta property="og:image" content="https://getaccretion.app/assets/source-header.png">', home
        )
        self.assertIn('<a href="apps/games/">Games</a>', home)

    def test_own_app_page_has_content_and_no_redirect(self):
        store = self.load_site()
        page = store.app_page_html(self.app(), {"features": ["Presets"]}, "https://getaccretion.app/")
        self.assertIn(
            '<link rel="canonical" href="https://getaccretion.app/app/io.github.accretionmods.radio/">', page
        )
        self.assertIn('<h1 class="view-title">Radio+</h1>', page)
        self.assertNotIn('http-equiv="refresh"', page)
        self.assertNotIn("location.replace", page)
        self.assertIn("<p>First paragraph.</p><p>Second line one<br>line two</p>", page)
        self.assertIn("<li>Presets</li>", page)
        self.assertIn("<li><b>Size:</b> 2.5 MB</li>", page)
        ld = self.json_ld(page)
        self.assertEqual((ld["@type"], ld["softwareVersion"]), ("SoftwareApplication", "1.2"))
        self.assertEqual(ld["operatingSystem"], "iOS 15.0 or later")

    def test_escapes_text_and_drops_plain_http_images(self):
        store = self.load_site()
        page = store.app_page_html(
            self.app(name="A<b>", subtitle="</script><script>alert(1)</script>"), {}, "https://x.example"
        )
        self.assertNotIn("<script>alert", page)
        self.assertIn("A&lt;b&gt;", page)
        self.assertEqual(self.json_ld(page)["name"], "A<b>")
        self.assertIn('src="https://example.com/1.png"', page)
        self.assertNotIn("http://example.com/2.png", page)

    def test_every_app_gets_a_full_page_but_only_own_apps_load_ads(self):
        import tempfile

        store = self.load_site()
        apps = [self.app(), self.app("com.example.other", name="Other")]
        gone = {"com.example.gone": {"n": "Gone", "ic": "https://x.example/i.jpg"}}
        certs = [
            {"name": "Seller", "url": "https://s.example/", "app_url": "https://s.example/?n={name}&i={icon}"}
        ]
        with tempfile.TemporaryDirectory() as out, mock.patch.object(store, "OUT", out):
            store.share_pages(apps, gone, {}, "https://getaccretion.app", certs)

            def read(bid):
                with open(os.path.join(out, "app", bid, "index.html"), encoding="utf-8") as f:
                    return f.read()

            own, other, lost = (
                read("io.github.accretionmods.radio"),
                read("com.example.other"),
                read("com.example.gone"),
            )
        for page in (own, other):
            self.assertNotIn('http-equiv="refresh"', page)
            self.assertIn('<p class="cert-line">Need a signing certificate?', page)
        self.assertIn("adsbygoogle", own)
        root = os.path.join(os.path.dirname(__file__), "..", "site")
        with open(os.path.join(root, "ads.txt"), encoding="utf-8") as f:
            ads_txt = f.read()
        with open(os.path.join(root, "social.js"), encoding="utf-8") as f:
            social = f.read()
        for client in store.ADSENSE_CLIENTS:  # every account loads on own pages and is declared
            self.assertIn(f"?client={client}", own)
            self.assertIn(f"google.com, {client.removeprefix('ca-')}, DIRECT", ads_txt)
            self.assertIn(f'"{client}"', social)
        self.assertNotIn("adsbygoogle", other)
        self.assertNotIn("googlesyndication", other)  # its CSP allows no outside scripts either
        self.assertIn("offers", self.json_ld(own))
        self.assertNotIn("offers", self.json_ld(other))  # other sources' apps may be paid
        self.assertIn(
            "https://s.example/?n=Other&amp;i=https%3A%2F%2Fgetaccretion.app%2Ficons%2Fabc.jpg", other
        )
        self.assertIn('http-equiv="refresh"', lost)  # no working link: still forwards to closest matches

    def test_cert_url_falls_back_to_the_plain_https_link(self):
        store = self.load_site()
        self.assertEqual(store.cert_url({"url": "https://s.example/"}, "A", ""), "https://s.example/")
        self.assertEqual(store.cert_url({"url": "http://s.example/"}, "A", ""), "")
        self.assertEqual(store.cert_line([], "A", ""), "")


class SupabaseSetup(unittest.TestCase):
    """The setup script against a fake Management API."""

    def run_setup(self, projects, admin="", statuses=("COMING_UP", "ACTIVE_HEALTHY"), admin_rows=None):
        import importlib
        import tempfile
        from unittest import mock

        import supabase_setup as setup

        importlib.reload(setup)
        calls = []
        status_iter = iter(statuses)

        def fake_call(method, route, body=None, timeout=120):
            calls.append((method, route, body))
            if route == "/projects" and method == "GET":
                return projects
            if route == "/organizations":
                return [{"id": "org-1", "name": "Ben"}]
            if route == "/projects" and method == "POST":
                return {"id": "newref"}
            if route.endswith("/api-keys"):
                return [
                    {"name": "service_role", "api_key": "SECRET"},
                    {"name": "anon", "api_key": "anon-key"},
                ]
            if route.endswith("/database/query"):
                return admin_rows if "update public.profiles" in body["query"] else []
            if method == "GET" and route.startswith("/projects/"):
                return {"status": next(status_iter, "ACTIVE_HEALTHY")}
            return {}

        tmp = tempfile.mkdtemp()
        os.makedirs(os.path.join(tmp, "supabase"))
        with open(os.path.join(tmp, "supabase", "schema.sql"), "w") as f:
            f.write("select 1;")
        with (
            mock.patch.object(setup, "call", fake_call),
            mock.patch.object(setup, "TOKEN", "t"),
            mock.patch.object(setup, "SITE_URL", "https://x.github.io/accretion/"),
            mock.patch.object(setup, "ADMIN", admin),
            mock.patch.object(setup, "path", lambda n: os.path.join(tmp, n)),
            mock.patch.object(setup.time, "sleep", lambda s: None),
            mock.patch.object(setup, "check_public_api", lambda url, key: calls.append(("CHECK", url, key))),
        ):
            setup.main()
        with open(os.path.join(tmp, "supabase", "project.json")) as f:
            return calls, json.load(f)

    def test_creates_project_and_saves_public_settings(self):
        calls, saved = self.run_setup(projects=[])
        posted = next(c for c in calls if c[0] == "POST" and c[1] == "/projects")[2]
        self.assertEqual(posted["organization_id"], "org-1")
        self.assertGreaterEqual(len(posted["db_pass"]), 30)
        self.assertTrue(any(c[1] == "/projects/newref/database/query" for c in calls))
        auth = next(c for c in calls if c[1].endswith("/config/auth"))[2]
        self.assertEqual(auth["site_url"], "https://x.github.io/accretion/")
        self.assertEqual(
            saved, {"url": "https://newref.supabase.co", "anonKey": "anon-key"}
        )  # never the secret

    def test_reuses_existing_project_and_makes_admin(self):
        calls, saved = self.run_setup(
            projects=[{"id": "oldref", "name": "accretion"}],
            admin="ben_w",
            admin_rows=[{"username": "ben_w", "role": "admin"}],
        )
        self.assertFalse(any(c[0] == "POST" and c[1] == "/projects" for c in calls))
        self.assertEqual(saved["url"], "https://oldref.supabase.co")
        self.assertIn(("CHECK", "https://oldref.supabase.co", "anon-key"), calls)  # public read verified
        self.assertTrue(any(isinstance(c[2], dict) and "ben_w" in c[2].get("query", "") for c in calls))

    def test_rejects_unsafe_admin_name(self):
        with self.assertRaises(SystemExit):
            self.run_setup(projects=[{"id": "r", "name": "accretion"}], admin="x'; drop table posts;--")


class SignInProviders(unittest.TestCase):
    def env(self, **values):
        from unittest import mock

        keys = [
            "GOOGLE_CLIENT_ID",
            "GOOGLE_CLIENT_SECRET",
            "GH_OAUTH_CLIENT_ID",
            "GH_OAUTH_CLIENT_SECRET",
            "DISCORD_CLIENT_ID",
            "DISCORD_CLIENT_SECRET",
            "APPLE_SERVICES_ID",
            "APPLE_TEAM_ID",
            "APPLE_KEY_ID",
            "APPLE_PRIVATE_KEY",
            "APPLE_SECRET",
            "GOOGLE_KEYS",
            "GIT_KEYS",
            "DISCORD_KEYS",
            "SMTP",
            "SMTP_USER",
            "SMTP_PASS",
            "SMTP_HOST",
            "SMTP_PORT",
        ]
        clean = dict.fromkeys(keys, "")
        clean.update(values)
        return mock.patch.dict(os.environ, clean)

    def test_only_providers_with_keys_are_switched_on(self):
        import supabase_setup as setup

        with self.env(GOOGLE_CLIENT_ID="g-id", GOOGLE_CLIENT_SECRET="g-secret", DISCORD_CLIENT_ID="d-id"):
            out = setup.provider_settings()
        self.assertEqual(out["external_google_client_id"], "g-id")
        self.assertTrue(out["external_google_enabled"])
        self.assertNotIn("external_discord_enabled", out)  # secret missing
        self.assertNotIn("external_apple_enabled", out)

    def test_one_secret_can_hold_both_keys(self):
        from unittest import mock

        import supabase_setup as setup

        gid, gsec = "123-abc.apps.googleusercontent.com", "GOCSPX-a1_b2-c3"
        hid, hsec = "Ov23liAbCdEf12345678", "0123456789abcdef0123456789abcdef01234567"
        did, dsec = "1558396810000000000", "A" * 16 + "b-c_" * 4
        with self.env(
            GOOGLE_KEYS=f"{gsec}\n{gid}\n",  # reversed, two lines
            GIT_KEYS=f"Client ID: {hid}\nClient secret: {hsec}",  # labelled
            DISCORD_KEYS=f"{did} {dsec}",
        ):
            out = setup.provider_settings()
        self.assertEqual((out["external_google_client_id"], out["external_google_secret"]), (gid, gsec))
        self.assertEqual((out["external_github_client_id"], out["external_github_secret"]), (hid, hsec))
        self.assertEqual((out["external_discord_client_id"], out["external_discord_secret"]), (did, dsec))
        with (
            self.env(DISCORD_KEYS=dsec),  # only the secret saved: ID comes from providers.json
            mock.patch.object(setup, "public_client_ids", return_value={"discord": did}),
        ):
            self.assertEqual(setup.provider_settings()["external_discord_client_id"], did)
        with self.env(DISCORD_KEYS=did), mock.patch.object(setup, "public_client_ids", return_value={}):
            self.assertNotIn("external_discord_enabled", setup.provider_settings())  # only half

    def test_mail_account_from_one_secret(self):
        import supabase_setup as setup

        with self.env():
            self.assertEqual(setup.smtp_settings(), {})  # none set: built-in sender
        with self.env(SMTP="getaccretion@gmail.com\nabcd efgh ijkl mnop"):
            out = setup.smtp_settings()
        self.assertEqual(out["smtp_user"], "getaccretion@gmail.com")
        self.assertEqual(out["smtp_pass"], "abcdefghijklmnop")  # Gmail's spaces dropped
        self.assertEqual((out["smtp_host"], out["smtp_port"]), ("smtp.gmail.com", "465"))
        self.assertIn("{{ .ConfirmationURL }}", out["mailer_templates_confirmation_content"])
        self.assertEqual(out["mailer_subjects_recovery"], "Reset your Accretion password")
        with self.env(SMTP_USER="a@b.io", SMTP_PASS="p w", SMTP_HOST="smtp.b.io", SMTP_PORT="587"):
            out = setup.smtp_settings()
        self.assertEqual((out["smtp_pass"], out["smtp_host"], out["smtp_port"]), ("p w", "smtp.b.io", "587"))

    def test_popularity_counts_sources_and_web_picks(self):
        import importlib.util

        # scripts/site.py shares its name with the stdlib "site" module, so load it by path
        spec = importlib.util.spec_from_file_location(
            "store_site", os.path.join(os.path.dirname(__file__), "..", "scripts", "site.py")
        )
        store = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(store)
        carriers = {"com.spotify.client": 18, "x.y": 2}
        picks = {"com.spotify.client", "com.rileytestut.Delta"}
        self.assertEqual(store.popularity("com.spotify.client", carriers, picks), 18 + store.WEB_PICK)
        self.assertEqual(store.popularity("com.rileytestut.Delta", carriers, picks), store.WEB_PICK)
        self.assertEqual(store.popularity("x.y", carriers, picks), 2)
        self.assertEqual(store.popularity("nobody", carriers, picks), 0)

    def test_apple_secret_is_a_signed_jwt(self):
        try:
            import jwt
            from cryptography.hazmat.primitives import serialization
            from cryptography.hazmat.primitives.asymmetric import ec
        except ImportError:
            self.skipTest("pyjwt[crypto] not installed")
        import supabase_setup as setup

        key = ec.generate_private_key(ec.SECP256R1())
        pem = key.private_bytes(
            serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
        ).decode()
        with self.env(
            APPLE_SERVICES_ID="io.accretion.signin",
            APPLE_TEAM_ID="TEAM123",
            APPLE_KEY_ID="KEY123",
            APPLE_PRIVATE_KEY=pem,
        ):
            out = setup.provider_settings()
        token = out["external_apple_secret"]
        claims = jwt.decode(
            token, key.public_key(), algorithms=["ES256"], audience="https://appleid.apple.com"
        )
        self.assertEqual(claims["iss"], "TEAM123")
        self.assertEqual(claims["sub"], "io.accretion.signin")
        self.assertLessEqual(claims["exp"] - claims["iat"], 180 * 86400)  # Apple's 6-month limit
        self.assertEqual(jwt.get_unverified_header(token)["kid"], "KEY123")


class Discovery(unittest.TestCase):
    def test_clean_url(self):
        self.assertEqual(
            discover.clean_url("github.com/a/b/blob/main/x.json"),
            "https://raw.githubusercontent.com/a/b/main/x.json",
        )
        self.assertEqual(
            discover.clean_url("https://github.com/a/b/raw/refs/heads/main/x.json)."),
            "https://raw.githubusercontent.com/a/b/main/x.json",
        )

    def test_plausible(self):
        self.assertTrue(discover.plausible("https://example.com/apps.json"))
        self.assertFalse(discover.plausible("https://reddit.com/r/AltStore"))
        self.assertFalse(discover.plausible("https://example.com/logo.png"))
        self.assertFalse(discover.plausible("https://github.com/a/b"))

    def test_urls_in_markdown(self):
        text = "[A](example.com/a.json) and https://b.example/b.json, see <https://c.example/c.json>"
        self.assertEqual(
            discover.urls_in_text(text),
            {"https://example.com/a.json", "https://b.example/b.json", "https://c.example/c.json"},
        )

    def test_down_sources_are_kept_and_retried_until_they_work(self):
        import tempfile
        from unittest import mock

        ok = {"ok": True, "name": "Up", "apps": 3, "final_url": "u", "fingerprint": "f1", "size": 9}
        back = {**ok, "name": "Back", "final_url": "b", "fingerprint": "f2"}
        down = {"ok": False, "error": "HTTPError: 404"}
        long_ago = {"name": "Old", "apps": 5, "size": 1, "first_seen": "2025-01-01", "last_ok": "2025-01-02"}
        state = {
            "https://up.io/s.json": {**long_ago, "name": "Up"},
            "https://down.io/s.json": long_ago,  # down for months: still kept
            "https://back.io/s.json": {**long_ago, "down_since": "2026-01-01"},
        }
        results = {"https://up.io/s.json": ok, "https://down.io/s.json": down, "https://back.io/s.json": back}
        with (
            tempfile.TemporaryDirectory() as tmp,
            mock.patch.multiple(
                discover,
                load_json=lambda name, default: state if name == "discovered.json" else default,
                read_list=lambda name: [],
                from_pages=lambda: set(),
                from_github=lambda: set(),
                check=lambda url: (url, results[url]),
                path=lambda name: os.path.join(tmp, name),
                log=lambda *a: None,
            ),
        ):
            discover.main()
            with open(os.path.join(tmp, "discovered.json")) as f:
                out = json.load(f)
            with open(os.path.join(tmp, "discovered.txt")) as f:
                listed = f.read()
        self.assertIn("https://down.io/s.json", out)
        self.assertTrue(out["https://down.io/s.json"]["down_since"])
        self.assertIn("https://down.io/s.json", listed)  # merge keeps retrying it every build
        self.assertNotIn("down_since", out["https://back.io/s.json"])  # working again: reinstated
        self.assertEqual(out["https://back.io/s.json"]["name"], "Back")


if __name__ == "__main__":
    unittest.main()


class OwnTweaksTest(unittest.TestCase):
    def load_site(self):
        return SitemapTest.load_site(self)

    def test_own_tweaks_join_the_mods_without_a_download(self):
        store = self.load_site()
        tweaks = {
            "tweaks": [
                {
                    "id": "io.github.accretionmods.game-plus",
                    "name": "Game+",
                    "description": "Switches for Game.",
                    "targets": ["com.example.game"],
                    "version": "2.1.0",
                    "date": "2026-10-21",
                    "debURL": "https://github.com/AccretionMods/mods/releases/download/v2.1.0/GamePlus.dylib",
                    "projectURL": "https://github.com/AccretionMods/mods",
                    "author": "Accretion",
                },
                {"id": "me.someone.other", "name": "Other", "version": "1", "debURL": "https://x.test/o.deb"},
                {
                    "id": "io.github.accretionmods.no-link",
                    "name": "No link",
                    "version": "1",
                    "debURL": "http://x.test/a",
                },
            ]
        }
        apps = [
            {
                "bundleIdentifier": "com.example.game",
                "name": "Game",
                "category": "games",
                "iconURL": "https://x.test/g.png",
            }
        ]
        rows, details = store.own_tweaks(tweaks, apps, 3, "2026-10-22")
        self.assertEqual([r["i"] for r in rows], ["io.github.accretionmods.game-plus"])
        row, detail = rows[0], details[0]
        # the catalogue's copy of the game lends its category, not its icon (other people's branding)
        self.assertEqual((row["o"], row["tw"], row["c"], row["ic"]), (3, 1, "games", store.ACCRETION_ICON))
        self.assertEqual((row["t"], row["f"]), ("2026-10-21", "2026-10-21"))
        self.assertNotIn("u", row)
        self.assertEqual(detail["versions"][0]["url"], "")
        self.assertEqual(detail["tweak"]["game"], "Game")
        self.assertTrue(detail["tweak"]["deb"].endswith("GamePlus.dylib"))

    def test_undated_tweak_uses_today_and_is_marked(self):
        store = self.load_site()
        tweaks = {
            "tweaks": [
                {
                    "id": "io.github.accretionmods.x",
                    "name": "X",
                    "version": "1",
                    "debURL": "https://x.test/x.dylib",
                }
            ]
        }
        rows, details = store.own_tweaks(tweaks, [], 0, "2026-10-22")
        self.assertEqual((rows[0]["t"], rows[0]["u"], rows[0]["ic"]), ("2026-10-22", 1, store.ACCRETION_ICON))
        self.assertEqual(details[0]["tweak"]["game"], "")

    def test_own_tweak_uses_its_own_https_icon(self):
        store = self.load_site()
        entry = {
            "id": "io.github.accretionmods.x",
            "name": "X",
            "version": "1",
            "debURL": "https://x.test/x.dylib",
        }
        apps = [{"bundleIdentifier": "com.example.game", "iconURL": "https://x.test/copy.png"}]
        official = "https://x.test/official.jpg"
        cases = [(official, official), ("http://x.test/a.jpg", None)]
        for icon, want in cases:
            tweaks = {"tweaks": [dict(entry, targets=["com.example.game"], iconURL=icon)]}
            rows, _ = store.own_tweaks(tweaks, apps, 0, "2026-10-22")
            self.assertEqual(rows[0]["ic"], want or store.ACCRETION_ICON)
