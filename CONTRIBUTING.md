# Contributing

Contributions are welcome! Please keep changes minimal, well-tested, and free of machine-local paths or personal workspace data.

## Local Development

```bash
npm ci
npm run typecheck
npm run lint
npm test
npm run build
```

## Guidelines

1. Follow the anti-over-defense philosophy: validate at real external boundaries, trust internal TypeScript invariants, and avoid speculative abstractions.
2. Add or update Vitest unit/integration tests under `tests/` for any behavior changes in `src/`.
3. Whenever modifying `src/`, run `npm run build` so the bundled `scripts/bridge.mjs` stays in sync, and verify `agy plugin validate --strict .` passes with 0 errors and 0 warnings. Never commit absolute personal paths.
