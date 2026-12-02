# Dependency denial-of-service fixes

The application and mockup sandbox use overrides for transitive build dependencies:

- `source-map-js` 1.2.2 or newer fixes GHSA-68fv-2mgg-jv7q.
- `postcss-selector-parser` 7.1.7 fixes GHSA-rj75-hqrm-r3gf (fixed upstream
  starting with 7.1.6). The override also covers Tailwind 3, its typography
  plugin, and postcss-nested; verify CSS generation when changing this override.
- `braces` is the upstream package (3.0.3). GHSA-vfj7-8cjw-p6xm, which had no
  patched release, was withdrawn on 2026-10-23, so the earlier alias to the
  third-party `@dieub/braces-depth-guard` fork was removed. Don't reintroduce
  forks of upstream packages without the owner's approval.

Do not remove the remaining overrides solely because `npm audit` is clean:
npm's advisory coverage may differ from the project's dependency scanner.

## Collection and XML validation advisories

- Both projects require Zod 4.6.7 (GHSA-mrhx-c7xc-m3w5 is fixed in 4.6.6).
  The application uses Zod 4-compatible Drizzle schemas and form resolvers.
  Validation errors use `issues`; email header colors intentionally use
  `partialRecord` so updating one email type does not require every type.
- Compatible parent updates to `google-auth-library` and Tailwind, along with
  their `gaxios` and `sucrase` dependencies, remove glob 10 and minimatch 9.
  No cross-major glob/minimatch override is needed. Older glob 7 and minimatch
  3/5 copies used by ExcelJS are outside these two advisories' affected ranges.
- The `fast-xml-parser` override requires 5.12.1 or newer, fixing both
  GHSA-474x-hrwr-fgx4 (fixed in 5.12.0) and the later attribute-scanner issue.
- Vite stays on major 7, using 7.3.8 because fresh installs of 7.3.7 were
  blocked by the package security policy.

Run `npm run test:dependency-security` for lockfile checks and bounded-process
regressions against the actual dependency copies used by both projects. Also
run `npm run build` and the sandbox's build after changes to these overrides.
