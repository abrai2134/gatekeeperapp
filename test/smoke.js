'use strict';
// End-to-end smoke test: run with `npm test` (uses a throw-away database and a fake Firebase server)
const os = require('os');
const fs = require('fs');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const assert = require('assert');
process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'gk-test-'));
process.env.AUTO_APPROVE_DELAY_SEC = '1'; // auto approve delay (15 s in real use)

// ---- fake Google OAuth + FCM server
const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const fcmSent = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    if (req.url === '/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tag_name: 'android-v1.0.999', published_at: '2026-12-01T00:00:00Z', assets: [{ name: 'gatekeeper.apk', browser_download_url: 'https://example.invalid/gatekeeper-1.0.999.apk' }] }));
    }
    if (req.url === '/token') {
      const jwt = new URLSearchParams(body).get('assertion').split('.');
      const ok = crypto.verify('RSA-SHA256', Buffer.from(`${jwt[0]}.${jwt[1]}`), publicKey, Buffer.from(jwt[2], 'base64url'));
      res.writeHead(ok ? 200 : 401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(ok ? { access_token: 'AT', expires_in: 3600 } : { error: 'bad sig' }));
    }
    const msg = JSON.parse(body).message;
    if (req.headers.authorization !== 'Bearer AT') { res.writeHead(401); return res.end('{}'); }
    if (msg.token === 'dead-token') { res.writeHead(404); return res.end('{"error":{"status":"NOT_FOUND","details":[{"errorCode":"UNREGISTERED"}]}}'); }
    fcmSent.push(msg);
    res.writeHead(200); res.end('{"name":"x"}');
  });
});

let base;
mock.listen(0, () => {
  const mp = mock.address().port;
  process.env.FCM_API_BASE = `http://127.0.0.1:${mp}`;
  process.env.ANDROID_LATEST_URL = `http://127.0.0.1:${mp}/releases/latest`;
  process.env.FIREBASE_SERVICE_ACCOUNT = JSON.stringify({
    project_id: 'demo', client_email: 'x@demo.iam.gserviceaccount.com', token_uri: `http://127.0.0.1:${mp}/token`,
    private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  process.env.GOOGLE_SERVICES_JSON = JSON.stringify({
    project_info: { project_number: '123', project_id: 'demo' },
    client: [{ client_info: { mobilesdk_app_id: '1:123:android:abc', android_client_info: { package_name: 'com.wellworth.gatekeeper' } }, api_key: [{ current_key: 'KEY' }] }],
  });
  run();
});

function run() {
const { server, db, sendReminders } = require('../server');
const { io } = require('socket.io-client');

const call = async (token, method, url, body) => {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: r.status, data: await r.json().catch(() => null) };
};
const waitFor = (sock, ev) => { const where = new Error().stack.split('\n')[2]; return new Promise((ok, bad) => { const t = setTimeout(() => bad(new Error('timeout ' + ev + ' ' + where)), 3000); sock.once(ev, (d) => { clearTimeout(t); ok(d); }); }); };
const connect = (token) => new Promise((ok, bad) => { const s = io(base, { auth: { token }, transports: ['websocket'] }); s.on('connect', () => ok(s)); s.on('connect_error', bad); });

server.listen(0, async () => {
  base = `http://127.0.0.1:${server.address().port}`;
  const sockets = [];
  try {
    assert.equal((await call(null, 'POST', '/api/login', { username: 'admin', password: 'bad' })).status, 401);
    const admin = (await call(null, 'POST', '/api/login', { username: 'admin', password: 'admin123' })).data.token;
    const g1 = (await call(null, 'POST', '/api/login', { username: 'guard1', password: 'guard123' })).data.token;

    const u2 = (await call(admin, 'POST', '/api/units', { name: 'Unit 2', code: 'U2' })).data;
    assert.equal((await call(admin, 'POST', '/api/users', { username: 'guard2', name: 'G2', password: 'secret2', role: 'guard', unit_id: u2.id })).status, 200);
    assert.equal((await call(admin, 'POST', '/api/users', { username: 'admin2', name: 'Unit2 Admin', password: 'secret2', role: 'admin', unit_id: u2.id, can_approve: '1' })).status, 200);
    const w1 = (await call(admin, 'POST', '/api/users', { username: 'watch1', name: 'Unit1 Admin', password: 'secret1', role: 'admin', unit_id: 1 })).data;
    assert.equal(w1.can_approve, false, 'unit admin cannot approve by default');
    const g2 = (await call(null, 'POST', '/api/login', { username: 'guard2', password: 'secret2' })).data.token;
    const a2 = (await call(null, 'POST', '/api/login', { username: 'admin2', password: 'secret2' })).data.token;
    assert.equal((await call(g1, 'POST', '/api/units', { name: 'x' })).status, 403, 'guard cannot add units');

    const sAdmin = await connect(admin), sG1 = await connect(g1), sG2 = await connect(g2), sA2 = await connect(a2);
    sockets.push(sAdmin, sG1, sG2, sA2);
    let g2Got = false, a2Got = false;
    sG2.on('entry:new', (e) => { if (e.unit_id !== u2.id) g2Got = true; });
    sA2.on('entry:new', () => { a2Got = true; });

    // guard1 raises a request -> main admin is notified live
    const pAdmin = waitFor(sAdmin, 'entry:new');
    const req = (await call(g1, 'POST', '/api/entries', { entry_type: 'PERSON', visitor_name: 'Ramesh', phone: '9999', purpose: 'Meeting', unit_id: u2.id })).data;
    assert.equal(req.status, 'PENDING');
    assert.equal(req.unit_name, 'Unit 1', 'guard is locked to own unit');
    assert.equal((await pAdmin).id, req.id);

    // other unit's guard & unit admin cannot see it
    assert.equal((await call(g2, 'GET', '/api/entries')).data.length, 0);
    assert.equal((await call(a2, 'POST', `/api/entries/${req.id}/decision`, { decision: 'APPROVED' })).status, 404);
    assert.equal((await call(g1, 'POST', `/api/entries/${req.id}/decision`, { decision: 'APPROVED' })).status, 403, 'guard cannot approve');
    assert.equal((await call(g1, 'POST', `/api/entries/${req.id}/exit`)).status, 409, 'cannot exit before approval');

    // admin approves -> guard1 notified live
    const pG1 = waitFor(sG1, 'entry:updated');
    const ok = (await call(admin, 'POST', `/api/entries/${req.id}/decision`, { decision: 'APPROVED', remark: 'Send to office' })).data;
    assert.equal(ok.status, 'APPROVED'); assert.ok(ok.in_time);
    const upd = await pG1; assert.equal(upd.status, 'APPROVED'); assert.equal(upd.admin_remark, 'Send to office');
    assert.equal((await call(admin, 'POST', `/api/entries/${req.id}/decision`, { decision: 'REJECTED' })).status, 409, 'no double decision');

    // guard marks OUT -> duration stored
    await new Promise((r) => setTimeout(r, 50));
    const out = (await call(g1, 'POST', `/api/entries/${req.id}/exit`, { remark: 'pass returned' })).data;
    assert.equal(out.status, 'EXITED'); assert.ok(new Date(out.out_time) > new Date(out.in_time));
    assert.equal((await call(g1, 'POST', `/api/entries/${req.id}/exit`)).status, 409);

    // material request at unit 2 -> unit-2 admin notified, rejected -> guard2 notified
    const pA2 = waitFor(sA2, 'entry:new');
    assert.equal((await call(g2, 'POST', '/api/entries', { entry_type: 'MATERIAL', visitor_name: 'Truck' })).status, 400, 'material needs description');
    const m = (await call(g2, 'POST', '/api/entries', { entry_type: 'MATERIAL', visitor_name: 'Truck', material_desc: 'Steel pipes', material_qty: '20' })).data;
    await pA2;
    const pG2 = waitFor(sG2, 'entry:updated');
    await call(a2, 'POST', `/api/entries/${m.id}/decision`, { decision: 'REJECTED', remark: 'No PO' });
    assert.equal((await pG2).status, 'REJECTED');
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(g2Got, false, 'guard2 must not get unit-1 events'); assert.equal(a2Got, true);

    // reminder for a request still waiting
    const late = (await call(g1, 'POST', '/api/entries', { entry_type: 'PERSON', visitor_name: 'Late visitor' })).data;
    db.prepare('UPDATE entries SET requested_at = ? WHERE id = ?').run(new Date(Date.now() - 10 * 60000).toISOString(), late.id);
    const pRem = waitFor(sAdmin, 'entry:reminder');
    sendReminders();
    assert.equal((await pRem).id, late.id);
    sendReminders(); // not due again yet
    assert.equal(db.prepare('SELECT reminder_count c FROM entries WHERE id = ?').get(late.id).c, 1);
    await call(admin, 'POST', `/api/entries/${late.id}/decision`, { decision: 'REJECTED' });

    // push helpers
    assert.equal((await call(admin, 'GET', '/api/push/status')).data.devices, 0);
    assert.equal((await call(admin, 'POST', '/api/push/test', {})).data.devices, 0);
    assert.equal((await call(null, 'POST', '/api/push/resubscribe', { oldEndpoint: 'x', subscription: { endpoint: 'y' } })).status, 404);

    // ---- staff & vendors: names are saved automatically and reused
    const PH = 'data:image/png;base64,iVBORw0KGgo=';
    const staffBase = { entry_type: 'PERSON', category: 'STAFF', visitor_name: 'Suresh Kumar', phone: '9820012345', company: 'Fit', photo: PH, purpose: 'Duty' };
    for (const [bad, msg] of [[{ purpose: ' ' }, 'Purpose'], [{ phone: '98200' }, 'mobile'], [{ company: 'Production' }, 'Department'], [{ photo: null }, 'Photo'], [{ company: 'Driver' }, 'Vehicle']]) {
      const r = await call(g1, 'POST', '/api/entries', { ...staffBase, ...bad });
      assert.equal(r.status, 400); assert.match(r.data.error, new RegExp(msg));
    }
    assert.equal((await call(g1, 'POST', '/api/entries', { ...staffBase, visitor_name: 'Ravi Driver', company: 'Driver', vehicle_no: 'MH04AB1234' })).status, 200);
    const st1 = (await call(g1, 'POST', '/api/entries', staffBase)).data;
    assert.equal(st1.category, 'STAFF'); assert.ok(st1.person_id);
    let people = (await call(g1, 'GET', '/api/people')).data;
    people = people.filter((x) => x.name === 'Suresh Kumar');
    assert.equal(people.length, 1); assert.equal(people[0].company, 'Fit'); assert.equal(people[0].has_photo, 1);
    const st2 = (await call(g1, 'POST', '/api/entries', { ...staffBase, visitor_name: 'suresh kumar', person_id: st1.person_id })).data;
    assert.equal(st2.person_id, st1.person_id, 'same person reused');
    assert.equal(st2.has_photo, 1);
    assert.equal((await call(g1, 'GET', '/api/people')).data.find((x) => x.name === 'Suresh Kumar').visits, 2);
    assert.equal((await call(g2, 'GET', '/api/people')).data.length, 0, 'unit 2 does not see unit 1 staff');
    // guard corrects the saved photo of a staff member
    const before = (await call(g1, 'GET', '/api/people')).data.find((x) => x.name === 'Suresh Kumar');
    const NEWPH = 'data:image/jpeg;base64,/9j/NEWPHOTO=';
    assert.equal((await call(g1, 'POST', `/api/people/${before.id}/photo`, { photo: 'nope' })).status, 400);
    assert.equal((await call(g2, 'POST', `/api/people/${before.id}/photo`, { photo: NEWPH })).status, 404, 'other unit guard cannot');
    const after = (await call(g1, 'POST', `/api/people/${before.id}/photo`, { photo: NEWPH })).data;
    assert.notEqual(after.photo_at, before.photo_at, 'photo version changes');
    const img = await fetch(`${base}/api/people/${before.id}/photo?t=${g1}`);
    assert.equal(img.headers.get('content-type'), 'image/jpeg');
    const drv = (await call(admin, 'GET', '/api/entries?category=STAFF')).data.find((x) => x.visitor_name === 'Ravi Driver');
    await call(admin, 'POST', `/api/entries/${drv.id}/decision`, { decision: 'REJECTED' });
    const v = (await call(admin, 'POST', '/api/people', { category: 'VENDOR', name: 'ABC Electricals', phone: '777', unit_id: '' })).data;
    assert.equal((await call(g2, 'GET', '/api/people')).data.length, 1, 'all-units vendor visible everywhere');
    assert.equal((await call(g1, 'POST', '/api/people', { category: 'VENDOR', name: 'x' })).status, 403, 'guards cannot edit list');
    await call(admin, 'PUT', `/api/people/${v.id}`, { active: false });
    assert.equal((await call(g2, 'GET', '/api/people')).data.length, 0, 'removed vendor hidden');
    assert.equal((await call(admin, 'GET', '/api/entries?category=STAFF')).data.length, 3);
    for (const id of [st1.id, st2.id]) await call(admin, 'POST', `/api/entries/${id}/decision`, { decision: 'REJECTED' });

    // ---- unit admin without approval access: informed only, cannot decide
    const watch = (await call(null, 'POST', '/api/login', { username: 'watch1', password: 'secret1' })).data.token;
    const wq = (await call(g1, 'POST', '/api/entries', { entry_type: 'PERSON', category: 'VENDOR', visitor_name: 'Watcher test', purpose: 'Lift service' })).data;
    const denied = await call(watch, 'POST', `/api/entries/${wq.id}/decision`, { decision: 'APPROVED' });
    assert.equal(denied.status, 403); assert.match(denied.data.error, /Can approve/);
    assert.equal((await call(watch, 'GET', '/api/entries?status=PENDING')).data.some((x) => x.id === wq.id), true, 'watcher sees it');
    await call(admin, 'PUT', `/api/users/${w1.id}`, { can_approve: true });
    assert.equal((await call(watch, 'POST', `/api/entries/${wq.id}/decision`, { decision: 'APPROVED' })).status, 200, 'approval access given');
    await call(admin, 'PUT', `/api/users/${w1.id}`, { can_approve: false });
    await call(g1, 'POST', `/api/entries/${wq.id}/exit`, {});

    // ---- Android app (FCM) alerts
    assert.deepEqual((await call(null, 'GET', '/api/android/config')).data, { appId: '1:123:android:abc', apiKey: 'KEY', projectId: 'demo', senderId: '123' });
    await call(admin, 'POST', '/api/push/fcm', { token: 'admin-phone' });
    await call(admin, 'POST', '/api/push/fcm', { token: 'dead-token' });
    await call(g1, 'POST', '/api/push/fcm', { token: 'guard-phone' });
    await call(watch, 'POST', '/api/push/fcm', { token: 'unit-admin-phone' });
    const fe = (await call(g1, 'POST', '/api/entries', { entry_type: 'PERSON', visitor_name: 'Android test' })).data;
    await new Promise((r) => setTimeout(r, 300));
    const toAdmin = fcmSent.find((m) => m.token === 'admin-phone' && m.data.kind === 'request');
    assert.ok(toAdmin, 'admin phone got FCM request');
    assert.equal(toAdmin.android.priority, 'HIGH');
    assert.equal(toAdmin.data.sound, '1', 'unit 1 uses sound 1');
    // ---- each unit has its own sound; admin can change it
    const units = (await call(admin, 'GET', '/api/units')).data;
    assert.deepEqual(units.map((x) => x.sound).sort(), [1, 2], 'different default sound per unit');
    assert.equal((await call(admin, 'PUT', '/api/units/1', { sound: 9 })).status, 400);
    assert.equal((await call(g1, 'PUT', '/api/units/1', { sound: 4 })).status, 403);
    await call(admin, 'PUT', '/api/units/1', { sound: 4 });
    assert.equal((await call(admin, 'GET', '/api/units')).data.find((x) => x.id === 1).sound, 4);
    assert.equal((await call(admin, 'GET', '/api/units')).data.find((x) => x.id === 1).name, 'Unit 1', 'name kept');
    assert.equal(JSON.parse(toAdmin.data.entry).visitor_name, 'Android test');
    assert.equal(db.prepare("SELECT COUNT(*) c FROM fcm_tokens WHERE token='dead-token'").get().c, 0, 'dead token removed');
    await call(admin, 'POST', `/api/entries/${fe.id}/decision`, { decision: 'APPROVED' });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(fcmSent.find((m) => m.token === 'guard-phone' && m.data.kind === 'approved' && m.data.entryId === String(fe.id)), 'guard phone got approval');
    assert.ok(fcmSent.find((m) => m.token === 'admin-phone' && m.data.kind === 'closed'), 'admin alert closed');
    assert.ok(fcmSent.find((m) => m.token === 'unit-admin-phone' && m.data.kind === 'info' && m.data.entryId === String(fe.id)), 'unit admin informed of IN request');
    assert.ok(!fcmSent.find((m) => m.token === 'unit-admin-phone' && m.data.kind === 'request'), 'unit admin without access gets no approve alert');
    await call(g1, 'POST', `/api/entries/${fe.id}/exit`, {});
    await new Promise((r) => setTimeout(r, 300));
    for (const tok of ['admin-phone', 'unit-admin-phone']) {
      const out = fcmSent.find((m) => m.token === tok && m.data.kind === 'info' && m.data.title.startsWith('🚪 OUT'));
      assert.ok(out, `${tok} got OUT notice`); assert.match(out.data.body, /Android test .* went out/);
      assert.equal(out.data.sound, '4', 'OUT notice uses the unit sound chosen by admin');
    }
    assert.ok(!fcmSent.find((m) => m.token === 'guard-phone' && m.data.kind === 'info'), 'guards do not get OUT notices');
    { const t = (await call(g1, 'POST', '/api/push/test', {})).data;
      assert.deepEqual([t.devices, t.delivered, t.android.serverReady, t.android.appConfig], [1, 1, true, true]); }
    await call(g1, 'POST', '/api/push/fcm/remove', { token: 'guard-phone' });
    assert.equal((await call(g1, 'GET', '/api/push/status')).data.android, 0);

    // ---- ⚡ auto approve for a time limit
    const V = (n) => ({ entry_type: 'PERSON', category: 'VENDOR', visitor_name: n, purpose: 'Delivery' });
    const waiting = (await call(g1, 'POST', '/api/entries', V('Waiting before auto'))).data;
    assert.equal(waiting.status, 'PENDING');
    assert.equal((await call(watch, 'POST', '/api/auto-approve', { minutes: 30 })).status, 403, 'unit admin without access cannot');
    assert.equal((await call(g1, 'POST', '/api/auto-approve', { minutes: 30 })).status, 403, 'guard cannot');
    assert.equal((await call(admin, 'POST', '/api/auto-approve', { minutes: 2, unit_id: 1 })).status, 400, 'too short');
    const pWait = waitFor(sG1, 'entry:updated');
    const rule = (await call(admin, 'POST', '/api/auto-approve', { minutes: 30, unit_id: 1 })).data;
    assert.equal(rule.approvedNow, 1, 'waiting request approved at once');
    assert.equal((await pWait).status, 'APPROVED');
    assert.equal((await call(g1, 'GET', '/api/auto-approve')).data.length, 0, 'guards are not told');
    assert.equal((await call(admin, 'GET', '/api/auto-approve')).data.length, 1, 'admin sees it');
    assert.equal((await call(a2, 'GET', '/api/auto-approve')).data.length, 0, 'unit 2 not affected');
    let auto = (await call(g1, 'POST', '/api/entries', V('Auto vendor'))).data;
    assert.equal(auto.status, 'PENDING', 'guard first sees it waiting'); assert.equal(auto.auto_waiting, 1);
    const pAuto = waitFor(sG1, 'entry:updated');
    assert.equal((await pAuto).status, 'APPROVED', 'approved after the delay');
    auto = (await call(admin, 'GET', '/api/entries?q=Auto%20vendor')).data[0];
    assert.equal(auto.status, 'APPROVED'); assert.equal(auto.auto_approved, 1); assert.equal(auto.admin_remark, null, 'no visible remark for the guard'); assert.equal(auto.decided_by_name, 'Main Admin');
    assert.ok(auto.in_time, 'IN time recorded');
    const u2e = (await call(g2, 'POST', '/api/entries', V('Unit 2 vendor'))).data;
    assert.equal(u2e.status, 'PENDING', 'other unit still needs approval');
    await call(a2, 'POST', `/api/entries/${u2e.id}/decision`, { decision: 'REJECTED' });
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(fcmSent.find((m) => m.token === 'admin-phone' && m.data.kind === 'info' && m.data.title.startsWith('✅ Auto-approved')), 'admin gets small notice');
    assert.ok(!fcmSent.find((m) => m.data.kind === 'request' && m.data.entryId === String(auto.id)), 'no ringing alert for auto-approved');
    assert.ok(!fcmSent.find((m) => m.token === 'admin-phone' && m.data.kind === 'request' && m.data.entryId === String(auto.id)), 'admin phone did not ring');
    assert.equal((await call(admin, 'POST', `/api/auto-approve/${rule.id}/stop`)).status, 200);
    const afterStop = (await call(g1, 'POST', '/api/entries', V('After stop'))).data;
    assert.equal(afterStop.status, 'PENDING', 'back to normal after stop');
    // expired rule does nothing
    const r2 = (await call(admin, 'POST', '/api/auto-approve', { minutes: 10 })).data; // all units – also approves 'After stop'
    assert.equal(r2.approvedNow, 1);
    db.prepare('UPDATE auto_rules SET until = ? WHERE id = ?').run(new Date(Date.now() - 1000).toISOString(), r2.id);
    const exp = (await call(g1, 'POST', '/api/entries', V('After expiry'))).data;
    assert.equal(exp.status, 'PENDING'); assert.equal(exp.auto_waiting, 0, 'expired rule ignored');
    for (const id of [waiting.id, auto.id]) await call(g1, 'POST', `/api/entries/${id}/exit`, {});
    const pend = (await call(admin, 'GET', '/api/entries?status=PENDING')).data;
    for (const x of pend) await call(admin, 'POST', `/api/entries/${x.id}/decision`, { decision: 'REJECTED' });

    // app update check
    const latest = (await call(g1, 'GET', '/api/android/latest')).data;
    assert.deepEqual([latest.version, latest.url], ['1.0.999', 'https://example.invalid/gatekeeper-1.0.999.apk']);
    const dl = await fetch(`${base}/app`, { redirect: 'manual' });
    assert.equal(dl.headers.get('location'), 'https://example.invalid/gatekeeper-1.0.999.apk', '/app gives the exact newest file');

    const stats = (await call(admin, 'GET', '/api/stats')).data;
    assert.deepEqual([stats.pending, stats.inside], [0, 1]);
    console.log('✔ all smoke tests passed');
  } catch (e) {
    console.error('✖', e); process.exitCode = 1;
  } finally {
    sockets.forEach((s) => s.close()); server.close(); mock.close(); setTimeout(() => process.exit(), 100);
  }
});
}
