import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { z } from "zod";
import { emailBrandingConfigSchema, insertEmployeeSchema, insertShiftSchema } from "../shared/schema";

const rootRequire = createRequire(new URL("../package.json", import.meta.url));
const sandboxRequire = createRequire(new URL("../artifacts/mockup-sandbox/package.json", import.meta.url));

test("DOMPurify excludes the SAFE_FOR_TEMPLATES bypass in every application lockfile", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.overrides.dompurify, "^3.5.1");
  let copies = 0;
  for (const relative of ["../", "../artifacts/mockup-sandbox/"]) {
    const lock = JSON.parse(readFileSync(new URL(`${relative}package-lock.json`, import.meta.url), "utf8"));
    for (const [path, entry] of Object.entries(lock.packages) as [string, any][]) {
      if (path !== "node_modules/dompurify" && !path.endsWith("/node_modules/dompurify")) continue;
      copies++;
      assert.match(entry.version, /^\d+\.\d+\.\d+$/, path);
      const [major, minor] = entry.version.split(".").map(Number);
      assert.ok(major > 3 || (major === 3 && minor >= 5),
        `GHSA-hrxw-jjj6-2g2j: ${relative}${path}@${entry.version}`);
    }
  }
  assert.ok(copies > 0, "jsPDF must retain its sanitizer dependency");
  const consumerRequire = createRequire(rootRequire.resolve("jspdf"));
  assert.equal(consumerRequire("dompurify").version,
    JSON.parse(readFileSync(new URL("../package-lock.json", import.meta.url), "utf8"))
      .packages["node_modules/dompurify"].version);
});

test("jsPDF still generates PDF documents with the patched sanitizer installed", () => {
  const { jsPDF } = rootRequire("jspdf");
  const document = new jsPDF();
  document.text("Dependency security smoke test", 10, 10);
  assert.match(document.output(), /^%PDF-/);
});

test("ws stays patched against automatic-pong memory exhaustion", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.dependencies.ws, "^8.23.1");
  const [installedMajor, installedMinor] = rootRequire("ws/package.json").version.split(".").map(Number);
  assert.equal(installedMajor, 8, "keep the installed ws on the compatible major");
  assert.ok(installedMinor >= 23, "installed ws must include the security fix");
  for (const relative of ["../", "../artifacts/mockup-sandbox/"]) {
    const lock = JSON.parse(readFileSync(new URL(`${relative}package-lock.json`, import.meta.url), "utf8"));
    if (relative === "../") {
      assert.equal(lock.packages[""].dependencies.ws, manifest.dependencies.ws);
      assert.ok(lock.packages["node_modules/ws"], "the application must lock ws");
    }
    for (const [path, entry] of Object.entries(lock.packages) as [string, any][]) {
      if (path !== "node_modules/ws" && !path.endsWith("/node_modules/ws")) continue;
      const [major, minor, patch] = entry.version.split(".").map(Number);
      const patched = major > 8 ||
        (major === 8 && minor >= 23) ||
        (major === 7 && (minor > 5 || (minor === 5 && patch >= 14))) ||
        (major === 6 && (minor > 2 || (minor === 2 && patch >= 7))) ||
        (major === 5 && (minor > 2 || (minor === 2 && patch >= 8)));
      assert.ok(patched, `GHSA-37g9-w4hg-h9qr: ${relative}${path}@${entry.version}`);
    }
  }
});

// All five advisories below affect Vite 7.0.0 through 7.3.6 and are
// patched in 7.3.7. Check the artifact as well as the main application.
const viteAdvisories = [
  "GHSA-587h-7wmj-h5pm",
  "GHSA-698v-4r3x-3vcv",
  "GHSA-r825-w8mm-5pxw",
  "GHSA-rq7h-c2jc-7f22",
  "GHSA-9jrq-w75r-8gcw",
];

test("both projects require and lock Vite with all five security fixes", () => {
  for (const relative of ["../", "../artifacts/mockup-sandbox/"]) {
    const manifest = JSON.parse(readFileSync(new URL(`${relative}package.json`, import.meta.url), "utf8"));
    const lock = JSON.parse(readFileSync(new URL(`${relative}package-lock.json`, import.meta.url), "utf8"));
    assert.equal(manifest.devDependencies.vite, "^7.3.8", relative);
    assert.equal(lock.packages[""].devDependencies.vite, manifest.devDependencies.vite, relative);
    const viteEntries = Object.entries(lock.packages).filter(([path]) => path.endsWith("/node_modules/vite") || path === "node_modules/vite");
    assert.ok(viteEntries.length > 0, `${relative}: Vite must be present`);
    for (const [path, entry] of viteEntries as [string, any][]) {
      // Stay on the verified compatible major; a major upgrade needs its own review.
      assert.match(entry.version, /^7\.\d+\.\d+$/);
      const [, minor, patch] = entry.version.split(".").map(Number);
      assert.ok(minor > 3 || (minor === 3 && patch >= 7),
        `${relative}${path}@${entry.version} is affected by ${viteAdvisories.join(", ")}`);
    }
  }
});

// Use isolated processes: a regressed parser must fail the test, not hang or
// exhaust the stack of the test runner. Resolve the copies consumers actually use.
function runBounded(code: string) {
  const result = spawnSync(process.execPath, ["-e", code], {
    timeout: 5000,
    encoding: "utf8",
  });
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr);
  assert.equal(result.status, 0, result.stderr);
}

test("both lockfiles exclude every assigned vulnerable dependency range", () => {
  const atLeast = (version: string, minimum: number[]) => {
    const parts = version.split(".").map(Number);
    for (let i = 0; i < 3; i++) {
      if (parts[i] !== minimum[i]) return parts[i] > minimum[i];
    }
    return true;
  };
  for (const relative of ["../", "../artifacts/mockup-sandbox/"]) {
    const manifest = JSON.parse(readFileSync(new URL(`${relative}package.json`, import.meta.url), "utf8"));
    const lock = JSON.parse(readFileSync(new URL(`${relative}package-lock.json`, import.meta.url), "utf8"));
    const declaredZod = manifest.dependencies?.zod ?? manifest.devDependencies?.zod;
    assert.equal(declaredZod, "^4.6.7", relative);
    assert.equal(lock.packages[""].dependencies?.zod ?? lock.packages[""].devDependencies?.zod, declaredZod);
    let zodCopies = 0;
    for (const [path, entry] of Object.entries(lock.packages) as [string, any][]) {
      const major = Number(entry.version?.split(".")[0]);
      const label = `${relative}${path}@${entry.version}`;
      if (path.endsWith("/zod")) {
        zodCopies++;
        assert.ok(atLeast(entry.version, [4, 6, 6]), `GHSA-mrhx-c7xc-m3w5: ${label}`);
      }
      if (path.endsWith("/glob") && major >= 9) {
        assert.ok(atLeast(entry.version, [13, 0, 7]), `GHSA-3g3m-2fjr-6pw4: ${label}`);
        if (major === 14) assert.ok(atLeast(entry.version, [14, 0, 2]), label);
      }
      if (path.endsWith("/minimatch") && major >= 7) {
        assert.ok(atLeast(entry.version, [11, 0, 1]), `GHSA-g3hv-75wg-m249: ${label}`);
      }
      if (path.endsWith("/fast-xml-parser")) {
        assert.ok(atLeast(entry.version, [5, 12, 1]), `GHSA-474x-hrwr-fgx4: ${label}`);
      }
    }
    assert.ok(zodCopies > 0, relative);
  }
});

for (const [name, require] of [["application", rootRequire], ["sandbox", sandboxRequire]] as const) {
  test(`${name}: oversized constrained collections reject before parsing their contents`, () => {
    runBounded(`
      const assert = require("node:assert/strict");
      const {z} = require(${JSON.stringify(require.resolve("zod"))});
      (async () => {
        let visited = 0;
        const item = z.string().transform(v => { visited++; return v; });
        for (const [schema, value] of [
          [z.array(item).max(2), Array(100000).fill("value")],
          [z.set(item).max(2), new Set(["a", "b", "c"])],
          [z.map(item, item).max(2), new Map([["a", "a"], ["b", "b"], ["c", "c"]])],
        ]) {
          for (const result of [schema.safeParse(value), await schema.safeParseAsync(value)]) {
            assert.equal(result.success, false);
            assert.equal(result.error.issues.length, 1);
            assert.equal(result.error.issues[0].code, "too_big");
          }
        }
        assert.equal(visited, 0);
        assert.deepEqual(z.array(item).max(2).parse(["a", "b"]), ["a", "b"]);
        assert.equal(visited, 2);
      })().catch(err => { console.error(err); process.exitCode = 1; });
    `);
  });

  test(`${name}: form resolver accepts Zod 4 and returns field errors`, async () => {
    const { z } = require("zod");
    const { zodResolver } = require("@hookform/resolvers/zod");
    const schema = z.object({ location: z.string().min(1, "Location is required") });
    const resolve = zodResolver(schema);
    const options = { fields: {}, shouldUseNativeValidation: false };
    assert.deepEqual(await resolve({ location: "Store" }, {}, options), {
      values: { location: "Store" }, errors: {},
    });
    const invalid = await resolve({ location: "" }, {}, options);
    assert.equal(invalid.errors.location.message, "Location is required");
    assert.deepEqual(invalid.values, {});
  });
}

test("Drizzle-generated schemas and partial email branding retain validation behavior", () => {
  const employee = { name: "Employee", email: "employee@example.test", jobTitle: "CASHSLS" };
  assert.deepEqual(insertEmployeeSchema.parse(employee), employee);
  assert.equal(insertEmployeeSchema.safeParse({ ...employee, maxWeeklyHours: "40" }).success, false);
  assert.deepEqual(insertEmployeeSchema.partial().parse({ name: "Updated" }), { name: "Updated" });
  const shift = { employeeId: 1, startTime: new Date("2026-12-02T09:00:00Z"), endTime: new Date("2026-12-02T17:00:00Z") };
  assert.deepEqual(insertShiftSchema.parse(shift), shift);
  assert.equal(insertShiftSchema.safeParse({ ...shift, startTime: "not a date" }).success, false);
  for (const headerColors of [{}, { order_approved: "#00539F" }]) {
    assert.deepEqual(emailBrandingConfigSchema.parse({ headerColors }), { headerColors });
  }
  assert.equal(emailBrandingConfigSchema.safeParse({ headerColors: { unknown_email: "#00539F" } }).success, false);
  assert.equal(emailBrandingConfigSchema.safeParse({ headerColors: { order_approved: "blue" } }).success, false);
  assert.equal(emailBrandingConfigSchema.safeParse({ unknown: true }).success, false);
  const invalid = insertEmployeeSchema.safeParse({});
  assert.equal(invalid.success, false);
  if (!invalid.success) {
    assert.ok(invalid.error instanceof z.ZodError);
    assert.ok(invalid.error.issues[0].message);
  }
});

test("the storage XML parser rejects unterminated stop nodes within a bounded process", () => {
  const parserPath = createRequire(rootRequire.resolve("@google-cloud/storage")).resolve("fast-xml-parser");
  runBounded(`
    const assert = require("node:assert/strict");
    const {XMLParser} = require(${JSON.stringify(parserPath)});
    const parser = new XMLParser({ stopNodes: ["stop"] });
    assert.deepEqual(parser.parse("<root><item>42</item></root>"), { root: { item: 42 } });
    assert.throws(() => parser.parse("<stop>" + "<a ".repeat(100000)));
  `);
});

test("both lockfiles exclude the three affected dependency versions", () => {
  for (const relative of ["../package-lock.json", "../artifacts/mockup-sandbox/package-lock.json"]) {
    const lock = JSON.parse(readFileSync(new URL(relative, import.meta.url), "utf8"));
    for (const [path, entry] of Object.entries(lock.packages) as [string, any][]) {
      if (path.endsWith("/source-map-js")) {
        const [major, minor, patch] = entry.version.split(".").map(Number);
        assert.ok(major > 1 || (major === 1 && (minor > 2 || (minor === 2 && patch >= 2))), path);
      }
      if (path.endsWith("/postcss-selector-parser")) {
        const [major, minor, patch] = entry.version.split(".").map(Number);
        assert.ok(major > 7 || (major === 7 && (minor > 1 || (minor === 1 && patch >= 6))), path);
      }
      if (path.endsWith("/braces")) {
        // Upstream braces, not an alias: GHSA-vfj7-8cjw-p6xm was withdrawn
        // (2026-10-23), so the third-party depth-guard fork is no longer used.
        assert.equal(entry.name, undefined, path);
        assert.match(entry.resolved, /^https:\/\/registry\.npmjs\.org\/braces\/-\/braces-/, path);
        const [major, minor, patch] = entry.version.split(".").map(Number);
        assert.ok(major > 3 || (major === 3 && (minor > 0 || patch >= 3)), path);
      }
    }
  }
});

for (const [name, require] of [["application", rootRequire], ["sandbox", sandboxRequire]] as const) {
  const parents = name === "application" ? ["micromatch", "chokidar"] : ["micromatch"];
  for (const parent of parents) {
    const bracesPath = createRequire(require.resolve(parent)).resolve("braces");
    test(`${name}/${parent}: brace expansion behaves normally`, () => {
      runBounded(`
        const assert = require("node:assert/strict");
        const braces = require(${JSON.stringify(bracesPath)});
        assert.deepEqual(braces.expand("src/{pages,components}/*.{ts,tsx}"), [
          "src/pages/*.ts", "src/pages/*.tsx",
          "src/components/*.ts", "src/components/*.tsx"
        ]);
        assert.deepEqual(braces.expand("{1..3}"), ["1", "2", "3"]);
        assert.deepEqual(braces.expand("a/{b,{c,d}}/e"), ["a/b/e", "a/c/e", "a/d/e"]);
        assert.equal(braces.stringify(braces.parse("a/{b,c}/d")), "a/{b,c}/d");
      `);
    });
  }

  test(`${name}: indexed source maps reject excessive section offsets`, () => {
    for (const parent of ["postcss", "@tailwindcss/node"]) {
      const sourceMapPath = createRequire(require.resolve(parent)).resolve("source-map-js");
      runBounded(`
        const assert = require("node:assert/strict");
        const {SourceMapConsumer} = require(${JSON.stringify(sourceMapPath)});
        const basic = {version: 3, sources: ["input.js"], names: [], mappings: "AAAA"};
        for (const line of [Number.MAX_SAFE_INTEGER, Infinity, -1, 0.5]) {
          assert.throws(() => new SourceMapConsumer({
            version: 3, sections: [{offset: {line, column: 0}, map: basic}]
          }), /offset/i);
        }
        const consumer = new SourceMapConsumer({
          version: 3, sections: [{offset: {line: 1, column: 0}, map: basic}]
        });
        const mappings = [];
        consumer.eachMapping(mapping => mappings.push(mapping));
        assert.equal(mappings[0].source, "input.js");
        assert.equal(mappings[0].generatedLine, 2);
        assert.equal(mappings[0].originalLine, 1);
      `);
    }
  });
}

test("selector parser handles a large flat selector without quadratic work", () => {
  const parserPath = createRequire(rootRequire.resolve("tailwindcss")).resolve("postcss-selector-parser");
  runBounded(`
    const assert = require("node:assert/strict");
    const parser = require(${JSON.stringify(parserPath)});
    const selector = ".a".repeat(200000);
    assert.equal(parser().processSync(selector), selector);
    const ordinary = ':is(.a, #b) > [data-state="open"]::before';
    assert.equal(parser().processSync(ordinary), ordinary);
  `);
});
