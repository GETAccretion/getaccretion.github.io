// Signing in on the store: site/social.js with the real supabase-js, in a small stand-in browser.
// A failed return (?error=…) must not travel along with the next try, or that one is rejected too.
const assert = require('node:assert/strict');
const { createHash, webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');

const SITE = path.join(__dirname, '../../site');
const read = name => fs.readFileSync(path.join(SITE, name), 'utf8');
const SOCIAL = read('social.js');
const VENDOR = SOCIAL.match(/vendor\/supabase-[\d.]+\.js/)[0];
const LIBRARY = read(VENDOR);
const HOME = 'https://store.invalid/';
const API = 'https://backend.invalid';
const FAILED = 'error=invalid_request&error_code=flow_state_already_used&error_description=State+has+already+been+used';
const USER = { id: 'u1', aud: 'authenticated', email: 'person@example.invalid', app_metadata: {}, user_metadata: {}, created_at: '2026-01-01T00:00:00Z' };

const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
const token = () => `${b64({ alg: 'HS256', typ: 'JWT' })}.${b64({ sub: USER.id, exp: Math.floor(Date.now() / 1000) + 3600 })}.c2ln`;
const settle = () => new Promise(resolve => setTimeout(resolve, 60));

function storage(data = new Map()) {
  return {
    data,
    getItem: key => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: key => data.delete(key),
  };
}

class Element extends EventTarget {
  constructor(tag) { super(); this.tag = tag; this.kids = []; this.classList = { toggle() {}, add() {}, remove() {} }; }
  append(...kids) { this.kids.push(...kids); }
  replaceChildren(...kids) { this.kids = kids; }
  setAttribute(name, value) { this[name] = value; }
  get textContent() { return this.kids.map(kid => (kid instanceof Element ? kid.textContent : String(kid))).join(' '); }
  set textContent(text) { this.kids = [text]; }
  get isConnected() { return true; }
  querySelector(tag) { return this.all().find(el => el.tag === tag); }
  all() { return this.kids.filter(kid => kid instanceof Element).flatMap(kid => [kid, ...kid.all()]); }
}

// One page load at `address`. `disk` and `session` carry over between loads, as in a browser tab.
async function open(address, { disk = storage(), session = storage(), badCode = false, weak = false, answers = {} } = {}) {
  let url = new URL(address);
  const sent = [];
  let left = null; // where the page sent the visitor (the provider)
  const elements = new Map();
  const windowEvents = new EventTarget();
  const document = Object.assign(new EventTarget(), {
    visibilityState: 'visible',
    documentElement: new Element('html'),
    getElementById(id) { if (!elements.has(id) && id !== 'adsbygoogle-js') elements.set(id, new Element('div')); return elements.get(id) || null; },
    createElement: tag => new Element(tag),
    createElementNS: (_ns, tag) => new Element(tag),
  });
  const location = {
    get href() { return url.href; }, get search() { return url.search; }, get pathname() { return url.pathname; },
    get hostname() { return url.hostname; }, get origin() { return url.origin; }, get hash() { return url.hash; },
    set hash(value) {
      const before = url.href;
      url.hash = value;
      if (url.href !== before) setTimeout(() => { route(); windowEvents.dispatchEvent(new Event('hashchange')); }, 0);
    },
    assign(to) { left = new URL(to); },
    reload() {},
  };
  async function backend(input, init = {}) {
    const request = new URL(typeof input === 'string' ? input : input.url);
    sent.push({ path: request.pathname, query: request.searchParams, method: init.method, auth: new Headers(init.headers).get('authorization'), body: init.body ? JSON.parse(init.body) : null });
    const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    const planned = answers[request.pathname]; // [status, body] for this test only
    if (planned) return json(planned[1], planned[0]);
    if (request.pathname === '/auth/v1/settings') return json({ external: { google: true } });
    if (request.pathname === '/auth/v1/token') {
      return badCode ? json({ code: 'flow_state_not_found', message: 'invalid flow state' }, 404)
        : json({ access_token: token(), refresh_token: 'r', token_type: 'bearer', expires_in: 3600, user: USER });
    }
    if (request.pathname === '/rest/v1/profile_stats') return json({ id: USER.id, username: 'person', role: 'user' });
    if (request.pathname === '/auth/v1/user' && init.method === 'PUT') {
      return weak ? json({ code: 'weak_password', message: 'Password is too easy to guess.' }, 422) : json(USER);
    }
    if (request.pathname === '/auth/v1/signup') return json({ ...USER, identities: [] });
    return json(request.pathname.startsWith('/rest/') ? [] : {});
  }
  const context = vm.createContext({
    document, location, localStorage: disk, sessionStorage: session, crypto: webcrypto, fetch: backend,
    history: { state: null, replaceState(_state, _title, to) { url = new URL(to, url); } },
    addEventListener: windowEvents.addEventListener.bind(windowEvents), removeEventListener() {},
    ACCRETION_CONFIG: { supabaseUrl: API, supabaseKey: 'public' },
    console: { ...console, warn() {} }, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {},
    URL, URLSearchParams, Headers, Request, Response, AbortController, TextEncoder, TextDecoder, CustomEvent, Event, btoa, atob, navigator: {}, WebSocket: class {},
  });
  context.window = context.self = context;
  document.head = { append(script) { assert.equal(script.src, VENDOR); vm.runInContext(LIBRARY, context); script.onload(); } };
  const h = (tag, attrs, ...kids) => {
    const el = new Element(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (key.startsWith('on')) el.addEventListener(key.slice(2), value);
      else el.setAttribute(key, value);
    }
    el.append(...kids.flat().filter(kid => kid !== null && kid !== undefined && kid !== false));
    return el;
  };
  const route = () => {
    const [place, query] = url.hash.slice(1).split('?');
    if (['/signin', '/new-password'].includes(place)) document.dispatchEvent(new CustomEvent('acc:route', { detail: { path: place, params: Object.fromEntries(new URLSearchParams(query)) } }));
  };
  context.Acc = { h, route, toast() {}, adRoute: () => false, setTrending() {}, apps: () => [], app: () => null, icon: () => new Element('i'), fmt: String };
  vm.runInContext(SOCIAL, context);
  document.dispatchEvent(new CustomEvent('acc:ready'));
  route();
  await settle();
  const all = () => [...elements.values()].flatMap(el => el.all());
  return {
    disk, session, sent,
    address: () => url.href,
    left: () => left,
    signedIn: () => context.AccAuth.signedIn(),
    text: () => [...elements.values()].map(el => el.textContent).join(' '),
    async go(hash) { location.hash = hash; await settle(); },
    async press(label) {
      const button = all().find(el => el.tag === 'button' && el.textContent.trim() === label);
      assert.ok(button, `no "${label}" button`);
      button.dispatchEvent(new Event('click'));
      await settle();
    },
    button: label => all().find(el => el.tag === 'button' && el.textContent.startsWith(label)),
    async signIn() {
      this.fillEmail(); all().find(el => el.id === 'au-pass').value = 'long-enough';
      all().find(el => el.tag === 'form').dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    },
    async signUp() {
      const fill = (id, value) => { all().find(el => el.id === id).value = value; };
      fill('au-email', 'person@example.invalid'); fill('au-pass', 'long-enough'); fill('au-user', 'person');
      all().find(el => el.tag === 'form').dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    },
    async newPassword(first, second = first) {
      const fill = (id, value) => { all().find(el => el.id === id).value = value; };
      fill('np-pass', first); fill('np-again', second);
      all().find(el => el.tag === 'form').dispatchEvent(new Event('submit', { cancelable: true }));
      await settle();
    },
    fillEmail() { all().find(el => el.id === 'au-email').value = 'person@example.invalid'; },
  };
}
const FAILURE = /That sign-in didn't go through/;

// a return address without the number supabase-js adds to tell its requests apart
function plain(address) {
  const url = new URL(address);
  assert.match(url.searchParams.get('sb_flow_id') || '', /^[\w-]{16,}$/);
  url.searchParams.delete('sb_flow_id');
  return url.href;
}

// press "Continue with Google", and come back to the address the page asked for plus `result`
async function google(page, result) {
  await page.press('Continue with Google');
  const back = new URL(page.left().searchParams.get('redirect_to'));
  const asked = plain(back);
  new URLSearchParams(result).forEach((value, key) => back.searchParams.set(key, value));
  return { asked, back: back.href };
}

test('a first Google sign-in works and leaves a clean address', async () => {
  const start = await open(`${HOME}#/signin`);
  const { asked, back } = await google(start, 'code=good');
  assert.equal(asked, HOME);
  const page = await open(back, start);
  assert.equal(page.signedIn(), true);
  assert.equal(new URL(page.address()).search, '');
  assert.doesNotMatch(page.text(), FAILURE);
});

test('after a failed return the visitor sees why, and the next try signs them in', async () => {
  const start = await open(`${HOME}#/signin`);
  const first = await google(start, FAILED);
  const failed = await open(`${first.back}#${FAILED}`, start); // Supabase puts errors in the hash as well
  assert.equal(failed.signedIn(), false);
  assert.equal(failed.address(), `${HOME}#/signin`);
  assert.match(failed.text(), FAILURE);
  const second = await google(failed, 'code=good');
  assert.equal(second.asked, HOME); // the old error stays behind
  const page = await open(second.back, failed);
  assert.equal(page.signedIn(), true);
  assert.equal(new URL(page.address()).search, '');
});

test('a code that is refused, or was opened in another browser, is a failed return too', async () => {
  const start = await open(`${HOME}#/signin`);
  const { back } = await google(start, 'code=used');
  for (const page of [await open(back, { ...start, badCode: true }), await open(`${HOME}?code=elsewhere`)]) {
    assert.equal(page.signedIn(), false);
    assert.equal(page.address(), `${HOME}#/signin`);
    assert.match(page.text(), FAILURE);
  }
});

test('an expired email link says so', async () => {
  const page = await open(`${HOME}?error=access_denied&error_code=otp_expired&error_description=x`);
  assert.equal(page.address(), `${HOME}#/signin`);
  assert.match(page.text(), /That email link has expired or was already used/);
});

test('the failure note shows once, and other addresses are left alone', async () => {
  const page = await open(`${HOME}?ref=friend&${FAILED}`);
  assert.equal(page.address(), `${HOME}?ref=friend#/signin`);
  await page.go('#/signin?mode=signup');
  assert.doesNotMatch(page.text(), FAILURE);
  for (const address of [HOME, `${HOME}?ref=friend#/app/x`, `${HOME}#/link?code=ABCD`]) {
    assert.equal((await open(address)).address(), address);
  }
});

test('a failed return keeps someone who is already signed in signed in', async () => {
  const start = await open(`${HOME}#/signin`);
  const signedIn = await open((await google(start, 'code=good')).back, start);
  signedIn.session.setItem('acc.back', '#/app/x');
  const page = await open(`${HOME}?${FAILED}`, signedIn);
  assert.equal(page.signedIn(), true);
  assert.equal(page.address(), `${HOME}#/app/x`);
});

test('email links never carry an old error either', async () => {
  const redirect = (page, end) => plain(page.sent.find(request => request.path === `/auth/v1/${end}`).query.get('redirect_to'));
  const failed = await open(`${HOME}?ref=friend&code=old&${FAILED}`);
  failed.fillEmail();
  await failed.press('Email me a sign-in link');
  await failed.press('Forgot password');
  assert.equal(redirect(failed, 'otp'), `${HOME}?ref=friend&mail=signin`);
  assert.equal(redirect(failed, 'recover'), `${HOME}?ref=friend&mail=reset`);
  await failed.go('#/signin?mode=signup');
  await failed.signUp();
  assert.equal(redirect(failed, 'signup'), `${HOME}?ref=friend&mail=signup`);
  assert.match(failed.text(), /check your email and tap the confirmation link/);
  // the confirmation, sign-in or reset link opened in the same browser signs in
  const page = await open(emailed(failed, 'signup'), failed);
  assert.equal(page.signedIn(), true);
  assert.equal(page.address(), `${HOME}?ref=friend`);
});

// ask for a reset email on the sign-in page, and get the browser it was asked from
async function askForReset() {
  const page = await open(`${HOME}#/signin`);
  page.fillEmail();
  await page.press('Forgot password');
  assert.match(page.text(), /Check your email to reset your password/);
  return page;
}
const changes = page => page.sent.filter(request => request.path === '/auth/v1/user' && request.method === 'PUT');

test('a password reset link opens a page that sets the new password', async () => {
  const page = await open(`${HOME}?mail=reset&code=good`, await askForReset());
  assert.equal(page.signedIn(), true);
  assert.equal(page.address(), `${HOME}#/new-password`);
  await page.newPassword('a-new-password');
  assert.equal(changes(page).length, 1);
  assert.deepEqual(changes(page)[0].body.password, 'a-new-password');
  assert.match(changes(page)[0].auth, /^Bearer ey/); // as the person the link signed in
  assert.equal(page.address(), `${HOME}#/feed`);
  // the link is used up: the page is closed again
  await page.go('#/new-password');
  assert.match(page.text(), /opens from the link in a password reset email/);
});

test('the new password page stays open through a reload, for 15 minutes', async () => {
  const page = await open(`${HOME}?mail=reset&code=good`, await askForReset());
  const again = await open(page.address(), page);
  assert.match(again.text(), /New password again/);
  const saved = JSON.parse(page.session.getItem('acc.reset'));
  page.session.setItem('acc.reset', JSON.stringify({ ...saved, at: saved.at - 16 * 60_000 }));
  assert.match((await open(page.address(), page)).text(), /opens from the link in a password reset email/);
});

test('a password that does not match, is short or is refused is not saved', async () => {
  const page = await open(`${HOME}?code=good`, { ...(await askForReset()), weak: true });
  await page.newPassword('a-new-password', 'another-password');
  assert.match(page.text(), /aren't the same/);
  await page.newPassword('short');
  assert.match(page.text(), /at least 8 characters/);
  assert.equal(changes(page).length, 0);
  await page.newPassword('password1');
  assert.match(page.text(), /too easy to guess/);
  assert.equal(page.address(), `${HOME}#/new-password`);
});

test('without a valid reset link nobody gets to change a password', async () => {
  const closed = /opens from the link in a password reset email/;
  // signed out
  assert.match((await open(`${HOME}#/new-password`)).text(), closed);
  // signed in the ordinary way
  const start = await open(`${HOME}#/signin`);
  const signedIn = await open((await google(start, 'code=good')).back, start);
  assert.notEqual(signedIn.address(), `${HOME}#/new-password`);
  await signedIn.go('#/new-password');
  assert.match(signedIn.text(), closed);
  // a link the server refuses, or one opened in another browser
  for (const page of [await open(`${HOME}?code=used`, { ...(await askForReset()), badCode: true }), await open(`${HOME}?code=elsewhere`)]) {
    assert.equal(page.signedIn(), false);
    await page.go('#/new-password');
    assert.match(page.text(), closed);
  }
  // allowed for one account, signed in as another
  signedIn.session.setItem('acc.reset', JSON.stringify({ id: 'someone-else', at: Date.now() }));
  assert.match((await open(`${HOME}#/new-password`, signedIn)).text(), closed);
});

test('an email link opened in another browser says what to do next', async () => {
  const elsewhere = async (query, expected) => {
    const page = await open(`${HOME}?${query}`);
    assert.equal(page.signedIn(), false);
    assert.equal(page.address(), `${HOME}#/signin`);
    assert.match(page.text(), expected);
    assert.doesNotMatch(page.text(), FAILURE);
  };
  await elsewhere('mail=signup&code=x', /Your email is confirmed Your account is ready\. Sign in below/);
  // so does one that carries the number of a request made elsewhere
  await elsewhere(`mail=signup&sb_flow_id=${'a'.repeat(32)}&code=x`, /Your email is confirmed Your account is ready/);
  await elsewhere('mail=signup&error=access_denied&error_code=otp_expired', /may be confirmed already, so try signing in/);
  await elsewhere('mail=signin&code=x', /couldn't sign you in here\. It only works in the browser you asked from/);
  await elsewhere('mail=reset&code=x', /couldn't reset your password here/);
  await elsewhere('mail=reset&error=access_denied&error_code=otp_expired', /expired or was already used/);
});

// the address in a confirmation, sign-in or reset email, once Supabase has accepted it
const emailed = (page, end, nth = 0) => {
  const back = new URL(page.sent.filter(request => request.path === `/auth/v1/${end}`)[nth].query.get('redirect_to'));
  back.searchParams.set('code', 'good');
  return back.href;
};

test('pressing Create account again does not break the link in the first email', async () => {
  const answers = {};
  const page = await open(`${HOME}#/signin?mode=signup`, { answers });
  await page.signUp();
  answers['/auth/v1/signup'] = LIMIT(40); // refused: the first email is on its way
  await page.signUp();
  await page.signUp();
  const confirmed = await open(emailed(page, 'signup'), page);
  assert.equal(confirmed.signedIn(), true);
  assert.equal(confirmed.address(), HOME);
});

test('after asking for a second email, the link in the first one still signs in', async () => {
  const page = await open(`${HOME}#/signin`);
  page.fillEmail();
  await page.press('Email me a sign-in link');
  await page.press('Email me a sign-in link');
  const verifiers = [0, 1].map(nth => new URL(emailed(page, 'otp', nth)));
  const first = await open(verifiers[0].href, page);
  assert.equal(first.signedIn(), true);
  // each link is redeemed with the secret made for that email, not with the newest one
  const challenge = page.sent.filter(request => request.path === '/auth/v1/otp')[0].body.code_challenge;
  const { code_verifier: verifier } = first.sent.find(request => request.path === '/auth/v1/token').body;
  assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge);
});

const LIMIT = seconds => [429, { code: 'over_email_send_rate_limit', message: `For security purposes, you can only request this after ${seconds} seconds.` }];
const resends = page => page.sent.filter(request => request.path === '/auth/v1/resend');

test('after signing up, the confirmation email can be sent again once the minute is over', async () => {
  const page = await open(`${HOME}#/signin?mode=signup`);
  await page.signUp();
  assert.match(page.text(), /Look in your spam folder too/);
  const button = page.button('Send the email again');
  assert.equal(button.disabled, true);
  assert.match(button.textContent, /\((60|59) s\)/);
});

test('pressing Create account again does not show a refusal but the time left', async () => {
  const page = await open(`${HOME}#/signin?mode=signup`, { answers: { '/auth/v1/signup': LIMIT(47) } });
  await page.signUp();
  assert.match(page.text(), /We already sent you an email/);
  assert.doesNotMatch(page.text(), /For security purposes/);
  assert.match(page.button('Send the email again').textContent, /\((47|46) s\)/);
});

test('signing in before confirming offers the email again, with a link this browser can use', async () => {
  const answers = { '/auth/v1/token': [400, { code: 'email_not_confirmed', message: 'Email not confirmed' }], '/auth/v1/resend': [200, {}] };
  const page = await open(`${HOME}#/signin`, { answers });
  await page.signIn();
  assert.match(page.text(), /Confirm your email first/);
  const button = page.button('Send the email again');
  assert.equal(button.disabled, false);
  await button.onclick();
  assert.match(page.text(), /Sent again to person@example\.invalid/);
  assert.equal(resends(page).length, 1);
  assert.equal(resends(page)[0].body.type, 'signup');
  assert.ok(resends(page)[0].body.code_challenge);
  assert.equal(plain(resends(page)[0].query.get('redirect_to')), `${HOME}?mail=signup`);
  assert.equal(button.disabled, true); // a minute until the next one
  answers['/auth/v1/resend'] = LIMIT(30);
  await button.onclick();
  assert.match(page.text(), /already on its way/);
  assert.match(button.textContent, /\((30|29) s\)/);
});
