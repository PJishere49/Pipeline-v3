'use strict';
const crypto = require('node:crypto');
const rubric = require('./rubric.json');
const statuses = new Set(['pass', 'fail', 'not_tested', 'not_applicable', 'inconclusive', 'test_error']);
const hash = s => crypto.createHash('sha256').update(s).digest('hex').slice(0, 24);
function finding({ check_id, status, url, page_role = 'other', observation, grade = null, severity = null, evidence_ref = [], root_cause = null, fix_category = 'none', test_method = '', customer_impact = null, details = null }) {
    if (!statuses.has(status) || !rubric.checks[check_id])
        throw new Error('Invalid finding status or check');
    const refs = [...new Set(evidence_ref.filter(Boolean))];
    const scored = status === 'fail' && ['A', 'B'].includes(grade) && Object.hasOwn(rubric.severity, severity) && refs.length > 0 && !!root_cause && ['technical', 'conversion'].includes(rubric.checks[check_id].dimension);
    return { finding_id: hash([url, check_id, root_cause || observation].join('|')), check_id, status, scope: page_role === 'site' ? 'site' : 'page', url, page_role, observation, test_method, test_date: new Date().toISOString(), evidence_ref: refs, evidence_grade: grade, detector_reliability: grade === 'A' ? 'high' : grade === 'B' ? 'medium' : null, severity, dimension: rubric.checks[check_id].dimension, root_cause, fix_category, effort_hours: null, customer_impact, blocked_action: null, recommended_fix: null, verification_method: 'Repeat the same documented observation with comparable evidence', financial_tier: 'none', assumptions: null, lane: 'backoffice', scored, pipeline_version: rubric.version, crawler_version: rubric.version, details };
}
function severityIndex(findings, dimension) {
    const keys = new Map();
    for (const f of findings)
        if (f.scored && f.dimension === dimension && f.status === 'fail' && f.evidence_ref?.length && Object.hasOwn(rubric.severity, f.severity) && f.root_cause) {
            // One contribution per distinct evidenced cause; repeated page evidence stays in the report.
            keys.set(f.root_cause, Math.max(keys.get(f.root_cause) || 0, rubric.severity[f.severity]));
        }
    return Math.round(1000 * (1 - [...keys.values()].reduce((p, s) => p * (1 - s), 1))) / 10;
}
function coreCoverage(findings) {
    const complete = new Set(findings.filter(f => ['pass', 'fail', 'not_applicable'].includes(f.status)).map(f => f.check_id));
    return rubric.coreChecks.filter(id => complete.has(id)).length / rubric.coreChecks.length;
}
function businessSignals(prospect, audit) {
    const disqualifiers = [], deprioritizers = [], observations = [];
    let host = '';
    try {
        host = new URL(audit.final_url || prospect.url).hostname.toLowerCase().replace(/^www\./, '');
    }
    catch { }
    if (rubric.directoryDomains.some(d => host === d || host.endsWith('.' + d)))
        disqualifiers.push('known_directory_domain');
    const vertical = String(prospect.vertical || '').toLowerCase();
    const preferred = rubric.preferredVerticals.some(v => vertical === v || vertical.includes(v));
    if (vertical && !preferred)
        deprioritizers.push('outside_current_preferred_verticals');
    const sitemap = audit.sitemap || {};
    if (Number.isFinite(sitemap.substantive_url_count) && sitemap.substantive_url_count > rubric.managedUrlIndicator)
        deprioritizers.push('more_than_50_discovered_substantive_urls');
    if (sitemap.status !== 'complete')
        observations.push('sitemap_inventory_incomplete_or_unavailable');
    const home = audit.pages?.find(p => p.role === 'homepage' && p.status === 'pass')?.mobile?.data;
    const text = String(home?.text || '');
    const independent = /\b(?:family[- ]owned|locally[- ]owned|independently[- ]owned|owner[- ]operated|family[- ]operated)\b/i.test(text);
    if (independent)
        observations.push('website_claims_local_or_independent_ownership');
    if (/\b(?:franchise opportunities|franchise locations|independently owned and operated franchise|our franchisees|become a franchisee)\b/i.test(text))
        deprioritizers.push('possible_franchise_network');
    if (/\b(?:nationwide service|serving all 50 states|locations nationwide)\b/i.test(text))
        deprioritizers.push('possible_national_business');
    if (home?.agency_credit)
        deprioritizers.push('website_developer_credit_present');
    return { disqualifiers, deprioritizers, observations, preferred_vertical: preferred, independent_claim: independent, vertical: vertical || null, agency_credit: home?.agency_credit || null };
}
function qualify(prospect, audit, findings) {
    const signals = businessSignals(prospect, audit), coverage = coreCoverage(findings);
    const conversion = severityIndex(findings, 'conversion'), technical = severityIndex(findings, 'technical');
    const verified = findings.filter(f => f.scored && f.dimension === 'conversion');
    const structural = verified.some(f => f.fix_category === 'redesign' && ['major', 'critical'].includes(f.severity));
    const minorRepair = verified.some(f => f.fix_category === 'repair' || f.fix_category === 'maintenance');
    const positive = (audit.pages || []).flatMap(p => p.mobile?.data?.mechanisms || []).filter(m => m.visible).length;
    let classification = 'inconclusive', service = 'unknown', rationale = 'Core evidence incomplete; no commercial rejection inferred.', commercial = null;
    if (signals.disqualifiers.length) {
        classification = 'cold';
        service = 'none';
        rationale = 'Confirmed directory domain rather than target business website.';
    }
    else if (coverage < rubric.minimumCoreCoverage || audit.status !== 'pass') { }
    else if (structural && conversion >= rubric.hotConversionSeverity && signals.preferred_vertical && signals.independent_claim && !signals.deprioritizers.length) {
        classification = 'hot';
        service = 'redesign';
        rationale = 'Provisional: evidenced structural conversion barrier, preferred category and self-reported independent ownership; human confirmation required.';
    }
    else if (structural || conversion >= rubric.warmConversionSeverity) {
        classification = 'warm';
        service = structural ? 'redesign' : minorRepair ? 'major_repair' : 'unknown';
        rationale = 'Observed conversion friction merits review; redesign scope or commercial suitability remains uncertain.';
    }
    else if (signals.deprioritizers.length && positive > 0) {
        classification = 'cold';
        service = technical > 0 ? 'maintenance' : 'none';
        rationale = 'Observed visible mechanism references and commercial deprioritizers; no substantial structural defect established in assessed scope.';
    }
    else {
        classification = 'inconclusive';
        service = minorRepair ? 'minor_repair' : technical > 0 ? 'maintenance' : 'unknown';
        rationale = 'No substantial redesign barrier established in this limited audit; commercial suitability still uncertain.';
    }
    const observedTechnical = findings.some(f => f.dimension === 'technical' && ['pass', 'fail'].includes(f.status));
    const observedConversion = findings.some(f => f.dimension === 'conversion' && ['pass', 'fail'].includes(f.status));
    return { classification, service, recommended_services: service === 'none' || service === 'unknown' ? [] : [service], rationale, provisional: true, dimensions: { technical_debt_severity: observedTechnical ? technical : null, visual_design_quality: null, conversion_friction_severity: observedConversion ? conversion : null, commercial_opportunity: commercial, evidence_confidence: null }, core_coverage: coverage, coverage_note: 'Core check coverage, not statistical evidence confidence; incomplete checks remain unscored.', signals, positive_evidence: { visible_mechanism_observations: positive }, needs_ai: ['hot', 'warm', 'inconclusive'].includes(classification), financial_limitation: 'No measured conversion loss or revenue improvement established.' };
}
module.exports = { finding, severityIndex, coreCoverage, businessSignals, qualify, hash };
