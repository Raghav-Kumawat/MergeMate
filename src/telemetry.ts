import { LangfuseSpanProcessor } from '@langfuse/otel';
import { propagateAttributes } from '@langfuse/tracing';
import { LangfuseVercelAiSdkIntegration } from '@langfuse/vercel-ai-sdk';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { registerTelemetry } from 'ai';
import type { AgentConfig } from './config.js';

export interface TelemetryConfig {
  publicKey: string;
  secretKey: string;
  baseUrl?: string;
}

export interface TraceAttributes {
  traceName: string;
  userId?: string;
  sessionId?: string;
  tags?: string[];
  metadata?: Record<string, string | number | boolean>;
}

export interface TelemetryHandle {
  enabled: boolean;
  /** Runs `fn` with trace-level attributes attached (plain call when disabled). */
  trace: <T>(attributes: TraceAttributes, fn: () => Promise<T>) => Promise<T>;
  /** Flushes and shuts down the exporter. Safe to call when disabled. */
  shutdown: () => Promise<void>;
}

/** Langfuse tracing is enabled only when both keys are configured. */
export function readTelemetryConfig(config: AgentConfig): TelemetryConfig | null {
  if (!config.langfusePublicKey || !config.langfuseSecretKey) return null;
  return {
    publicKey: config.langfusePublicKey,
    secretKey: config.langfuseSecretKey,
    ...(config.langfuseBaseUrl ? { baseUrl: config.langfuseBaseUrl } : {}),
  };
}

const disabledTelemetry: TelemetryHandle = {
  enabled: false,
  trace: async (_attributes, fn) => fn(),
  shutdown: async () => undefined,
};

/**
 * Starts Langfuse tracing for the CLI process. Telemetry is strictly optional:
 * when the keys are missing, or the exporter fails to initialise, the review
 * still runs and `enabled` is false.
 */
export function startTelemetry(config: AgentConfig): TelemetryHandle {
  const telemetry = readTelemetryConfig(config);
  if (!telemetry) return disabledTelemetry;

  let processor: LangfuseSpanProcessor;
  let sdk: NodeSDK;
  try {
    processor = new LangfuseSpanProcessor({
      publicKey: telemetry.publicKey,
      secretKey: telemetry.secretKey,
      ...(telemetry.baseUrl ? { baseUrl: telemetry.baseUrl } : {}),
      exportMode: 'immediate',
      mediaUploadEnabled: false,
    });
    sdk = new NodeSDK({ spanProcessors: [processor] });
    sdk.start();
    registerTelemetry(new LangfuseVercelAiSdkIntegration());
  } catch {
    // Tracing must never break a review; fall back to no telemetry.
    return disabledTelemetry;
  }

  return {
    enabled: true,
    trace: <T>(attributes: TraceAttributes, fn: () => Promise<T>): Promise<T> => {
      const params = {
        traceName: attributes.traceName,
        ...(attributes.userId ? { userId: attributes.userId } : {}),
        ...(attributes.sessionId ? { sessionId: attributes.sessionId } : {}),
        ...(attributes.tags ? { tags: attributes.tags } : {}),
        ...(attributes.metadata ? { metadata: attributes.metadata } : {}),
      };
      return propagateAttributes(params, fn);
    },
    shutdown: async () => {
      try {
        await processor.forceFlush();
      } catch {
        // Ignore export errors on shutdown.
      }
      try {
        await sdk.shutdown();
      } catch {
        // Ignore shutdown errors.
      }
    },
  };
}
