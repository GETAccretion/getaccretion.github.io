"""Keep hosted builds in both stores: every build in the S3 bucket of aws/builds-cdn.yaml, and each
app's newest KEEP_IN_SUPABASE versions in the Supabase "builds" bucket as the fallback copy.

Run by community-setup.yml before the download functions are deployed, and every day by health.yml
(with SKIP_SUPABASE_COPY=true: uploads already put new builds there, and one that is too large would
be fetched from S3 again every day), so a new release has its backup copies within a day. Builds
missing from S3 are copied there (so CloudFront can serve them); the newest versions missing from
Supabase are copied back (so the download function can fall back to Supabase when AWS is
unavailable). Older Supabase copies are only listed, and removed when PRUNE_SUPABASE=true (the
workflow's Prune input), and only once S3 has them. Copies only what's missing; safe to run again.

Needs SUPABASE_ACCESS_TOKEN, BUILDS_BUCKET, BUILDS_REGION, BUILDS_AWS_KEY_ID, BUILDS_AWS_SECRET.
With OSS_BUCKET, OSS_REGION, OSS_KEY_ID and OSS_SECRET it also fills the Alibaba Cloud OSS backup
copy (every build, from S3); without them that copy is skipped.
"""

import json
import os
import re
import sys
import tempfile
import urllib.error
import urllib.request

import boto3
from botocore.exceptions import ClientError

from common import path, version_key
from supabase_setup import call, sql

KEEP_IN_SUPABASE = 5


def env(name):
    value = os.environ.get(name, "").strip()
    if not value:
        raise SystemExit(f"{name} isn't set")
    return value


def service_key(ref):
    for k in call("GET", f"/projects/{ref}/api-keys?reveal=true") or []:
        if k.get("name") == "service_role" and k.get("api_key"):
            # Report consumers capture stdout as Markdown; runner commands belong on stderr.
            if os.environ.get("GITHUB_ACTIONS") == "true":
                print(f"::add-mask::{k['api_key']}", file=sys.stderr, flush=True)
            return k["api_key"]
    raise SystemExit("Couldn't find the project's service_role key")


class Supabase:
    def __init__(self, url, key):
        self.url = url
        self.headers = {"Authorization": f"Bearer {key}", "apikey": key}

    def _object(self, name):
        return f"{self.url}/storage/v1/object/builds/{urllib.request.quote(name)}"

    def has(self, name):
        folder, _, file = name.rpartition("/")
        req = urllib.request.Request(
            f"{self.url}/storage/v1/object/list/builds",
            method="POST",
            data=json.dumps({"prefix": folder, "search": file, "limit": 100}).encode(),
            headers={**self.headers, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as r:
            return any(item.get("name") == file for item in json.load(r))

    def download(self, name, tmp):
        req = urllib.request.Request(self._object(name), headers=self.headers)
        with urllib.request.urlopen(req, timeout=600) as r:
            while chunk := r.read(1 << 20):
                tmp.write(chunk)

    def remove(self, name):
        req = urllib.request.Request(
            f"{self.url}/storage/v1/object/builds",
            method="DELETE",
            data=json.dumps({"prefixes": [name]}).encode(),
            headers={**self.headers, "Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60):
            pass

    def upload(self, name, tmp):
        req = urllib.request.Request(
            self._object(name),
            method="POST",
            data=tmp.read(),
            headers={**self.headers, "Content-Type": "application/octet-stream", "x-upsert": "true"},
        )
        try:
            with urllib.request.urlopen(req, timeout=600):
                pass
        except urllib.error.HTTPError as e:
            detail = e.read().decode("utf-8", "replace")[:300]
            if e.code == 413 or '"statusCode":"413"' in detail:
                # over the project's file size limit: the build stays in S3 (and the other copies), only
                # this fallback copy is skipped
                print(f"::warning::{name} is larger than Supabase Storage accepts; kept in S3 only")
                return False
            raise SystemExit(f"Supabase upload of {name} failed ({e.code}): {detail}") from None
        return True


def in_s3(s3, bucket, name):
    try:
        s3.head_object(Bucket=bucket, Key=name)
        return True
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") in ("404", "NoSuchKey", "NotFound"):
            return False
        raise


def main():
    with open(path("supabase/project.json"), encoding="utf-8") as f:
        project = json.load(f)
    url = project["url"].rstrip("/")
    ref = url.split("//", 1)[1].split(".", 1)[0]
    bucket = env("BUILDS_BUCKET")
    s3 = boto3.client(
        "s3",
        region_name=env("BUILDS_REGION"),
        aws_access_key_id=env("BUILDS_AWS_KEY_ID"),
        aws_secret_access_key=env("BUILDS_AWS_SECRET"),
    )
    supabase = Supabase(url, service_key(ref))
    oss = oss_client()
    to_oss = 0
    rows = sql(ref, "select bundle_id, version, path from public.hosted_builds order by created_at") or []
    keep = mirrored(rows, KEEP_IN_SUPABASE)
    prune = os.environ.get("PRUNE_SUPABASE", "").strip().lower() == "true"
    skip_supabase = os.environ.get("SKIP_SUPABASE_COPY", "").strip().lower() == "true"
    to_s3 = to_supabase = pruned = 0
    for row in rows:
        name = row["path"]
        there_s3, there_supabase = in_s3(s3, bucket, name), supabase.has(name)
        if not there_s3 and not there_supabase:
            print(f"::warning::{name} is in neither store")
            continue
        if not there_s3:
            with tempfile.TemporaryFile() as tmp:
                supabase.download(name, tmp)
                tmp.seek(0)
                s3.upload_fileobj(tmp, bucket, name)
            to_s3 += 1
            there_s3 = True
            print(f"Copied {name} to S3")
        if oss:
            # the Alibaba Cloud copy keeps every build, like S3. It's a backup: when Alibaba refuses,
            # say why (its error code, never a key) and skip it for this run instead of stopping setup
            try:
                if not in_s3(oss[0], oss[1], name):
                    with tempfile.TemporaryFile() as tmp:
                        s3.download_fileobj(bucket, name, tmp)
                        tmp.seek(0)
                        oss[0].upload_fileobj(tmp, oss[1], name)
                    to_oss += 1
                    print(f"Copied {name} to Alibaba Cloud OSS")
            except ClientError as e:
                headers = e.response.get("ResponseMetadata", {}).get("HTTPHeaders", {})
                code = e.response.get("Error", {}).get("Code", "?")
                detail = headers.get("x-oss-ec", "?")
                request = headers.get("x-oss-request-id", "?")
                print(
                    f"::warning::Alibaba Cloud OSS refused {name}: {code}, x-oss-ec {detail}, "
                    f"request {request}; skipping that copy for this run"
                )
                oss = None
        if name in keep and not there_supabase and not skip_supabase:
            with tempfile.TemporaryFile() as tmp:
                s3.download_fileobj(bucket, name, tmp)
                tmp.seek(0)
                copied = supabase.upload(name, tmp)
            if copied:
                to_supabase += 1
                print(f"Copied {name} to Supabase")
        elif name not in keep and there_supabase:
            # older than the newest KEEP_IN_SUPABASE of its app: S3 has it, so the fallback copy can go
            if prune:
                supabase.remove(name)
                pruned += 1
                print(f"Removed the Supabase copy of {name} (kept in S3)")
            else:
                print(f"Would remove the Supabase copy of {name} (run with Prune to do it)")
    print(
        f"Builds: {len(rows)} total, {to_s3} copied to S3, {to_supabase} copied to Supabase, "
        f"{pruned} old Supabase copies removed (Supabase keeps the newest {KEEP_IN_SUPABASE} per app)"
        + (f", {to_oss} copied to Alibaba Cloud OSS" if oss else "")
    )


def oss_client():
    """The Alibaba Cloud OSS backup copy through its S3-compatible API, or None while OSS_BUCKET,
    OSS_REGION (e.g. ap-southeast-1), OSS_KEY_ID and OSS_SECRET aren't all set."""
    names = ("OSS_BUCKET", "OSS_REGION", "OSS_KEY_ID", "OSS_SECRET")
    if not all(os.environ.get(n, "").strip() for n in names):
        return None
    from botocore.config import Config

    region = os.environ["OSS_REGION"].strip()
    # Alibaba's S3-compatible endpoint, with signature version 2: boto3's version 4 sends chunked
    # uploads, which OSS refuses
    client = boto3.client(
        "s3",
        endpoint_url=f"https://s3.oss-{region}.aliyuncs.com",
        aws_access_key_id=os.environ["OSS_KEY_ID"].strip(),
        aws_secret_access_key=os.environ["OSS_SECRET"].strip(),
        config=Config(signature_version="s3", s3={"addressing_style": "virtual"}),
    )
    return client, os.environ["OSS_BUCKET"].strip()


def mirrored(rows, keep):
    """Keep recent versions plus the stable Accretion build served by default."""
    by_app = {}
    for row in rows:
        by_app.setdefault(row["bundle_id"], []).append(row)
    paths = set()
    for bundle, builds in by_app.items():
        newest = sorted(builds, key=lambda r: version_key(r["version"]), reverse=True)[:keep]
        paths.update(r["path"] for r in newest)
        if bundle == "io.github.getaccretion.Accretion":
            stable = [r for r in builds if not re.fullmatch(r"\d+\.\d+\.\d+\.\d+", r["version"])]
            if stable:
                paths.add(max(stable, key=lambda r: version_key(r["version"]))["path"])
    return paths


if __name__ == "__main__":
    main()
