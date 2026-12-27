import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PORTABLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function boundedId(value, label) {
  if (typeof value !== 'string' || !PORTABLE_ID.test(value)) {
    throw new Error(`${label} must be 1-128 portable characters and start with an alphanumeric character.`);
  }
  return value;
}

export function normalizePhotoshootOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Repo Photoshoot origin must be exact loopback http://127.0.0.1:PORT/.');
  }
  return url.origin;
}

function validatedCredential(token, instanceId) {
  if (typeof token !== 'string' || !token || token.length > 1024 || /[^\x21-\x7e]/.test(token)) {
    throw new Error('Repo Photoshoot requires a current owner-private authority token in memory.');
  }
  return { token, instanceId: boundedId(instanceId, 'instanceId') };
}

async function requestJson(origin, route, {
  method = 'GET',
  body,
  token,
  instanceId,
  timeoutMs = 30_000
} = {}) {
  const normalizedOrigin = normalizePhotoshootOrigin(origin);
  const current = validatedCredential(token, instanceId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Photoshoot request timed out after ${timeoutMs}ms`)), timeoutMs);
  timer.unref?.();
  try {
    const headers = {
      accept: 'application/json',
      authorization: `Bearer ${current.token}`,
      'x-photoshoot-instance': current.instanceId
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(normalizedOrigin + route, {
      method,
      headers,
      redirect: 'error',
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal
    });
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Repo Photoshoot returned non-JSON HTTP ${response.status} for ${route}.`);
    }
    if (!response.ok) {
      // Authority errors are untrusted: expose only bounded machine codes,
      // never returned headers, arbitrary JSON, paths, or owner-private data.
      const code = typeof payload?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(payload.code)
        ? payload.code : 'REQUEST_REJECTED';
      throw new Error(`Repo Photoshoot HTTP ${response.status} for ${route}: ${code}`);
    }
    return payload;
  } finally {
    clearTimeout(timer);
  }
}

export async function startCheckpointSession({ origin, token, instanceId, sessionId, projectId }) {
  const id = boundedId(sessionId, 'sessionId');
  const project = boundedId(projectId, 'projectId');
  const payload = await requestJson(origin, '/api/test-sessions', {
    method: 'POST',
    token,
    instanceId,
    body: {
      sessionId: id,
      projectId: project,
      targetMode: 'native-reviewed-window'
    }
  });
  if (payload?.schemaVersion !== 1 || payload?.sessionId !== id || payload?.projectId !== project || payload?.targetMode !== 'native-reviewed-window') {
    throw new Error('Repo Photoshoot returned an unexpected checkpoint-session contract.');
  }
  return payload;
}

export async function captureCheckpoint({ origin, token, instanceId, sessionId, checkpoint, shotId }) {
  const id = boundedId(sessionId, 'sessionId');
  const checkpointId = boundedId(checkpoint, 'checkpoint');
  const shot = boundedId(shotId, 'shotId');
  const payload = await requestJson(origin, `/api/test-sessions/${encodeURIComponent(id)}/checkpoints`, {
    method: 'POST',
    token,
    instanceId,
    body: { checkpoint: checkpointId, shotId: shot }
  });
  if (
    payload?.schemaVersion !== 1 ||
    payload?.sessionId !== id ||
    payload?.checkpoint !== checkpointId ||
    payload?.targetMode !== 'native-reviewed-window' ||
    !Number.isInteger(payload?.sequence) ||
    !payload?.report ||
    !['passed', 'changed', 'failed'].includes(payload.report.status)
  ) {
    throw new Error('Repo Photoshoot returned an unexpected checkpoint-result contract.');
  }
  return payload;
}

export async function stopCheckpointSession({ origin, token, instanceId, sessionId }) {
  const id = boundedId(sessionId, 'sessionId');
  const payload = await requestJson(origin, `/api/test-sessions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    token,
    instanceId
  });
  if (payload?.sessionId !== id || typeof payload?.stopped !== 'boolean') {
    throw new Error('Repo Photoshoot returned an unexpected checkpoint-stop contract.');
  }
  return payload;
}

export function parseArguments(args) {
  const [command, ...rest] = args;
  const values = {};
  const allowed = new Set(['origin', 'session', 'project', 'checkpoint', 'shot']);
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (!key?.startsWith('--') || value === undefined) {
      throw new Error('Checkpoint client arguments must be --key value pairs.');
    }
    const name = key.slice(2);
    if (!allowed.has(name) || Object.hasOwn(values, name)) {
      throw new Error('Unknown/duplicate checkpoint argument; authority token and instance must come from the environment.');
    }
    values[name] = value;
  }
  return { command, values };
}

async function main() {
  const { command, values } = parseArguments(process.argv.slice(2));
  // Never accept owner-private credentials on a process command line.
  const common = {
    origin: values.origin,
    token: process.env.ASSET_FORGE_PHOTOSHOOT_TOKEN,
    instanceId: process.env.ASSET_FORGE_PHOTOSHOOT_INSTANCE_ID,
    sessionId: values.session
  };
  let result;
  if (command === 'start') {
    result = await startCheckpointSession({ ...common, projectId: values.project });
  } else if (command === 'capture') {
    result = await captureCheckpoint({ ...common, checkpoint: values.checkpoint, shotId: values.shot });
  } else if (command === 'stop') {
    result = await stopCheckpointSession(common);
  } else {
    throw new Error('Usage: photoshoot-checkpoint-client.mjs <start|capture|stop> --origin http://127.0.0.1:PORT --session ID [...]');
  }
  process.stdout.write(JSON.stringify(result) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 2;
  });
}
