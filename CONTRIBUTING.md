# Contributing to Borrow Mouse

## Development & Testing

Requires Node.js `>= 22`.

```bash
npm install
npm test
npm start
```

## Pull Request Guidelines

- Preserve loopback-first defaults, same-origin WebSocket protection, and path-traversal guards.
- Add or update unit/integration tests under `tests/` for server and security changes.
- Verify `npm test` passes before opening a PR.
