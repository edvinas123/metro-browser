import { randomUUID } from "node:crypto";

export type JobType = "screenshot" | "pdf" | "scrape";
export type JobState = "queued" | "running" | "done" | "failed";

export interface JobParams {
  selectors?: Record<string, string>;
  formats?: Array<"text" | "markdown">;
}

export interface Job {
  id: string;
  type: JobType;
  url: string;
  fullPage?: boolean;
  params?: JobParams;
  callbackUrl?: string;
  state: JobState;
  createdAt: number;
  resultContentType?: string;
  error?: string;
}

export interface JobInput {
  type: JobType;
  url: string;
  fullPage?: boolean;
  params?: JobParams;
  callbackUrl?: string;
}

export interface JobResult {
  bytes: Buffer;
  contentType: string;
}

export interface JobQueue {
  enqueue(input: JobInput): Promise<Job>;
  dequeue(): Promise<Job | undefined>;
  get(id: string): Promise<Job | undefined>;
  complete(id: string, bytes: Buffer, contentType: string): Promise<void>;
  fail(id: string, error: string): Promise<void>;
  getResult(id: string): Promise<JobResult | undefined>;
  depth(): Promise<number>;
}

export const JOBS_QUEUED_KEY = "jobs:queued";
export const jobKey = (id: string): string => `job:${id}`;
export const jobResultKey = (id: string): string => `job:${id}:result`;

export class InMemoryJobQueue implements JobQueue {
  private jobs = new Map<string, Job>();
  private results = new Map<string, JobResult>();
  private queued: string[] = [];
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  async enqueue(input: JobInput): Promise<Job> {
    const job: Job = {
      id: randomUUID(),
      type: input.type,
      url: input.url,
      fullPage: input.fullPage,
      params: input.params,
      callbackUrl: input.callbackUrl,
      state: "queued",
      createdAt: this.now(),
    };
    this.jobs.set(job.id, job);
    this.queued.push(job.id);
    return { ...job };
  }

  async dequeue(): Promise<Job | undefined> {
    const id = this.queued.shift();
    if (!id) return undefined;
    const job = this.jobs.get(id);
    if (!job) return undefined;
    job.state = "running";
    return { ...job };
  }

  async get(id: string): Promise<Job | undefined> {
    const job = this.jobs.get(id);
    return job ? { ...job } : undefined;
  }

  async complete(id: string, bytes: Buffer, contentType: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = "done";
    job.resultContentType = contentType;
    this.results.set(id, { bytes, contentType });
  }

  async fail(id: string, error: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.state = "failed";
    job.error = error;
  }

  async getResult(id: string): Promise<JobResult | undefined> {
    return this.results.get(id);
  }

  async depth(): Promise<number> {
    return this.queued.length;
  }
}

// Minimal Redis surface RedisJobQueue needs (satisfied by ioredis and ioredis-mock).
export interface JobRedis {
  hset(key: string, obj: Record<string, string>): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  lpush(key: string, value: string): Promise<number>;
  rpop(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  expire(key: string, seconds: number): Promise<number>;
  llen(key: string): Promise<number>;
}

function toJob(id: string, h: Record<string, string>): Job | undefined {
  if (!h.type) return undefined;
  return {
    id,
    type: h.type as JobType,
    url: h.url,
    fullPage: h.fullPage === "true",
    params: h.params ? (JSON.parse(h.params) as JobParams) : undefined,
    callbackUrl: h.callbackUrl || undefined,
    state: h.state as JobState,
    createdAt: Number(h.createdAt),
    resultContentType: h.resultContentType || undefined,
    error: h.error || undefined,
  };
}

export class RedisJobQueue implements JobQueue {
  constructor(private redis: JobRedis, private ttlSec: number) {}

  async enqueue(input: JobInput): Promise<Job> {
    const job: Job = {
      id: randomUUID(),
      type: input.type,
      url: input.url,
      fullPage: input.fullPage,
      params: input.params,
      callbackUrl: input.callbackUrl,
      state: "queued",
      createdAt: Date.now(),
    };
    await this.redis.hset(jobKey(job.id), {
      type: job.type,
      url: job.url,
      fullPage: job.fullPage ? "true" : "false",
      state: job.state,
      createdAt: String(job.createdAt),
      ...(job.params ? { params: JSON.stringify(job.params) } : {}),
      ...(job.callbackUrl ? { callbackUrl: job.callbackUrl } : {}),
    });
    await this.redis.expire(jobKey(job.id), this.ttlSec);
    await this.redis.lpush(JOBS_QUEUED_KEY, job.id);
    return job;
  }

  async dequeue(): Promise<Job | undefined> {
    const id = await this.redis.rpop(JOBS_QUEUED_KEY);
    if (!id) return undefined;
    const job = toJob(id, await this.redis.hgetall(jobKey(id)));
    if (!job) return undefined;
    await this.redis.hset(jobKey(id), { state: "running" });
    job.state = "running";
    return job;
  }

  async get(id: string): Promise<Job | undefined> {
    return toJob(id, await this.redis.hgetall(jobKey(id)));
  }

  async complete(id: string, bytes: Buffer, contentType: string): Promise<void> {
    await this.redis.set(jobResultKey(id), bytes.toString("base64"));
    await this.redis.expire(jobResultKey(id), this.ttlSec);
    await this.redis.hset(jobKey(id), { state: "done", resultContentType: contentType });
  }

  async fail(id: string, error: string): Promise<void> {
    await this.redis.hset(jobKey(id), { state: "failed", error });
  }

  async getResult(id: string): Promise<JobResult | undefined> {
    const h = await this.redis.hgetall(jobKey(id));
    if (h.state !== "done") return undefined;
    const b64 = await this.redis.get(jobResultKey(id));
    if (b64 === null) return undefined;
    return { bytes: Buffer.from(b64, "base64"), contentType: h.resultContentType || "application/octet-stream" };
  }

  async depth(): Promise<number> {
    return this.redis.llen(JOBS_QUEUED_KEY);
  }
}
