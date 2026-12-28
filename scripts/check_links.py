"""Find download links and app icons in source.json that no longer work.

Runs with every build (every 6 hours). A link counts as dead only on a clear answer:
HTTP 404/410, a host that no longer exists, or a redirect to plain http (iOS refuses those
under App Transport Security). Timeouts, 403s and server errors are "no clear answer", because
they are often temporary or caused by bot protection. merge.py drops a
version as soon as its link is dead, and the app falls back to an older working version or
another source; a link that works again comes back on the next build.

A host that is down altogether (every one of its links times out, can't connect or gets a server
error) is given DEAD_AFTER_SILENT checks in a row, about two days, before its links are dropped.
The log lists the hosts that gave no clear answer and why, so a broken host can't go unnoticed.

A link that returns a web page (text/html) instead of a file counts as dead too: installers
can't use it, and it's usually an error page behind a redirect.

When nearly every link on one host fails at once, the host may just be briefly down, so
those links are marked host_wide and get one more check before they are dropped. Hosts in
dead_hosts.txt (confirmed broken by hand) get no extra check, and their links only count again
once the check gets a real file from them; "no clear answer" isn't enough there.

Dropped links are never forgotten: they stay in dead_links.json, are tested again on every
build, and the version is reinstated as soon as its link works.

`check_links.py --host <host>` only prints what the check gets from one host's published links.
"""

import argparse
import collections
import email.utils
import http.client
import json
import os
import socket
import string
import sys
import urllib.error
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor

from common import load_json, path, plausible_day, read_list, today

DEAD_AFTER = 1
DEAD_AFTER_HOST_WIDE = 2
DEAD_AFTER_SILENT = 8  # checks in a row without any answer from the whole host (four a day)
HOST_WIDE_MIN_LINKS = 50
HOST_WIDE_SHARE = 0.9
DEAD_STATUS = {404, 410}
# the name the download proxy asks with (workers/download-proxy/index.js): some hosts answer by name,
# so asking with another one says nothing about the downloads people get
DOWNLOAD_AGENT = "Accretion-Download/1.0"


def dead_after(entry):
    """Consecutive failed checks before a link is removed."""
    if entry.get("silent"):
        return DEAD_AFTER_SILENT
    return DEAD_AFTER_HOST_WIDE if entry.get("host_wide") else DEAD_AFTER


def host(url):
    return urllib.parse.urlsplit(url).netloc.lower()


def upload_day(headers):
    """The file's Last-Modified day, used to date versions whose source date is a placeholder."""
    try:
        return email.utils.parsedate_to_datetime(headers.get("Last-Modified")).date().isoformat()
    except (TypeError, ValueError, AttributeError):
        return None


LAST_MODIFIED = {}  # url -> upload day, filled while checking
REASONS = {}  # url -> why it got no clear answer, filled while checking
DOWN = "down: "  # reasons that mean the host itself didn't answer, not that it refused this check
NO_SUCH_HOST = {getattr(socket, n) for n in ("EAI_NONAME", "EAI_NODATA") if hasattr(socket, n)}


def unclear(url, reason):
    REASONS[url] = reason
    return "unknown"


def status(url):
    """'alive', 'dead' or 'unknown' for one download URL."""
    # urllib can't send letters like "é" in a path; phones and browsers write them as %C3%A9
    parts = urllib.parse.urlsplit(url)
    path_on = url.split(parts.netloc, 1)[-1]
    address = url.removesuffix(path_on) + urllib.parse.quote(path_on, safe=string.punctuation)
    for method, extra in (("HEAD", {}), ("GET", {"Range": "bytes=0-0"})):
        req = urllib.request.Request(address, method=method, headers={"User-Agent": DOWNLOAD_AGENT, **extra})
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                r.read(1)
                if r.geturl().lower().startswith("http://"):
                    return "dead"  # ends on plain http: iOS refuses it (App Transport Security)
                if (r.headers.get("Content-Type") or "").lower().startswith("text/html"):
                    if method == "HEAD":
                        continue  # confirm with GET; some servers answer HEAD loosely
                    return "dead"  # a web page (error or landing page), not a file
                day = upload_day(r.headers)
                if day:
                    LAST_MODIFIED[url] = day
                return "alive"
        except urllib.error.HTTPError as e:
            if method == "HEAD":
                continue  # some hosts refuse or mishandle HEAD: only the GET's answer counts
            if e.code in DEAD_STATUS:
                return "dead"
            return unclear(url, f"{DOWN if e.code >= 500 else ''}HTTP {e.code}")
        except urllib.error.URLError as e:
            if isinstance(e.reason, socket.gaierror):
                # only "no such host" counts as gone; a failing DNS lookup says nothing about the host
                if e.reason.errno in NO_SUCH_HOST:
                    return "no_host"
                return unclear(url, "DNS lookup failed")
            return unclear(url, f"{DOWN}{type(e.reason).__name__}")
        except Exception as e:
            # an address urllib can't use says nothing about the host
            ours = isinstance(e, (UnicodeError, http.client.InvalidURL))
            return unclear(url, f"{'' if ours else DOWN}{type(e).__name__}")
    return unclear(url, "no usable answer")


def check(url):
    REASONS.pop(url, None)
    s = status(url)
    if s == "no_host":
        s = status(url)  # ask once more before calling the host gone
    return url, "dead" if s == "no_host" else s


def check_many(urls):
    """{url: 'alive' | 'dead' | 'unknown'}. On hosts in dead_hosts.txt only a real file counts."""
    confirmed = {h.lower() for h in read_list("dead_hosts.txt")}
    with ThreadPoolExecutor(32) as ex:
        results = dict(ex.map(check, sorted(urls)))
    for url, s in results.items():
        if s != "alive" and host(url) in confirmed:
            results[url] = "dead"
    return results


def silent_hosts(results):
    """Hosts that answered none of their links: all timed out, couldn't connect or got a 5xx."""
    down = {}
    for url, s in results.items():
        down[host(url)] = (
            down.get(host(url), True) and s == "unknown" and REASONS.get(url, "").startswith(DOWN)
        )
    return {h for h, all_down in down.items() if all_down}


def print_unclear(results, silent, most=20):
    """The hosts with most links that gave no clear answer, and the reasons."""
    hosts = {}
    for url, s in results.items():
        if s == "unknown":
            hosts.setdefault(host(url), collections.Counter())[REASONS.get(url, "?").removeprefix(DOWN)] += 1
    for h, why in sorted(hosts.items(), key=lambda x: (-x[1].total(), x[0]))[:most]:
        reasons = ", ".join(f"{r} x{n}" for r, n in why.most_common(3))
        note = f"; the whole host is down, dropped after {DEAD_AFTER_SILENT} checks" if h in silent else ""
        print(f"  no clear answer: {h} ({why.total()} links: {reasons}{note})")


def report_host(name):
    """Print what one host answers for its published links; changes nothing."""
    apps = load_json("source.json", {"apps": []})["apps"]
    urls = {v["downloadURL"] for a in apps for v in a.get("versions", [])}
    results = check_many({u for u in urls if host(u) == name.lower()})
    counts = collections.Counter(results.values())
    print(
        f"{name}: {len(results)} published links: "
        + (", ".join(f"{n} {s}" for s, n in counts.items()) or "none")
    )
    print_unclear(results, silent_hosts(results))


def main():
    source = load_json("source.json", None)
    if not source:
        sys.exit("source.json not built yet")
    state = load_json("dead_links.json", {})
    # both published lists: Accretion Core can pick a different copy of an app than the full list
    apps = source["apps"] + load_json("curated.json", {"apps": []})["apps"]
    downloads = {v["downloadURL"] for a in apps for v in a.get("versions", [])}
    own = source.get("website") or "https://getaccretion.app/"  # icons Accretion hosts itself
    icons = {a["iconURL"] for a in apps if a.get("iconURL") and not a["iconURL"].startswith(own)}
    urls = sorted(downloads | icons | set(state))
    now = today().isoformat()
    counts = {"alive": 0, "dead": 0, "unknown": 0}
    results = check_many(urls)
    # merge.py checks any link it is about to publish that isn't in here
    os.makedirs(path("_build"), exist_ok=True)
    with open(path("_build/checked.json"), "w") as f:
        json.dump(results, f)

    confirmed = {h.lower() for h in read_list("dead_hosts.txt")}  # no extra check for these
    per_host = {}
    for url, s in results.items():
        counts[s] += 1
        h = per_host.setdefault(host(url), [0, 0])
        h[0] += 1
        h[1] += s == "dead"
    silent = silent_hosts(results)
    host_wide = {
        h
        for h, (total, dead) in per_host.items()
        if dead >= HOST_WIDE_MIN_LINKS and dead / total >= HOST_WIDE_SHARE and h not in confirmed
    }

    new_state = {}
    for url, s in results.items():
        old = state.get(url, {})
        if s == "dead":
            new_state[url] = {
                "fails": old.get("fails", 0) + 1,
                "first": old.get("first", now),
                "last": now,
                "host_wide": host(url) in host_wide,
            }
        elif s == "unknown" and host(url) in silent and (not old or old.get("silent")):
            new_state[url] = {
                "fails": old.get("fails", 0) + 1,
                "first": old.get("first", now),
                "last": now,
                "silent": True,
            }
        elif s == "unknown" and old and not old.get("silent"):
            new_state[url] = old  # no clear answer: keep the old count, do not add to it
    with open(path("dead_links.json"), "w") as f:
        json.dump(dict(sorted(new_state.items())), f, indent=1)

    # upload days for versions whose source gives a placeholder date (see sanitize.real_date)
    dates = load_json("link_dates.json", {})
    for a in apps:
        for v in a.get("versions", []):
            if not plausible_day(v.get("date")):
                dates.setdefault(v["downloadURL"], {})
    for url, entry in dates.items():
        if url in LAST_MODIFIED and plausible_day(LAST_MODIFIED[url]):
            entry["modified"] = LAST_MODIFIED[url]
    with open(path("link_dates.json"), "w") as f:
        json.dump(dict(sorted(dates.items())), f, indent=1)

    removed = sum(1 for v in new_state.values() if v["fails"] >= dead_after(v))
    print(
        f"{len(urls)} links: {counts['alive']} alive, {counts['dead']} dead, "
        f"{counts['unknown']} no clear answer; {removed} will be removed"
    )
    for h in sorted(host_wide):
        total, dead = per_host[h]
        print(f"  host-wide failure, on hold for {DEAD_AFTER_HOST_WIDE} checks: {h} ({dead}/{total} links)")
    print_unclear(results, silent)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--host", help="only report on this host's published links")
    only = parser.parse_args().host
    if only:
        report_host(only)
    else:
        main()
