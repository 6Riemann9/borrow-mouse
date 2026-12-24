# Security Policy

## Security Model

Borrow Mouse launches a local headless Chromium instance controlled via Chromium DevTools Protocol (CDP). By default:
- The HTTP/WebSocket server binds only to `127.0.0.1` (loopback).
- Incoming `Host` headers are validated against loopback to defend against DNS rebinding.
- WebSocket `/ws` upgrades and mutating API requests enforce same-origin checks to defend against Cross-Site WebSocket Hijacking (CSWSH) and CSRF.
- Cloud instance metadata endpoints (`169.254.169.254`, `metadata.google.internal`, etc.) are blocked from CDP navigation.
- Pass `--block-private-network` (or `BLOCK_PRIVATE_NETWORK=1`) to block recording/takeover of private/loopback network targets outside the built-in `/demo/` page.

## Reporting a Vulnerability

Please report security issues privately through GitHub Security Advisories rather than opening a public issue.
