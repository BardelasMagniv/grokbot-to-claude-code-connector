# Contributing

Use Node.js 22.12+ on Linux. From the project root run

```sh
npm ci
npm run typecheck
npm test
npm run build
node scripts/smoke.mjs
```

Tests use Node's test runner and mock child processes, the Grok Build HTTP API and webhook delivery. Local OpenCode, pi and omp coverage uses fake binaries that record argv and speak the real HTTP or RPC shapes.
The smoke check binds loopback port 3917, initializes both transports, lists
tools, checks a validation error and removes its disposable state. It may run
CLI version probes. No cloud credentials are needed.

Keep generated files, tokens, real session data and private repository names out
of patches. Use synthetic fixtures. Mock every operation that could create a
cloud task, publish files or contact a webhook. Add regression tests for
behavior changes and update the README and environment template together.
Check CLI help before adding flags. Preserve explicit unsupported results for
features that require the provider web UI.

Contributions are licensed under Apache-2.0.
