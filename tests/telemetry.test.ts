import { describe, expect, it } from 'vitest';
import { parseAgentConfig } from '../src/config.js';
import { readTelemetryConfig, startTelemetry } from '../src/telemetry.js';

function config(env: Record<string, string> = {}) {
  return parseAgentConfig({
    GITHUB_TOKEN: 'test-token',
    LLM_PROVIDER: 'google',
    LLM_MODEL: 'test-model',
    LLM_API_KEY: 'test-key',
    DRY_RUN: 'true',
    ...env,
  });
}

describe('telemetry', () => {
  it('is disabled unless both Langfuse keys are configured', async () => {
    expect(readTelemetryConfig(config())).toBeNull();
    expect(readTelemetryConfig(config({ LANGFUSE_PUBLIC_KEY: 'pk-lf-test' }))).toBeNull();
    expect(readTelemetryConfig(config({ LANGFUSE_SECRET_KEY: 'sk-lf-test' }))).toBeNull();

    const handle = startTelemetry(config());
    expect(handle.enabled).toBe(false);
    expect(await handle.trace({ traceName: 'noop' }, async () => 42)).toBe(42);
    await expect(handle.shutdown()).resolves.toBeUndefined();
  });

  it('reads the Langfuse config, including the optional base URL', () => {
    expect(
      readTelemetryConfig(config({ LANGFUSE_PUBLIC_KEY: 'pk', LANGFUSE_SECRET_KEY: 'sk' })),
    ).toEqual({ publicKey: 'pk', secretKey: 'sk' });
    expect(
      readTelemetryConfig(
        config({
          LANGFUSE_PUBLIC_KEY: 'pk',
          LANGFUSE_SECRET_KEY: 'sk',
          LANGFUSE_BASE_URL: 'https://langfuse.example.test',
        }),
      ),
    ).toEqual({ publicKey: 'pk', secretKey: 'sk', baseUrl: 'https://langfuse.example.test' });
  });
});
