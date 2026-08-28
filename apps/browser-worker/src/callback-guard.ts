import { assertHostAllowed, BlockedUrlError } from "./net-guard.js";

export class UnsafeCallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeCallbackError";
  }
}

export async function assertSafeCallbackUrl(url: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new UnsafeCallbackError(`invalid callback url: ${url}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new UnsafeCallbackError(`callback url must be http(s): ${url}`);
  }
  const host = parsed.hostname.replace(/^\[/, "").replace(/\]$/, "");
  try {
    await assertHostAllowed(host, { allowPrivate: false, denyHosts: [], allowHosts: [] });
  } catch (err) {
    if (err instanceof BlockedUrlError) throw new UnsafeCallbackError(err.message);
    throw err;
  }
}
