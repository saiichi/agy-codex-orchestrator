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
3. Never commit `plugin/mcp_config.json` or absolute personal paths; use `plugin/mcp_config.template.json` and `scripts/install.sh`.
