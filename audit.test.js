'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { finding, severityIndex, qualify } = require('./qualification');
const rubric = require('./rubric.json');
const f = (key, severity = 'critical', status = 'fail', grade = 'A', refs = ['evidence.jpg']) => finding({ check_id: 'D02', status, url: 'https://example.com/', observation: key, root_cause: key, grade, severity, evidence_ref: refs, fix_category: 'redesign' });
test('severity increases for independent defects and ignores duplicate evidence', () => { assert.equal(severityIndex([f('a')], 'conversion'), 60); assert.equal(severityIndex([f('a'), f('b', 'major')], 'conversion'), 72); assert.equal(severityIndex([f('a'), f('a')], 'conversion'), 60); });
test('test errors, inconclusive and missing evidence contribute nothing', () => { for (const status of ['pass', 'inconclusive', 'test_error', 'not_tested', 'not_applicable'])
    assert.equal(severityIndex([f('a', 'critical', status)], 'conversion'), 0); assert.equal(severityIndex([f('a', 'critical', 'fail', 'C')], 'conversion'), 0); assert.equal(severityIndex([f('a', 'critical', 'fail', 'A', [])], 'conversion'), 0); });
test('empty assessment is unknown, not healthy or rejected', () => { const q = qualify({ url: 'https://example.com/', vertical: 'roofing' }, { status: 'test_error', pages: [], sitemap: {} }, []); assert.equal(q.classification, 'inconclusive'); assert.equal(q.dimensions.conversion_friction_severity, null); assert.equal(q.dimensions.technical_debt_severity, null); });
test('directory is disqualified without suppressing audit data', () => { const q = qualify({ url: 'https://www.guildquality.com/find/roofers', vertical: 'roofing' }, { status: 'pass', pages: [], sitemap: {} }, []); assert.equal(q.classification, 'cold'); assert.ok(q.signals.disqualifiers.includes('known_directory_domain')); });
test('management indicator does not prevent auditing or create defect scores', () => { const q = qualify({ url: 'https://example.com/', vertical: 'roofing' }, { status: 'pass', pages: [], sitemap: { status: 'complete', substantive_url_count: 51 } }, []); assert.equal(q.classification, 'inconclusive'); assert.ok(q.signals.deprioritizers.includes('more_than_50_discovered_substantive_urls')); });
test('provisional hot requires suitable ownership evidence and supported structural friction', () => { const audit = { status: 'pass', pages: [{ role: 'homepage', status: 'pass', mobile: { data: { text: 'Family-owned company', mechanisms: [] } } }], sitemap: { status: 'complete', substantive_url_count: 9 } }; const checks = rubric.coreChecks.filter(id => id !== 'D02').map(check_id => finding({ check_id, status: 'pass', url: 'https://example.com/', observation: 'fixture' })); const q = qualify({ url: 'https://example.com/', vertical: 'roofing' }, audit, [...checks, f('a')]); assert.equal(q.classification, 'hot'); assert.equal(q.provisional, true); const unknown = qualify({ url: 'https://example.com/', vertical: 'roofing' }, { ...audit, pages: [] }, [...checks, f('a')]); assert.equal(unknown.classification, 'warm'); });

const { chromium } = require('playwright');
const { canonical, roleFor, parseRobots, allowedByRobots, challenge, choosePages, inspectDom, guardedContext, installFormGuard, shouldBlockRequest, unsafeUrl } = require('./crawler');
const launch = () => chromium.launch({ headless: true, ...(process.env.TEST_CHROMIUM_PATH ? { executablePath: process.env.TEST_CHROMIUM_PATH } : {}) });
test('contact and booking pages found in navigation without a sitemap', () => { const base = 'https://example.com/'; const links = [{ url: base + 'contact-us', label: 'Contact', visible: true, in_navigation: true, in_fold: true }, { url: base + 'appointment-questionnaire', label: 'Book Appointment', visible: true, in_navigation: true, in_fold: true }]; const p = choosePages({ final_url: base, data: { links } }, { urls: [], robots_rules: [] }, base); assert.ok(p.some(x => x.url.endsWith('contact-us'))); assert.ok(p.some(x => x.url.endsWith('appointment-questionnaire'))); });
test('robots rules and challenge responses are recognized', () => { const r = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/public\nSitemap: https://example.com/sitemap.xml'); assert.equal(allowedByRobots('https://example.com/private/x', r.rules), false); assert.equal(allowedByRobots('https://example.com/private/public', r.rules), true); assert.equal(challenge(403, '', ''), true); assert.equal(challenge(200, 'Please verify you are human', 'Just a moment'), true); assert.equal(canonical('https://example.com/checkout'), null); assert.equal(unsafeUrl(new URL('https://example.com/?add-to-cart=1')), true); });
test('rendered fixture detects ordinary booking link, text phone, contact form, sms, email', async () => { const b = await launch(); try {
    const ctx = await b.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const p = await ctx.newPage();
    await p.setContent('<meta name="viewport" content="width=device-width"><main><h1>Local contractor</h1><p>Call (813) 555-1234</p><a href="https://example.com/appointment-questionnaire">Book Appointment</a><a href="sms:8135551234">Text us</a><a href="mailto:test@example.com">Email</a><form><label>Name<input name="name"></label><label>Message<textarea name="message"></textarea></label></form></main>');
    const d = await p.evaluate(inspectDom);
    const kinds = d.mechanisms.map(m => m.type);
    for (const k of ['booking_link', 'visible_phone_text', 'form', 'sms', 'email'])
        assert.ok(kinds.includes(k), k);
    assert.equal(d.mechanisms.find(m => m.type === 'form').field_count, 2);
    await ctx.close();
}
finally {
    await b.close();
} });
test('network guard decisions deny POST and external navigations', () => {
    const request = (url, method='GET', nav=true) => ({url:()=>url,method:()=>method,isNavigationRequest:()=>nav});
    const origin='https://fixture.example';
    assert.equal(shouldBlockRequest(request(origin+'/api','POST',false),origin,[]),true);
    assert.equal(shouldBlockRequest(request('https://other.example/'),origin,[]),true);
    assert.equal(shouldBlockRequest(request(origin+'/checkout'),origin,[]),true);
    assert.equal(shouldBlockRequest(request(origin+'/contact'),origin,[]),false);
});
test('form guard suppresses native submission on isolated DOM fixture', async () => {
    const b = await launch();
    try {
        const ctx = await guardedContext(b, {viewport:{width:390,height:844}}, 'https://fixture.example', []);
        const page = await ctx.newPage();
        const html='<form action="#done"><input name="x"><button>Send</button></form><p>Offline fixture only.</p>';
        await page.setContent(html);
        // The local environment disallows navigation; exercise the same init-script function directly.
        await page.evaluate(installFormGuard);
        const result=await page.evaluate(()=>{
            const f=document.querySelector('form'); let events=0;
            f.addEventListener('submit',()=>events++);
            f.requestSubmit(); f.submit();
            return {events,hash:location.hash};
        });
        assert.equal(result.events,0); assert.equal(result.hash,'');
        await ctx.close();
    } finally { await b.close(); }
});
