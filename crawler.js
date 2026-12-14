'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const rubric = require('./rubric.json');
const { finding, qualify, hash } = require('./qualification');
const OUT = path.resolve(process.env.AUDIT_OUTPUT_DIR || 'audit-output');
const mobile = { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 1, userAgent: 'Mozilla/5.0 (Linux; Android 15; Mobile) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36' };
const desktop = { viewport: { width: 1280, height: 900 }, screen: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, deviceScaleFactor: 1 };
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const safeError = e => String(e?.message || e).split('\n')[0].slice(0, 400);
function httpUrl(value, base) { try {
    const u = new URL(value, base);
    if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || isLocal(u.hostname))
        return null;
    u.hash = '';
    return u;
}
catch {
    return null;
} }
function isLocal(host) { const h = host.toLowerCase(); return h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || !h.includes('.') || /^\d+(\.\d+){3}$/.test(h) || h.includes(':'); }
function sameSite(a, b) { try {
    return new URL(a).hostname.replace(/^www\./, '').toLowerCase() === new URL(b).hostname.replace(/^www\./, '').toLowerCase();
}
catch {
    return false;
} }
function unsafeUrl(u) { return /(?:^|\/)(?:logout|log-out|signout|delete|remove|unsubscribe|checkout|cart|submit|purchase|wp-admin|wp-login|wp-json)(?:\/|$)/i.test(u.pathname) || [...u.searchParams.keys()].some(k => /^(?:action|submit|delete|remove|add-to-cart|unsubscribe|nonce|token|password|confirm)$/i.test(k)); }
function canonical(value, base) { const u = httpUrl(value, base); if (!u || unsafeUrl(u))
    return null; for (const k of [...u.searchParams.keys()])
    if (/^utm_|^(gclid|fbclid|msclkid)$/i.test(k))
        u.searchParams.delete(k); return u.href; }
function roleFor(url, label = '') { let p = ''; try {
    p = new URL(url).pathname;
}
catch { } const t = `${p.replace(/[-_/]/g, ' ')} ${label}`; if (/\b(contact|book(?:ing)?|appointment|estimate|quote|schedule|consultation|request service|get in touch)\b/i.test(t))
    return 'contact'; if (/\b(service[s]?|roofing|roof repair|hvac|heating|cooling|plumbing|remodeling|restoration|installation|repair|replacement)\b/i.test(t) && !/\b(blog|news|privacy|terms|category|tag|author)\b/i.test(t))
    return 'primary_service'; if (/\b(about|team|company)\b/i.test(t))
    return 'about'; if (/\b(location[s]?|service area|areas served)\b/i.test(t))
    return 'location'; return 'other'; }
function decodeXml(s) { return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").trim(); }
async function readText(url, origin, max = 4000000) { let current = url; for (let i = 0; i < 4; i++) {
    const u = httpUrl(current);
    if (!u || !sameSite(u.href, origin) || unsafeUrl(u))
        return { status: 'inconclusive', reason: 'unsafe_or_external_url' };
    try {
        const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'SMB-Website-Audit/3.1' } });
        if (r.status >= 300 && r.status < 400 && r.headers.get('location')) {
            current = new URL(r.headers.get('location'), u).href;
            continue;
        }
        if (!r.ok) {
            await r.body?.cancel();
            return { status: 'inconclusive', http_status: r.status, reason: 'http_' + r.status };
        }
        let total = 0;
        const chunks = [];
        for await (const chunk of r.body) {
            total += chunk.length;
            if (total > max)
                return { status: 'inconclusive', reason: 'response_size_limit' };
            chunks.push(Buffer.from(chunk));
        }
        return { status: 'pass', url: u.href, text: Buffer.concat(chunks).toString('utf8') };
    }
    catch (e) {
        return { status: 'test_error', reason: safeError(e) };
    }
} return { status: 'inconclusive', reason: 'redirect_limit' }; }
function parseRobots(text) { const groups = []; let current = null; const maps = []; for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = line.match(/^([^:]+):\s*(.*)$/);
    if (!m)
        continue;
    const key = m[1].toLowerCase(), val = m[2].trim();
    if (key === 'sitemap') {
        maps.push(val);
        continue;
    }
    if (key === 'user-agent') {
        if (!current || current.rules.length) {
            current = { agents: [], rules: [] };
            groups.push(current);
        }
        current.agents.push(val.toLowerCase());
    }
    else if (current && ['allow', 'disallow'].includes(key) && val)
        current.rules.push({ key, val });
} const specific = groups.filter(g => g.agents.some(a => a !== '*' && 'smb-website-audit'.includes(a))); const rules = (specific.length ? specific : groups.filter(g => g.agents.includes('*'))).flatMap(g => g.rules); return { maps, rules }; }
function allowedByRobots(url, rules) { const u = new URL(url), target = u.pathname + u.search; const matches = rules.filter(r => { const end = r.val.endsWith('$'); const pattern = (end ? r.val.slice(0, -1) : r.val).split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*'); return new RegExp('^' + pattern + (end ? '$' : '')).test(target); }).sort((a, b) => b.val.length - a.val.length || (a.key === 'allow' ? -1 : 1)); return !matches.length || matches[0].key === 'allow'; }
async function discoverSitemap(origin) {
    const robot = await readText(new URL('/robots.txt', origin).href, origin, 250000);
    const parsed = robot.status === 'pass' ? parseRobots(robot.text) : { maps: [], rules: [] };
    const queue = [...new Set([...parsed.maps, new URL('/sitemap.xml', origin).href])];
    const seen = new Set(), urls = new Set(), documents = [];
    let incomplete = false, valid = 0;
    while (queue.length && seen.size < rubric.maxSitemapDocuments && urls.size < rubric.maxSitemapUrls) {
        const url = canonical(queue.shift(), origin);
        if (!url || !sameSite(url, origin) || seen.has(url))
            continue;
        seen.add(url);
        if (!allowedByRobots(url, parsed.rules)) {
            incomplete = true;
            continue;
        }
        const r = await readText(url, origin);
        if (r.status !== 'pass') {
            documents.push({ url, status: r.status, reason: r.reason });
            incomplete = true;
            continue;
        }
        const index = /<(?:\w+:)?sitemapindex\b/i.test(r.text), set = /<(?:\w+:)?urlset\b/i.test(r.text);
        if (!index && !set) {
            documents.push({ url, status: 'inconclusive', reason: 'not_recognized_xml_sitemap' });
            incomplete = true;
            continue;
        }
        valid++;
        documents.push({ url, status: 'pass', type: index ? 'index' : 'urlset' });
        const re = index ? /<(?:\w+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:\w+:)?sitemap>/gi : /<(?:\w+:)?url\b[^>]*>([\s\S]*?)<\/(?:\w+:)?url>/gi;
        for (const m of r.text.matchAll(re)) {
            const loc = m[1].match(/<(?:\w+:)?loc\b[^>]*>([\s\S]*?)<\/(?:\w+:)?loc>/i);
            if (!loc)
                continue;
            const next = canonical(decodeXml(loc[1]), origin);
            if (!next || !sameSite(next, origin))
                continue;
            if (index) {
                if (!seen.has(next))
                    queue.push(next);
            }
            else {
                urls.add(next);
                if (urls.size >= rubric.maxSitemapUrls) {
                    incomplete = true;
                    break;
                }
            }
        }
    }
    if (queue.length)
        incomplete = true;
    const substantive = [...urls].filter(u => !/(?:^|\/)(?:tag|category|author|feed|attachment|page)(?:\/|$)/i.test(new URL(u).pathname) && !new URL(u).search);
    return { status: valid ? (incomplete ? 'partial' : 'complete') : 'unavailable', raw_url_count: valid ? urls.size : null, substantive_url_count: valid ? substantive.length : null, urls: [...urls], documents, robots_status: robot.status, robots_rules: parsed.rules, limit_reached: queue.length > 0 || urls.size >= rubric.maxSitemapUrls };
}
function shouldBlockRequest(req, origin, rules) {
    const u = httpUrl(req.url());
    return !u || !['GET', 'HEAD'].includes(req.method()) || unsafeUrl(u) || (req.isNavigationRequest() && (!sameSite(u.href, origin) || !allowedByRobots(u.href, rules)));
}
function installFormGuard() {
    window.addEventListener('submit', e => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
    try {
        HTMLFormElement.prototype.submit = function () {};
        HTMLFormElement.prototype.requestSubmit = function () {};
    } catch {}
    window.open = () => null;
}
async function guardedContext(browser, profile, origin, rules = []) {
    const ctx = await browser.newContext({ ...profile, serviceWorkers: 'block', acceptDownloads: false, ignoreHTTPSErrors: false });
    await ctx.route('**/*', route => shouldBlockRequest(route.request(), origin, rules) ? route.abort() : route.continue());
    if (typeof ctx.routeWebSocket === 'function') await ctx.routeWebSocket('**/*', ws => ws.close());
    await ctx.addInitScript(installFormGuard);
    return ctx;
}
function challenge(status, text, title) { return [401, 403, 407, 429, 503].includes(status) || /^(?:just a moment|attention required|access denied|verify you are human|security check)/i.test(title.trim()) || (/(?:verify (?:that )?you are human|checking your browser|enable javascript and cookies to continue)/i.test(text) && text.length < 1800); }
async function navigate(page, url) { try {
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: rubric.pageTimeoutMs });
    await page.waitForTimeout(rubric.settleMs);
    if (!res)
        return { status: 'inconclusive', reason: 'no_navigation_response' };
    const title = await page.title();
    const text = await page.locator('body').innerText({ timeout: 5000 }).catch(() => null);
    if (text === null)
        return { status: 'test_error', reason: 'body_read_failed' };
    const status = res.status();
    if (challenge(status, text, title))
        return { status: 'inconclusive', reason: 'challenge_or_access_restriction', http_status: status, title };
    if (status >= 400)
        return { status: 'inconclusive', reason: 'http_' + status, http_status: status, title };
    if (text.trim().length < 20)
        return { status: 'inconclusive', reason: 'insufficient_rendered_content', http_status: status, title };
    return { status: 'pass', http_status: status, title, final_url: page.url(), headers: await res.allHeaders() };
}
catch (e) {
    return { status: 'test_error', reason: safeError(e) };
} }
// Runs inside the page. Never clicks, fills, calls or submits a conversion control.
function inspectDom() {
    const W = innerWidth, H = innerHeight, body = document.body, deviceWidth = screen.width, scale = visualViewport?.scale || 1;
    const txt = (e) => String(e?.innerText || e?.getAttribute('aria-label') || e?.getAttribute('title') || '').trim().replace(/\s+/g, ' ').slice(0, 180);
    const rect = e => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) }; };
    const shown = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0' && !e.closest('[hidden],[aria-hidden="true"]'); };
    const fold = r => r.y < H && r.y + r.h > 0 && r.x < W && r.x + r.w > 0;
    const labelPattern = /\b(call|phone|text us|sms|email|contact|book|appointment|schedule|quote|estimate|consultation|request (?:a |an )?service|message|chat|get in touch)\b/i;
    const vendorPattern = /(calendly|acuityscheduling|hubspot|jotform|typeform|housecallpro|service titan|servicetitan|jobber|booking|schedule|appointment|whatsapp|messenger|tawk\.to|livechat)/i;
    const mechanisms = [], links = [], obstructions = [], small = [], overflow = [];
    const ids = new WeakMap();
    let id = 0;
    const mark = e => { if (!ids.has(e)) {
        ids.set(e, `a${++id}`);
        e.setAttribute('data-smb-audit-id', ids.get(e));
    } return ids.get(e); };
    const visiblePhone = /(?<![\d\w])(?:\+?1[ .-]?)?(?:\(\d{3}\)|\d{3})[ .-]?\d{3}[ .-]?\d{4}(?!\d)/g;
    const add = (e, type, destination, label, extra = {}) => { const r = rect(e), visible = shown(e), inFold = visible && fold(r), element_id = mark(e); let obstructed = null; if (inFold) {
        const x = Math.max(0, Math.min(W - 1, r.x + r.w / 2)), y = Math.max(0, Math.min(H - 1, r.y + r.h / 2));
        const top = document.elementFromPoint(x, y);
        obstructed = !!(top && !e.contains(top) && !top.contains(e));
        if (obstructed)
            obstructions.push({ element_id, label, rect: r, covering_tag: top.tagName, covering_text: txt(top) });
    } const m = { type, label, destination, visible, in_fold: inFold, rect: r, rendered_width_on_device: r.w * scale, rendered_height_on_device: r.h * scale, scroll_viewports: Math.max(0, Math.floor(r.y / H)), obstructed, element_id, ...extra }; mechanisms.push(m); if (visible && ['tel', 'sms', 'email', 'booking_link', 'contact_link', 'quote_link', 'messaging', 'action_control'].includes(type) && r.w >= 1 && r.h >= 1 && (r.w < 44 || r.h < 44) && getComputedStyle(e).display !== 'inline')
        small.push({ element_id, label, rect: r, type }); return m; };
    for (const a of [...document.querySelectorAll('a[href]')].slice(0, 1500)) {
        const href = a.getAttribute('href') || '', label = txt(a), visible = shown(a);
        let absolute;
        try {
            absolute = new URL(href, location.href).href;
        }
        catch {
            absolute = href;
        }
        if (/^https?:/i.test(absolute))
            links.push({ url: absolute, label, visible, rect: rect(a), in_fold: visible && fold(rect(a)), in_navigation: !!a.closest('nav,header,[role=navigation]') });
        let type = null;
        if (/^tel:/i.test(href))
            type = 'tel';
        else if (/^sms:/i.test(href))
            type = 'sms';
        else if (/^mailto:/i.test(href))
            type = 'email';
        else if (/wa\.me|whatsapp|m\.me|messenger\.com/i.test(absolute))
            type = 'messaging';
        else if (/\b(book|appointment|schedule|reservation)\b/i.test(label + ' ' + absolute))
            type = 'booking_link';
        else if (/\b(quote|estimate|consultation)\b/i.test(label + ' ' + absolute))
            type = 'quote_link';
        else if (labelPattern.test(label) || /\/(contact|get-in-touch)(?:\/|$)/i.test(absolute))
            type = 'contact_link';
        if (type)
            add(a, type, absolute, label);
    }
    for (const b of [...document.querySelectorAll('button,[role=button],input[type=button],input[type=submit]')].slice(0, 300)) {
        const label = txt(b) || b.value || '';
        if (labelPattern.test(label))
            add(b, 'action_control', null, label);
    }
    for (const f of [...document.forms].slice(0, 50)) {
        const fields = [...f.querySelectorAll('input:not([type=hidden]):not([type=submit]):not([type=button]),textarea,select')].filter(shown);
        const search = /search/i.test(`${f.getAttribute('role') || ''} ${f.getAttribute('action') || ''} ${f.id || ''}`) || fields.some(e => e.type === 'search');
        const contact = fields.some(e => ['email', 'tel'].includes(e.type) || e.tagName === 'TEXTAREA' || /name|phone|email|message|zip|address/i.test(`${e.name} ${e.id} ${e.placeholder}`));
        if (!search && (contact || fields.length > 1)) {
            const fieldData = fields.map(e => ({ type: e.type || e.tagName, label: !!(e.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby')), required: e.required, autocomplete: e.getAttribute('autocomplete') }));
            add(f, 'form', f.getAttribute('action') || null, txt(f).slice(0, 100), { field_count: fields.length, fields: fieldData, method: (f.method || 'get').toLowerCase() });
        }
    }
    for (const e of [...document.querySelectorAll('iframe,[data-calendly-url],[data-hs-forms-root]')].slice(0, 50)) {
        const dst = e.getAttribute('src') || e.getAttribute('data-calendly-url') || '', label = txt(e);
        if (vendorPattern.test(dst + ' ' + label) || e.hasAttribute('data-hs-forms-root'))
            add(e, 'embedded_conversion', dst || null, label);
    }
    const phoneNumbers = [...new Set((body.innerText.match(visiblePhone) || []).slice(0, 40))];
    for (const n of phoneNumbers)
        mechanisms.push({ type: 'visible_phone_text', label: n, destination: null, visible: true, in_fold: null, rect: null, scroll_viewports: null, obstructed: null, element_id: null });
    const primary = [...document.querySelectorAll('main h1,main h2,main p,main form,main img,main a,main button,article h1,article h2,article p,article img,h1')].slice(0, 600);
    for (const e of primary) {
        if (!shown(e) || e.closest('nav,footer,[aria-hidden=true]'))
            continue;
        const r = rect(e);
        if (r.w > 0 && r.x >= -4 && r.x < W && r.x + r.w > W + 12 && (/^(H1|H2|P|FORM|IMG|BUTTON|A)$/.test(e.tagName))) {
            overflow.push({ element_id: mark(e), tag: e.tagName, text: txt(e), rect: r, overflow_px: r.x + r.w - W });
        }
    }
    const text = body.innerText.slice(0, 20000), trust = [...new Set((text.match(/\b(?:licensed|license[d]?\s*(?:#|number)|insured|bonded|family[- ]owned|locally[- ]owned|warranty|guarantee|testimonials?|reviews?|certified|accredited)\b/gi) || []).map(x => x.toLowerCase()))];
    const schema = [];
    for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        try {
            const a = JSON.parse(s.textContent);
            schema.push(...(Array.isArray(a) ? a : a['@graph'] || [a]).map(x => x['@type']).flat().filter(Boolean));
        }
        catch { }
    }
    const logo = [...document.images].find(e => /logo/i.test(`${e.src} ${e.alt} ${e.className}`) && shown(e));
    const h1 = document.querySelector('h1');
    const credit = [...document.querySelectorAll('footer a,footer p,footer span')].map(txt).find(x => /\b(?:website|web design|site)\s+(?:by|designed by|developed by|powered by)\b/i.test(x)) || null;
    return { viewport: { width: W, height: H, device_width: deviceWidth, visual_scale: scale, inner_scroll_width: document.documentElement.scrollWidth, viewport_meta: document.querySelector('meta[name=viewport]')?.content || null }, text, title: document.title, h1: txt(h1), links, mechanisms, overflow: overflow.slice(0, 30), small_targets: small.slice(0, 30), obstructions: obstructions.slice(0, 30), trust, phone_numbers: phoneNumbers, schema_types: [...new Set(schema)], canonical: document.querySelector('link[rel=canonical]')?.href || null, robots_meta: document.querySelector('meta[name=robots]')?.content || null, mixed_subresources: [...document.querySelectorAll('script[src],link[href],img[src],iframe[src]')].map(e => e.getAttribute('src') || e.getAttribute('href')).filter(x => /^http:\/\//i.test(x)).slice(0, 60), copyright: text.match(/(?:©|copyright)\s*(?:\d{4}\s*[-–]\s*)?\d{4}/i)?.[0] || null, agency_credit: credit, brand: { logoUrl: logo?.src || null, headingFont: h1 ? getComputedStyle(h1).fontFamily : null, bodyFont: getComputedStyle(body).fontFamily, primaryColor: getComputedStyle(document.querySelector('header') || body).backgroundColor, phone: phoneNumbers[0] || null, email: mechanisms.find(m => m.type === 'email')?.destination?.replace(/^mailto:/i, '') || null }, page_height: document.documentElement.scrollHeight };
}
async function capture(page, dir, prefix, data) { const refs = []; const save = async (suffix, opts) => { const name = `${prefix}-${suffix}.jpg`; try {
    await page.screenshot({ path: path.join(dir, name), type: 'jpeg', quality: 65, timeout: 10000, animations: 'disabled', ...opts });
    refs.push(name);
}
catch (e) {
    return { error: safeError(e) };
} return {}; }; const fold = await save('viewport', {}); const full = data.page_height <= rubric.maxScreenshotHeight ? await save('full', { fullPage: true }) : { error: 'full_page_height_limit' }; const ids = [...new Set([...data.overflow, ...data.small_targets, ...data.obstructions].map(x => x.element_id))]; if (ids.length) {
    const style = await page.addStyleTag({ content: ids.map(id => `[data-smb-audit-id="${id}"]{outline:3px solid #df1818!important;outline-offset:1px!important;}`).join('\n') }).catch(() => null);
    if (style) {
        await save('annotated-viewport', {});
        if (!full.error)
            await save('annotated-full', { fullPage: true });
        await style.evaluate(e => e.remove()).catch(() => { });
    }
} return { refs, limitations: [fold.error, full.error].filter(Boolean) }; }
async function inspectPage(browser, url, profile, origin, rules, dir, prefix) { let ctx; try {
    ctx = await guardedContext(browser, profile, origin, rules);
    const page = await ctx.newPage();
    const nav = await navigate(page, url);
    if (nav.status==='pass' && !sameSite(nav.final_url,origin)) return {status:'inconclusive',reason:'external_redirect',final_url:nav.final_url};
    if (nav.status !== 'pass')
        return nav;
    const data = await page.evaluate(inspectDom);
    const evidence = await capture(page, dir, prefix, data);
    return { ...nav, data, evidence };
}
catch (e) {
    return { status: 'test_error', reason: safeError(e) };
}
finally {
    await ctx?.close().catch(() => { });
} }
async function measurePerformance(browser, url, origin, rules) { const runs = []; for (let i = 0; i < rubric.performanceRuns; i++) {
    let ctx;
    try {
        ctx = await guardedContext(browser, mobile, origin, rules);
        const page = await ctx.newPage();
        const cdp = await ctx.newCDPSession(page);
        await cdp.send('Network.enable');
        await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: 150, downloadThroughput: 1.6 * 1024 * 1024 / 8, uploadThroughput: 750 * 1024 / 8 });
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 });
        await page.addInitScript(() => { window.__auditPerf = { lcp: null, cls: 0, lcpSupported: false, clsSupported: false }; try {
            new PerformanceObserver(list => { for (const e of list.getEntries())
                window.__auditPerf.lcp = e.startTime; }).observe({ type: 'largest-contentful-paint', buffered: true });
            window.__auditPerf.lcpSupported = true;
        }
        catch { } try {
            new PerformanceObserver(list => { for (const e of list.getEntries())
                if (!e.hadRecentInput)
                    window.__auditPerf.cls += e.value; }).observe({ type: 'layout-shift', buffered: true });
            window.__auditPerf.clsSupported = true;
        }
        catch { } });
        const r = await page.goto(url, { waitUntil: 'load', timeout: rubric.performanceTimeoutMs });
        await page.waitForTimeout(1500);
        const title = await page.title(), text = await page.locator('body').innerText({ timeout: 5000 });
        if (!r || !sameSite(page.url(),origin) || r.status() >= 400 || challenge(r.status(), text, title) || text.trim().length < 20) {
            runs.push({ status: 'inconclusive', reason: 'invalid_or_challenge_page', http_status: r?.status() });
            continue;
        }
        const p = await page.evaluate(() => ({ ...window.__auditPerf, fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime ?? null }));
        if (!p.lcpSupported || !Number.isFinite(p.lcp) || p.lcp <= 0) {
            runs.push({ status: 'inconclusive', reason: 'no_valid_lcp_observation', ...p });
            continue;
        }
        runs.push({ status: 'pass', ...p });
    }
    catch (e) {
        runs.push({ status: 'test_error', reason: safeError(e) });
    }
    finally {
        await ctx?.close().catch(() => { });
    }
} const valid = runs.filter(r => r.status === 'pass').sort((a, b) => a.lcp - b.lcp); return { status: valid.length === rubric.performanceRuns ? 'pass' : valid.length ? 'inconclusive' : runs.every(r => r.status === 'test_error') ? 'test_error' : 'inconclusive', runs, median_lcp_ms: valid.length === rubric.performanceRuns ? valid[Math.floor(valid.length / 2)].lcp : null, median_run: valid.length === rubric.performanceRuns ? valid[Math.floor(valid.length / 2)] : null, field_data: null, method: 'Chromium synthetic lab, mobile 390×844, 150ms latency, 1.6Mbps down, 750Kbps up, 4× CPU, load + 1.5s; CLS is cumulative observed shifts, not official session-window CLS' }; }
function choosePages(home, sitemap, origin) { const chosen = new Map(), candidates = []; for (const l of home.data.links) {
    const url = canonical(l.url, origin);
    if (!url || !sameSite(url, origin) || url === canonical(home.final_url, origin) || !allowedByRobots(url, sitemap.robots_rules))
        continue;
    const role = roleFor(url, l.label);
    if (role !== 'other')
        candidates.push({ url, role, source: 'navigation', label: l.label, priority: (l.visible ? 20 : 0) + (l.in_navigation ? 15 : 0) + (l.in_fold ? 5 : 0) });
} for (const u of sitemap.urls) {
    if (u === canonical(home.final_url, origin) || !allowedByRobots(u, sitemap.robots_rules))
        continue;
    const role = roleFor(u);
    if (role !== 'other')
        candidates.push({ url: u, role, source: 'sitemap', label: null, priority: 0 });
} candidates.sort((a, b) => b.priority - a.priority); const root = canonical(new URL('/', origin).href, origin); if (root && root !== canonical(home.final_url, origin) && allowedByRobots(root, sitemap.robots_rules))
    chosen.set(root, { url: root, role: 'site_home', source: 'origin_root', label: null, priority: 100 }); for (const role of ['contact', 'primary_service', 'about', 'location']) {
    const c = candidates.find(x => x.role === role && !chosen.has(x.url));
    if (c)
        chosen.set(c.url, c);
} for (const c of candidates) {
    if (chosen.size >= rubric.maxPagesPerProspect - 1)
        break;
    if (!chosen.has(c.url))
        chosen.set(c.url, c);
} return [...chosen.values()].slice(0, rubric.maxPagesPerProspect - 1); }
function buildFindings(audit) {
    const out = [];
    const add = (check_id, status, observation, opts = {}) => out.push(finding({ check_id, status, url: audit.final_url || audit.url, page_role: 'site', observation, ...opts }));
    const pages = audit.pages.filter(p => p.mobile?.status === 'pass'), home = pages.find(p => p.role === 'homepage'), evidence = p => (p.mobile.evidence?.refs || []).map(x => `${p.dir}/${x}`), allRefs = pages.flatMap(evidence);
    const mechanisms = pages.flatMap(p => p.mobile.data.mechanisms.filter(m => m.visible));
    const visible = mechanisms.filter(m => ['tel', 'sms', 'email', 'form', 'booking_link', 'quote_link', 'messaging', 'embedded_conversion', 'visible_phone_text', 'contact_link', 'action_control'].includes(m.type));
    add('D01', visible.length ? 'pass' : 'inconclusive', visible.length ? `${visible.length} visible mechanism observations across ${pages.length} inspected pages; delivery not tested.` : 'No recognized visible mechanism in inspected pages; site-wide absence not established.', { evidence_ref: allRefs, test_method: 'Passive DOM and link inventory; sampled pages only' });
    const repeated = [];
    for (const p of pages) {
        const narrow = p.narrow?.data;
        const wide = d => d && d.viewport.width > d.viewport.device_width * 1.25 && d.mechanisms.some(m => m.visible && m.in_fold && m.rect && m.rendered_height_on_device < 18 && ['tel', 'booking_link', 'quote_link', 'contact_link', 'action_control'].includes(m.type));
        if (wide(p.mobile.data) && wide(narrow)) {
            repeated.push({ p, match: { tag: 'conversion control', text: 'Wide desktop layout scales conversion controls below 18 rendered pixels on both mobile widths' } });
            continue;
        }
        if (p.mobile.data.overflow.length && p.narrow?.status === 'pass' && p.narrow.data.overflow.length) {
            const a = p.mobile.data.overflow, b = p.narrow.data.overflow;
            const match = a.find(x => b.some(y => x.tag === y.tag && x.text === y.text && x.text.length >= 5));
            if (match)
                repeated.push({ p, match });
        }
    }
    if (repeated.length) {
        for (const { p, match } of repeated) {
            const narrowRefs = (p.narrow.evidence?.refs || []).map(x => `${p.dir}/${x}`);
            const refs = [...evidence(p), ...narrowRefs];
            add('D02', evidence(p).length && narrowRefs.length ? 'fail' : 'inconclusive', match.tag === 'conversion control' ? match.text : `Primary ${match.tag} content extends beyond the mobile viewport at both 390px and 360px: ${match.text.slice(0, 90)}.`, { url: p.url, page_role: p.role, grade: 'B', severity: match.tag === 'conversion control' ? 'major' : 'moderate', evidence_ref: refs, root_cause: 'mobile_overflow:' + hash(match.tag + '|' + match.text), fix_category: match.tag === 'conversion control' ? 'redesign' : 'repair', test_method: 'DOM geometry at two mobile widths; review captured evidence', customer_impact: 'Important content may require horizontal scrolling; scope of repair remains unverified.' });
        }
    }
    else
        add('D02', pages.length && pages.every(p => !p.mobile.data.overflow.length && p.narrow?.status === 'pass' && !p.narrow.data.overflow.length) ? 'pass' : 'inconclusive', 'No repeated meaningful primary-content overflow established in inspected pages.', { evidence_ref: allRefs });
    const relevantControls = mechanisms.some(m => m.rect && ['tel', 'sms', 'email', 'booking_link', 'contact_link', 'quote_link', 'messaging', 'action_control'].includes(m.type));
    const small = pages.flatMap(p => p.mobile.data.small_targets.map(m => ({ ...m, url: p.url })));
    add('D03', small.length ? 'inconclusive' : relevantControls ? 'pass' : 'inconclusive', `${small.length} non-inline conversion control size observations below 44px; spacing and actual interaction not verified.`, { grade: small.length ? 'C' : null, evidence_ref: allRefs, details: small.slice(0, 80), test_method: 'DOM size only; 44px design heuristic, not accessibility conformance' });
    const obstructed = pages.flatMap(p => p.mobile.data.obstructions.map(m => ({ ...m, url: p.url })));
    add('D04', obstructed.length ? 'inconclusive' : mechanisms.some(m => m.in_fold && m.rect) ? 'pass' : 'inconclusive', `${obstructed.length} possible obstructions at sampled viewport; no interaction attempted.`, { grade: obstructed.length ? 'C' : null, evidence_ref: allRefs, details: obstructed.slice(0, 80) });
    const perf = audit.performance;
    if (perf.status === 'pass') {
        const slow = perf.median_lcp_ms > 4000, moderate = perf.median_lcp_ms > 2500;
        add('D05', slow || moderate ? 'fail' : 'pass', `Median synthetic LCP ${Math.round(perf.median_lcp_ms)} ms, ${rubric.performanceRuns} valid loads. Lab only.`, { grade: slow ? 'B' : moderate ? 'C' : null, severity: slow ? 'moderate' : null, evidence_ref: ['audit.json#performance'], root_cause: 'synthetic_lcp', fix_category: 'maintenance', test_method: perf.method, customer_impact: slow ? 'Long lab-observed loading may delay access to content; field impact not established.' : null });
    }
    else
        add('D05', perf.status, 'Valid repeated performance measurements unavailable.', { evidence_ref: ['audit.json#performance'], test_method: perf.method });
    const forms = mechanisms.filter(m => m.type === 'form');
    add('D06', forms.length ? 'pass' : 'not_applicable', `${forms.length} visible form observations; fields and labels recorded, no submissions.`, { evidence_ref: allRefs, details: forms });
    add('D12', forms.length ? 'pass' : 'not_applicable', 'Form actions and methods collected passively; endpoint functionality not tested.', { evidence_ref: allRefs });
    if (home) {
        add('D07', home.mobile.final_url.startsWith('https:') ? 'pass' : 'fail', `Observed final URL uses ${new URL(home.mobile.final_url).protocol}`, { grade: home.mobile.final_url.startsWith('https:') ? null : 'B', severity: home.mobile.final_url.startsWith('https:') ? null : 'moderate', evidence_ref: ['audit.json#pages'], root_cause: 'http_navigation', fix_category: 'maintenance' });
        const mixed = pages.flatMap(p => p.mobile.data.mixed_subresources);
        add('D08', mixed.length ? 'inconclusive' : 'pass', `${mixed.length} declared HTTP subresource references; blocking not verified.`, { grade: mixed.length ? 'C' : null, evidence_ref: ['audit.json#pages'], details: mixed });
        add('D09', 'pass', 'Structured data types, canonical and robots directives inventoried; completeness and indexability not adjudicated.', { evidence_ref: ['audit.json#pages'] });
        add('D10', 'pass', 'Visible copyright strings and response metadata inventoried; dates alone do not prove neglect.', { evidence_ref: ['audit.json#pages'] });
        add('D11', 'pass', 'Observed trust markers and business messaging retained; authenticity not verified.', { evidence_ref: allRefs });
    }
    else
        for (const id of ['D07', 'D08', 'D09', 'D10', 'D11'])
            add(id, 'not_tested', 'No valid homepage rendering.');
    for (const id of ['D13', 'D14', 'D15', 'D16'])
        add(id, 'not_tested', 'Deferred in development iteration; no score or implied passing result.');
    return out;
}
async function auditOne(browser, prospect, index) {
    const id = `${String(index + 1).padStart(2, '0')}-${hash(prospect.url).slice(0, 10)}`, dir = path.join(OUT, 'prospects', id);
    await fs.mkdir(dir, { recursive: true });
    const audit = { id, url: prospect.url, title: prospect.title, prospect, version: rubric.version, test_date: new Date().toISOString(), status: 'inconclusive', final_url: null, pages: [], sitemap: { status: 'not_tested', urls: [], robots_rules: [] }, performance: { status: 'not_tested', runs: [], method: 'not executed' }, journeys: [], limitations: ['No live conversion interactions. Static links and rendered controls only; customer inquiry delivery is not verified. Cross-domain frame/navigation requests and potentially state-changing routes are blocked; embedded widget functionality cannot be adjudicated.', 'Sitemap and page discovery are bounded samples; missing data does not establish site-wide absence.', 'No vision inference or accessibility conformance audit in this iteration.'] };
    const u = httpUrl(prospect.url);
    if (!u || unsafeUrl(u)) {
        audit.status = 'not_applicable';
        audit.limitations.push('Unsupported or potentially state-changing entry URL.');
    }
    else {
        try {
            audit.sitemap = await discoverSitemap(u.origin);
            const rules = audit.sitemap.robots_rules;
            if (!allowedByRobots(u.href, rules)) {
                audit.limitations.push('Entry path disallowed by observed robots policy.');
            }
            else {
                const home = await inspectPage(browser, u.href, mobile, u.origin, rules, dir, 'home-mobile');
                const p = { url: u.href, role: 'homepage', entry_role: roleFor(u.href), dir: `prospects/${id}`, status: home.status, mobile: home };
                audit.pages.push(p);
                if (home.status === 'pass') {
                    audit.status = 'pass';
                    audit.final_url = home.final_url;
                    p.narrow = await inspectPage(browser, home.final_url, { ...mobile, viewport: { width: 360, height: 800 }, screen: { width: 360, height: 800 } }, u.origin, rules, dir, 'home-narrow');
                    p.desktop = await inspectPage(browser, home.final_url, desktop, u.origin, rules, dir, 'home-desktop');
                    const selected = choosePages(home, audit.sitemap, u.origin);
                    for (let i = 0; i < selected.length; i++) {
                        const c = selected[i];
                        const m = await inspectPage(browser, c.url, mobile, u.origin, rules, dir, `page-${i + 1}-mobile`);
                        const entry = { ...c, dir: `prospects/${id}`, status: m.status, mobile: m };
                        audit.pages.push(entry);
                        if (m.status === 'pass') {
                            entry.narrow = await inspectPage(browser, c.url, { ...mobile, viewport: { width: 360, height: 800 }, screen: { width: 360, height: 800 } }, u.origin, rules, dir, `page-${i + 1}-narrow`);
                            entry.desktop = await inspectPage(browser, c.url, desktop, u.origin, rules, dir, `page-${i + 1}-desktop`);
                        }
                    }
                    audit.performance = await measurePerformance(browser, home.final_url, u.origin, rules);
                }
                else
                    audit.status = home.status;
            }
        }
        catch (e) {
            audit.status = 'test_error';
            audit.limitations.push(safeError(e));
        }
    }
    for (const p of audit.pages) {
        if (p.mobile.status !== 'pass')
            continue;
        const home = audit.pages[0]?.mobile?.data;
        const edge = p.role === 'homepage' ? null : home?.links?.find(l => canonical(l.url, audit.final_url) === canonical(p.url, audit.final_url) && l.visible);
        for (const m of p.mobile.data.mechanisms.filter(m => m.visible)) {
            audit.journeys.push({ entry_url: audit.final_url, control_page: p.mobile.final_url, mechanism_type: m.type, label: m.label, destination: m.destination, discovery: p.role === 'homepage' ? 'entry_page' : edge ? 'observed_direct_link' : p.source || 'unknown', observed_link_path: p.role === 'homepage' ? [audit.final_url] : edge ? [audit.final_url, p.mobile.final_url] : null, observed_link_count: p.role === 'homepage' ? 0 : edge ? 1 : null, estimated_scroll_viewports: m.scroll_viewports, entry_link_scroll_viewports: edge?.rect ? Math.max(0, Math.floor(edge.rect.y / 844)) : null, control_in_fold: m.in_fold, possible_obstruction: m.obstructed, interaction_count: null, interaction_status: 'not_tested', destination_reachability: m.destination && audit.pages.some(q => q.mobile?.status === 'pass' && canonical(q.mobile.final_url, audit.final_url) === canonical(m.destination, p.mobile.final_url) && canonical(m.destination, p.mobile.final_url) !== null) ? 'observed_page_loaded' : 'not_tested', delivery_status: 'not_tested' });
        }
    }
    audit.limitations.push('Page limit ' + rubric.maxPagesPerProspect + '; deeper and hidden navigation is not fully explored. Full-page images above ' + rubric.maxScreenshotHeight + ' CSS px may be omitted.');
    audit.findings = buildFindings(audit);
    audit.qualification = qualify(prospect, audit, audit.findings);
    audit.brand_data = audit.pages[0]?.mobile?.data?.brand || null;
    audit.market_gap_indicators = { vertical: prospect.vertical || null, city: prospect.city || null, website_present: !!u, site_quality: null, search_demand: null };
    await fs.writeFile(path.join(dir, 'audit.json'), JSON.stringify(audit, null, 2));
    return { id, url: audit.url, title: audit.title, status: audit.status, final_url: audit.final_url, qualification: audit.qualification, sitemap_status: audit.sitemap.status, total_urls_found: audit.sitemap.raw_url_count ?? null, substantive_urls: audit.sitemap.substantive_url_count ?? null, technical_metrics: audit.performance, brand_data: audit.brand_data, findings: audit.findings, journey_count: audit.journeys.length, mechanism_types: [...new Set(audit.journeys.map(j => j.mechanism_type))], pages: audit.pages.map(p => ({ url: p.url, role: p.role, status: p.status })), evidence_ref: `prospects/${id}/audit.json`, limitations: audit.limitations };
}
async function main() { const prospects = JSON.parse(await fs.readFile('prospects.json', 'utf8')); if (!Array.isArray(prospects))
    throw new Error('prospects.json must be an array'); const cohort = prospects.filter(p => typeof p.url === 'string' && !rubric.legacyCohortBlocklist.some(b => p.url.toLowerCase().includes(b))).slice(0, rubric.batchSize); await fs.mkdir(OUT, { recursive: true }); await fs.writeFile(path.join(OUT, 'cohort.json'), JSON.stringify({ version: rubric.version, prospects: cohort }, null, 2)); const results = []; const browser = await chromium.launch({ headless: true }); try {
    for (let i = 0; i < cohort.length; i++) {
        try {
            results.push(await auditOne(browser, cohort[i], i));
        }
        catch (e) {
            results.push({ url: cohort[i].url, title: cohort[i].title, status: 'test_error', reason: safeError(e), qualification: { classification: 'inconclusive', service: 'unknown' } });
        }
        await fs.writeFile(path.join(OUT, 'scored_results.json'), JSON.stringify(results, null, 2));
        console.log(`Audited ${i + 1}/${cohort.length}`);
        await delay(250);
    }
}
finally {
    await browser.close();
} const counts = { hot: 0, warm: 0, cold: 0, inconclusive: 0 }; for (const r of results)
    counts[r.qualification?.classification || 'inconclusive']++; await fs.writeFile(path.join(OUT, 'review_manually.json'), JSON.stringify(results.filter(r => ['hot', 'warm', 'inconclusive'].includes(r.qualification?.classification)).map(r => ({ url: r.url, title: r.title, classification: r.qualification.classification, rationale: r.qualification.rationale || r.reason, evidence_ref: r.evidence_ref })), null, 2)); const report = ['# Pipeline v' + rubric.version + ' — provisional development audit', '', `Processed ${results.length} of ${cohort.length} records. Hot ${counts.hot}; warm ${counts.warm}; cold ${counts.cold}; inconclusive ${counts.inconclusive}.`, '', 'No measured revenue claims. Review evidence before contact.', '', ...results.flatMap(r => [`${r.qualification?.classification?.toUpperCase() || 'INCONCLUSIVE'} — ${String(r.title || r.url).replace(/\r?\n/g, ' ')}`, r.url, `Service: ${r.qualification?.service || 'unknown'} | Observed conversion severity: ${r.qualification?.dimensions?.conversion_friction_severity ?? 'unknown'} | Core coverage: ${r.qualification?.core_coverage ?? 'unknown'}`, r.qualification?.rationale || r.reason || '', `Evidence: ${r.evidence_ref || 'unavailable'}`, ''])]; await fs.writeFile(path.join(OUT, 'REPORT.md'), report.join('\n')); await fs.writeFile(path.join(OUT, 'summary.json'), JSON.stringify({ version: rubric.version, batch_size: cohort.length, processed: results.length, counts, provisional: true, paid_api_calls: 0, discovery_requests: 0, limitations: 'No live form submission, AI, competitor or full legacy compliance tests; see individual audits.' }, null, 2)); console.log('Development audit complete. Results saved to artifact directory.'); }
if (require.main === module)
    main().catch(e => { console.error('Audit failed:', safeError(e)); process.exitCode = 1; });
module.exports = { httpUrl, canonical, roleFor, parseRobots, allowedByRobots, challenge, choosePages, buildFindings, inspectDom, guardedContext, installFormGuard, shouldBlockRequest, unsafeUrl, measurePerformance };
