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
const INSOMNIA_REMOVABLE_SCOPES = ['environment', 'collectionVariables'];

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
  // Insomnia's Environment class (insomnia.environment / insomnia.collectionVariables)
  // has unset() and clear(). insomnia.variables has neither, so it is not mapped.
  for (const scope of INSOMNIA_REMOVABLE_SCOPES) {
    out = out.replace(new RegExp(`insomnia\\.${scope}\\.unset\\(`, 'g'), 'voiden.variables.unset(');
    out = out.replace(new RegExp(`insomnia\\.${scope}\\.clear\\(\\s*\\)`, 'g'), 'voiden.variables.clear()');
  }
  out = out.replace(/insomnia\.response\.json\(\)/g, 'voiden.response.body');
  out = out.replace(/insomnia\.response\.text\(\)/g, 'voiden.response.body');
  out = out.replace(/insomnia\.response\.code\b/g, 'voiden.response.status');
  out = out.replace(/insomnia\.response\.responseTime\b/g, 'voiden.response.time');
  out = out.replace(/insomnia\.response\.headers\b/g, 'voiden.response.headers');
  out = out.replace(/insomnia\.request\.addHeader\(/g, 'voiden.request.headers.push(');
  out = out.replace(/insomnia\.request\.removeHeader\(/g, 'voiden.request.headers.remove(');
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

/**
 * Translate one `insomnia.expect(EXPR).to.MATCHER(ARG)` / `.to.be.true`
 * statement. Returns null if unrecognized. `testName` is the enclosing
 * `insomnia.test("...", ...)`'s description, if any — carried through as
 * `voiden.assert`'s message argument so it isn't silently lost.
 */
function translateExpectStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();

  for (const [matcher, op] of Object.entries(CHAI_PROPERTY_MATCHERS)) {
    const re = new RegExp(`^insomnia\\.expect\\((.+)\\)\\s*\\.to\\.${matcher.replace(/\./g, '\\.')}\\s*;?$`);
    const m = trimmed.match(re);
    if (m) {
      if (hasForeignToken(m[1])) return null;
      const messageArg = testName !== null ? `, undefined, ${JSON.stringify(testName)}` : '';
      return `voiden.assert(${m[1]}, "${op}"${messageArg});`;
    }
  }

  const callRe = new RegExp(`^insomnia\\.expect\\((.+?)\\)\\s*\\.to\\.(not\\.)?(${MATCHER_ALTERNATION})\\((.*)\\)\\s*;?$`);
  const m = trimmed.match(callRe);
  if (!m) return null;
  const [, actual, notPrefix, matcher, arg] = m;
  const op = notPrefix ? CHAI_NOT_MATCHER_MAP[matcher] : CHAI_MATCHER_MAP[matcher];
  if (!op) return null;
  if (hasForeignToken(actual) || hasForeignToken(arg)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, "${op}", ${arg}${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.(not.)have.property(ARG)` — Chai's property-
 * existence matcher. Approximated via voiden.assert's "truthy"/"falsy" on a
 * bracket access, since there's no dedicated "has property" operator. Not a
 * perfect equivalent — a property present but holding a falsy value (`0`,
 * `""`, `false`) would read as "missing" here — but it's the right call for
 * the overwhelmingly common case (checking a key exists on a JSON body).
 */
function translatePropertyStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.(not\.)?have\.property\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, notPrefix, arg] = m;
  if (hasForeignToken(actual) || hasForeignToken(arg)) return null;
  const op = notPrefix ? 'falsy' : 'truthy';
  const messageArg = testName !== null ? `, undefined, ${JSON.stringify(testName)}` : '';
  return `voiden.assert((${actual})[${arg}], "${op}"${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.be.within(MIN, MAX)` — Chai's inclusive-range
 * matcher. There's no single `voiden.assert` operator for "between", so this
 * expands into two calls (`>=` MIN and `<=` MAX) that must both pass —
 * equivalent to the original range check. The negated form
 * (`.to.not.within(...)`) isn't handled: that's an OR of two conditions,
 * which can't be expressed as two independent `voiden.assert` calls that
 * both need to pass, so it correctly falls through to the
 * unrecognized-construct path instead.
 */
function translateWithinStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.be\.within\((.+?),\s*(.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, min, max] = m;
  if (hasForeignToken(actual) || hasForeignToken(min) || hasForeignToken(max)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, ">=", ${min}${messageArg});\nvoiden.assert(${actual}, "<=", ${max}${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.match(/pattern/)` — Chai's regex-match matcher.
 * Only a literal, flag-less regex argument translates — voiden.assert's
 * "matches" operator does `new RegExp(String(expected)).test(String(actual))`,
 * which can't carry regex flags through, and `String(aRegexObject)` would
 * include the `/.../ ` delimiters, corrupting the pattern.
 */
function translateMatchStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.match\(\s*\/(.+)\/\s*\)\s*;?$/);
  if (!m) return null;
  const [, actual, pattern] = m;
  if (hasForeignToken(actual)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, "matches", ${JSON.stringify(pattern)}${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.(not.)be.null` / `.to.(not.)be.undefined` /
 * `.to.(not.)exist`. Chai's `.exist`/`.not.exist` check "not null AND not
 * undefined" — expressible exactly with voiden.assert's loose `!=`/`==`
 * against `null` (JS's loose equality treats `null == undefined` as true).
 * `.null`/`.undefined` are strict checks, so they use `===`/`!==`.
 */
function translateExistenceStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const patterns: Array<[RegExp, string, 'null' | 'undefined']> = [
    [/^insomnia\.expect\((.+?)\)\s*\.to\.not\.be\.null\s*;?$/, '!==', 'null'],
    [/^insomnia\.expect\((.+?)\)\s*\.to\.be\.null\s*;?$/, '===', 'null'],
    [/^insomnia\.expect\((.+?)\)\s*\.to\.not\.be\.undefined\s*;?$/, '!==', 'undefined'],
    [/^insomnia\.expect\((.+?)\)\s*\.to\.be\.undefined\s*;?$/, '===', 'undefined'],
    [/^insomnia\.expect\((.+?)\)\s*\.to\.not\.exist\s*;?$/, '==', 'null'],
    [/^insomnia\.expect\((.+?)\)\s*\.to\.exist\s*;?$/, '!=', 'null'],
  ];
  for (const [re, op, literal] of patterns) {
    const m = trimmed.match(re);
    if (!m) continue;
    if (hasForeignToken(m[1])) return null;
    const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
    return `voiden.assert(${m[1]}, "${op}", ${literal}${messageArg});`;
  }
  return null;
}

// typeof-safe type names only — "array"/"object"/"null"/"date" etc. can't be
// distinguished by `typeof` alone, so `.to.be.a("array")` etc. fall through
// to the unrecognized-construct fallback instead of risking a wrong check.
const TYPEOF_SAFE_TYPES = new Set(['string', 'number', 'boolean', 'function', 'undefined', 'bigint', 'symbol']);

/** `insomnia.expect(EXPR).to.be.a("string")` / `.to.be.an("number")` — Chai's type matcher, typeof-safe subset only. */
function translateTypeofStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.be\.an?\(\s*(['"])(.+?)\2\s*\)\s*;?$/);
  if (!m) return null;
  const [, actual, , typeName] = m;
  if (hasForeignToken(actual)) return null;
  if (!TYPEOF_SAFE_TYPES.has(typeName)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(typeof (${actual}), "==", ${JSON.stringify(typeName)}${messageArg});`;
}

/** `insomnia.expect(EXPR).to.have.lengthOf(n)` — exact for both strings and arrays, both of which carry a real `.length`. */
function translateLengthOfStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.have\.lengthOf\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, len] = m;
  if (hasForeignToken(actual) || hasForeignToken(len)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert((${actual}).length, "==", ${len}${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.be.oneOf([...])` — Chai's array-membership
 * matcher. voiden.assert's "contains" operator checks
 * `actual.includes(expected)` when `actual` is an array, so this translates
 * by swapping which side is "actual" — the options array becomes
 * voiden.assert's `actual`, and the value being checked becomes its
 * `expected`.
 */
function translateOneOfStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.be\.oneOf\((.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, options] = m;
  if (hasForeignToken(actual) || hasForeignToken(options)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${options}, "contains", ${actual}${messageArg});`;
}

/**
 * `insomnia.expect(EXPR).to.be.closeTo(expected, delta)` — Chai's
 * approximate-number matcher. No single voiden.assert operator for "close
 * to", so this expands into the same two-sided range check `.within` uses,
 * with the bounds computed as arithmetic expressions in the *generated*
 * code (not evaluated here) — `expected - delta` and `expected + delta`.
 */
function translateCloseToStatement(line: string, testName: string | null): string | null {
  const trimmed = line.trim();
  const m = trimmed.match(/^insomnia\.expect\((.+?)\)\s*\.to\.be\.closeTo\((.+?),\s*(.+?)\)\s*;?$/);
  if (!m) return null;
  const [, actual, expected, delta] = m;
  if (hasForeignToken(actual) || hasForeignToken(expected) || hasForeignToken(delta)) return null;
  const messageArg = testName !== null ? `, ${JSON.stringify(testName)}` : '';
  return `voiden.assert(${actual}, ">=", (${expected}) - (${delta})${messageArg});\nvoiden.assert(${actual}, "<=", (${expected}) + (${delta})${messageArg});`;
}

// Captures the test's description text (group 2) so callers can thread it
// through as each assertion's voiden.assert message argument.
const TEST_OPEN_RE = /^insomnia\.test\(\s*(['"])(.*?)\1\s*,\s*(function\s*\([^)]*\)|\([^)]*\)\s*=>)\s*\{\s*$/;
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
  let currentTestName: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();

    if (trimmed === '') { out.push(''); continue; }
    if (trimmed.startsWith('//')) { out.push(line); continue; }

    if (!inTestBlock) {
      const openMatch = trimmed.match(TEST_OPEN_RE);
      if (openMatch) { inTestBlock = true; currentTestName = openMatch[2]; continue; } // drop insomnia.test(...) { wrapper, keep its name
    }
    if (inTestBlock && TEST_CLOSE_RE.test(trimmed)) { inTestBlock = false; currentTestName = null; continue; } // drop closing });

    const propertyLine = translatePropertyStatement(trimmed, currentTestName);
    if (propertyLine) { out.push(propertyLine); continue; }

    const withinLine = translateWithinStatement(trimmed, currentTestName);
    if (withinLine) { out.push(withinLine); continue; }

    const matchLine = translateMatchStatement(trimmed, currentTestName);
    if (matchLine) { out.push(matchLine); continue; }

    const existenceLine = translateExistenceStatement(trimmed, currentTestName);
    if (existenceLine) { out.push(existenceLine); continue; }

    const typeofLine = translateTypeofStatement(trimmed, currentTestName);
    if (typeofLine) { out.push(typeofLine); continue; }

    const lengthOfLine = translateLengthOfStatement(trimmed, currentTestName);
    if (lengthOfLine) { out.push(lengthOfLine); continue; }

    const oneOfLine = translateOneOfStatement(trimmed, currentTestName);
    if (oneOfLine) { out.push(oneOfLine); continue; }

    const closeToLine = translateCloseToStatement(trimmed, currentTestName);
    if (closeToLine) { out.push(closeToLine); continue; }

    const expectLine = translateExpectStatement(trimmed, currentTestName);
    if (expectLine) { out.push(expectLine); continue; }

    // Anything with no remaining foreign token is already fully substituted
    // plain JS / voiden.* — safe to keep as-is.
    // require(...)/import are left as-is deliberately: Voiden's JS scripting
    // engine runs each script in a real Node.js subprocess (see
    // voiden-scripting's scriptEngine.ts — spawned with `cwd: projectPath`,
    // a real require() passed into the script function), so a plain
    // `require('lodash')`-style call is exactly as usable here as it is in
    // Insomnia itself, resolving against the active Voiden project's own
    // node_modules. Whether that specific package is actually installed in
    // the project is a runtime concern for the user, not a translation-
    // safety concern for this module.
    if (!/\binsomnia\.\w/.test(trimmed)) { out.push(line); continue; }

    // Unrecognized construct — bail out for the whole script.
    return { body: rawScript, safe: false };
  }

  if (inTestBlock) return { body: rawScript, safe: false }; // unterminated block — regex mismatch, don't risk it

  return { body: out.join('\n'), safe: true };
}
