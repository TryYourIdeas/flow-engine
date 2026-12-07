# Learnings — Jest

## `npm run test:integration -- <name>` does not filter, it adds a second `testRegex` (2026-12-06)

### Symptom

`npm run test:integration -- schema` fails with "Your test suite must contain at least one test" for
`src/db/schema/tenant.ts` and `public.ts`, and still runs every integration spec.

### Root cause

The script ends with `--testRegex '...'`, and `testRegex` accepts a list, so the extra argument is
read as another regex instead of a path filter.

### Fix

Put the filter in an explicit flag: `npm run test:integration -- --testPathPatterns schema`.
