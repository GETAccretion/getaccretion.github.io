// download: hands out Accretion's own builds (Accretion Mods, the Accretion app) to account holders,
// and every other source's apps through the download proxy (source URLs stay private; see proxyLink).
//
//   GET /functions/v1/download?app=<bundle id>             with "Authorization: Bearer <user JWT>"
//   GET /functions/v1/download?app=<bundle id>&key=<key>   for AltStore, SideStore and Feather
//   add &version=<x> for a particular version (sources list every version); newest otherwise
//   GET /functions/v1/download?share=<id>                  a share link (public.share_links, made with the
//                                                          upload function's share modes), no account
//
// Answers with a redirect to a 10-minute link (through the download proxy when it is set up), or a short
// explanation (401 not signed in, 404 not in the store, 426 Accretion too old). A browser that isn't
// signed in is sent to the app's store page instead. Deployed with --no-verify-jwt so the key
// form works without a login; the function checks the login itself.
//
// Old Accretion versions: the app adds &av=<its version> (1.0.5 and newer), and requests below
// "minimumVersion" in the store's app-config.json are refused, except for downloading Accretion
// itself, so every old copy can still update. (1.0.4 and older can't be told apart from the
// Feather app, so the store hides everything but the update from them instead: data/index.json.)
// The Accretion app itself is always served at its newest release; betas (1.0.25.1) only by exact version.
//
// Builds are served from the CloudFront distribution in aws/builds-cdn.yaml when CDN_DOMAIN,
// CDN_KEY_PAIR_ID and CDN_PRIVATE_KEY are set, and from the Supabase "builds" bucket otherwise.
// Before each CloudFront redirect the function checks that CloudFront actually serves that file;
// if AWS is down, stopped or missing the file, the Supabase copy is served instead.
import { createClient } from "npm:@supabase/supabase-js@2.117.2";
import { getSignedUrl } from "npm:@aws-sdk/cloudfront-signer@3.1149.0";
import { createHash } from "node:crypto";

const admin = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);

const CDN_DOMAIN = Deno.env.get("CDN_DOMAIN") ?? "";
const CDN_KEY_PAIR_ID = Deno.env.get("CDN_KEY_PAIR_ID") ?? "";
const CDN_PRIVATE_KEY = (Deno.env.get("CDN_PRIVATE_KEY") ?? "").replace(/\\n/g, "\n");

// The name the browser saves the file as ("Accretion_1.0.32.ipa"), not the storage path's
// "<version>-<sha256>.ipa". Every copy honours it: CloudFront (the dl parameter, read by the
// distribution's viewer-response function), Supabase (its download option), Oracle (nginx, $arg_dl).
// The app's display name before any "(…)", "[…]", "|" or "•" part, its words joined by "-"
// ("ASJTube + Bonus Tweaks (1.4.0 - mrdrvt99)" -> "ASJTube-Bonus-Tweaks"); the bundle ID's last part
// when there is no name.
function fileName(bundle: string, version: string, display = ""): string {
  const words = (display.split(/[([|•]/)[0].match(/[A-Za-z0-9]+/g) ?? []).join("-").slice(0, 64).replace(/-+$/, "");
  const name = words || (bundle.split(".").pop() ?? "").replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) || "app";
  const v = version.replace(/[^A-Za-z0-9.-]/g, "").slice(0, 32) || "0";
  return `${name}_${v}.ipa`;
}

// every build link lasts 10 minutes: long enough to start, and to resume a dropped download
// (through the download proxy too, whose links last as long)
const LINK_SECONDS = 600;

// a CloudFront link, only if CloudFront answers for that file right now
async function cdnLink(path: string, name: string): Promise<string | null> {
  if (!CDN_DOMAIN || !CDN_KEY_PAIR_ID || !CDN_PRIVATE_KEY) return null;
  try {
    const link = getSignedUrl({
      // dl is part of the signed URL, so it can't be swapped for another name
      url: `https://${CDN_DOMAIN}/${path.split("/").map(encodeURIComponent).join("/")}?dl=${encodeURIComponent(name)}`,
      keyPairId: CDN_KEY_PAIR_ID,
      privateKey: CDN_PRIVATE_KEY,
      dateLessThan: new Date(Date.now() + LINK_SECONDS * 1000).toISOString(),
    });
    const check = await fetch(link, { method: "HEAD", signal: AbortSignal.timeout(4000) });
    if (check.ok) return link;
    console.warn(`CloudFront answered ${check.status} for ${path}; serving it from Supabase`);
  } catch (e) {
    console.warn(`CloudFront unreachable for ${path} (${e instanceof Error ? e.message : e}); serving it from Supabase`);
  }
  return null;
}

// The third copy: an Oracle Cloud server (handbook infra/) that pulls builds from S3 and serves
// /builds/<path> only with an nginx secure_link: md5 = base64url(md5("<expires>/builds/<path> <secret>")).
const OCI_BUILDS_HOST = Deno.env.get("OCI_BUILDS_HOST") ?? "";
const OCI_LINK_SECRET = Deno.env.get("OCI_LINK_SECRET") ?? "";

async function ociLink(path: string, name: string): Promise<string | null> {
  if (!OCI_BUILDS_HOST || !OCI_LINK_SECRET) return null;
  try {
    const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
    const uri = `/builds/${path}`;
    const digest = createHash("md5").update(`${expires}${uri} ${OCI_LINK_SECRET}`).digest("base64")
      .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const link = `https://${OCI_BUILDS_HOST}/builds/${path.split("/").map(encodeURIComponent).join("/")}?md5=${digest}&expires=${expires}&dl=${encodeURIComponent(name)}`;
    const check = await fetch(link, { method: "HEAD", signal: AbortSignal.timeout(4000) });
    if (check.ok) return link;
    console.warn(`The Oracle copy answered ${check.status} for ${path}`);
  } catch (e) {
    console.warn(`The Oracle copy is unreachable for ${path} (${e instanceof Error ? e.message : e})`);
  }
  return null;
}

// The fourth copy: an Alibaba Cloud OSS bucket (private) filled from S3 by copy_builds_to_s3.py,
// served with a presigned link. OSS refuses .ipa files on its own endpoints for buckets made after
// 2023-08, so links use our domain mapped to the bucket (OSS_HOST, e.g. oss.getaccretion.app, behind
// Cloudflare) with OSS's own query signing; without OSS_HOST, the S3-compatible endpoint. The same
// HMAC-SHA1 signature either way. Off until OSS_BUCKET, OSS_REGION, OSS_KEY_ID and OSS_SECRET are set.
const OSS_BUCKET = Deno.env.get("OSS_BUCKET") ?? "";
const OSS_REGION = Deno.env.get("OSS_REGION") ?? ""; // e.g. ap-southeast-1
const OSS_KEY_ID = Deno.env.get("OSS_KEY_ID") ?? "";
const OSS_SECRET = Deno.env.get("OSS_SECRET") ?? "";
const OSS_HOST = Deno.env.get("OSS_HOST") ?? "";

// Query-string signing shared by S3 (version 2) and OSS (version 1):
// Signature = base64(HMAC-SHA1(secret, "GET\n\n\n<expires>\n/<bucket>/<key>[?sub]")), where a
// response-content-disposition override is part of the signed resource, unencoded. Only the name of
// the key parameter differs: AWSAccessKeyId (S3) or OSSAccessKeyId (OSS).
async function v2Link(host: string, bucket: string, key: string, keyId: string, secret: string, expires: number, disposition = "", keyParam = "AWSAccessKeyId"): Promise<string> {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const resource = `/${bucket}/${encodedKey}` + (disposition ? `?response-content-disposition=${disposition}` : "");
  const hmac = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-1" }, false, ["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC", hmac, new TextEncoder().encode(`GET\n\n\n${expires}\n${resource}`)));
  const signature = btoa(String.fromCharCode(...digest));
  return `https://${host}/${encodedKey}?${keyParam}=${encodeURIComponent(keyId)}&Expires=${expires}&Signature=${encodeURIComponent(signature)}` +
    (disposition ? `&response-content-disposition=${encodeURIComponent(disposition)}` : "");
}

async function ossLink(path: string, name: string): Promise<string | null> {
  if (!OSS_BUCKET || !OSS_REGION || !OSS_KEY_ID || !OSS_SECRET) return null;
  try {
    const expires = Math.floor(Date.now() / 1000) + LINK_SECONDS;
    const disposition = `attachment; filename="${name}"`;
    const link = OSS_HOST
      ? await v2Link(OSS_HOST, OSS_BUCKET, path, OSS_KEY_ID, OSS_SECRET, expires, disposition, "OSSAccessKeyId")
      : await v2Link(`${OSS_BUCKET}.s3.oss-${OSS_REGION}.aliyuncs.com`, OSS_BUCKET, path, OSS_KEY_ID, OSS_SECRET, expires, disposition);
    // a presigned GET can't answer HEAD, so the check asks for the first byte
    const check = await fetch(link, { headers: { Range: "bytes=0-0" }, signal: AbortSignal.timeout(4000) });
    await check.body?.cancel();
    if (check.ok) return link;
    console.warn(`The Alibaba Cloud copy answered ${check.status} for ${path}`);
  } catch (e) {
    console.warn(`The Alibaba Cloud copy is unreachable for ${path} (${e instanceof Error ? e.message : e})`);
  }
  return null;
}

// a link to one build: CloudFront when it's healthy, then the Supabase copy, then the Oracle copy,
// then the Alibaba Cloud copy
async function copyLink(path: string, name: string): Promise<string | null> {
  const cdn = await cdnLink(path, name);
  if (cdn) return cdn;
  const { data, error } = await admin.storage.from("builds").createSignedUrl(path, LINK_SECONDS, { download: name });
  if (!error && data) return data.signedUrl;
  console.warn(`No Supabase copy of ${path} (${error?.message ?? "unknown"}); trying the Oracle copy`);
  return (await ociLink(path, name)) ?? (await ossLink(path, name));
}

// Our own builds go through the download proxy as well, so the person downloading sees only
// dl.getaccretion.app, whichever copy serves the file; the copy's own link when the proxy isn't set up.
async function signedLink(path: string, name: string): Promise<string | null> {
  const link = await copyLink(path, name);
  return link && ((await proxyLink(link, name)) ?? link);
}

// Apps from other sources: their file links live only in the private upstream_links table (filled by
// the store build, never public). The download goes through the download proxy (workers/download-proxy),
// which streams the file as "<App>_<version>.ipa"; the link to it carries the source's URL encrypted
// (AES-256-GCM, DOWNLOAD_PROXY_KEY), so the person downloading never sees where it comes from.
const PROXY_ORIGIN = Deno.env.get("DOWNLOAD_PROXY_ORIGIN") ?? ""; // e.g. https://dl.getaccretion.app
const PROXY_KEY = Deno.env.get("DOWNLOAD_PROXY_KEY") ?? ""; // 32 random bytes, base64url
const PROXY_TTL = 10 * 60_000; // long enough to start, and to resume a dropped download

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (text: string) =>
  Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((text.length + 3) % 4)), (c) => c.charCodeAt(0));

async function proxyLink(upstream: string, name: string): Promise<string | null> {
  if (!PROXY_ORIGIN || !PROXY_KEY) return null;
  const key = await crypto.subtle.importKey("raw", fromB64url(PROXY_KEY), "AES-GCM", false, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const plain = new TextEncoder().encode(JSON.stringify({ u: upstream, n: name, e: Date.now() + PROXY_TTL }));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, plain));
  const token = new Uint8Array(iv.length + sealed.length);
  token.set(iv);
  token.set(sealed, iv.length);
  return `${PROXY_ORIGIN}/${encodeURIComponent(name)}?t=${b64url(token)}`;
}

const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey" };
const reply = (status: number, message: string) =>
  new Response(JSON.stringify({ message }), { status, headers: { ...cors, "Content-Type": "application/json" } });

const ACCRETION = "io.github.getaccretion.Accretion";
const OWN_MODS = "io.github.accretionmods."; // our own mods: public post links (?public=1)
const STORE = "https://getaccretion.app/";

// "1.0.10" > "1.0.9": every number in order, like the app and the store pipeline: "4.0.0-mod1.10.0" > "4.0.0-mod1.9.0" > "4.0.0"
function older(a: string, b: string): boolean {
  const x = (a.match(/\d+/g) ?? []).map(Number);
  const y = (b.match(/\d+/g) ?? []).map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0);
  }
  return false;
}

// the store's minimum Accretion version, re-read every 5 minutes
let minimum = { version: "", at: 0 };
async function minimumVersion(): Promise<string> {
  if (Date.now() - minimum.at < 300_000) return minimum.version;
  try {
    const r = await fetch(`${STORE}app-config.json`, { headers: { "Cache-Control": "no-cache" } });
    const json = r.ok ? await r.json() : {};
    minimum = { version: typeof json.minimumVersion === "string" ? json.minimumVersion : "", at: Date.now() };
  } catch {
    minimum = { version: minimum.version, at: Date.now() };
  }
  return minimum.version;
}

// A share link: one privately stored file (bases/<sha256> in S3, through CloudFront) under its own name,
// until the link's expiry. Renewing keeps the link; revoking ends it. Each download is counted.
async function shareLink(id: string): Promise<Response> {
  if (!/^[A-Za-z0-9_-]{16,32}$/.test(id)) return reply(404, "This link doesn't exist.");
  const { data, error } = await admin.from("share_links").select("sha256,name,expires_at,revoked,downloads").eq("id", id).maybeSingle();
  if (error) return reply(503, "Couldn't check this link. Try again.");
  if (!data || data.revoked) return reply(404, "This link doesn't exist or was turned off.");
  if (Date.parse(data.expires_at) <= Date.now()) return reply(410, "This link has expired.");
  const copy = await cdnLink(`bases/${data.sha256}`, data.name);
  const location = copy && ((await proxyLink(copy, data.name)) ?? copy);
  if (!location) return reply(503, "Couldn't prepare the download. Try again.");
  await admin.from("share_links").update({ downloads: (data.downloads ?? 0) + 1, last_download_at: new Date().toISOString() }).eq("id", id);
  return new Response(null, {
    status: 302,
    headers: { ...cors, Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });
  const url = new URL(req.url);
  const share = url.searchParams.get("share");
  if (share !== null) return await shareLink(share);
  const app = url.searchParams.get("app") ?? "";
  const key = url.searchParams.get("key") ?? "";
  const version = url.searchParams.get("version") ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(app)) return reply(400, "Which app? Add ?app=<bundle id>.");

  // Accretion copies below the minimum may only fetch Accretion itself
  const appVersion = url.searchParams.get("av") ?? "";
  if (app !== ACCRETION && appVersion) {
    const min = await minimumVersion();
    if (min && older(appVersion, min)) {
      return reply(426, "This version of Accretion is too old. Update Accretion to keep downloading apps.");
    }
  }

  // Accretion itself is free to download for anyone (its own Get Update and the app source link work
  // signed out; Telegram's /get/accretion), and our own mods through the download proxy's public post
  // links (dl.getaccretion.app/get/<mod>, which adds public=1; the proxy rate-limits per visitor): no
  // login, quota or download log. A signed-in request is still logged. Anything else needs a login or
  // a personal key.
  const publicMod = app === ACCRETION || (url.searchParams.get("public") === "1" && app.startsWith(OWN_MODS));

  // who is asking: a signed-in user, or the owner of a personal key
  let owner: string | null = null;
  let via: "login" | "key" = "login";
  const bearer = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (bearer) {
    const { data } = await admin.auth.getUser(bearer);
    owner = data.user?.id ?? null;
  }
  if (!owner && /^[0-9a-f]{64}$/.test(key)) {
    const { data } = await admin.from("download_keys").select("owner").eq("key", key).maybeSingle();
    owner = data?.owner ?? null;
    via = "key";
  }
  if (!owner && !publicMod) {
    // someone opened the link in a browser: send them to the store page to sign in there
    if ((req.headers.get("Accept") ?? "").includes("text/html")) {
      return new Response(null, { status: 302, headers: { ...cors, Location: `${STORE}#/app/${encodeURIComponent(app)}` } });
    }
    return reply(401, "Sign in to your Accretion account to download, or use your personal source link.");
  }

  // banned accounts don't download, and nobody gets more than 30 downloads in 10 minutes
  if (owner) {
    const { data: profile, error: profileError } = await admin.from("profiles").select("banned").eq("id", owner).maybeSingle();
    if (profileError) return reply(503, "Couldn't check account access. Try again.");
    if (!profile || profile.banned) return reply(403, "This account can't download right now.");
    const since = new Date(Date.now() - 10 * 60_000).toISOString();
    const { count, error: quotaError } = await admin.from("download_log").select("id", { count: "exact", head: true })
      .eq("owner", owner).gte("at", since);
    if (quotaError || count === null) return reply(503, "Couldn't check download limits. Try again.");
    if ((count ?? 0) >= 30) return reply(429, "Too many downloads. Try again in a few minutes.");
  }

  // newest by version number, not upload time (an old version re-uploaded can't become "newest");
  // Accretion itself is always served at its newest version
  const { data: rows, error: buildsError } = await admin.from("hosted_builds").select("path,version,sha256").eq("bundle_id", app);
  if (buildsError) return reply(503, "Couldn't check available builds. Try again.");
  // only builds with a fingerprint: the app checks every download against it (issue #27)
  const all = (rows ?? []) as { path: string; version: string; sha256: string | null }[];
  const builds = all.filter((b) => /^[0-9a-f]{64}$/.test(b.sha256 ?? ""));
  if (all.length && !builds.length) return reply(404, "No verified build of this app is available.");
  // Accretion betas have four numbers (1.0.25.1, between 1.0.25 and 1.0.26): served only when asked
  // for by version (app-repo-beta.json links them that way), never as "the newest Accretion"
  const isBeta = (v: string) => /^\d+\.\d+\.\d+\.\d+$/.test(v);
  const build = version && (app !== ACCRETION || isBeta(version))
    ? builds.find((b) => b.version === version)
    : builds
      .filter((b) => app !== ACCRETION || !isBeta(b.version))
      .sort((a, b) => (older(a.version, b.version) ? 1 : older(b.version, a.version) ? -1 : 0))[0];
  let location: string | null;
  let served = app;
  if (build) {
    location = await signedLink(build.path, fileName(app, build.version));
  } else if (!owner) {
    return reply(404, "This mod has no build to download yet.");
  } else {
    // another source's app: its private link, through the download proxy
    const { data: links, error: linksError } = await admin.from("upstream_links").select("version,url,name").eq("bundle_id", app);
    if (linksError) return reply(503, "Couldn't check available downloads. Try again.");
    const list = (links ?? []) as { version: string; url: string; name: string | null }[];
    const pick = version
      ? list.find((l) => l.version === version)
      : list.sort((a, b) => (older(a.version, b.version) ? 1 : older(b.version, a.version) ? -1 : 0))[0];
    if (pick) {
      location = await proxyLink(pick.url, fileName(app, pick.version, pick.name ?? ""));
    } else {
      // Accretion 1.0.33 asks for its own update under its own bundle ID, which differs when a signer
      // re-signed it (fixed in the app afterwards). The app tags its requests with av=: an unknown app
      // at exactly a version we published for Accretion gets that fingerprinted Accretion build.
      const own = appVersion && version
        ? ((await admin.from("hosted_builds").select("path,version,sha256").eq("bundle_id", ACCRETION)).data ?? []) as typeof all
        : [];
      const self = own.find((b) => b.version === version && /^[0-9a-f]{64}$/.test(b.sha256 ?? ""));
      if (!self) return reply(404, "This app or version isn't in the store.");
      served = ACCRETION;
      location = await signedLink(self.path, fileName(ACCRETION, self.version));
    }
  }
  if (!location) return reply(500, "Couldn't prepare the download. Try again.");

  if (!owner) {  // a public mod link: nothing to log against an account
    return new Response(null, {
      status: 302,
      headers: { ...cors, Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
    });
  }
  const { error: logError } = await admin.from("download_log").insert({ owner, bundle_id: served, via });
  if (logError?.code === "PT403") return reply(403, "This account can't download right now.");
  if (logError?.code === "PT429") return reply(429, "Too many downloads. Try again in a few minutes.");
  if (logError) return reply(503, "Couldn't record the download. Try again.");
  return new Response(null, {
    status: 302,
    headers: { ...cors, Location: location, "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
});
