/**
 * Best-effort translation of an Insomnia `insomnia.*` pre-request/after-
 * response script into Voiden's `voiden.*` scripting API (see the
 * voiden-scripting skill for the full target API). Translation only
 * happens if the ENTIRE script resolves to recognized, safe patterns — if
 * any line contains something this module doesn't understand (control
 * flow, a proxy/certificate update, an unrecognized chai matcher, custom
 * helper functions, ...), the WHOLE script is left untranslated and falls
 * back to a commented-out rendering. Never a half-translated, half-
 * commented script.
 *
 * Chai matcher → voiden.assert operator mapping is shared conceptually with
 * postman-import's and bruno-importer's translators — all three tools
 * embed the same Chai.js BDD library (confirmed for Insomnia at
 * developer.konghq.com/insomnia/scripts/ — "insomnia.expect()" is chai
 * under the hood), only the wrapping function names (`insomnia.test`/
 * `insomnia.expect` here vs `pm.test`/bare `test`) and field-access syntax
 * differ.
 */

const CHAI_MATCHER_MAP: Record<string, string> = {
  eql: '==',
  equal: '===',
  'be.above': '>',
  'be.greaterThan': '>',
  'be.at.least': '>=',
  'be.gte': '>=',
  'be.below': '<',
  'be.lessThan': '<',
  'be.at.most': '<=',
  'be.lte': '<=',
  include: 'contains',
  contain: 'contains',
};
const CHAI_NOT_MATCHER_MAP: Record<string, string> = {
  eql: '!=',
  equal: '!==',
};
const CHAI_PROPERTY_MATCHERS: Record<string, string> = {
  'be.true': 'truthy',
  'be.ok': 'truthy',
  'be.false': 'falsy',
};

function escapeForAlternation(keys: string[]): string {
  return keys.map((k) => k.replace(/\./g, '\\.')).join('|');
}

const MATCHER_ALTERNATION = escapeForAlternation(Object.keys(CHAI_MATCHER_MAP));

// Insomnia collapses environment/collectionVariables/variables into
// Voiden's single runtime-variable store — same simplification postman-
// import's translator makes for pm.*'s equivalent scopes.
const INSOMNIA_VAR_SCOPES = ['environment', 'collectionVariables', 'variables'];

/**
 * Apply all the direct insomnia.* → voiden.* substitutions that are safe
 * anywhere in an expression, not just as a whole statement — variable get/
 * set, response/request field access, console.log. Runs BEFORE assert-line
 * matching so a variable call nested inside an expect() argument is
 * already voiden.* by the time that line is checked.
 */
function substituteKnownCalls(text: string): string {
  let out = text;
  for (const scope of INSOMNIA_VAR_SCOPES) {
    out = out.replace(new RegExp(`insomnia\\.${scope}\\.set\\(`, 'g'), 'voiden.variables.set(');
    out = out.replace(new RegExp(`insomnia\\.${scope}\\.get\\(`, 'g'), 'voiden.variables.get(');
  }
  out = out.replace(/insomnia\.response\.json\(\)/g, 'voiden.response.body');
  out = out.replace(/insomnia\.response\.text\(\)/g, 'voiden.response.body');
  out = out.replace(/insomnia\.response\.code\b/g, 'voiden.response.status');
  out = out.replace(/insomnia\.response\.responseTime\b/g, 'voiden.response.time');
  out = out.replace(/insomnia\.response\.headers\b/g, 'voiden.response.headers');
  out = out.replace(/insomnia\.request\.addHeader\(/g, 'voiden.request.headers.push(');
  out = out.replace(/insomnia\.request\.method\b/g, 'voiden.request.method');
  out = out.replace(/console\.log\(/g, 'voiden.log(');
  return out;
}

// A captured sub-expression (the "actual" or "arg" inside expect(...)) must
// itself be free of any remaining insomnia.* token before the match is
// accepted — matching the outer expect(...).to.X(...) shape is not enough
// on its own. Without this, something like
// `insomnia.expect(JSON.parse(insomnia.response.body).x).to.eql(y)` would
// shape-match and get accepted with a literal, untranslated
// `insomnia.response.body` left inside the "safe" output — exactly the
// half-translated result this module exists to prevent.
function hasForeignToken(expr: string): boolean {
  return /\binsomnia\.\w/.test(expr);
}

/** Translate one `insomnia.expect(EXPR).to.MATCHER(ARG)` / `.to.be.true` statement. Returns null if unrecognized. */
function translateExpectStatement(line: string): string | null {
  const trimmed = line.trim();

  for (const [matcher, op] of Object.entries(CHAI_PROPERTY_MATCHERS)) {
    const re = new RegExp(`^insomnia\\.expect\\((.+)\\)\\s*\\.to\\.${matcher.replace(/\./g, '\\.')}\\s*;?$`);
    const m = trimmed.match(re);
    if (m) {
      if (hasForeignToken(m[1])) return null;
      return `voiden.assert(${m[1]}, "${op}");`;
    }
  }

  const callRe = new RegExp(`^insomnia\\.expect\\((.+?)\\)\\s*\\.to\\.(not\\.)?(${MATCHER_ALTERNATION})\\((.*)\\)\\s*;?$`);
  const m = trimmed.match(callRe);
  if (!m) return null;
  const [, actual, notPrefix, matcher, arg] = m;
  const op = notPrefix ? CHAI_NOT_MATCHER_MAP[matcher] : CHAI_MATCHER_MAP[matcher];
  if (!op) return null;
  if (hasForeignToken(actual) || hasForeignToken(arg)) return null;
  return `voiden.assert(${actual}, "${op}", ${arg});`;
}

const TEST_OPEN_RE = /^insomnia\.test\(\s*(['"]).*?\1\s*,\s*(function\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{\s*$/;
const TEST_CLOSE_RE = /^\}\s*\)\s*;?\s*$/;

/**
 * Join a chained-method continuation (a line ending mid-expression, with the
 * next line starting with `.`) back into one logical line before per-line
 * matching — real-world formatting often wraps a long `expect(...)` chain
 * across lines (confirmed in Kong/insomnia's own after-response.yml
 * example fixture: `insomnia.expect(...)\n  .to.eql(...)`), which the
 * per-line matchers below can't see across otherwise. Purely mechanical —
 * not general JS parsing — so it only fixes this one specific, common shape.
 */
function joinChainedMethodLines(lines: string[]): string[] {
  const joined: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const prev = joined[joined.length - 1];
    if (prev !== undefined && trimmed.startsWith('.') && !/[;{}]\s*(\/\/.*)?$/.test(prev)) {
      joined[joined.length - 1] = `${prev} ${trimmed}`;
    } else {
      joined.push(line);
    }
  }
  return joined;
}

/**
 * Translate a full script. Returns { body, safe: true } with a live
 * voiden.*-only script when every line resolved; { safe: false } (body is
 * the original untouched text) when anything was unrecognized, signaling
 * the caller to fall back to a commented-out rendering instead.
 */
export function translateInsomniaScript(rawScript: string): { body: string; safe: boolean } {
  const substituted = substituteKnownCalls(rawScript);
  const lines = joinChainedMethodLines(substituted.split(/\r?\n/));
  const out: string[] = [];
  let inTestBlock = false;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed === '') { out.push(''); continue; }
    if (trimmed.startsWith('//')) { out.push(line); continue; }

    if (!inTestBlock && TEST_OPEN_RE.test(trimmed)) { inTestBlock = true; continue; } // drop insomnia.test(...) { wrapper
    if (inTestBlock && TEST_CLOSE_RE.test(trimmed)) { inTestBlock = false; continue; } // drop closing });

    const expectLine = translateExpectStatement(trimmed);
    if (expectLine) { out.push(expectLine); continue; }

    // Anything with no remaining foreign token is already fully substituted
    // plain JS / voiden.* — safe to keep as-is.
    // require(...)/import — Insomnia's sandbox can require npm packages
    // (uuid, lodash, moment, cheerio, etc. per Kong's own scripts docs);
    // Voiden's scripting sandbox has no such mechanism (confirmed against
    // voiden-scripting's own API reference), so a script that "translates"
    // cleanly but still calls require(...) would ship live and throw at
    // runtime. Treat it like an unrecognized foreign call.
    if (!/\binsomnia\.\w|\brequire\(|\bimport\s/.test(trimmed)) { out.push(line); continue; }

    // Unrecognized construct — bail out for the whole script.
    return { body: rawScript, safe: false };
  }

  if (inTestBlock) return { body: rawScript, safe: false }; // unterminated block — regex mismatch, don't risk it

  return { body: out.join('\n'), safe: true };
}
