import { defineConfig } from 'vitest/config'

export default defineConfig({
  // One file at a time: both build and remove images.
  test: { include: ['test/docker/**/*.test.ts'], fileParallelism: false, testTimeout: 600_000, hookTimeout: 600_000 },
})
