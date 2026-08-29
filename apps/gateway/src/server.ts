import { fileURLToPath } from "node:url";
import type { WorkerRegistry } from "@metro/shared";
import { RedisJobQueue, type JobQueue } from "@metro/shared";
import { loadGatewayConfig } from "./config.js";
import { StaticWorkerRegistry } from "./static-registry.js";
import { RedisWorkerRegistry, type RedisReader } from "./redis-registry.js";
import { InMemorySessionMap } from "./session-map.js";
import { Router } from "./router.js";
import { buildGateway } from "./gateway-api.js";
import { CompositeAuthenticator, JwtVerifier, ApiKeyAuthenticator, type Authenticator } from "./auth.js";
import { InMemoryKeyStore } from "./key-store.js";
import { InMemoryQuotas } from "./quotas.js";
import { LocalArtifactStore, type ArtifactStore } from "./artifact-store.js";
// S3ArtifactStore is imported dynamically (only when ARTIFACT_STORE=s3) so the
// AWS SDK stays off the default/local startup path — see below.

export interface RunningGateway {
  port: number;
  stop: () => Promise<void>;
}

export async function startGateway(
  env: Record<string, string | undefined> = process.env,
): Promise<RunningGateway> {
  const config = loadGatewayConfig(env);

  let registry: WorkerRegistry;
  let jobQueue: JobQueue | undefined;
  let redis:
    | (RedisReader & {
        quit: () => Promise<unknown>;
        on: (event: "error", cb: (err: Error) => void) => unknown;
      })
    | undefined;
  if (config.registryMode === "redis") {
    const { default: IORedis } = await import("ioredis");
    const RedisCtor = IORedis as unknown as new (url: string) => RedisReader & {
      quit: () => Promise<unknown>;
      on: (event: "error", cb: (err: Error) => void) => unknown;
    };
    redis = new RedisCtor(config.redisUrl);
    // ioredis emits "error" on connectivity blips; without a listener Node
    // throws and crashes the process. Log instead.
    redis.on("error", (err) => {
      // eslint-disable-next-line no-console
      console.error("gateway redis error", err);
    });
    registry = new RedisWorkerRegistry(redis);
    jobQueue = new RedisJobQueue(
      redis as unknown as ConstructorParameters<typeof RedisJobQueue>[0],
      3600,
    );
  } else {
    registry = new StaticWorkerRegistry(config.workerAddresses);
  }

  const sessions = new InMemorySessionMap(config.sessionTtlMs);
  const router = new Router(registry, sessions);

  let authenticator: Authenticator | undefined;
  if (config.jwtSecret || config.apiKeys.length > 0) {
    const limits = { maxConcurrent: config.defaultMaxConcurrent, rps: config.defaultRps };
    const jwt = new JwtVerifier(config.jwtSecret, limits);
    const apiKey = new ApiKeyAuthenticator(new InMemoryKeyStore(config.apiKeys));
    authenticator = new CompositeAuthenticator(jwt, apiKey);
  }
  const quotas = new InMemoryQuotas();
  const provisionalBase = config.publicBaseUrl || `http://127.0.0.1:${config.port}`;
  const artifactStore: ArtifactStore & { setBaseUrl(u: string): void } =
    config.artifactStore === "s3"
      ? await (async () => {
          const [{ S3Client }, { S3ArtifactStore }] = await Promise.all([
            import("@aws-sdk/client-s3"),
            import("./s3-artifact-store.js"),
          ]);
          const client = new S3Client({
            region: config.s3Region,
            endpoint: config.s3Endpoint || undefined,
            forcePathStyle: config.s3ForcePathStyle,
            credentials: config.s3AccessKeyId
              ? { accessKeyId: config.s3AccessKeyId, secretAccessKey: config.s3SecretAccessKey }
              : undefined,
          });
          const store = new S3ArtifactStore({ client, bucket: config.s3Bucket, baseUrl: provisionalBase });
          await store.ensureBucket();
          return store;
        })()
      : new LocalArtifactStore(provisionalBase);

  const dashboardDir = fileURLToPath(new URL("../../dashboard/dist", import.meta.url));

  const app = buildGateway({
    router,
    registry,
    sessions,
    internalToken: config.internalToken,
    authenticator,
    quotas,
    artifactStore,
    jobQueue,
    dashboardDir,
  });

  await app.listen({ host: config.host, port: config.port });
  const address = app.server.address();
  const port = typeof address === "object" && address ? address.port : config.port;

  // If no explicit public base URL was set and the port was ephemeral (0),
  // rebuild artifact URLs against the actual bound port.
  if (!config.publicBaseUrl && config.port === 0) {
    artifactStore.setBaseUrl(`http://127.0.0.1:${port}`);
  }

  let stopped: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = (async () => {
        const safe = async (label: string, fn: () => Promise<unknown>) => {
          try {
            await fn();
          } catch (err) {
            // eslint-disable-next-line no-console
            console.error(`gateway shutdown step failed: ${label}`, err);
          }
        };
        await safe("app.close", () => app.close());
        if (redis) await safe("redis.quit", () => redis!.quit());
      })();
    }
    return stopped;
  };

  return { port, stop };
}

const isMain =
  process.argv[1]?.endsWith("server.ts") || process.argv[1]?.endsWith("server.js");
if (isMain) {
  startGateway()
    .then((gw) => {
      let stopping = false;
      const shutdown = () => {
        if (stopping) return;
        stopping = true;
        gw.stop().then(() => process.exit(0)).catch(() => process.exit(1));
      };
      process.on("SIGTERM", shutdown);
      process.on("SIGINT", shutdown);
      // eslint-disable-next-line no-console
      console.log(`gateway listening on ${gw.port}`);
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error("failed to start gateway", err);
      process.exit(1);
    });
}
