import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { gzipSync, gunzipSync } from 'zlib';
import type { Db } from '../db/types.js';
import type { Scheduler } from './scheduler.js';
import { getDefaultDbPath } from '../db/index.js';
import { restrictToOwner } from './file-permissions.js';

const MAGIC = Buffer.from('FAPIBK1\0');
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 30 * 1000;
const PLACEHOLDER_KEY = 'replace-with-64-char-hex';
// Keep each base64-text commit comfortably below Hugging Face's request-size ceiling.
const HF_PART_BYTES = 1 * 1024 * 1024;
const MAX_HF_BACKUP_BYTES = 1024 * 1024 * 1024;

export interface DbBackupResult {
  ok: boolean;
  target?: string;
  bytes?: number;
  restored?: boolean;
  skipped?: string;
}

function backupTarget(): string | null {
  const raw = process.env.FREEAPI_DB_BACKUP_TARGET
    ?? process.env.FREEAPI_DB_BACKUP_URL
    ?? process.env.FREEAPI_DB_BACKUP_PATH
    ?? '';
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function isDbBackupConfigured(): boolean {
  return backupTarget() !== null;
}

function backupIntervalMs(): number {
  const raw = process.env.FREEAPI_DB_BACKUP_INTERVAL_MS;
  if (!raw) return DEFAULT_INTERVAL_MS;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_INTERVAL_MS;
}

function isHttpTarget(target: string): boolean {
  return target.startsWith('https://') || target.startsWith('http://');
}

function parseBackupKey(): Buffer {
  const raw = (process.env.FREEAPI_DB_BACKUP_KEY || process.env.ENCRYPTION_KEY || '').trim();
  if (!raw || raw === PLACEHOLDER_KEY || !/^[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error('FREEAPI_DB_BACKUP_KEY or ENCRYPTION_KEY must be a 64-character hex key when DB backup is enabled');
  }
  return Buffer.from(raw, 'hex');
}

function encryptBackup(plain: Buffer): Buffer {
  const key = parseBackupKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

function decryptBackup(payload: Buffer): Buffer {
  if (payload.length < MAGIC.length + 12 + 16 || !payload.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new Error('backup payload has an unsupported format');
  }
  const key = parseBackupKey();
  const ivStart = MAGIC.length;
  const tagStart = ivStart + 12;
  const bodyStart = tagStart + 16;
  const iv = payload.subarray(ivStart, tagStart);
  const tag = payload.subarray(tagStart, bodyStart);
  const ciphertext = payload.subarray(bodyStart);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/**
 * Split a Hugging Face `/resolve/` download URL into the pieces the commit API
 * needs, or null for anything else.
 *
 * A HF repo serves downloads at `/{type}/{ns}/{repo}/resolve/{rev}/{path}`, but
 * that route is read-only: a PUT to it is answered 404/405 and the blob never
 * lands. Writes go through the commit API instead. Both halves are derived from
 * the one URL the operator configures, so FREEAPI_DB_BACKUP_TARGET stays the
 * plain download URL they can paste into a browser.
 *
 * Models are the type with no prefix segment (`/{ns}/{repo}/resolve/...`);
 * datasets and spaces name themselves. The API path pluralizes the type.
 */
export function parseHuggingFaceTarget(target: string): { commitUrl: string; filePath: string } | null {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (url.hostname !== 'huggingface.co') return null;

  const segments = url.pathname.split('/').filter(Boolean);
  const prefixed = segments[0] === 'datasets' || segments[0] === 'spaces';
  const type = prefixed ? segments[0] : 'models';
  const rest = prefixed ? segments.slice(1) : segments;
  // ns / repo / 'resolve' / rev / path…
  if (rest.length < 5 || rest[2] !== 'resolve') return null;
  const [namespace, repo, , revision] = rest;
  const filePath = rest.slice(4).map(decodeURIComponent).join('/');
  if (!namespace || !repo || !revision || !filePath) return null;

  return {
    commitUrl: `https://huggingface.co/api/${type}/${namespace}/${repo}/commit/${revision}`,
    filePath,
  };
}

/**
 * Upload one file through the HF commit API: newline-delimited JSON, a header
 * line naming the commit followed by a line per file.
 *
 * The blob is sent as base64 TEXT rather than as bytes — `encoding: 'utf-8'`,
 * NOT 'base64', because that flag would tell HF to decode the content back to
 * binary before writing it, which is exactly what we are avoiding: repos on Xet
 * storage reject binary blobs pushed through this route. Base64 costs a third
 * more bytes and buys a file the route will actually accept. readTarget()
 * reverses it.
 */
async function uploadHuggingFaceFiles(
  commitUrl: string,
  files: Array<{ path: string; content: string }>,
  token: string,
  deletes: string[] = [],
): Promise<void> {
  const summaryTarget = files[0]?.path ?? 'database backup';
  const lines = [
    { key: 'header', value: { summary: `chore: update ${summaryTarget}` } },
    ...files.map(file => ({ key: 'file', value: { path: file.path, content: file.content, encoding: 'utf-8' } })),
    ...deletes.map(filePath => ({ key: 'deletedFile', value: { path: filePath } })),
  ];
  const body = lines.map(line => JSON.stringify(line)).join('\n');
  const res = await fetch(commitUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-ndjson', Authorization: `Bearer ${token}` },
    body,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`backup upload failed: HF commit HTTP ${res.status} (request ${Buffer.byteLength(body)} bytes; files ${files.map(file => `${file.path}:${Buffer.byteLength(file.content)}B`).join(', ')})${detail ? ` — ${detail.slice(0, 1200)}` : ''}`);
  }
}

async function uploadHuggingFaceTextFile(
  commitUrl: string,
  filePath: string,
  content: string,
  token: string,
  deletes: string[] = [],
): Promise<void> {
  await uploadHuggingFaceFiles(commitUrl, [{ path: filePath, content }], token, deletes);
}

async function uploadToHuggingFace(
  commitUrl: string, filePath: string, payload: Buffer, token: string,
): Promise<void> {
  // Legacy single-file format is retained for small backups and old restorers.
  await uploadHuggingFaceTextFile(commitUrl, filePath, payload.toString('base64'), token);
}

interface HuggingFaceBackupManifest {
  format: 'freeapi-db-backup-parts-v1';
  backupId: string;
  totalBytes: number;
  sha256: string;
  parts: Array<{ path: string; bytes: number }>;
}

function huggingFaceResolveUrl(target: string, filePath: string): string {
  const url = new URL(target);
  const segments = url.pathname.split('/').filter(Boolean);
  const resolveIndex = segments.indexOf('resolve');
  if (resolveIndex < 0 || !segments[resolveIndex + 1]) throw new Error('invalid Hugging Face resolve URL');
  const prefix = segments.slice(0, resolveIndex + 2);
  url.pathname = `/${prefix.join('/')}/${filePath.split('/').map(encodeURIComponent).join('/')}`;
  url.search = '';
  url.hash = '';
  return url.toString();
}

async function fetchHuggingFaceFile(target: string, filePath: string, token?: string): Promise<Buffer | null> {
  const headers: Record<string, string> = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(huggingFaceResolveUrl(target, filePath), {
    method: 'GET', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
  if (res.status === 404 || res.status === 204) return null;
  if (!res.ok) throw new Error(`backup restore failed: HF HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

async function uploadHuggingFaceMultipart(
  target: string, commitUrl: string, filePath: string, payload: Buffer, token: string,
): Promise<void> {
  if (payload.length <= HF_PART_BYTES) {
    await uploadToHuggingFace(commitUrl, filePath, payload, token);
    return;
  }
  const manifestPath = `${filePath}.manifest.json`;
  const previousBytes = await fetchHuggingFaceFile(target, manifestPath, token);
  let previousPartPaths: string[] = [];
  if (previousBytes) {
    try {
      const previous = JSON.parse(previousBytes.toString('utf8')) as HuggingFaceBackupManifest;
      const prefix = `${filePath}.parts/${previous.backupId}/`;
      if (previous.format === 'freeapi-db-backup-parts-v1' && typeof previous.backupId === 'string' &&
          /^[0-9]+-[a-f0-9]{16}$/.test(previous.backupId) && Array.isArray(previous.parts)) {
        previousPartPaths = previous.parts
          .map(part => part?.path)
          .filter((partPath): partPath is string => typeof partPath === 'string' && partPath.startsWith(prefix) && !partPath.includes('..'));
      }
    } catch { /* An unreadable old manifest is not a reason to risk deleting anything. */ }
  }
  const backupId = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}`;
  const parts: HuggingFaceBackupManifest['parts'] = [];
  const filesToCommit: Array<{ path: string; content: string }> = [];
  for (let offset = 0, index = 0; offset < payload.length; offset += HF_PART_BYTES, index += 1) {
    const chunk = payload.subarray(offset, Math.min(offset + HF_PART_BYTES, payload.length));
    const partPath = `${filePath}.parts/${backupId}/part-${String(index).padStart(5, '0')}.b64`;
    filesToCommit.push({ path: partPath, content: chunk.toString('base64') });
    parts.push({ path: partPath, bytes: chunk.length });
  }
  const manifest: HuggingFaceBackupManifest = {
    format: 'freeapi-db-backup-parts-v1', backupId, totalBytes: payload.length,
    sha256: crypto.createHash('sha256').update(payload).digest('hex'), parts,
  };
  const legacyBytes = previousBytes ? null : await fetchHuggingFaceFile(target, filePath, token);
  if (legacyBytes) {
    // The legacy database blob may itself exceed the Hub's regular Git-blob
    // threshold. Uploading shards in separate commits would make the Hub reject
    // every shard while that old blob remains in the tree. Migrate atomically:
    // all bounded shards, the manifest, and deletion of the legacy blob land in
    // one commit. If it fails, the old backup is untouched and remains restorable.
    filesToCommit.push({ path: manifestPath, content: JSON.stringify(manifest) });
    await uploadHuggingFaceFiles(commitUrl, filesToCommit, token, [filePath]);
    return;
  }
  // For an already-multipart repo, upload each bounded shard first and publish
  // the manifest last. The previous generation remains restorable until then.
  for (const file of filesToCommit) {
    await uploadHuggingFaceTextFile(commitUrl, file.path, file.content, token);
  }
  await uploadHuggingFaceTextFile(commitUrl, manifestPath, JSON.stringify(manifest), token, previousPartPaths);
}

async function readHuggingFaceTarget(target: string): Promise<Buffer | null> {
  const parsed = parseHuggingFaceTarget(target);
  if (!parsed) return null;
  const token = process.env.FREEAPI_DB_BACKUP_TOKEN?.trim();
  const manifestBytes = await fetchHuggingFaceFile(target, `${parsed.filePath}.manifest.json`, token);
  if (manifestBytes) {
    let manifest: HuggingFaceBackupManifest;
    try { manifest = JSON.parse(manifestBytes.toString('utf8')) as HuggingFaceBackupManifest; }
    catch { throw new Error('Hugging Face backup manifest is invalid JSON'); }
    if (manifest.format !== 'freeapi-db-backup-parts-v1' || typeof manifest.backupId !== 'string' ||
        !/^[0-9]+-[a-f0-9]{16}$/.test(manifest.backupId) || !Array.isArray(manifest.parts) ||
        manifest.parts.length < 1 || manifest.parts.length > 1024 ||
        !Number.isSafeInteger(manifest.totalBytes) || manifest.totalBytes < 1 || manifest.totalBytes > MAX_HF_BACKUP_BYTES ||
        typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256)) {
      throw new Error('Hugging Face backup manifest has invalid metadata');
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for (const part of manifest.parts) {
      const prefix = `${parsed.filePath}.parts/${manifest.backupId}/`;
      if (typeof part.path !== 'string' || !part.path.startsWith(prefix) || part.path.includes('..') ||
          !Number.isSafeInteger(part.bytes) || part.bytes < 1 || part.bytes > HF_PART_BYTES) {
        throw new Error('Hugging Face backup manifest contains an invalid part');
      }
      const encoded = await fetchHuggingFaceFile(target, part.path, token);
      if (!encoded) throw new Error(`Hugging Face backup is incomplete: missing ${part.path}`);
      const chunk = Buffer.from(encoded.toString('utf8'), 'base64');
      if (chunk.length !== part.bytes) throw new Error(`Hugging Face backup part has an invalid size: ${part.path}`);
      chunks.push(chunk); totalBytes += chunk.length;
    }
    if (totalBytes !== manifest.totalBytes) throw new Error('Hugging Face backup total size does not match its manifest');
    const payload = Buffer.concat(chunks);
    const digest = crypto.createHash('sha256').update(payload).digest('hex');
    if (digest !== manifest.sha256) throw new Error('Hugging Face backup checksum verification failed');
    return payload;
  }
  // Backward compatibility: old versions wrote one base64-text blob at target.
  const legacy = await fetchHuggingFaceFile(target, parsed.filePath, token);
  return legacy ? decodeHuggingFacePayload(legacy) : null;
}

/** Undo the base64 wrapper uploadToHuggingFace applies. Sniffed rather than
 *  assumed: a blob left behind by an older build is raw and starts with MAGIC,
 *  and a restore that silently base64-decoded it would turn a recoverable
 *  database into a corrupt one. */
function decodeHuggingFacePayload(raw: Buffer): Buffer {
  if (raw.subarray(0, MAGIC.length).equals(MAGIC)) return raw;
  return Buffer.from(raw.toString('utf8'), 'base64');
}

async function readTarget(target: string): Promise<Buffer | null> {
  if (isHttpTarget(target)) {
    if (parseHuggingFaceTarget(target)) return readHuggingFaceTarget(target);
    const headers: Record<string, string> = {};
    const token = process.env.FREEAPI_DB_BACKUP_TOKEN?.trim();
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(target, { method: 'GET', headers, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (res.status === 404 || res.status === 204) return null;
    if (!res.ok) throw new Error(`backup restore failed: HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  }

  if (!fs.existsSync(target)) return null;
  return fs.readFileSync(target);
}

async function writeTarget(target: string, payload: Buffer): Promise<void> {
  if (isHttpTarget(target)) {
    const token = process.env.FREEAPI_DB_BACKUP_TOKEN?.trim();
    const huggingFace = parseHuggingFaceTarget(target);
    if (huggingFace) {
      // Anonymous writes do not exist on HF; without a token every upload would
      // 401 on a schedule and only ever be noticed as an empty restore.
      if (!token) throw new Error('FREEAPI_DB_BACKUP_TOKEN is required to upload a backup to Hugging Face');
      await uploadHuggingFaceMultipart(target, huggingFace.commitUrl, huggingFace.filePath, payload, token);
      return;
    }

    const headers: Record<string, string> = { 'Content-Type': 'application/octet-stream' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(target, {
      method: 'PUT',
      headers,
      body: payload,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`backup upload failed: HTTP ${res.status}`);
    return;
  }

  fs.mkdirSync(path.dirname(path.resolve(target)), { recursive: true });
  // Encrypted, but not therefore safe to leave world-readable: the key is
  // FREEAPI_DB_BACKUP_KEY or ENCRYPTION_KEY, which on a normal install sits in a
  // .env file on the same host. The mode covers creation; restrictToOwner covers
  // the overwrite case, where an existing file keeps the mode it already had —
  // and covers Windows, where the mode argument is a no-op.
  fs.writeFileSync(target, payload, { mode: 0o600 });
  if (!restrictToOwner(target)) {
    console.warn(`[db-backup] could not restrict permissions on ${target} — it may be readable by other local accounts`);
  }
}

export async function restoreDbBackupIfNeeded(dbPath = getDefaultDbPath()): Promise<DbBackupResult> {
  const target = backupTarget();
  if (!target) return { ok: true, skipped: 'not configured' };
  if (dbPath === ':memory:') return { ok: true, target, skipped: 'memory database' };
  if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) return { ok: true, target, skipped: 'database already exists' };

  const payload = await readTarget(target);
  if (!payload || payload.length === 0) return { ok: true, target, skipped: 'no backup found' };

  let restored: Buffer;
  try {
    restored = gunzipSync(decryptBackup(payload));
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`could not restore SQLite backup from ${target}: ${detail}`);
  }

  fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  // This is the decrypted database — provider keys and the dashboard password
  // hash in the clear. connectDb hardens it too, but that is a later call and
  // sometimes a later process; the file must not be readable in between.
  fs.writeFileSync(dbPath, restored, { mode: 0o600 });
  if (!restrictToOwner(dbPath)) {
    console.warn(`[db-backup] could not restrict permissions on the restored database at ${dbPath}`);
  }
  console.log(`[db-backup] restored ${restored.length} bytes from ${target}`);
  return { ok: true, target, bytes: restored.length, restored: true };
}

let activeBackup: Promise<DbBackupResult> | null = null;

export function backupDbNow(db: Db, dbPath = getDefaultDbPath()): Promise<DbBackupResult> {
  if (activeBackup) return activeBackup;
  const task = performDbBackup(db, dbPath);
  const tracked = task.finally(() => { if (activeBackup === tracked) activeBackup = null; });
  activeBackup = tracked;
  return tracked;
}

async function performDbBackup(db: Db, dbPath: string): Promise<DbBackupResult> {
  const target = backupTarget();
  if (!target) return { ok: true, skipped: 'not configured' };
  if (dbPath === ':memory:') return { ok: true, target, skipped: 'memory database' };
  if (!fs.existsSync(dbPath)) return { ok: false, target, skipped: 'database file missing' };

  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch {
    // Best effort: reading the main DB still works for rollback-journal or quiet WAL DBs.
  }

  const plain = fs.readFileSync(dbPath);
  const payload = encryptBackup(gzipSync(plain));
  await writeTarget(target, payload);
  console.log(`[db-backup] uploaded ${plain.length} bytes to ${target}`);
  return { ok: true, target, bytes: plain.length };
}

export function startDbBackupPump(db: Db, scheduler: Scheduler, dbPath = getDefaultDbPath()): (() => void) | null {
  if (!backupTarget()) return null;
  const run = async () => {
    try { await backupDbNow(db, dbPath); }
    catch (err) { console.warn(`[db-backup] ${err instanceof Error ? err.message : err}`); }
  };
  void run();
  return scheduler.every(backupIntervalMs(), run);
}
