import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { transform } from "esbuild";

const ROOT_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

async function loadTs(relPath) {
  const source = await readFile(join(ROOT_DIR, relPath), "utf8");
  const { code } = await transform(source, { format: "esm", loader: "ts", target: "node20" });
  return import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
}

const { translateInsomniaScript } = await loadTs("src/utils/scriptTranslator.ts");

test("insomnia.<scope>.unset maps to voiden.variables.unset for both scopes that have it", () => {
  for (const scope of ["environment", "collectionVariables"]) {
    const r = translateInsomniaScript(`insomnia.${scope}.unset("token");`);
    assert.equal(r.safe, true, scope);
    assert.match(r.body, /voiden\.variables\.unset\("token"\)/);
    assert.doesNotMatch(r.body, /insomnia\./);
  }
});

test("insomnia.request.removeHeader maps to voiden.request.headers.remove", () => {
  const r = translateInsomniaScript(`insomnia.request.removeHeader("X-Debug");`);
  assert.equal(r.safe, true);
  assert.match(r.body, /voiden\.request\.headers\.remove\("X-Debug"\)/);
});

test("add then remove header and unset translate together", () => {
  const r = translateInsomniaScript(
    `insomnia.request.addHeader({ key: "A", value: "1" });\ninsomnia.request.removeHeader("A");\ninsomnia.environment.unset("x");`,
  );
  assert.equal(r.safe, true);
  assert.match(r.body, /headers\.push\(/);
  assert.match(r.body, /headers\.remove\("A"\)/);
  assert.match(r.body, /variables\.unset\("x"\)/);
});

test("unset inside an expression is substituted too", () => {
  const r = translateInsomniaScript(`insomnia.environment.set("a", "1");\ninsomnia.environment.unset("a");`);
  assert.equal(r.safe, true);
});

test("unrecognised insomnia call still falls back to unsafe", () => {
  const r = translateInsomniaScript(`insomnia.environment.unset("a");\ninsomnia.request.removeAllHeaders();`);
  assert.equal(r.safe, false);
});

test("unset inside an insomnia.test() wrapper translates with the assertion", () => {
  const r = translateInsomniaScript(`insomnia.test("gone", () => {\n  insomnia.environment.unset("a");\n  insomnia.expect(insomnia.environment.get("a")).to.be.undefined;\n});`);
  assert.equal(r.safe, true);
  assert.match(r.body, /variables\.unset\("a"\)/);
  assert.match(r.body, /voiden\.assert\(voiden\.variables\.get\("a"\), "===", undefined, "gone"\)/);
});

test("insomnia.<scope>.clear maps to voiden.variables.clear for both scopes that have it", () => {
  for (const scope of ["environment", "collectionVariables"]) {
    const r = translateInsomniaScript(`insomnia.${scope}.clear();`);
    assert.equal(r.safe, true, scope);
    assert.match(r.body, /voiden\.variables\.clear\(\)/);
    assert.doesNotMatch(r.body, /insomnia\./);
  }
  assert.equal(translateInsomniaScript(`insomnia.environment.clear( );`).safe, true);
});

test("insomnia.variables has no unset/clear in Insomnia, so they are not translated", () => {
  assert.equal(translateInsomniaScript(`insomnia.variables.unset("a");`).safe, false);
  assert.equal(translateInsomniaScript(`insomnia.variables.clear();`).safe, false);
});
