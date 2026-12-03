import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    // Tests write and read back at once: no shared caches (src/lib/ttl-cache.js).
    env: { SCOPE_CACHE_MS: '0' },
    // Seeds fixed-id test users so requireAuth's per-request user lookup
    // resolves the synthetic tokens the route tests sign.
    globalSetup: ['./tests/setup/seed-test-users.js'],
  },
})
