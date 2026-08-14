/**
 * Worker karriere.woltido.de/vertriebspartner
 *
 * - servíruje LP z KV (klíč `b64` = gzip+base64 HTML), fallback na chunky p0..p7
 * - `/vertriebspartner/api/lead` (POST) → Draive HR intake (`/careers/make-intake`)
 * - `/vertriebspartner/___seed` natáhne aktuální b64 z GitHubu (kontrola SHA-256)
 *
 * Bindings:
 *   PAGE            KV namespace s HTML
 *   DRAIVE_API_URL  var, např. https://backend-production-4d94f.up.railway.app/api
 *   DRAIVE_API_KEY  secret = MAKE_INTAKE_API_KEY z Draive backendu
 */

let html = null;
const SEED_SRC = 'https://raw.githubusercontent.com/Schlieger-org/landing-page-md/main/landing-pages/woltido-vertriebspartner/woltido-page.b64.txt';
const SEED_SHA = 'b8a307f37d1abc879dddbf989556d0577974bf515a88e14c355a3754f8df478d';

/* LP je od 2026-08-14 jen německá a bez kroku s výběrem role, takže všichni kandidáti
   míří na jednu pozici. Match je case-insensitive na přesný název pozice; když
   neexistuje, make-intake ji založí ve stavu DRAFT. Id 219, OPEN, owner 1 = DEFAULT_OWNER_ID. */
const POSITION = 'Woltido Vertriebspartner DE';

/* LP posílá odpovědi jako indexy do tohoto pole (S.answers[krok] = index | [indexy]).
   Pořadí i texty musí odpovídat optionSteps v LP – jinak se odpovědi rozjedou. */
const QUESTIONS = [
  { q: 'Wie lange verkaufen Sie schon Wärmepumpen?', opts: ['Unter 1 Jahr', '1 bis 2 Jahre', '3 bis 5 Jahre', 'Über 5 Jahre', 'Ich komme aus dem SHK-Handwerk (Quereinsteiger)'] },
  { q: 'Woher kommt Ihre Vertriebserfahrung?', opts: ['Wärmepumpen', 'Photovoltaik / Energie', 'SHK / Heizung', 'Versicherung / Finanzen', 'Anderer beratungsintensiver Vertrieb'] },
  { q: 'Gewerbeschein und eigenes Auto?', opts: ['Beides vorhanden', 'Auto ja, Gewerbe melde ich an', 'Kein eigenes Auto'] },
];

async function sha256hex(str) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(str));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

async function b64ToHtml(b64) {
  const bin = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  return await new Response(new Blob([bin]).stream().pipeThrough(new DecompressionStream('gzip'))).text();
}

async function getHtml(env) {
  if (html) return html;
  let b64 = await env.PAGE.get('b64');
  if (!b64) { b64 = ''; for (let i = 0; i < 8; i++) b64 += await env.PAGE.get('p' + i); }
  html = await b64ToHtml(b64);
  return html;
}

/* Draive DTO má MaxLength na každém poli – přetečení by shodilo celý intake na 400. */
function clamp(v, max) {
  const s = (v == null ? '' : String(v)).trim();
  return s.length > max ? s.slice(0, max) : s;
}

function answerText(steps, idx, val) {
  const step = steps[idx];
  if (!step || val == null) return '';
  const label = i => (typeof i === 'number' && step.opts[i]) || '';
  if (Array.isArray(val)) return val.map(label).filter(Boolean).join(', ');
  return label(val);
}

function buildIntake(b) {
  const steps = QUESTIONS;
  const answers = b.answers || {};
  const utm = b.utm || {};

  const lines = steps.map((s, i) => {
    const a = answerText(steps, i, answers[i]);
    return a ? `${s.q} → ${a}` : null;
  }).filter(Boolean);

  if (b.linkedin) lines.push(`LinkedIn: ${b.linkedin}`);
  if (answers.talentPoolOptIn) lines.push('Talent-Pool: ano (souhlas s uchováním kontaktu)');
  if (b.url) lines.push(`URL: ${b.url}`);
  const utmPairs = Object.keys(utm).map(k => `${k}=${utm[k]}`);
  if (utmPairs.length) lines.push(`UTM: ${utmPairs.join(' ')}`);

  return {
    fullName: clamp(`${b.vorname || ''} ${b.nachname || ''}`, 200),
    email: clamp(b.email, 255),
    phone: clamp(b.telefon, 50),
    position: clamp(POSITION, 255),
    region: clamp(b.land || 'Deutschland', 255),
    candidateSource: clamp(utm.utm_source ? `Woltido LP / ${utm.utm_source}` : 'Woltido LP vertriebspartner', 100),
    adId: clamp(utm.utm_content || utm.gclid || utm.fbclid || '', 100),
    yearsExperience: clamp(answerText(steps, 0, answers[0]), 200),
    driversLicense: clamp(answerText(steps, 2, answers[2]), 50),
    note: clamp(lines.join('\n'), 5000),
    raw: b,
  };
}

async function sendToDraive(b, env) {
  const dto = buildIntake(b);
  if (!dto.fullName || (!dto.email && !dto.phone)) {
    return new Response(JSON.stringify({ ok: false, error: 'invalid_payload' }), {
      status: 400, headers: { 'content-type': 'application/json' },
    });
  }

  /* Stabilní klíč = dvojklik / retry do 24 h skončí jako DUPLICATE místo druhého kandidáta. */
  const idem = await sha256hex(`${dto.email}|${dto.phone}|${dto.position}`);

  let r;
  try {
    r = await fetch(`${env.DRAIVE_API_URL.replace(/\/+$/, '')}/careers/make-intake`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-API-Key': env.DRAIVE_API_KEY,
        'Idempotency-Key': idem,
      },
      body: JSON.stringify(dto),
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    return new Response(JSON.stringify({ ok: false, error: 'draive_unreachable', detail: String(e) }), {
      status: 502, headers: { 'content-type': 'application/json' },
    });
  }

  const text = await r.text();
  if (!r.ok) {
    return new Response(JSON.stringify({ ok: false, error: 'draive_error', status: r.status, detail: text.slice(0, 500) }), {
      status: r.status, headers: { 'content-type': 'application/json' },
    });
  }
  /* LP pushne jobs_form_sent na jakémkoli 2xx; 202 drží kontrakt z gtm-tracking-manual §4. */
  return new Response(JSON.stringify({ ok: true, accepted: true, draive: JSON.parse(text || '{}') }), {
    status: 202, headers: { 'content-type': 'application/json' },
  });
}

export default {
  async fetch(req, env) {
    try {
      const u = new URL(req.url);
      const p = u.pathname.replace(/\/+$/, '');

      if (p === '/vertriebspartner/api/lead' && req.method === 'POST') {
        const missing = ['DRAIVE_API_URL', 'DRAIVE_API_KEY'].filter(k => !env[k] || !String(env[k]).trim());
        if (missing.length) {
          /* Hlásí jen JMÉNA chybějících bindingů, nikdy hodnoty. */
          return new Response(JSON.stringify({ ok: false, error: 'draive_not_configured', missing }), {
            status: 503, headers: { 'content-type': 'application/json' },
          });
        }
        return await sendToDraive(await req.json(), env);
      }

      if (p === '/vertriebspartner/___seed') {
        const r = await fetch(SEED_SRC + '?t=' + Date.now());
        if (!r.ok) return new Response('fetch failed ' + r.status, { status: 502 });
        const b64 = (await r.text()).trim();
        const sha = await sha256hex(b64);
        if (sha !== SEED_SHA) return new Response('sha mismatch: got ' + sha, { status: 409 });
        await env.PAGE.put('b64', b64);
        html = null;
        return new Response('seeded ok, len=' + b64.length + ', sha=' + sha);
      }

      if (p === '/vertriebspartner/v2') {
        const b2 = await env.PAGE.get('b64_v2');
        if (!b2) return new Response('v2 not seeded', { status: 404 });
        return new Response(await b64ToHtml(b2), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=600', 'x-robots-tag': 'noindex' } });
      }

      if (p === '/vertriebspartner') {
        return new Response(await getHtml(env), { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=600' } });
      }

      return Response.redirect(u.origin + '/vertriebspartner/', 302);
    } catch (e) {
      return new Response('Temporary error: ' + e, { status: 500 });
    }
  },
};
