#!/usr/bin/env node
/*
 * REAL-BROWSER TESTS (Master Plan phase K) - the same file lives in both repos (it reads agent-layer/config.json to know which tool it is in).
 *
 *   cd ci && npm ci
 *   node browser-tests.js --browser chromium            # also: firefox | webkit | msedge | chrome (system browsers, no download)
 *   node browser-tests.js --browser msedge --only file  # only the downloaded-file (file://) smoke test
 *
 * 1. HTTP mode: serves the repository over a local web server and opens each in-repo runner page in a fresh browser context. Each runner
 *    drives the REAL tool in an iframe (engine regression against the baseline, engine parity, markup safety, escaping snapshot) and prints a
 *    result line in #status. This script waits for it and requires it to start with PASS.
 * 2. FILE mode: opens the tool straight from disk (file://), the way a downloaded copy is used, and checks that it loads without errors, that the
 *    agent layer and engine exports are present, that saved data (localStorage) and the audit store (IndexedDB) work, and records every network request
 *    the page makes (evidence for the "no network" work: nothing is claimed here, the list is simply reported).
 * Exit code 0 only if every test passes.
 */
'use strict';
const fs = require('fs');
const http = require('http');
const path = require('path');
const { pathToFileURL } = require('url');
const pw = require('playwright-core');

const REPO = path.resolve(__dirname, '..');
const args = process.argv.slice(2);
const opt = (name, dflt) => { const i = args.indexOf('--' + name); return i >= 0 ? args[i + 1] : dflt; };
const BROWSER = opt('browser', 'chromium'), ONLY = opt('only', 'all'), QUICK = args.includes('--quick');
const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'agent-layer', 'config.json'), 'utf8'));
const TOOL_HTML = path.basename(cfg.html), TOOL = cfg.tool;

const PAGES = TOOL === 'rm'
  ? [['engine regression baseline', 'tests/rm-regression-runner.html'], ['engine parity (export vs real engines)', 'tests/rm-parity-runner.html'],
     ['markup safety probe', 'tests/rm-markup-runner.html?mode=probe'], ['escaping snapshot', 'tests/rm-markup-runner.html?mode=snapshot']]
  : [['engine regression baseline', 'tests/itsm-regression-runner.html'], ['engine parity (export vs real engines)', 'tests/itsm-parity-runner.html'],
     ['markup safety probe', 'tests/itsm-markup-runner.html?mode=probe'], ['escaping snapshot', 'tests/itsm-markup-runner.html?mode=snapshot']];
const DONE = /^(PASS|PARITY PASS|DIFF|PARITY FAILED|SNAPSHOT DIFFERS|MARKUP RAN|Runner error|Recorded)/;

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.json': 'application/json; charset=utf-8', '.css': 'text/css; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
function serve() {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      const rel = decodeURIComponent(req.url.split('?')[0]).replace(/^\/+/, '') || 'index.html';
      const file = path.resolve(REPO, rel);
      if (!file.startsWith(REPO + path.sep) || rel.split('/').includes('node_modules') || rel.split('/').includes('.git')) { res.writeHead(403); return res.end('forbidden'); }
      fs.readFile(file, (err, buf) => {
        if (err) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' }); res.end(buf);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
}

async function launch() {
  const sys = { msedge: 'msedge', chrome: 'chrome' };
  if (sys[BROWSER]) return settleBeforeLeaving(await pw.chromium.launch({ channel: sys[BROWSER], headless: true }));
  if (!pw[BROWSER]) throw new Error('unknown browser ' + BROWSER);
  return settleBeforeLeaving(await pw[BROWSER].launch({ headless: true }));
}

const results = [];
// In GitHub Actions a failure also becomes an ANNOTATION on the run (readable without logging in), so the reason is visible from the run summary.
const CR = String.fromCharCode(13), LF = String.fromCharCode(10);
const annotate = (name, detail) => {
  if (!process.env.GITHUB_ACTIONS) return;
  const title = String(name).split(':').join(' ').split(',').join(' ').split(CR).join(' ').split(LF).join(' ');
  const body = String(detail || 'failed').slice(0, 900).split('%').join('%25').split(CR).join('%0D').split(LF).join('%0A');
  console.log('::error title=' + title + '::' + body);
};
const note = (ok, name, detail, secs) => { results.push({ ok, name }); if (!ok) annotate(name, detail); console.log((ok ? 'PASS ' : 'FAIL ') + name + (secs !== undefined ? '  (' + secs.toFixed(1) + 's)' : '') + (detail ? '\n      ' + String(detail).replace(/\n/g, '\n      ').slice(0, 1500) : '')); };

async function httpTests(browser, base) {
  for (const [name, rel] of PAGES) {
    if (QUICK && /snapshot|probe/.test(rel)) continue;
    // Deterministic runs: no service worker (RM's registers one that force-reloads every open page once it activates, which restarted the runner
    // page in Firefox/WebKit) and no outside network (the tools fetch fonts and a GitHub-hosted content file whose arrival time changed what was on screen).
    const ctx = await browser.newContext({ serviceWorkers: 'block' });
    await ctx.route((u) => !u.href.startsWith(base + '/'), (r) => r.abort());
    const page = await ctx.newPage();
    const t0 = Date.now(), seen = [];
    page.on('pageerror', (e) => seen.push('pageerror: ' + String(e.message).slice(0, 200)));
    page.on('console', (m) => { if (m.type() === 'error' || m.type() === 'warning') seen.push(m.type() + ': ' + m.text().slice(0, 200)); });
    page.on('requestfailed', (r) => seen.push('request failed: ' + r.url().replace(/\?.*$/, '') + ' ' + ((r.failure() || {}).errorText || '')));
    try {
      await page.goto(base + '/' + rel, { waitUntil: 'load' });
      await page.waitForFunction((re) => { const el = document.getElementById('status'); return !!el && new RegExp(re).test(el.textContent); }, DONE.source, { timeout: 120000, polling: 500 });
      const text = (await page.textContent('#status')).trim();
      const ok = /^(PASS|PARITY PASS)/.test(text);
      note(ok, BROWSER + ' / ' + name, ok ? text.slice(0, 160) : text + '\n' + ((await page.textContent('#out').catch(() => '')) || '').slice(0, 900), (Date.now() - t0) / 1000);
    } catch (e) {
      // Diagnostics for a hang: what the runner page said, whether the tool frame loaded, and any errors / failed requests the browser reported.
      const diag = await page.evaluate(() => { const f = document.getElementById('tool'); let st = ''; try { st = f && f.contentDocument ? f.contentDocument.readyState : 'no frame doc'; } catch (x) { st = 'frame access: ' + x.message; } return 'status="' + ((document.getElementById('status') || {}).textContent || '') + '" frame.readyState=' + st + ' out="' + ((document.getElementById('out') || {}).textContent || '').slice(0, 200) + '"'; }).catch((x) => 'page unreadable: ' + x.message);
      note(false, BROWSER + ' / ' + name, String(e.message).slice(0, 120) + ' | ' + diag + ' | browser said: ' + (seen.slice(0, 6).join(' ;; ') || 'nothing'), (Date.now() - t0) / 1000);
    }
    await ctx.close();
  }
}

/* Workspace backup and restore points (W6) in a real browser: a real download, a real file upload, a real reload and real IndexedDB. */
async function backupTests(browser, base) {
  const NAME = BROWSER + ' / workspace backup and restore (download, import, restore point, hostile file, unescaped text)';
  const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  await ctx.route((u) => !u.href.startsWith(base + '/'), (r) => r.abort());
  const page = await ctx.newPage(), t0 = Date.now(), bad = [], errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'wb-'));
  const settle = () => page.waitForTimeout(700);
  try {
    const seed = TOOL === 'rm'
      ? { rm_state_v1: JSON.stringify({ releases: [{ id: 'e2e1', name: 'E2E release', type: 'minor', gates: [], rag: 'green', status: 'planning', environments: {}, envPath: ['DEV'] }], defects: [], dora: {}, settings: {} }), rm_theme: 'dark' }
      : { itsm_session_E2E: JSON.stringify({ sev: 'P2', savedAt: Date.now() }), itsm_timeline: JSON.stringify([{ t: 'x' }]), itsm_theme: 'dark' };
    await page.goto(base + '/' + TOOL_HTML, { waitUntil: 'load' });
    await page.evaluate((entries) => { localStorage.clear(); Object.keys(entries).forEach((k) => localStorage.setItem(k, entries[k])); }, seed);
    await page.reload({ waitUntil: 'load' }); await settle();
    const collect = () => page.evaluate(() => WorkspaceBackup.collect());
    const original = await collect();
    // the tool itself may add its own saved items while loading (for example empty lists): the seeded items must all be there, and are compared by value below
    Object.keys(seed).forEach((k) => { if (original[k] !== seed[k] && !(k === 'rm_state_v1')) bad.push('seeded item missing or changed: ' + k); });
    const differing = (a, b) => Array.from(new Set(Object.keys(a).concat(Object.keys(b)))).filter((k) => a[k] !== b[k]).map((k) => k + ' (' + String(a[k]).slice(0, 40) + ' -> ' + String(b[k]).slice(0, 40) + ')').join('; ');

    // 1. a real download of the backup file, and the reminder bookkeeping
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.evaluate(() => document.getElementById('wb-export').click())]);
    const file = path.join(tmp, dl.suggestedFilename()); await dl.saveAs(file);
    const text = fs.readFileSync(file, 'utf8');
    const parsed = await page.evaluate((t) => { const r = WorkspaceBackup.parse(t); return { ok: r.ok, errors: r.errors, n: r.entries && Object.keys(r.entries).length }; }, text);
    if (!parsed.ok || parsed.n !== Object.keys(original).length) bad.push('the downloaded file is not a valid backup: ' + JSON.stringify(parsed));
    if (!/-workspace-backup-\d{4}-\d\d-\d\d\.json$/.test(dl.suggestedFilename())) bad.push('unexpected file name ' + dl.suggestedFilename());
    if (!(await page.evaluate((t) => !!localStorage.getItem('wb_' + t + '_last_export'), TOOL))) bad.push('the export time was not recorded');

    // 2. wipe the workspace, import the file through the real file input, confirm in the real dialog
    await page.evaluate(() => { Object.keys(WorkspaceBackup.collect()).forEach((k) => localStorage.removeItem(k)); });
    if (Object.keys(await collect()).length) bad.push('the test could not empty the workspace');
    await page.setInputFiles('#wb-file', file);
    await page.waitForSelector('#wb-dialog[open] #wb-confirm', { timeout: 8000 });
    const dlgText = await page.textContent('#wb-dialog');
    if (!/Replace your data with this backup/.test(dlgText) || !/In the file/.test(dlgText)) bad.push('the import preview did not show: ' + dlgText.slice(0, 120));
    await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.click('#wb-confirm')]);
    await settle();
    const restored = await collect();
    if (differing(original, restored)) bad.push('after the import the workspace is not what was exported: ' + differing(original, restored));
    if (await page.evaluate((t) => sessionStorage.getItem('wb_pending_' + t), TOOL)) bad.push('the parked safety copy was not consumed');
    const points = await page.evaluate(() => WorkspaceBackup.listRestorePoints().then((a) => a.map((p) => p.reason + '|' + p.auto)));
    if (!points.some((p) => /^Before importing .*\|true$/.test(p))) bad.push('no automatic restore point was saved before the import: ' + points.join(' ; '));

    // 3. a file that names a key outside the tool is refused and nothing changes
    const hostile = JSON.parse(text); hostile.entries.agent_revoked_v1 = '0'; hostile.keyCount += 1;
    const hf = path.join(tmp, 'hostile.json'); fs.writeFileSync(hf, JSON.stringify(hostile));
    await page.setInputFiles('#wb-file', hf);
    await page.waitForSelector('#wb-dialog[open]', { timeout: 8000 });
    const ht = await page.textContent('#wb-dialog');
    if (!/cannot be loaded/.test(ht) || !/does not belong/.test(ht)) bad.push('the hostile file was not refused: ' + ht.slice(0, 140));
    await page.evaluate(() => document.getElementById('wb-dialog').close());
    { const now = await collect(); if (differing(original, now) || (await page.evaluate(() => localStorage.getItem('agent_revoked_v1'))) !== null) bad.push('the hostile file changed something: ' + differing(original, now)); }

    // 4. restore points survive a reload (real IndexedDB) and a restore brings the data back; text typed into a label stays text
    const PAYLOAD = '<img src=x onerror="window.__xss=1">';
    await page.evaluate((p) => WorkspaceBackup.createRestorePoint(p, false), PAYLOAD);
    await page.evaluate(() => { Object.keys(WorkspaceBackup.collect()).forEach((k) => localStorage.removeItem(k)); });
    await page.reload({ waitUntil: 'load' }); await settle();
    const panel = await page.evaluate(() => ({ imgs: document.querySelectorAll('#wb-panel img').length, xss: window.__xss || 0, text: document.getElementById('wb-panel').textContent }));
    if (panel.imgs || panel.xss) bad.push('a restore point label was treated as markup');
    if (!panel.text.includes(PAYLOAD)) bad.push('the label was not shown as plain text');
    const rows = await page.evaluate(() => [...document.querySelectorAll('#wb-panel .wb-pt')].map((r) => r.firstElementChild.firstElementChild.textContent));
    const idx = rows.findIndex((r) => r.includes('onerror'));
    if (idx < 0) bad.push('the restore point is not listed after a reload');
    else {
      await page.evaluate((i) => document.querySelectorAll('#wb-panel .wb-pt')[i].querySelector('button').click(), idx);
      await page.waitForSelector('#wb-dialog[open] #wb-confirm', { timeout: 8000 });
      await Promise.all([page.waitForEvent('load', { timeout: 20000 }), page.click('#wb-confirm')]);
      await settle();
      { const now = await collect(); if (differing(original, now)) bad.push('restoring the restore point did not bring the data back: ' + differing(original, now)); }
    }
    // 5. a restore point can be downloaded as an ordinary backup file (for filing in a wiki or record); the readable summary can be copied; the settings stick
    const [dl2] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.evaluate(() => { const b = [...document.querySelectorAll('#wb-panel .wb-pt button')].find((x) => x.textContent === 'Download'); if (b) b.click(); else throw new Error('no Download button on a restore point'); })]);
    const f2 = path.join(tmp, dl2.suggestedFilename()); await dl2.saveAs(f2);
    if (!/-restore-point-\d{4}-\d\d-\d\d\.json$/.test(dl2.suggestedFilename())) bad.push('unexpected restore point file name ' + dl2.suggestedFilename());
    const ok2 = await page.evaluate((t) => WorkspaceBackup.parse(t).ok, fs.readFileSync(f2, 'utf8'));
    if (!ok2) bad.push('a downloaded restore point is not a valid backup file');
    await page.evaluate(() => document.getElementById('wb-copy').click());
    await page.waitForFunction(() => !!document.getElementById('wb-summary') || /Summary copied/.test(document.body.textContent), null, { timeout: 8000 }).catch(() => bad.push('copying the summary neither copied nor showed the text to copy'));
    const sumText = await page.evaluate(() => { const t = document.getElementById('wb-summary'); return t ? t.value : null; });
    if (sumText !== null && (!/workspace summary/.test(sumText) || /undefined/.test(sumText))) bad.push('the summary text is wrong: ' + sumText.slice(0, 100));
    await page.evaluate(() => { const d = document.getElementById('wb-dialog'); if (d && d.open) d.close(); });
    await page.evaluate(() => { const s = document.getElementById('wb-keep-days'); s.value = '0'; s.dispatchEvent(new Event('change')); });
    if ((await page.evaluate(() => WorkspaceBackup.settings().keepDays)) !== 0) bad.push('the retention setting did not stick');
    await page.reload({ waitUntil: 'load' }); await settle();
    if ((await page.evaluate(() => WorkspaceBackup.settings().keepDays)) !== 0) bad.push('the retention setting did not survive a reload');
    await page.evaluate(() => WorkspaceBackup.setSettings({ keepDays: 365 }));

    // 6. close to the browser's storage limit: an import that cannot fit is refused cleanly and the data is exactly as it was
    const before6 = await collect();
    // fill the origin's storage EXACTLY (large pieces first, then smaller ones), then free 30,000 characters: far less than the 60,000 the import needs
    const headroom = await page.evaluate(() => {
      const fill = (size, prefix) => { const c = 'x'.repeat(size); let n = 0; try { for (;; n++) localStorage.setItem(prefix + n, c); } catch (e) { /* full at this size */ } return n; };
      fill(100000, 'zz_a_'); fill(10000, 'zz_b_'); fill(1000, 'zz_c_'); fill(100, 'zz_d_'); fill(1, 'zz_e_');
      localStorage.removeItem('zz_a_0'); localStorage.setItem('zz_tail', 'x'.repeat(70000));
      let can = 0; try { localStorage.setItem('zz_probe', 'y'.repeat(60000)); can = 1; localStorage.removeItem('zz_probe'); } catch (e) { /* expected */ }
      return can;
    });
    if (headroom) bad.push('test set-up: the storage was not full enough to prove the point');
    const big = JSON.parse(text); const pre = TOOL === 'rm' ? 'rm_' : 'itsm_'; big.entries[pre + 'zz_big'] = 'y'.repeat(60000); big.keyCount += 1;
    const bf = path.join(tmp, 'big.json'); fs.writeFileSync(bf, JSON.stringify(big));
    await page.setInputFiles('#wb-file', bf);
    await page.waitForSelector('#wb-dialog[open] #wb-confirm', { timeout: 8000 });
    await page.click('#wb-confirm');
    await page.waitForFunction(() => { const e = document.getElementById('wb-err'); return e && e.style.display === 'block'; }, null, { timeout: 15000 }).catch(() => bad.push('no message when the data would not fit'));
    const errText = await page.evaluate(() => (document.getElementById('wb-err') || {}).textContent || '');
    if (!/would not store|Nothing was changed/.test(errText)) bad.push('unclear message when the data would not fit: ' + errText.slice(0, 120));
    await page.evaluate(() => { const d = document.getElementById('wb-dialog'); if (d && d.open) d.close(); Object.keys(localStorage).filter((k) => k.indexOf('zz_') === 0).forEach((k) => localStorage.removeItem(k)); });
    { const now = await collect(); if (differing(before6, now)) bad.push('a refused import changed the data: ' + differing(before6, now)); }
    if (errors.length) bad.push('page errors: ' + errors.slice(0, 3).join(' | '));
  } catch (e) { bad.push('error: ' + String(e.message).slice(0, 300)); }
  await ctx.close(); fs.rmSync(tmp, { recursive: true, force: true });
  note(bad.length === 0, NAME, bad.join('\n') || 'export, import, restore points (download, keep, settings), the copyable summary, refusal of a file naming a foreign key, an import that cannot fit a full browser store, and plain-text labels all behave', (Date.now() - t0) / 1000);
}

async function changeStateTests(browser, base) {
  // ITSM only: the change form's six risk factors (Stage 5 and the standalone form) and the lifecycle step must survive
  // autosave + restore, named sessions, "restore last", session export -> reset -> import; bad values are refused; old saves still load.
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / change form persists (risk factors, standalone factors, lifecycle step)';
  const ctx = await browser.newContext({ serviceWorkers: 'block', acceptDownloads: true });
  await ctx.route((u) => !u.href.startsWith(base + '/'), (r) => r.abort());
  const page = await ctx.newPage(), t0 = Date.now(), bad = [], errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('dialog', (d) => d.type() === 'prompt' ? d.accept('E2E change session') : d.dismiss());
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'cs-'));
  const state = () => page.evaluate(() => ({ cs: getChangeState(), active: CHANGE_STATE_SCR.map((id) => Array.from(document.querySelectorAll('.rf-btn.active')).filter((b) => (b.getAttribute('onclick') || '').indexOf("'" + id + "'") >= 0).map((b) => b.getAttribute('onclick').split(',')[1]).join('/')), dot: (document.getElementById('cl_approve') || {}).className, num: (document.getElementById('riskScoreNum') || {}).textContent }));
  try {
    await page.goto(base + '/' + TOOL_HTML, { waitUntil: 'load' });
    await page.evaluate(() => localStorage.clear()); await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(500);
    // answer the six Stage 5 factors with the second real option of each, two standalone factors, and advance the lifecycle to "Approved"
    const want = await page.evaluate(() => {
      const rf = {}; let total = 0;
      CHANGE_STATE_RF.forEach((id) => { const el = document.getElementById(id); el.value = el.options[2].value; el.dispatchEvent(new Event('change')); rf[id] = el.value; total += parseInt(el.value, 10); });
      const click = (id, v) => Array.from(document.querySelectorAll('.rf-btn')).find((b) => b.getAttribute('onclick') === "setRiskFactor('" + id + "'," + v + ",this)").click();
      click('scr_rf_testing', 15); click('scr_rf_timing', 5);
      resetChangeLifecycle(); advanceChangeLifecycle(); advanceChangeLifecycle(); advanceChangeLifecycle();
      return { rf, total, step: changeLifecycleStep };
    });
    if (want.step !== 3) bad.push('could not advance the lifecycle to Approved (step ' + want.step + ')');
    const check = async (label) => {
      const s = await state();
      Object.keys(want.rf).forEach((id) => { if (s.cs.rf[id] !== want.rf[id]) bad.push(label + ': ' + id + ' is ' + s.cs.rf[id] + ', expected ' + want.rf[id]); });
      if (s.cs.scr.scr_rf_testing !== '15' || s.cs.scr.scr_rf_timing !== '5' || s.cs.scr.scr_rf_blast !== '0') bad.push(label + ': standalone factors wrong ' + JSON.stringify(s.cs.scr));
      if (s.active.join(' ') !== '0 0 0 15 0 5') bad.push(label + ': highlighted standalone buttons wrong (' + s.active.join(' ') + ')');
      if (s.cs.lifecycleStep !== 3 || !/current/.test(s.dot || '')) bad.push(label + ': lifecycle not at Approved (step ' + s.cs.lifecycleStep + ', dot "' + s.dot + '")');
      if (String(want.total) !== String(s.num)) bad.push(label + ': risk score shows ' + s.num + ', expected ' + want.total);
    };
    // 1. autosave writes it; a fresh page restores it
    await page.waitForTimeout(2200);
    const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('itsm_session') || '{}').changeState || null);
    if (!saved || saved.lifecycleStep !== 3) bad.push('autosave did not store the change state: ' + JSON.stringify(saved));
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(500);
    await page.evaluate(() => restoreSession()); await page.waitForTimeout(300); await check('restore session');
    // 2. restore last
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(500);
    await page.evaluate(() => restoreLastSession()); await page.waitForTimeout(300); await check('restore last');
    // 3. named session: save, reset everything, load it back
    await page.evaluate(() => saveNamedSession()); await page.waitForTimeout(300);
    await page.evaluate(() => executeResetAll()); await page.waitForTimeout(300);
    const cleared = await state();
    if (cleared.cs.lifecycleStep !== 0 || Object.values(cleared.cs.scr).some((v) => v !== '0') || cleared.active.join(' ') !== '0 0 0 0 0 0') bad.push('reset did not clear the change form: ' + JSON.stringify(cleared));
    await page.evaluate(() => { const key = getAllSessions()[0]; loadSessionByKey(typeof key === 'string' ? key : key.key); }); await page.waitForTimeout(400); await check('named session');
    // 4. session file: export, reset, import through the real file picker
    const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.evaluate(() => exportSessionJSON())]);
    const file = path.join(tmp, dl.suggestedFilename()); await dl.saveAs(file);
    if (!JSON.parse(fs.readFileSync(file, 'utf8')).changeState) bad.push('the exported session file has no changeState');
    await page.evaluate(() => executeResetAll()); await page.waitForTimeout(300);
    const [fc] = await Promise.all([page.waitForEvent('filechooser', { timeout: 10000 }), page.evaluate(() => importSessionJSON())]);
    await fc.setFiles(file); await page.waitForTimeout(800); await check('session file import');
    // 5. bad values are refused and change nothing
    const before = await state();
    const refused = await page.evaluate(() => applyChangeState({ rf: { rf_blast: '999', rf_timing: '<img src=x onerror=alert(1)>' }, scr: { scr_rf_blast: '7', scr_rf_history: 'javascript:1' }, lifecycleStep: 42 }));
    const after = await state();
    if (refused !== false || JSON.stringify(after) !== JSON.stringify(before)) bad.push('bad values were not refused cleanly: ' + JSON.stringify({ refused, before, after }));
    // 6. a save made before this feature (no changeState) still restores, without inventing a change state
    await page.evaluate(() => { executeResetAll(); localStorage.setItem('itsm_session', JSON.stringify({ sev: 'P3', i_shortdesc: 'Old save' })); }); await page.waitForTimeout(1800);
    await page.evaluate(() => localStorage.setItem('itsm_session', JSON.stringify({ sev: 'P3', i_shortdesc: 'Old save' })));
    await page.evaluate(() => restoreSession()); await page.waitForTimeout(300);
    const old = await page.evaluate(() => ({ step: changeLifecycleStep, desc: document.getElementById('i_shortdesc').value }));
    if (old.step !== 0 || old.desc !== 'Old save') bad.push('an old save did not restore cleanly: ' + JSON.stringify(old));
    if (errors.length) bad.push('page errors: ' + errors.slice(0, 5).join(' | '));
    note(bad.length === 0, NAME, bad.join('\n'), (Date.now() - t0) / 1000);
  } catch (e) { note(false, NAME, String(e.message).slice(0, 800), (Date.now() - t0) / 1000); }
  await ctx.close();
}

async function approvalTests(browser, base) {
  // ITSM only (N1): record a change approval, see "may be out of date" when a risk factor is raised, confirm it still stands,
  // survive a reload, keep earlier approvals, flag expiry, clear on reset; names with markup stay plain text; never changes the lifecycle or score.
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / change approval record (N1): record, drift, still stands, reload, history, expiry, reset';
  const ctx = await browser.newContext({ serviceWorkers: 'block' });
  await ctx.route((u) => !u.href.startsWith(base + '/'), (r) => r.abort());
  const page = await ctx.newPage(), t0 = Date.now(), bad = [], errors = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  const badge = () => page.evaluate(() => { const b = document.getElementById('crApprovalBadge'); return { text: b ? b.textContent : null, tags: b ? b.querySelectorAll('b,img,script').length : -1 }; });
  const dialogText = () => page.evaluate(() => { const d = document.getElementById('whyDialog'); return d && d.open ? d.textContent : ''; });
  const closeDialog = () => page.evaluate(() => { const d = document.getElementById('whyDialog'); if (d && d.open) d.close(); });
  try {
    await page.goto(base + '/' + TOOL_HTML, { waitUntil: 'load' });
    await page.evaluate(() => localStorage.clear()); await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(500);
    const setup = await page.evaluate(() => {
      CHANGE_FACTOR_IDS.forEach((id) => { const el = document.getElementById(id); el.value = el.options[2].value; el.dispatchEvent(new Event('change')); });
      document.getElementById('cr_type').value = 'normal'; document.getElementById('cr_freeze').value = 'no';
      document.getElementById('cr_backout').value = 'Step R1: redeploy previous build'; document.getElementById('cr_window').value = 'Sat 01:00-05:00';
      resetChangeLifecycle(); advanceChangeLifecycle(); advanceChangeLifecycle(); advanceChangeLifecycle();
      return { step: changeLifecycleStep, score: document.getElementById('riskScoreNum').textContent };
    });
    let b = await badge();
    if (!/no approval is recorded yet/.test(b.text || '')) bad.push('at Approved with no record, the badge should invite recording one: ' + b.text);
    // refused without a name
    await page.evaluate(() => openApprovalForm()); await page.waitForTimeout(200);
    await page.evaluate(() => { document.getElementById('apr-by').value = ''; document.getElementById('apr-record').click(); });
    if (await page.evaluate(() => changeApproval !== null)) bad.push('an approval was recorded without a name');
    // recorded with a name that contains markup
    const NAMEX = '<b>CAB</b> <img src=x onerror=window.__pwned=1>';
    await page.evaluate((n) => { document.getElementById('apr-by').value = n; document.getElementById('apr-exp').value = '2099-01-01T00:00'; document.getElementById('apr-record').click(); }, NAMEX);
    await page.waitForTimeout(300);
    const recd = await page.evaluate(() => ({ by: changeApproval && changeApproval.approvedBy, rb: changeApproval && changeApproval.rollback, snapTotal: changeApproval && changeApproval.snapshot.total, step: changeLifecycleStep, score: document.getElementById('riskScoreNum').textContent, pwned: !!window.__pwned }));
    if (recd.by !== NAMEX) bad.push('approver name not kept exactly: ' + recd.by);
    if (!/redeploy previous build/.test(recd.rb || '')) bad.push('rollback path was not pre-filled from the backout plan: ' + recd.rb);
    if (recd.step !== setup.step || recd.score !== setup.score) bad.push('recording the approval changed the lifecycle or score: ' + JSON.stringify([setup, recd]));
    b = await badge();
    if (!/^Approval recorded by /.test(b.text || '') || b.tags !== 0 || recd.pwned) bad.push('badge after recording is wrong or rendered markup: ' + JSON.stringify(b) + ' pwned=' + recd.pwned);
    // raise a factor: the approval may be out of date, and the record says what changed
    await page.evaluate(() => { const el = document.getElementById('rf_blast'); el.value = el.options[4].value; el.dispatchEvent(new Event('change')); });
    await page.waitForTimeout(1900);
    b = await badge();
    if (!/may be out of date/.test(b.text || '')) bad.push('raising a factor did not flag the approval: ' + b.text);
    const after = await page.evaluate(() => ({ step: changeLifecycleStep, by: changeApproval.approvedBy }));
    if (after.step !== 3 || after.by !== NAMEX) bad.push('the drift check changed the approval or lifecycle: ' + JSON.stringify(after));
    await page.evaluate(() => openApprovalRecord()); await page.waitForTimeout(200);
    const rec = await dialogText();
    if (!/raised from/.test(rec) || !/\(worse\)/.test(rec)) bad.push('the record does not say what changed: ' + rec.slice(0, 200));
    // "it still stands" needs a name, then resets the comparison
    await page.evaluate(() => { document.getElementById('apr-confirm-by').value = ''; document.getElementById('apr-still-stands').click(); });
    if (await page.evaluate(() => changeApproval.reconfirmations.length) !== 0) bad.push('"it still stands" was accepted without a name');
    await page.evaluate(() => { document.getElementById('apr-confirm-by').value = 'Change manager'; document.getElementById('apr-confirm-note').value = 'blast radius reviewed'; document.getElementById('apr-still-stands').click(); });
    await page.waitForTimeout(300);
    b = await badge();
    const conf = await page.evaluate(() => changeApproval.reconfirmations[0]);
    if (!/^Approval recorded by /.test(b.text || '') || !conf || conf.by !== 'Change manager' || !conf.changesSeen.some((t) => /raised from/.test(t))) bad.push('"it still stands" did not record who looked and what they saw, or did not reset: ' + JSON.stringify([b.text, conf]));
    // survives a reload
    await page.waitForTimeout(1800);
    await page.reload({ waitUntil: 'load' }); await page.waitForTimeout(500);
    await page.evaluate(() => restoreSession()); await page.waitForTimeout(400);
    const rl = await page.evaluate(() => ({ by: changeApproval && changeApproval.approvedBy, conf: changeApproval && changeApproval.reconfirmations.length }));
    b = await badge();
    if (rl.by !== NAMEX || rl.conf !== 1 || !/^Approval recorded by /.test(b.text || '')) bad.push('the approval did not survive a reload: ' + JSON.stringify([rl, b.text]));
    // a new approval keeps the earlier one in a history; an expired one is flagged
    await page.evaluate(() => recordChangeApproval('Deputy chair', '2026-01-01T09:00', 're-approved', '2000-01-01T00:00', 'rb'));
    await page.waitForTimeout(200);
    const hist = await page.evaluate(() => changeApprovalHistory.map((x) => x.approvedBy));
    b = await badge();
    if (hist.length !== 1 || hist[0] !== NAMEX) bad.push('the earlier approval was not kept in the history: ' + JSON.stringify(hist));
    if (!/Approval expired/.test(b.text || '')) bad.push('an expired approval was not flagged: ' + b.text);
    // reset clears it
    await page.evaluate(() => executeResetAll()); await page.waitForTimeout(300);
    const cleared = await page.evaluate(() => ({ a: changeApproval, h: changeApprovalHistory.length }));
    b = await badge();
    if (cleared.a !== null || cleared.h !== 0 || (b.text || '') !== '') bad.push('reset did not clear the approval: ' + JSON.stringify([cleared, b.text]));
    await closeDialog();
    if (errors.length) bad.push('page errors: ' + errors.slice(0, 5).join(' | '));
    note(bad.length === 0, NAME, bad.join('\n'), (Date.now() - t0) / 1000);
  } catch (e) { note(false, NAME, String(e.message).slice(0, 800), (Date.now() - t0) / 1000); }
  await ctx.close();
}

// ITSM only: documented default payloads from each alert platform load into the form through the real import path.
async function alertImportTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / alert import (vendor default payloads)', t0 = Date.now();
  const CASES = [
    ['dynatrace', { ProblemID: 'P-1', ProblemTitle: 'Failure rate increase', State: 'OPEN', ProblemSeverity: 'ERROR', ImpactedEntities: [{ type: 'SERVICE', name: 'payment-service', entity: 'SERVICE-1' }], ProblemDetailsText: 'details' }, 'payment-service', 'Failure rate increase', null],
    ['dynatrace', { ProblemID: 'P-2', ProblemTitle: 'Slow', ProblemSeverity: 'PERFORMANCE', ImpactedEntities: 'payment-service, checkout-api' }, 'payment-service', 'Slow', null],
    ['datadog', { id: '1', title: '[Triggered] High error rate', body: 'b', priority: 'P1', tags: 'env:prod,service:payment-api', hostname: 'h1' }, 'payment-api', '[Triggered] High error rate', 'P1'],
    ['datadog', { id: '1', title: 'T', body: 'b', alert_type: 'warning', tags: { service: 'old-shape' } }, 'old-shape', 'T', 'P3'],
    ['newrelic', { id: 'x', title: 'High CPU', priority: 'CRITICAL', impactedEntities: ['checkout-api'], alertConditionNames: ['CPU'] }, 'checkout-api', 'High CPU', 'P1'],
    ['newrelic', { id: 'x', condition_name: 'Old', details: 'd', targets: [{ name: 'legacy' }] }, 'legacy', 'Old', 'P2'],
    ['grafana', { status: 'firing', title: '[FIRING:1]', message: 'm', commonLabels: { alertname: 'HighLatency', service: 'payments', severity: 'critical' }, alerts: [{ labels: {}, annotations: { summary: 'latency high' }, fingerprint: 'abc' }] }, 'payments', 'latency high', 'P1'],
    ['pagerduty_fmt', { event: { event_type: 'incident.triggered', data: { id: 'PGR0', title: 'Payment 503', service: { summary: 'Payments API' }, urgency: 'high', priority: null } } }, 'Payments API', 'Payment 503', 'P2'],
    ['cloudwatch', { AlarmName: 'CPU', AlarmDescription: 'd', AlarmArn: 'arn', Trigger: { MetricName: 'CPUUtilization', Namespace: 'AWS/EC2' } }, 'AWS/EC2', 'CPU triggered', 'P2'],
    ['generic', { service: 'S', shortDescription: 'D' }, null, null, null]
  ];
  const ctx = await browser.newContext({ serviceWorkers: 'block' }), page = await ctx.newPage();
  try {
    await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200);
    const bad = await page.evaluate((cases) => cases.map(([src, payload, service, title, sev], i) => {
      let m = null; const real = window.ITSMTool.loadIncident;
      window.ITSMTool.loadIncident = (x) => { m = x; return real.call(window.ITSMTool, x); };
      try { processWebhookPayloadData(payload, src); } catch (e) { return i + ' ' + src + ': crashed: ' + e.message; } finally { window.ITSMTool.loadIncident = real; }
      if (service !== null && (m.service !== service || m.shortDescription !== title)) return i + ' ' + src + ': ' + JSON.stringify(m);
      if (service !== null && document.getElementById('t1_service').value !== service) return i + ' ' + src + ': service field shows ' + document.getElementById('t1_service').value;
      return sev && m.severity !== sev ? i + ' ' + src + ': severity ' + m.severity : null;
    }).filter(Boolean), CASES);
    note(!bad.length, NAME, bad.length ? bad.join('; ') : CASES.length + ' payloads loaded', (Date.now() - t0) / 1000);
  } catch (e) { note(false, NAME, e.message); } finally { await ctx.close(); }
}

// ITSM only: the guided change form reaches the outputs screen as a readable record.
async function changeRecordTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / generated records (change request, RCA report and status page shown, risk out of 120, incident fields)', t0 = Date.now();
  const ctx = await browser.newContext({ serviceWorkers: 'block' }), page = await ctx.newPage();
  try {
    await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200);
    const bad = await page.evaluate(() => {
      const out = [], put = (id, v) => { document.getElementById(id).value = v; }, want = (id, s) => { if (!document.getElementById(id).textContent.includes(s)) out.push(id + ' is missing: ' + s); };
      put('t1_service', 'Payments'); put('t1_observation', '503 errors'); put('cr_shortdesc', 'Resize pool'); put('cr_tech_approver', 'A Smith'); put('cr_tech_approver_date', '2027-01-05');
      setSev('P2');
      const top = ['rf_blast', 'rf_complexity', 'rf_rollback', 'rf_testing', 'rf_history', 'rf_timing'].reduce((n, id) => n + Math.max(...[...document.getElementById(id).options].map((o) => +o.value || 0)), 0);
      document.querySelectorAll('[id^="rf_"]').forEach((e) => { e.selectedIndex = 1; });
      if (top !== 120) out.push('risk factors add up to ' + top + ', not 120');
      regenSection('change');
      want('cr_out', '[short_description]: Resize pool'); want('cr_out', '/120)'); want('cr_out', 'A Smith (2027-01-05)');
      put('rca_rootcause', 'Pool limit too low'); regenSection('rca');
      want('rca_report_out', 'ROOT CAUSE ANALYSIS REPORT'); want('rca_report_out', 'Pool limit too low');
      if (!document.getElementById('rca_report_out').closest('#stage7')) out.push('RCA report is not on the outputs screen');
      if (!document.getElementById('rca_report_out').closest('.accordion-body').classList.contains('open')) out.push('regenerating the RCA report does not open it');
      const status = (v) => { put('t1_users', v.users || '0'); put('i_diagnosis', v.diagnosis || ''); put('rca_rootcause', v.cause || ''); put('i_resolved', v.resolved || ''); regenSection('status'); return document.getElementById('status_page_out').textContent; };
      const says = (v, yes, no) => { const s = status(v); if (!s.includes(yes)) out.push('status page is missing: ' + yes); if (no && s.includes(no)) out.push('status page wrongly says: ' + no); };
      says({ diagnosis: 'Possible pool exhaustion' }, 'Status: Investigating', 'users may be affected');
      says({ users: '4' }, 'A large number of users', 'All users'); says({ users: '5' }, 'All users are affected.'); says({ users: '1' }, 'A small number of users');
      says({ cause: 'Pool limit too low' }, 'Status: Issue Identified'); says({ resolved: '2026-01-02T03:04' }, 'was resolved at 02/01/2026, 03:04');
      if (!document.getElementById('status_page_out').closest('#stage7')) out.push('status page update is not on the outputs screen');
      put('t1_service', 'host 10.1.2.3'); regenSection('all'); toggleSanitise(true);
      ['sn_out', 'jira_bug_out', 'jira_story_out', 'conf_out', 'prob_out', 'cr_out', 'rca_report_out', 'status_page_out'].forEach((id) => { if (document.getElementById(id).textContent.includes('10.1.2.3')) out.push(id + ' is not sanitised'); });
      toggleSanitise(false); want('status_page_out', '10.1.2.3');
      if (!document.getElementById('cr_out').closest('#stage7')) out.push('change record is not on the outputs screen');
      want('sn_out', 'Target priority: 2 - High'); if (document.getElementById('sn_out').textContent.includes('[severity]: P')) out.push('P rating written to the ServiceNow severity field');
      if (document.getElementById('scr_pir_required').value !== 'yes_recommended') out.push('normal change review default is ' + document.getElementById('scr_pir_required').value);
      return out;
    });
    note(!bad.length, NAME, bad.join('; ') || 'change, RCA, status page and incident records read back correctly', (Date.now() - t0) / 1000);
  } catch (e) { note(false, NAME, e.message); } finally { await ctx.close(); }
}

// ITSM only: on a first visit the tour waits for the welcome screen and opens only when asked for.
async function firstVisitTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / first visit (welcome screen, then tour only when chosen)', t0 = Date.now(), bad = [];
  const state = (page) => page.evaluate(() => ['welcomeOverlay', 'obOverlay'].map((id) => getComputedStyle(document.getElementById(id)).display !== 'none' ? 'open' : 'closed').join('/'));
  for (const choice of ['incident', 'customer', 'p1', 'simple', 'skip', 'explore']) {
    const ctx = await browser.newContext({ serviceWorkers: 'block' }), page = await ctx.newPage();
    const check = async (when, want) => { const got = await state(page); if (got !== want) bad.push(choice + ', ' + when + ': welcome/tour ' + got + ', expected ' + want); };
    try {
      await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200);
      await check('on load', 'open/closed');
      await page.locator('#welcomeOverlay [onclick="welcomeChoice(\'' + choice + '\')"]').first().click(); await page.waitForTimeout(400);
      await check('after choosing', choice === 'explore' ? 'closed/open' : 'closed/closed');
      if (choice === 'explore') { for (let i = 0; i < 10; i++) { await page.locator('#obNext').click(); await page.waitForTimeout(250); } await check('after finishing the tour', 'closed/closed'); }
      const lite = await page.evaluate(() => document.body.classList.contains('lite-mode-body'));
      if (lite !== (choice === 'simple')) bad.push(choice + ': Lite Mode is ' + (lite ? 'on' : 'off'));
      if (choice === 'simple') {
        const gap = await page.evaluate(() => { scrollTo(0, 0); const y = (id, side) => document.getElementById(id).getBoundingClientRect()[side]; return [y('liteModeBanner', 'top') - y('navRail', 'bottom'), y('sessionPicker', 'top') - y('liteModeBanner', 'bottom')]; });
        if (gap[0] < -1 || gap[1] < 0) bad.push('Lite Mode layout overlaps: menu to banner ' + gap[0] + ', banner to Sessions ' + gap[1]);
        await page.locator('#t1_observation').fill('Statements will not download'); await page.locator('#t1_service').fill('Statements'); await page.locator('#sevP3').click();
        await page.locator('#liteSkipBtn').click(); await page.waitForTimeout(500);
        const go = page.locator('#preflightModal button', { hasText: /generate|continue|proceed/i }).first(); if (await go.isVisible()) await go.click(); await page.waitForTimeout(600);
        const seen = await page.evaluate(() => [...document.querySelectorAll('#outputAccordion .output-content')].filter((e) => e.offsetParent).map((e) => e.id + (e.textContent.includes('Statements') ? '' : ' (empty)')).join());
        if (seen !== 'sn_out') bad.push('Lite Mode outputs shown: ' + (seen || 'none'));
      }
      await page.reload(); await page.waitForTimeout(1200);
      await check('next visit', 'closed/closed');
      if (choice === 'skip') { await page.locator('[onclick="obRestart()"]').click(); await page.waitForTimeout(400); await check('after pressing ?', 'closed/open'); }
    } catch (e) { bad.push(choice + ': ' + e.message.split('\n')[0]); } finally { await ctx.close(); }
  }
  note(!bad.length, NAME, bad.join('; ') || 'all 6 welcome choices behave, and Simple reaches a ServiceNow record in Lite Mode', (Date.now() - t0) / 1000);
}

// ITSM only: one incident typed in from triage to outputs, then a second, with every output agreeing on the facts.
async function incidentJourneyTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / one incident start to finish (outputs agree, nothing carries over)', t0 = Date.now(), bad = [];
  const ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 1200, height: 900 } }), page = await ctx.newPage();
  page.setDefaultTimeout(8000); page.on('pageerror', (e) => bad.push('page error: ' + e.message)); page.on('dialog', (d) => d.accept());
  const fill = async (o) => { for (const [id, v] of Object.entries(o)) { const el = page.locator('#' + id); if (await el.evaluate((e) => e.tagName === 'SELECT')) await el.selectOption(v); else await el.fill(v); } };
  const next = (stage, call) => page.locator(`#stage${stage} [onclick="${call}"]`).filter({ visible: true }).first().click();
  const text = (id) => page.evaluate((i) => document.getElementById(i).textContent, id);
  const want = async (id, ...all) => { const s = await text(id); for (const w of all) if (!s.includes(w)) bad.push(id + ' is missing: ' + w); };
  const not = async (id, ...all) => { const s = await text(id); for (const w of all) if (s.includes(w)) bad.push(id + ' wrongly says: ' + w); };
  try {
    await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200);
    await page.locator('#welcomeOverlay [onclick="welcomeChoice(\'incident\')"]').first().click();
    if (await page.locator('#cr_pir_required').inputValue() !== 'recommended') bad.push('clearing the form loses the review default');
    await page.waitForTimeout(1800); await page.evaluate(() => localStorage.removeItem('itsm_session'));
    await page.locator('#t1_observation').fill('Card payments'); await page.waitForTimeout(1900);
    if (!(await page.evaluate(() => localStorage.getItem('itsm_session') || '')).includes('Card payments')) bad.push('typing in the observation box is not autosaved');
    await fill({ t1_observation: 'Card payments fail with HTTP 503', t1_detection: { index: 1 }, t1_detected: '2026-12-01T09:12', t1_service: 'Payment Gateway', t1_users: '4', t1_regulatory: '2' });
    if (await text('cc_obs') === '0 / 500') bad.push('observation box does not count characters');
    await page.locator('#sevP1').click(); await next(1, 'validateAndGoTo(2)');
    if (!await page.locator('#sla_regulatory').isChecked() || !await page.locator('#sla_regulatory').isVisible()) bad.push('triage regulatory answer does not set a visible flag');
    await fill({ i_shortdesc: 'Gateway returning 503', i_started: '2026-12-01T09:12', i_ack: '2026-12-01T09:16', i_resolved: '2026-12-01T10:42', i_desc: 'Card payments failing', i_ci: 'PAY-GW-PROD-01', i_assigngroup: 'Payments Support', i_diagnosis: 'Connection pool exhausted' });
    await next(2, 'validateAndGoTo(3)'); await page.locator('#aa_q1').fill('ONLY-IN-FIRST'); await page.getByText('Save to PIR').click();
    await fill({ mi_manager: 'Priya Shah' }); await next(3, 'generateMIOutputs()'); await next(3, 'goToStage(4)');
    await fill({ pr_statement: 'Pool limit was halved', pr_incidents: 'INC0045678', pr_owner: 'Sam Lee', pr_targetdate: '2027-01-08' }); await next(4, 'validateAndGoTo(5)');
    await fill({ rca_rootcause: 'Release used a default limit', rca_fix: 'Set the limit to 150', rca_actions: 'Add a pipeline check' }); await next(5, 'validateAndGoTo(6)');
    await fill({ cr_shortdesc: 'Raise pool limit', cr_problem: 'PRB0007777', cr_start: '2027-01-05T01:00', cr_justification: 'Stops a repeat', cr_impl: '1. Update config', cr_test: 'Load test', cr_backout: 'Restore config' }); await next(6, 'validateAndGoTo7()');
    await page.locator('[onclick="confirmPreflightAndGenerate()"]').click(); await page.waitForTimeout(700); await next(7, 'generateHandoverPack()');
    await want('sn_out', '[number]: INC0045678', '[state]: Resolved (6)', '[u_sla_breach]: Yes', '[u_regulatory_risk]: Yes', '[problem_id]: PRB0007777');
    await want('conf_out', 'SLA Breach: Yes', 'Linked Problem Record: PRB0007777', 'ONLY-IN-FIRST'); await not('conf_out', 'Incident record opened', 'outputs generated');
    await want('mibusiness_out', 'notification under consideration'); await want('jira_story_out', 'Regulatory notification may be required');
    await want('metricsPanel', 'BREACH', 'REVIEW'); await want('slaClock', '30m BREACHED', 'Resolved after the target'); await not('slaClock', 'Escalate');
    await want('cr_out', '[start_date]: 2027-01-05 01:00:00', 'PIR Required: recommended'); await want('status_page_out', 'NEXT UPDATE: None planned');
    await want('handoverOut', 'Resolved:', '30m BREACHED', 'Set the limit to 150 [Sam Lee]', 'Add a pipeline check');
    for (const id of ['sn_out', 'jira_bug_out', 'jira_story_out', 'conf_out', 'prob_out', 'rca_report_out']) await not(id, 'INC[NUMBER]', 'PRB[NUMBER]');
    const badges = await page.evaluate(() => [1, 2, 3, 4, 5, 6, 7].filter((n) => !document.querySelector('#stage' + n + ' .stage-badge').textContent.startsWith('Stage ' + n + ' ')));
    if (badges.length) bad.push('stage labels disagree with the header: ' + badges);
    const sla = await page.evaluate(() => {
      const put = (id, v) => { document.getElementById(id).value = v; }, keep = coverageMode, r = {};
      put('i_resolved', '2026-12-01T09:52'); r.met = incidentSLABreach(); startSLAClock(); r.clock = document.getElementById('slaClock').textContent.replace(/\s+/g, ' '); r.stopped = slaInterval === null;
      put('i_resolved', '2026-12-01T10:42'); slaPausedMins = 45; r.held = incidentSLABreach(); slaPausedMins = 0;
      coverageMode = 'business'; put('i_started', '2026-12-01T17:00'); put('i_resolved', '2026-12-02T09:10'); const h = [bhStart, bhEnd]; bhStart = '09:00'; bhEnd = '17:30'; r.hours = incidentSLABreach(); [bhStart, bhEnd] = h; coverageMode = keep;
      put('i_started', ''); r.none = incidentSLABreach(); return r;
    });
    if (sla.met !== 'No' || sla.held !== 'No' || sla.hours !== 'No' || sla.none !== 'Not assessed' || !sla.stopped || !/SLA MET/.test(sla.clock)) bad.push('SLA cases: ' + JSON.stringify(sla));
    const untick = await page.evaluate(() => { document.getElementById('sla_regulatory').checked = false; updateScore(); return document.getElementById('sla_regulatory').checked; });
    if (untick) bad.push('a flag unticked by hand comes back');
    await page.evaluate(() => { slaPausedMins = 99; clearAllNoConfirm(); const put = (id, v) => { document.getElementById(id).value = v; }; put('t1_service', 'Second'); put('t1_observation', 'Another fault'); setSev('P3'); regenSection('all'); });
    for (const id of ['sn_out', 'conf_out', 'prob_out', 'rca_report_out']) await not(id, 'ONLY-IN-FIRST', 'INC0045678', 'PRB0007777', 'Payment Gateway');
    await want('sn_out', '[state]: New (1)', '[u_regulatory_risk]: No', '[u_sla_breach]: Not assessed');
    const pri = await page.evaluate(() => { const v = () => document.getElementById('i_impact').value + document.getElementById('i_urgency').value, r = []; ['P1', 'P2', 'P3', 'P4'].forEach((p) => { setSev(p); r.push(v()); }); document.getElementById('i_impact').value = '1'; setSev('P2'); r.push(v()); return r.join(); });
    if (pri !== '11,21,22,32,11') bad.push('impact and urgency by severity: ' + pri);
    if (await page.evaluate(() => slaPausedMins)) bad.push('held SLA minutes carry over');
  } catch (e) { bad.push(e.message.split('\n').slice(0, 3).join(' ') + ' (stage ' + await page.evaluate(() => currentStage).catch(() => '?') + ')'); } finally { await ctx.close(); }
  note(!bad.length, NAME, bad.join('; ') || 'two incidents checked', (Date.now() - t0) / 1000);
}

// ITSM only: a saved incident comes back whole, and a new form starts empty.
async function restoreTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / save and restore (every field and log, by both routes; blank form stays blank)', t0 = Date.now(), bad = [];
  const ctx = await browser.newContext({ serviceWorkers: 'block' }), page = await ctx.newPage(); let count = 0;
  page.on('pageerror', (e) => bad.push('page error: ' + e.message)); page.on('dialog', (d) => d.type() === 'prompt' ? d.accept('kept') : d.accept());
  const logs = () => page.evaluate(() => JSON.stringify({ t: timelineEvents.filter((e) => !e.step).map((e) => e.text), d: decisionLog.map((d) => d.text), r: reassignLog.length, c: certEntries.length, v: vulnEntries.length, m: metricEntries.length, a: _afterActionData.q1 || '', p: slaPausedMins, s: selectedSev }));
  const fields = () => page.evaluate(() => Object.fromEntries([...document.querySelectorAll([1, 2, 3, 4, 5, 6].map((n) => '#stage' + n + ' [id]').join())].filter((e) => /^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) && !/^(ra_|decisionInput$|slaPauseReason$|tc_(comp|dep)_input$)/.test(e.id)).map((e) => [e.id, e.type === 'checkbox' ? e.checked : e.value])));
  const same = async (when, f0, l0) => { const f = await fields(), lost = Object.keys(f0).filter((k) => f[k] !== f0[k]), l = await logs(); if (lost.length) bad.push(when + ' lost: ' + lost.join(' ')); if (l !== l0) bad.push(when + ' logs: ' + l + ' expected ' + l0); };
  const EMPTY = JSON.stringify({ t: [], d: [], r: 0, c: 0, v: 0, m: 0, a: '', p: 0, s: '' });
  try {
    await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200); await page.evaluate(() => welcomeChoice('skip'));
    await page.evaluate(() => {
      document.querySelectorAll([1, 2, 3, 4, 5, 6].map((n) => '#stage' + n + ' [id]').join()).forEach((e) => {
        if (!/^(INPUT|SELECT|TEXTAREA)$/.test(e.tagName) || /^(ra_|decisionInput$|slaPauseReason$|tc_(comp|dep)_input$)/.test(e.id)) return;
        if (e.type === 'checkbox') e.checked = true; else if (e.tagName === 'SELECT') e.selectedIndex = e.options.length - 1; else e.value = e.type === 'datetime-local' ? '2026-12-01T10:00' : e.type === 'date' ? '2026-12-01' : 'v_' + e.id;
      });
      setSev('P3'); document.getElementById('i_urgency').value = '1'; document.getElementById('i_impact').value = '1';
      decisionLog = [{ id: 1, ts: '10:00', text: 'Roll back' }]; reassignLog = [{ from: 'A', to: 'B', reason: 'wrong' }]; certEntries = [{ id: 1, name: 'c', expiry: '2027-01-01' }]; vulnEntries = [{ id: 1, sev: 'high', ref: 'x', desc: 'y' }]; metricEntries = [{ id: 1, name: 'cpu', value: '90', status: 'crit' }];
      _afterActionData = { q1: 'Restart' }; slaPausedMins = 7; document.getElementById('tlManualInput').value = 'Called supplier'; addManualTimelineEntry();
    });
    await page.waitForTimeout(2200); const f0 = await fields(), l0 = await logs(); count = Object.keys(f0).length;
    await page.evaluate(() => saveNamedSession());
    await page.reload(); await page.waitForTimeout(1500);
    if (await logs() !== EMPTY) bad.push('a new form inherits the last incident: ' + await logs());
    await page.evaluate(() => restoreLastSession()); await page.waitForTimeout(400); await same('Restore last', f0, l0);
    await page.evaluate(() => clearAllNoConfirm()); await page.waitForTimeout(200); if (await logs() !== EMPTY) bad.push('clearing leaves: ' + await logs());
    await page.evaluate(() => { document.getElementById('sessionPicker').value = 'itsm_session_kept'; loadSelectedSession(); }); await page.waitForTimeout(400); await same('Saved session', f0, l0);
    // a session autosaved by the previous version kept its logs under separate keys
    await page.waitForTimeout(1800); await page.evaluate(() => { const d = JSON.parse(localStorage.getItem('itsm_session')); delete d.logs; localStorage.setItem('itsm_session', JSON.stringify(d)); localStorage.setItem('itsm_timeline', JSON.stringify([{ time: '10:00', date: '01/12', text: 'Older entry', type: 'manual' }])); });
    await page.reload(); await page.waitForTimeout(1500); await page.evaluate(() => restoreLastSession()); await page.waitForTimeout(400);
    if (!(await logs()).includes('Older entry')) bad.push('an older autosave loses its timeline');
  } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
  note(!bad.length, NAME, bad.join('; ') || count + ' fields and all logs came back', (Date.now() - t0) / 1000);
}

// ITSM only: suggested times follow the wall clock in any time zone, and every stage fits a phone.
async function clockAndLayoutTests(browser, base) {
  if (TOOL !== 'itsm') return;
  const NAME = BROWSER + ' / local times and phone layout', t0 = Date.now(), bad = [];
  for (const timezoneId of ['Asia/Tokyo', 'America/New_York']) {
    const ctx = await browser.newContext({ serviceWorkers: 'block', timezoneId, viewport: { width: 390, height: 844 } }), page = await ctx.newPage();
    page.on('pageerror', (e) => bad.push('page error: ' + e.message));
    try {
      await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200); await page.evaluate(() => welcomeChoice('skip'));
      const r = await page.evaluate(() => {
        ['ft_mim', 'ft_service', 'ft_users', 'ft_what', 'ft_workaround'].forEach((id) => { document.getElementById(id).value = 'Payments down'; });
        generateFastTrack(); const off = (id) => Math.round((Date.now() - new Date(document.getElementById(id).value)) / 60000);
        return { started: off('i_started'), detected: off('t1_detected'), declared: off('mi_declared'), breach: incidentSLABreach() };
      });
      if ([r.started, r.detected, r.declared].some((m) => !(m >= 0 && m <= 2)) || r.breach !== 'No') bad.push(timezoneId + ' Fast Track times: ' + JSON.stringify(r));
      const wide = await page.evaluate(async () => { const out = []; for (let n = 1; n <= 6; n++) { goToStage(n); await new Promise((ok) => setTimeout(ok, 200)); const o = document.documentElement.scrollWidth - document.documentElement.clientWidth; if (o > 0) out.push('stage ' + n + ' by ' + o); } return out; });
      if (wide.length) bad.push('wider than a phone: ' + wide);
      const facts = await page.evaluate(() => { document.querySelectorAll('[id^="rf_"]').forEach((e) => { e.selectedIndex = 0; }); document.getElementById('tc_environment').value = ''; regenSection('all'); const a = document.getElementById('cr_out').textContent, b = document.getElementById('jira_bug_out').textContent; document.querySelectorAll('[id^="rf_"]').forEach((e) => { e.selectedIndex = 1; }); regenSection('change'); return [/\[risk\]: Not assessed \(6 of 6/.test(a) && !/Risk: Low/.test(a), !b.includes('[Environment]: Production'), /\[risk\]: Low \(score/.test(document.getElementById('cr_out').textContent)]; });
      if (facts.includes(false)) bad.push('unscored risk, environment, scored risk: ' + facts);
    } catch (e) { bad.push(timezoneId + ': ' + e.message.split('\n')[0]); } finally { await ctx.close(); }
  }
  note(!bad.length, NAME, bad.join('; ') || 'two time zones and six stages at 390px checked', (Date.now() - t0) / 1000);
}

// RM only: one release from planning to a signed-off review, on a clock where the local date and the UTC date differ.
async function releaseJourneyTests(browser, base) {
  if (TOOL !== 'rm') return;
  for (const [timezoneId, utc, today, now] of [['Pacific/Auckland', '2027-06-14T20:30:00Z', '2027-06-15', '2027-06-15T08:30'], ['America/Los_Angeles', '2027-06-15T03:30:00Z', '2027-06-14', '2027-06-14T20:30'], ['Europe/London', '2027-06-14T23:30:00Z', '2027-06-15', '2027-06-15T00:30']]) {
    const NAME = BROWSER + ' / full release, ' + timezoneId, t0 = Date.now(), bad = [], asked = [];
    const ctx = await browser.newContext({ serviceWorkers: 'block', timezoneId }), page = await ctx.newPage();
    page.on('pageerror', (e) => bad.push('page error: ' + e.message));
    page.on('dialog', (d) => { asked.push(d.message()); return d.type() === 'prompt' ? d.accept(/Hypercare/.test(d.message()) ? '48' : 'Dana Ops') : d.accept(); });
    const is = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(what + ': ' + JSON.stringify(got) + ' not ' + JSON.stringify(want)); };
    try {
      await page.clock.install({ time: new Date(utc) });
      await page.goto(base + '/' + TOOL_HTML); await page.clock.runFor(1500);
      const r1 = await page.evaluate((today) => {
        const $ = (i) => document.getElementById(i), out = {}; let savedRow; dismissWelcome(); switchTab('planner');
        $('rel-name').value = 'Payments 4.2'; $('rel-type').value = 'major'; $('rel-date').value = today; $('rel-notes').value = 'Adds v4.2 tokens. No change.';
        $('gt-ref').value = 'PAY-1'; addGoldenThreadRef(); addScopeItem(); $('si-title').value = 'Tokens'; saveScopeItem(); $('risk-desc').value = 'Latency'; savePlannerRisk(); savedRow = document.querySelector('#risk-register-list select'); savedRow.value = '5'; savedRow.onchange(); out.score = _pendingRisks[0].score; $('risk-desc').value = 'Mistake'; savePlannerRisk(); document.querySelectorAll('#risk-register-list .tref-del')[1].click(); addRunbookStep(); _pendingRunbook[0].description = 'Redeploy 4.1'; _pendingRunbook[0].type = 'rollback';
        addCustomField('rel-custom-fields'); const cf = document.querySelectorAll('#rel-custom-fields input'); cf[0].value = 'Cost centre'; cf[1].value = 'CC-9'; $('env-sit').checked = false; $('env-sit').checked = true; $('env-uat').checked = false;
        switchTab('gates'); switchTab('planner'); out.kept = [_gtPendingRefs.length, _pendingScopeItems.length, _pendingRisks.length, _pendingRunbook.length, document.querySelectorAll('.gt-node').length]; $('env-uat').checked = true;
        saveRelease(); const R = STATE.releases[0]; out.saved = [R.goldenThread.length, R.scopeItems.length, R.risks.length, R.runbook.length, R.customFields[0].value]; out.due = $('kpi-gates-due').textContent;
        switchTab('planner'); $('rel-name').value = 'Second'; saveRelease(); const S = STATE.releases[1]; out.second = [S.goldenThread.length, S.scopeItems.length, S.risks.length, S.runbook.length, S.customFields.length, S.envPath.length]; deleteRelease(S.id);
        switchTab('gates'); $('gates-release-select').value = R.id; renderGates();
        openGateSignOff(R.id, 'dev-complete'); out.gateDate = $('gso-date').value; saveGateSignOff(); out.noName = R.gates[0].status;
        window.sign = (id, outcome, notes) => { openGateSignOff(R.id, id); $('gso-name').value = 'Ana'; $('gso-outcome').value = outcome; $('gso-notes').value = notes || ''; saveGateSignOff(); };
        sign('dev-complete', 'passed'); sign('code-review', 'waived'); out.noReason = R.gates[1].status; closeModal('gateSignOffModal'); sign('code-review', 'waived', 'Accepted'); sign('sit', 'passed'); sign('uat', 'passed'); sign('preprod', 'passed'); sign('sit', 'failed', 'Two tests failed');
        STATE.defects.push({ id: 'd1', title: 'Amex fails', releaseId: R.id, severity: 'critical', classification: 'blocker', status: 'open', deliveryModel: 'api', waiver: '', ticket: '' }, { id: 'd2', title: 'Slow help page', releaseId: R.id, severity: 'low', classification: 'known', status: 'open', deliveryModel: 'api', waiver: '', ticket: '' });
        window.report = (a) => { switchTab('reports'); $('report-release-select').value = R.id; setAudience(a); return $('report-output').textContent; };
        const exec = report('exec'); out.reportDate = $('report-date').value; out.exec = [/Next Gate: .*FAILED/.test(exec), /NO-GO — resolve 1 open blocker\(s\) and 1 failed gate/.test(exec), !/On Track|cleared|All gates complete/.test(exec)]; out.ae = /Slow help page/.test(report('ae')); out.pir = /✗ System Integration/.test(report('pir'));
        applyDefectStatusChange(STATE.defects[0], 'resolved_confirmed', { by: 'Quinn' }); sign('sit', 'passed');
        switchTab('gates'); renderGates(); const gh = $('gh-' + R.id + '-deploy'), b0 = /entry criteria/.test(gh.textContent); document.querySelectorAll('#gp-' + R.id + '-deploy input[type=checkbox]').forEach((c) => c.click()); out.hint = [b0, /criteria/.test(gh.textContent)]; openGNGWizard(R.id); advanceGNG(); out.before = /Every gate before the decision/.test($('gngWizardBody').textContent); advanceGNG(); advanceGNG(); $('gng-risk-notes').value = 'Latency accepted'; advanceGNG(); out.decisionTime = $('gng-decided-at').value; $('gng-decided-by').value = 'Head'; $('gng-rationale').value = 'Ready'; selectGNGDecision('go'); out.typed = [$('gng-decided-by').value, $('gng-rationale').value]; recordGNGDecision(); out.decision = [R.gngDecision.riskNotes, R.gngDecision.rationale, R.gngDecision.rollback];
        switchTab('environments'); $('env-release-select').value = R.id; renderEnvironments(); editEnv(R.id, 'DEV'); out.focus = document.activeElement.id; return out;
      }, today);
      is('planner lists kept', r1.kept, [1, 1, 1, 1, 1]); is('saved', r1.saved, [1, 1, 1, 1, 'CC-9']); is('risk score after a change', r1.score, 15); is('due today', r1.due, '1'); is('second release', r1.second, [0, 0, 0, 0, 0, 5]);
      is('gate date', r1.gateDate, today); is('criteria reminder keeps up', r1.hint, [true, false]); is('gates due at the decision', r1.before, true); is('report date', r1.reportDate, today); is('decision time', r1.decisionTime, now); is('sign-off without a name', r1.noName, 'not-started'); is('waiver without a reason', r1.noReason, 'not-started');
      is('executive brief', r1.exec, [true, true, true]); is('known issues for customers', r1.ae, true); is('failed gate in the review', r1.pir, true); is('typed decision kept', r1.typed, ['Head', 'Ready']); is('decision', r1.decision, ['Latency accepted', 'Ready', 'Redeploy 4.1']); is('environment box', r1.focus, 'env-ver-DEV');
      await page.clock.runFor(3000); if (asked.some((m) => /Start Hypercare/.test(m))) bad.push('hypercare offered before the deployment');
      await page.evaluate(() => { const id = STATE.releases[0].id; ['DEV', 'SIT', 'UAT', 'PRE-PROD', 'PROD'].forEach((e) => promoteEnv(id, e)); }); await page.clock.runFor(1500);
      if (!asked.some((m) => /Start Hypercare/.test(m))) bad.push('hypercare not offered after the deployment');
      let link = ''; await page.evaluate(() => { window.open = (u) => { window.__url = u; }; openITSMFromHypercare(); }); link = await page.evaluate(() => window.__url);
      if (!/itsm-workflow-tool-v25\.html\?service=Payments/.test(link) || /sev=/.test(link)) bad.push('incident link: ' + link.slice(0, 140));
      is('hypercare checks shown', await page.evaluate(() => document.querySelectorAll('#hypercareModalBody input').length), 5);
      await page.reload(); await page.clock.runFor(1500); await page.clock.fastForward(49 * 3600e3); await page.clock.runFor(1500);
      is('finished window waits', await page.evaluate(() => [document.getElementById('hypercareBanner').classList.contains('active'), STATE.releases[0].status]), [true, 'hypercare']);
      const r2 = await page.evaluate(() => {
        const $ = (i) => document.getElementById(i), R = STATE.releases[0], out = {}; R.retro.wentWell.push('<i id="inj">x</i>'); _reviewReleaseId = R.id; switchTab('pir'); out.escaped = !$('inj');
        const d = new Date(), pad = (n) => String(n).padStart(2, '0'); out.comms = $('comms-datetime').value === d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
        $('pir-by').value = 'Pat'; $('pir-date').value = '2027-06-20'; completePIR(R.id); out.noRole = !!R.pir.signedOff; $('pir-role').value = 'RM'; completePIR(R.id); out.closed = [R.status, $('hypercareBanner').classList.contains('active')];
        switchTab('integration'); $('int-snow-release').value = R.id; generateSnowOutput(); const s = $('int-snow-output').textContent; out.snow = [/1\. Redeploy 4\.1/.test(s), !/08:00:00/.test(s)];
        switchTab('calendar'); out.today = +document.querySelector('.cal-cell.today .cal-day-num').textContent === d.getDate(); switchTab('dashboard'); $('filterStatus').value = 'closed'; $('filterStatus').onchange(); out.filter = /Payments/.test($('releasesTableBody').textContent); return out;
      });
      is('review and close', r2, { escaped: true, comms: true, noRole: false, closed: ['closed', false], snow: [true, true], today: true, filter: true });
    } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
    note(!bad.length, NAME, bad.join('; ') || 'planned, decided, deployed, reviewed and closed; local dates throughout', (Date.now() - t0) / 1000);
  }
  const NAME = BROWSER + ' / phone layout', t0 = Date.now(), ctx = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } }), page = await ctx.newPage(); let wide = [];
  try {
    await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200);
    wide = await page.evaluate(async () => {
      dismissWelcome(); loadScenario(SCENARIOS[1].id); const id = STATE.releases[0].id, out = []; _reviewReleaseId = id;
      for (const b of document.querySelectorAll('[id^="tab-btn-"]')) { const n = b.id.slice(8); switchTab(n); for (const [s, f] of [['gates-release-select', renderGates], ['env-release-select', renderEnvironments]]) if (document.getElementById(s).offsetParent) { document.getElementById(s).value = id; f(); } await new Promise((ok) => setTimeout(ok, 120)); const o = document.documentElement.scrollWidth - document.documentElement.clientWidth; if (o > 0) out.push(n + ' by ' + o); }
      switchTab('dashboard'); const hid = [...document.querySelectorAll('#releasesTableBody button, #releasesTableBody .gate-pill')].filter((x) => { const r = x.getBoundingClientRect(); return !r.width || r.right > innerWidth; }); if (hid.length) out.push(hid.length + ' release controls out of reach');
      for (const m of document.querySelectorAll('.modal-overlay')) { openModal(m.id); const b = m.querySelector('.modal'); if (b && (b.getBoundingClientRect().right > innerWidth + 1 || b.scrollWidth > b.clientWidth + 1)) out.push(m.id + ' too wide'); closeModal(m.id); }
      return out;
    });
  } catch (e) { wide.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
  note(!wide.length, NAME, wide.length ? 'wider than the screen: ' + wide : 'every tab fits 390px', (Date.now() - t0) / 1000);
}

// RM only: the guided tour, the webhook examples, outside data, custom labels and the export formats.
async function tourAndHubTests(browser, base) {
  if (TOOL !== 'rm') return;
  const open = async (opts) => { const ctx = await browser.newContext({ serviceWorkers: 'block', ...opts }), page = await ctx.newPage(), bad = []; page.on('pageerror', (e) => bad.push('page error: ' + e.message)); page.on('dialog', (d) => d.accept()); await page.goto(base + '/' + TOOL_HTML); await page.waitForTimeout(1200); await page.evaluate(() => dismissWelcome()); return { ctx, page, bad }; };
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
    const NAME = BROWSER + ' / guided tour at ' + viewport.width + 'px', t0 = Date.now(), { ctx, page, bad } = await open({ viewport }); let steps = 0;
    try {
      await page.evaluate(() => startTour()); steps = await page.evaluate(() => obSteps.length);
      for (let i = 0; i < steps; i++) {
        await page.waitForTimeout(350);
        const s = await page.evaluate(() => { const st = obSteps[obStep], t = document.querySelector(st.target).getBoundingClientRect(), h = document.getElementById('obHighlight').getBoundingClientRect(), q = document.getElementById('obTip').getBoundingClientRect(), tab = /tab-btn-(.+)/.exec(st.target); return { on: obStep, hit: Math.abs(h.left + 5 - t.left) < 2 && Math.abs(h.top + 5 - t.top) < 2, seen: t.left >= -1 && t.right <= innerWidth + 1, fits: q.left >= 0 && q.right <= innerWidth && q.bottom <= innerHeight, clear: q.top >= t.bottom, shown: !tab || document.getElementById('tab-' + tab[1]).classList.contains('active') }; });
        if (s.on !== i || !s.hit || !s.seen || !s.fits || !s.clear || !s.shown) bad.push('step ' + (i + 1) + ' ' + JSON.stringify(s));
        if (i === 2) { await page.click('#obBack'); if (await page.evaluate(() => obStep) !== 1) bad.push('Back does not go back'); await page.keyboard.press('ArrowRight'); }
        await page.click('#obNext');
      }
      if (await page.evaluate(() => document.getElementById('obOverlay').style.display) !== 'none') bad.push('tour does not end');
      await page.evaluate(() => startTour()); await page.keyboard.press('Escape'); if (await page.evaluate(() => document.getElementById('obOverlay').style.display) !== 'none') bad.push('Escape does not close the tour');
    } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
    note(!bad.length, NAME, bad.join('; ') || steps + ' steps point at the right button and open its tab', (Date.now() - t0) / 1000);
  }
  {
    const NAME = BROWSER + ' / webhook examples never touch a real release', t0 = Date.now(), { ctx, page, bad } = await open({});
    try {
      const real = await page.evaluate(() => { RMTool.loadRelease({ name: 'Mine', type: 'major' }); switchTab('integration'); return JSON.stringify(STATE.releases[0]); });
      await page.click('#sim-btn-jira'); await page.waitForTimeout(150);
      for (const k of ['snow', 'pipeline', 'jira']) {
        await page.click('#sim-btn-' + k); await page.locator('#sim-apply-btn').click({ timeout: 15000 }); await page.waitForTimeout(100);
        if (await page.evaluate(() => JSON.stringify(STATE.releases[0])) !== real) bad.push(k + ' changed a real release');
      }
      const r = await page.evaluate(() => { const s = STATE.releases.filter((x) => x.simulated); return [STATE.releases.length, s.length, s[0].gates.filter((g) => g.status === 'passed').map((g) => g.id).join(), s[0].environments.DEV.version, s[0].status, s[0].targetDate > localToday()]; });
      if (JSON.stringify(r) !== JSON.stringify([2, 1, 'dev-complete,gng', '3.0.0-rc1', 'planning', true])) bad.push('example release: ' + JSON.stringify(r));
    } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
    note(!bad.length, NAME, bad.join('; ') || 'three examples applied to one simulated release', (Date.now() - t0) / 1000);
  }
  const NAME = BROWSER + ' / imports, custom labels and export formats', t0 = Date.now(), { ctx, page, bad } = await open({});
  try {
    const r = await page.evaluate(() => {
      const $ = (i) => document.getElementById(i), out = {}, take = (x) => { $('int-paste-input').value = typeof x === 'string' ? x : JSON.stringify(x); importPastedRelease(); return $('int-paste-result').textContent; };
      switchTab('integration'); out.refused = [take('null'), take('[1]'), take('{bad')].map((m) => /^Not imported/.test(m));
      out.left = take({ name: 'B', type: 'weird', status: 'x', targetDate: 'soon', deliveryModels: 'cloud, nope', components: [{ name: 'API [v2]' }, 'Web'], envPath: 'DEV,PROD' });
      const B = STATE.releases[0]; out.B = [STATE.releases.length, B.type, B.status, B.targetDate, B.deliveryModels, B.components.map((c) => c.dm), B.envPath];
      // data saved broken by an earlier version
      const raw = JSON.parse(localStorage.getItem('rm_state_v1')); raw.releases.push({ id: 'old', name: 'Old', type: 'minor', rag: 'green', status: 'planning', gates: B.gates, deliveryModels: 'cloud' }); localStorage.setItem('rm_state_v1', JSON.stringify(raw)); loadState(); refreshDashboard(); out.rows = document.querySelectorAll('#releasesTableBody tr').length;
      for (const [c, n] of [['type', 'Regulatory'], ['delivery', 'Mainframe'], ['severity', 'Sev Zero'], ['classification', 'Watch <b>']]) customLabels.push({ id: 'L' + c, name: n, category: c, bg: '#111827', color: '#fff' });
      injectCustomLabelsIntoUI(); switchTab('planner'); $('rel-name').value = 'Named {x}'; $('rel-type').value = 'custom_Ltype'; document.querySelector('[data-custom-dm]').click(); $('risk-desc').value = 'Slow'; savePlannerRisk(); saveRelease(); const R = STATE.releases[STATE.releases.length - 1];
      switchTab('defects'); openModal('addDefectModal'); $('def-title').value = 'zz'; $('def-sev').value = 'custom_Lseverity'; $('def-class').value = 'custom_Lclassification'; $('def-release').value = R.id; saveDefect();
      const d = $('defects-list').textContent; switchTab('dashboard'); const row = $('releasesTableBody').textContent; out.labels = [/Sev Zero/.test(d), /WATCH <B>/.test(d), /REGULATORY/.test(row), /MAINFRAME/.test(row), !/custom_/i.test(d + row)];
      switchTab('integration'); $('int-jira-release').value = $('int-snow-release').value = R.id; generateJiraOutput(); generateSnowOutput(); const j = $('int-jira-output').textContent, c = $('int-conf-output').textContent, s = $('int-snow-output').textContent, a = $('int-ado-output').textContent;
      out.exports = [/Status: +Unreleased/.test(j), /Labels: +release, regulatory/.test(j), /^h1\. Named \\\{x\\\}: Release Notes/.test(c), /^h2\. Gate Summary\n\* \(\?\) Gate 1/m.test(c), !/^=|\[[A-Z]/m.test(c), /risk_impact_analysis: \n {2}1\. Slow/.test(s), /Iteration Path: \[Project\]\\\[Iteration\]/.test(a), !/custom_/i.test(j + c + s + a)];
      return out;
    });
    const is = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) bad.push(what + ': ' + JSON.stringify(got)); };
    is('refused', r.refused, [true, true, true]); if (!['weird', 'soon', 'nope'].every((w) => r.left.includes(w))) bad.push('left out quietly: ' + r.left);
    is('repaired', r.B, [1, 'minor', 'planning', '', ['cloud'], ['cloud', 'cloud'], ['DEV', 'PROD']]); is('rows', r.rows, 2); is('labels', r.labels, Array(5).fill(true)); is('exports', r.exports, Array(8).fill(true));
  } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
  note(!bad.length, NAME, bad.join('; ') || 'bad data reported, labels named, four export formats read back', (Date.now() - t0) / 1000);
}

// Both: the folder address keeps the details in a link. ITSM: an incident opened from the release tool arrives filled in.
async function linkTests(browser, base) {
  const NAME = BROWSER + ' / links with details', t0 = Date.now(), bad = [], ctx = await browser.newContext({ serviceWorkers: 'block' }), page = await ctx.newPage();
  try {
    const q = TOOL === 'rm' ? '?release=Payments+5%25+canary&type=major&notes=Scope+note' : '?service=Payments+5%25+canary&shortdesc=%5BHypercare%5D+Payments&observation=Errors+at+5%25';
    await page.goto(base + '/index.html' + q); await page.waitForURL('**/' + TOOL_HTML + '*'); await page.waitForTimeout(1500);
    const got = await page.evaluate((ids) => ids.map((i) => document.getElementById(i).value), TOOL === 'rm' ? ['rel-name', 'rel-type', 'rel-notes'] : ['t1_service', 't1_observation', 'i_shortdesc']);
    const want = TOOL === 'rm' ? ['Payments 5% canary', 'major', 'Scope note'] : ['Payments 5% canary', 'Errors at 5%', '[Hypercare] Payments'];
    if (JSON.stringify(got) !== JSON.stringify(want)) bad.push('arrived as ' + JSON.stringify(got));
  } catch (e) { bad.push(e.message.split('\n')[0]); } finally { await ctx.close(); }
  note(!bad.length, NAME, bad.join('; ') || 'details survive the redirect, percent signs included', (Date.now() - t0) / 1000);
}

// Leaving a page while one of its own files is still downloading cancels the download, and WebKit reports that as a page
// error ("due to access control checks"). Tests on a simulated clock reload within milliseconds, so whether it happened was
// down to luck. Wait for this site's own requests to finish (5 seconds at most) before any reload or close.
function settleBeforeLeaving(browser) {
  const open = browser.newContext.bind(browser);
  browser.newContext = async (opts) => {
    const ctx = await open(opts), busy = new Set(), own = (r) => /^http:\/\/(127\.0\.0\.1|localhost)[:/]/.test(r.url());
    ctx.on('request', (r) => { if (own(r)) busy.add(r); });
    for (const done of ['requestfinished', 'requestfailed']) ctx.on(done, (r) => busy.delete(r));
    const quiet = async () => { for (let i = 0, still = 0; i < 100 && still < 5; i++) { await new Promise((ok) => setTimeout(ok, 50)); still = busy.size ? 0 : still + 1; } };   // a quarter of a second with nothing in progress: a request can start just after a single look
    ctx.on('page', (page) => { const reload = page.reload.bind(page); page.reload = async (o) => { await quiet(); return reload(o); }; });
    const close = ctx.close.bind(ctx); ctx.close = async (o) => { await quiet(); return close(o); };
    return ctx;
  };
  return browser;
}

async function fileTests(browser) {
  const ctx = await browser.newContext(), page = await ctx.newPage();
  const errors = [], requests = new Set(), failed = [];
  page.on('pageerror', (e) => errors.push(String(e.message)));
  page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource/.test(m.text())) errors.push('console: ' + m.text() + ' [' + String((m.location() || {}).url || '').replace(/\?.*$/, '').slice(0, 120) + ']'); });
  page.on('requestfailed', (r) => failed.push(r.url().replace(/\?.*$/, '').slice(0, 120) + ' ' + ((r.failure() || {}).errorText || '')));
  page.on('request', (r) => { const u = r.url(); if (!u.startsWith('file:') && !u.startsWith('data:') && !u.startsWith('blob:') && !u.startsWith('about:')) requests.add(r.method() + ' ' + u.replace(/\?.*$/, '')); });
  const t0 = Date.now();
  try {
    await page.goto(pathToFileURL(path.join(REPO, TOOL_HTML)).href, { waitUntil: 'load' });
    await page.waitForTimeout(2500);
    const info = await page.evaluate(async (tool) => {
      const out = {};
      out.title = document.title;
      out.layers = ['AgentLayer', 'AgentAudit', 'AgentFailsafe', 'AgentEngine'].map((n) => n + ':' + (typeof window[n]));
      out.engineReady = window.AgentEngine ? window.AgentEngine.ready() : null;
      const probe = tool === 'rm' ? window.AgentEngine.run('risk_score', { likelihood: 3, impact: 4 }) : window.AgentEngine.run('change_risk', { blast: 5, complexity: 5, rollback: 2, testing: 2, history: 2, timing: 2 });
      out.engineProbe = probe.status === 'computed' ? JSON.stringify(probe.output) : probe.status + ':' + probe.reason;
      try { localStorage.setItem('__k_probe', 'ok'); out.localStorage = localStorage.getItem('__k_probe'); localStorage.removeItem('__k_probe'); } catch (e) { out.localStorage = 'ERR ' + e.message; }
      out.indexedDB = await new Promise((resolve) => {
        try {
          const rq = indexedDB.open('__k_probe_db', 1);
          rq.onupgradeneeded = () => rq.result.createObjectStore('s');
          rq.onsuccess = () => { const db = rq.result; const tx = db.transaction('s', 'readwrite'); tx.objectStore('s').put('ok', 'k'); tx.oncomplete = () => { const g = db.transaction('s').objectStore('s').get('k'); g.onsuccess = () => { db.close(); indexedDB.deleteDatabase('__k_probe_db'); resolve(g.result); }; }; tx.onerror = () => resolve('ERR tx'); };
          rq.onerror = () => resolve('ERR ' + (rq.error && rq.error.name));
          setTimeout(() => resolve('ERR timeout'), 5000);
        } catch (e) { resolve('ERR ' + e.message); }
      });
      out.auditStorage = window.AgentAudit && window.AgentAudit.log ? window.AgentAudit.log().status().storage_kind : null;
      return out;
    }, TOOL);
    const bad = [];
    // WebKit refuses the web-app manifest link when the page is opened from disk (origin 'null'): a browser rule about installable web apps, not a tool fault.
    if (failed.length && failed.every((f) => /manifest\.json/.test(f))) { for (let i = errors.length - 1; i >= 0; i--) if (/Access-Control-Allow-Origin/.test(errors[i])) errors.splice(i, 1); }
    if (!info.layers.every((l) => /:object$/.test(l))) bad.push('agent layer modules missing: ' + info.layers.join(' '));
    if (!info.engineReady || !info.engineReady.ok) bad.push('engine exports not ready: ' + JSON.stringify(info.engineReady));
    if (!/^\{/.test(info.engineProbe)) bad.push('engine probe failed: ' + info.engineProbe);
    if (info.localStorage !== 'ok') bad.push('localStorage: ' + info.localStorage);
    if (info.indexedDB !== 'ok') bad.push('indexedDB: ' + info.indexedDB);
    if (errors.length) bad.push('page errors: ' + errors.slice(0, 5).join(' | ') + (failed.length ? ' ;; failed requests: ' + failed.slice(0, 5).join(' | ') : ''));
    note(bad.length === 0, BROWSER + ' / downloaded file (file://) loads and works', bad.length ? bad.join('\n') : JSON.stringify({ title: info.title, engineProbe: info.engineProbe, audit_store: info.auditStorage }), (Date.now() - t0) / 1000);
    console.log('      network requests made by the page while loaded from disk (' + requests.size + '): ' + ([...requests].join('; ') || 'none'));
  } catch (e) { note(false, BROWSER + ' / downloaded file (file://) loads and works', String(e.message).slice(0, 500), (Date.now() - t0) / 1000); }
  await ctx.close();
}

(async () => {
  const browser = await launch();
  console.log('browser: ' + BROWSER + ' ' + browser.version() + '  tool: ' + TOOL + '  repo: ' + REPO);
  let srv = null;
  try {
    if (ONLY === 'all' || ONLY === 'http') { srv = await serve(); const origin = 'http://127.0.0.1:' + srv.address().port; await httpTests(browser, origin); await backupTests(browser, origin); await changeStateTests(browser, origin); await approvalTests(browser, origin); await alertImportTests(browser, origin); await changeRecordTests(browser, origin); await firstVisitTests(browser, origin); await incidentJourneyTests(browser, origin); await restoreTests(browser, origin); await clockAndLayoutTests(browser, origin); await releaseJourneyTests(browser, origin); await tourAndHubTests(browser, origin); await linkTests(browser, origin); }
    if (ONLY === 'all' || ONLY === 'file') await fileTests(browser);
  } finally { await browser.close(); if (srv) srv.close(); }
  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + '/' + results.length + ' browser tests passed on ' + BROWSER + (failed.length ? '; FAILED: ' + failed.map((f) => f.name).join(' | ') : ''));
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error('browser-tests error:', e); process.exit(2); });
