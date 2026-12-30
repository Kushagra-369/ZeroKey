/**
 * End-to-end Backend + REAL Python BiometricService integration tests for ZeroKey Layer 5.
 *
 * NOTE: Spawns a temporary local FastAPI BiometricService using synthetic distinct
 * eye/palm/signature samples. Verifies real Daugman Log-Gabor IrisCode, real CompCode
 * palmprint, real multivariate DTW, AES-256-GCM AAD binding, challenge binding, replay
 * protection, lockout, legacy quarantine, and final-login gates.
 * Does NOT constitute a real-world multi-subject FAR/FRR accuracy benchmark.
 */

import assert from "node:assert/strict";
import { spawn, execFileSync, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { resolve } from "node:path";
import type { Request, Response } from "express";

const BIO_PORT = 18091;
const BIO_KEY = randomBytes(24).toString("base64url");

process.env.LAYER5_ENCRYPTION_KEY = randomBytes(32).toString("base64");
process.env.LAYER4_METHOD = "totp";
process.env.BIOMETRIC_SERVICE_URL = `http://127.0.0.1:${BIO_PORT}`;
process.env.BIOMETRIC_SERVICE_KEY = BIO_KEY;

import { db } from "../src/database/connection";
import { Layer5Controller } from "../src/controller/layer5.controller";
import { EnrollmentController } from "../src/controller/enrollment.controller";
import { ApprovalModel } from "../src/models/approval.model";
import { LAYER5_ALGORITHMS, LAYER5_COMPONENTS, type Layer5Component } from "../src/models/layer5.model";

const laptopKeys = generateKeyPairSync("ed25519");
const laptopPubPem = laptopKeys.publicKey.export({ type: "spki", format: "pem" }).toString();

const USER_ID = randomUUID();
const OTHER_USER_ID = randomUUID();
const LAPTOP_ID = randomUUID();
const PHONE_ID = randomUUID();
const CHALLENGE_ID = randomUUID();
const APPROVAL_ID = randomUUID();

interface CredRow {
  id: string;
  user_id: string;
  component: string;
  encrypted_template: Buffer;
  encryption_nonce: Buffer;
  encryption_tag: Buffer;
  encryption_key_version: string;
  modality_type: string;
  is_experimental: boolean;
  is_legacy: boolean;
  is_authoritative: boolean;
  validation_status: string;
  feature_version: string;
  algorithm_version: string | null;
  aad_version: string | null;
  quality_score: number | null;
  has_real_pressure: boolean;
  sample_count: number;
  status: string;
}

interface VerifyRow {
  id: string;
  user_id: string;
  device_id: string;
  approval_id: string;
  challenge_id: string | null;
  component: string;
  challenge_hash: Buffer | null;
  challenge_prompt: string | null;
  attempt_count: number;
  max_attempts: number;
  verification_method: string | null;
  is_authoritative: boolean;
  liveness_status: string | null;
  quality_score: number | null;
  status: "pending" | "verified" | "failed" | "expired" | "locked";
  expires_at: Date;
  verified_at: Date | null;
  consumed_at: Date | null;
  locked_at: Date | null;
}

const state = {
  credentials: new Map<string, CredRow>(),
  verifications: new Map<string, VerifyRow>(),
  usedHashes: new Set<string>(),
  approval: {
    id: APPROVAL_ID,
    challenge_id: CHALLENGE_ID,
    user_id: USER_ID,
    device_id: LAPTOP_ID,
    approver_device_id: PHONE_ID,
    approval_status: "approved",
    device_verified_at: new Date(),
    layer2_verified_at: new Date(),
    consumed_at: null as Date | null,
    expires_at: new Date(Date.now() + 10 * 60_000),
    final_challenge_hash: null as Buffer | null,
    final_challenge_expires_at: null as Date | null,
    layer4_verified: true,
    layer4_consumed: true,
  },
  authEvents: [] as { event_type: string; result: string; details: Record<string, unknown> }[],
};

function resetState() {
  state.credentials.clear();
  state.verifications.clear();
  state.usedHashes.clear();
  state.authEvents.length = 0;
  state.approval.consumed_at = null;
  state.approval.expires_at = new Date(Date.now() + 10 * 60_000);
  state.approval.final_challenge_hash = null;
  state.approval.final_challenge_expires_at = null;
  state.approval.layer4_verified = true;
  state.approval.layer4_consumed = true;
}

function handleQuery(rawSql: string, params: any[] = []): { rows: any[]; rowCount: number } {
  const sql = rawSql.replace(/\s+/g, " ").trim();
  if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") {
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("INSERT INTO auth_events")) {
    state.authEvents.push({
      event_type: params[2],
      result: params[3],
      details: typeof params[4] === "string" ? JSON.parse(params[4]) : {},
    });
    return { rows: [{ id: randomUUID() }], rowCount: 1 };
  }

  if (sql.startsWith("INSERT INTO layer5_credentials")) {
    const [
      userId,
      component,
      enc,
      nonce,
      tag,
      keyVer,
      modality,
      validationStatus,
      algoVer,
      aadVer,
      qualityScore,
      hasRealPressure,
      sampleCount,
    ] = params;
    state.credentials.set(`${userId}:${component}`, {
      id: randomUUID(),
      user_id: userId,
      component,
      encrypted_template: enc,
      encryption_nonce: nonce,
      encryption_tag: tag,
      encryption_key_version: keyVer,
      modality_type: modality,
      is_experimental: true,
      is_legacy: false,
      is_authoritative: true,
      validation_status: validationStatus,
      feature_version: "v2",
      algorithm_version: algoVer,
      aad_version: aadVer,
      quality_score: qualityScore,
      has_real_pressure: hasRealPressure,
      sample_count: sampleCount,
      status: "active",
    });
    return { rows: [], rowCount: 1 };
  }

  if (sql.startsWith("INSERT INTO layer5_used_sample_hashes")) {
    const [userId, component, hash] = params;
    state.usedHashes.add(`${userId}:${component}:${hash}`);
    return { rows: [], rowCount: 1 };
  }

  if (sql.includes("FROM layer5_used_sample_hashes")) {
    const [userId, component] = params;
    const prefix = `${userId}:${component}:`;
    const rows = [...state.usedHashes]
      .filter((k) => k.startsWith(prefix))
      .map((k) => ({ sample_sha256: k.slice(prefix.length) }));
    return { rows, rowCount: rows.length };
  }

  if (sql.startsWith("SELECT component, algorithm_version, is_legacy, is_authoritative FROM layer5_credentials")) {
    const userId = params[0];
    const rows = [...state.credentials.values()].filter(
      (c) => c.user_id === userId && c.status === "active" && !c.is_legacy && c.is_authoritative
    );
    return { rows, rowCount: rows.length };
  }

  if (sql.includes("SELECT id, user_id, component, encrypted_template")) {
    const [userId, component, algoVer] = params;
    const c = state.credentials.get(`${userId}:${component}`);
    if (c && c.status === "active" && !c.is_legacy && c.is_authoritative && c.algorithm_version === algoVer) {
      return { rows: [{ ...c }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes("SELECT COUNT(DISTINCT component)::int AS cnt FROM layer5_credentials")) {
    const [userId, allowed] = params;
    const count = new Set(
      [...state.credentials.values()]
        .filter(
          (c) =>
            c.user_id === userId &&
            c.status === "active" &&
            !c.is_legacy &&
            c.is_authoritative &&
            allowed.includes(c.component)
        )
        .map((c) => c.component)
    ).size;
    return { rows: [{ cnt: count }], rowCount: 1 };
  }

  if (sql.includes("SELECT COUNT(*)::int AS cnt FROM devices")) {
    return { rows: [{ cnt: 1 }], rowCount: 1 };
  }
  if (sql.includes("SELECT user_id FROM totp_credentials")) {
    return { rows: [{ user_id: params[0] }], rowCount: 1 };
  }
  if (sql.startsWith("UPDATE users SET enrollment_completed_at")) {
    return { rows: [], rowCount: 1 };
  }
  if (sql.startsWith("SELECT a.id FROM device_approvals a")) {
    const [approvalId, challengeId, userId, deviceId] = params;
    if (
      approvalId === state.approval.id &&
      challengeId === state.approval.challenge_id &&
      userId === state.approval.user_id &&
      deviceId === state.approval.device_id &&
      state.approval.layer4_verified &&
      !state.approval.consumed_at
    ) {
      return { rows: [{ id: approvalId }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  // ApprovalModel.issueFinalChallenge & completeFinalLogin strict 5-factor check (must precede generic FROM totp_login_verifications)
  const all5Ok = () => {
    const a = state.approval;
    if (a.consumed_at || !a.layer4_verified || !a.layer4_consumed) return false;
    for (const comp of LAYER5_COMPONENTS) {
      const c = state.credentials.get(`${a.user_id}:${comp}`);
      const v = state.verifications.get(`${a.id}:${comp}`);
      if (!c || c.status !== "active" || c.is_legacy || !c.is_authoritative) return false;
      if (
        !v ||
        v.challenge_id !== a.challenge_id ||
        v.user_id !== a.user_id ||
        v.device_id !== a.device_id ||
        !v.is_authoritative ||
        v.status !== "verified" ||
        !v.verified_at ||
        v.consumed_at ||
        v.expires_at.getTime() <= Date.now()
      ) {
        return false;
      }
    }
    return true;
  };

  if (sql.startsWith("UPDATE device_approvals a SET final_challenge_hash = $2")) {
    if (params[0] !== state.approval.id || !all5Ok()) return { rows: [], rowCount: 0 };
    state.approval.final_challenge_hash = params[1];
    state.approval.final_challenge_expires_at = new Date(Date.now() + 120_000);
    return { rows: [{ id: state.approval.id, final_challenge_expires_at: state.approval.final_challenge_expires_at }], rowCount: 1 };
  }

  if (sql.includes("SELECT a.id AS approval_id") && sql.includes("FOR UPDATE OF a, c")) {
    if (
      params[0] !== state.approval.id ||
      !state.approval.final_challenge_hash ||
      !state.approval.final_challenge_expires_at ||
      state.approval.final_challenge_expires_at.getTime() <= Date.now() ||
      !all5Ok()
    ) {
      return { rows: [], rowCount: 0 };
    }
    return {
      rows: [
        {
          approval_id: state.approval.id,
          challenge_id: state.approval.challenge_id,
          user_id: state.approval.user_id,
          requesting_device_id: state.approval.device_id,
          final_challenge_hash: state.approval.final_challenge_hash,
          device_public_key: laptopPubPem,
        },
      ],
      rowCount: 1,
    };
  }

  if (sql.includes("FROM totp_login_verifications")) {
    const [approvalId, userId, deviceId] = params;
    if (
      approvalId === state.approval.id &&
      userId === state.approval.user_id &&
      deviceId === state.approval.device_id &&
      state.approval.layer4_verified
    ) {
      return { rows: [{ id: randomUUID() }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes("SELECT a.id AS approval_id, c.id AS challenge_id FROM device_approvals a")) {
    const [approvalId, userId, deviceId] = params;
    if (
      approvalId === state.approval.id &&
      userId === state.approval.user_id &&
      deviceId === state.approval.device_id &&
      state.approval.approval_status === "approved" &&
      !state.approval.consumed_at &&
      state.approval.expires_at.getTime() > Date.now()
    ) {
      return { rows: [{ approval_id: state.approval.id, challenge_id: state.approval.challenge_id }], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes("FROM layer5_login_verifications") && sql.includes("FOR UPDATE")) {
    const [approvalId, component] = params;
    const row = state.verifications.get(`${approvalId}:${component}`);
    return row ? { rows: [{ ...row }], rowCount: 1 } : { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("INSERT INTO layer5_login_verifications")) {
    const [userId, deviceId, approvalId, challengeId, component, hash, prompt, maxAttempts, method, ttl] = params;
    const row: VerifyRow = {
      id: randomUUID(),
      user_id: userId,
      device_id: deviceId,
      approval_id: approvalId,
      challenge_id: challengeId,
      component,
      challenge_hash: hash,
      challenge_prompt: prompt,
      attempt_count: 0,
      max_attempts: maxAttempts,
      verification_method: method,
      is_authoritative: true,
      liveness_status: null,
      quality_score: null,
      status: "pending",
      expires_at: new Date(Date.now() + ttl * 1000),
      verified_at: null,
      consumed_at: null,
      locked_at: null,
    };
    state.verifications.set(`${approvalId}:${component}`, row);
    return {
      rows: [{ id: row.id, component, challenge_prompt: prompt, expires_at: row.expires_at, attempt_count: 0, max_attempts: maxAttempts }],
      rowCount: 1,
    };
  }

  if (sql.startsWith("UPDATE layer5_login_verifications SET challenge_hash = $2")) {
    const [id, hash, prompt, challengeId, method, ttl] = params;
    for (const row of state.verifications.values()) {
      if (row.id === id) {
        if (!["pending", "failed", "expired"].includes(row.status) || row.consumed_at || row.attempt_count >= row.max_attempts) {
          return { rows: [], rowCount: 0 };
        }
        row.challenge_hash = hash;
        row.challenge_prompt = prompt;
        row.challenge_id = challengeId;
        row.verification_method = method;
        row.is_authoritative = true;
        row.status = "pending";
        row.expires_at = new Date(Date.now() + ttl * 1000);
        return {
          rows: [{ id: row.id, component: row.component, challenge_prompt: prompt, expires_at: row.expires_at, attempt_count: row.attempt_count, max_attempts: row.max_attempts }],
          rowCount: 1,
        };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("UPDATE layer5_login_verifications SET attempt_count = attempt_count + 1")) {
    const id = params[0];
    for (const row of state.verifications.values()) {
      if (row.id === id && row.status !== "verified" && !row.consumed_at) {
        row.attempt_count += 1;
        if (row.attempt_count >= row.max_attempts) {
          row.status = "locked";
          row.locked_at = new Date();
        }
        return { rows: [{ attempt_count: row.attempt_count, max_attempts: row.max_attempts, status: row.status }], rowCount: 1 };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("UPDATE layer5_login_verifications SET status = 'expired'")) {
    for (const row of state.verifications.values()) {
      if (row.id === params[0]) {
        row.status = "expired";
        return { rows: [], rowCount: 1 };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.startsWith("UPDATE layer5_login_verifications SET status = 'verified'")) {
    const [id, method, liveness, quality] = params;
    for (const row of state.verifications.values()) {
      if (row.id === id && row.status === "pending" && !row.consumed_at && row.expires_at.getTime() > Date.now()) {
        row.status = "verified";
        row.attempt_count += 1;
        row.verification_method = method;
        row.liveness_status = liveness;
        row.quality_score = quality;
        row.is_authoritative = true;
        row.verified_at = new Date();
        return { rows: [{ id }], rowCount: 1 };
      }
    }
    return { rows: [], rowCount: 0 };
  }

  if (sql.includes("SELECT component, status, is_authoritative")) {
    const approvalId = params[0];
    const rows = [...state.verifications.values()]
      .filter((v) => v.approval_id === approvalId && !v.consumed_at)
      .map((v) => ({
        component: v.component,
        status: v.status,
        is_authoritative: v.is_authoritative,
        is_expired: v.expires_at.getTime() <= Date.now(),
      }));
    return { rows, rowCount: rows.length };
  }

  if (sql.startsWith("UPDATE auth_challenges SET consumed_at = NOW()")) {
    state.approval.consumed_at = new Date();
    return { rows: [{ id: state.approval.challenge_id }], rowCount: 1 };
  }
  if (sql.startsWith("INSERT INTO auth_sessions")) {
    return { rows: [{ id: randomUUID(), expires_at: new Date(Date.now() + 12 * 3600_000) }], rowCount: 1 };
  }
  if (sql.startsWith("UPDATE layer5_login_verifications SET consumed_at = NOW()")) {
    for (const v of state.verifications.values()) {
      if (v.approval_id === params[0] && !v.consumed_at) v.consumed_at = new Date();
    }
    return { rows: [], rowCount: 5 };
  }
  if (sql.startsWith("UPDATE enrollment_tokens SET consumed_at = NOW()")) {
    return { rows: [], rowCount: 0 };
  }
  if (sql.startsWith("UPDATE device_approvals SET final_challenge_hash = NULL")) {
    state.approval.final_challenge_hash = null;
    state.approval.final_challenge_expires_at = null;
    return { rows: [], rowCount: 1 };
  }

  throw new Error(`Unhandled mock SQL: ${sql}`);
}

(db as any).query = async (sql: string, params?: any[]) => handleQuery(sql, params);
(db as any).connect = async () => ({
  query: async (sql: string, params?: any[]) => handleQuery(sql, params),
  release: () => undefined,
});

function mockRes() {
  const out = { status: 200, body: null as any };
  const res = {
    locals: {} as Record<string, any>,
    status(c: number) {
      out.status = c;
      return res;
    },
    json(p: any) {
      out.body = p;
      return res;
    },
  };
  return { res: res as unknown as Response, out };
}

function mockReq(params: Record<string, string>, body: any): Request {
  return { params, body } as unknown as Request;
}

// Generate realistic synthetic biometric payloads via Python BiometricService helpers
interface FixtureSet {
  alice: {
    left_eye_enroll: string[];
    left_eye_live: string[];
    right_eye_enroll: string[];
    right_eye_live: string[];
    left_palm_enroll: string[];
    left_palm_live: string[];
    right_palm_enroll: string[];
    right_palm_live: string[];
    sig_enroll: any[];
    sig_live: any;
  };
  bob: {
    left_eye_live: string[];
    right_eye_live: string[];
    left_palm_live: string[];
    right_palm_live: string[];
    sig_live: any;
  };
  blank: string;
}

function generateFixtures(): FixtureSet {
  const bioDir = resolve(__dirname, "../../BiometricService");
  const script = `
import json, sys
sys.path.insert(0, ".")
sys.path.insert(0, "tests")
import numpy as np
from test_biometrics import _make_synthetic_eye, _make_synthetic_palm, _make_signature_pattern, _encode_png

skin = (195, 155, 130)
out = {
  "alice": {
    "left_eye_enroll": [_encode_png(_make_synthetic_eye(101, noise=3.0)), _encode_png(_make_synthetic_eye(101, shift_x=1, noise=3.2)), _encode_png(_make_synthetic_eye(101, shift_y=1, noise=3.4))],
    "left_eye_live": [_encode_png(_make_synthetic_eye(101, shift_x=0, noise=4.0)), _encode_png(_make_synthetic_eye(101, shift_x=1, noise=4.2)), _encode_png(_make_synthetic_eye(101, shift_x=2, noise=4.5))],
    "right_eye_enroll": [_encode_png(_make_synthetic_eye(202, noise=3.0)), _encode_png(_make_synthetic_eye(202, shift_x=1, noise=3.2)), _encode_png(_make_synthetic_eye(202, shift_y=1, noise=3.4))],
    "right_eye_live": [_encode_png(_make_synthetic_eye(202, shift_x=0, noise=4.0)), _encode_png(_make_synthetic_eye(202, shift_x=1, noise=4.2)), _encode_png(_make_synthetic_eye(202, shift_x=2, noise=4.5))],
    "left_palm_enroll": [_encode_png(_make_synthetic_palm(11, skin_rgb=skin, noise=2.0)), _encode_png(_make_synthetic_palm(11, skin_rgb=skin, shift_x=2, noise=2.2)), _encode_png(_make_synthetic_palm(11, skin_rgb=skin, shift_y=2, noise=2.4))],
    "left_palm_live": [_encode_png(_make_synthetic_palm(11, skin_rgb=skin, shift_x=0, noise=3.0)), _encode_png(_make_synthetic_palm(11, skin_rgb=skin, shift_x=2, noise=3.2)), _encode_png(_make_synthetic_palm(11, skin_rgb=skin, shift_x=3, noise=3.4))],
    "right_palm_enroll": [_encode_png(_make_synthetic_palm(22, skin_rgb=skin, noise=2.0)), _encode_png(_make_synthetic_palm(22, skin_rgb=skin, shift_x=2, noise=2.2)), _encode_png(_make_synthetic_palm(22, skin_rgb=skin, shift_y=2, noise=2.4))],
    "right_palm_live": [_encode_png(_make_synthetic_palm(22, skin_rgb=skin, shift_x=0, noise=3.0)), _encode_png(_make_synthetic_palm(22, skin_rgb=skin, shift_x=2, noise=3.2)), _encode_png(_make_synthetic_palm(22, skin_rgb=skin, shift_x=3, noise=3.4))],
    "sig_enroll": [_make_signature_pattern("alice", jitter=0.6, seed=1), _make_signature_pattern("alice", jitter=0.6, seed=2), _make_signature_pattern("alice", jitter=0.6, seed=3)],
    "sig_live": _make_signature_pattern("alice", jitter=1.1, seed=99),
  },
  "bob": {
    "left_eye_live": [_encode_png(_make_synthetic_eye(701, shift_x=0, noise=3.0)), _encode_png(_make_synthetic_eye(701, shift_x=1, noise=3.2)), _encode_png(_make_synthetic_eye(701, shift_x=2, noise=3.4))],
    "right_eye_live": [_encode_png(_make_synthetic_eye(802, shift_x=0, noise=3.0)), _encode_png(_make_synthetic_eye(802, shift_x=1, noise=3.2)), _encode_png(_make_synthetic_eye(802, shift_x=2, noise=3.4))],
    "left_palm_live": [_encode_png(_make_synthetic_palm(711, skin_rgb=skin, shift_x=0, noise=2.0)), _encode_png(_make_synthetic_palm(711, skin_rgb=skin, shift_x=2, noise=2.2)), _encode_png(_make_synthetic_palm(711, skin_rgb=skin, shift_x=3, noise=2.4))],
    "right_palm_live": [_encode_png(_make_synthetic_palm(822, skin_rgb=skin, shift_x=0, noise=2.0)), _encode_png(_make_synthetic_palm(822, skin_rgb=skin, shift_x=2, noise=2.2)), _encode_png(_make_synthetic_palm(822, skin_rgb=skin, shift_x=3, noise=2.4))],
    "sig_live": _make_signature_pattern("bob", jitter=0.5, seed=77),
  },
  "blank": _encode_png(np.full((160, 160, 3), 128, dtype=np.uint8)),
}
print(json.dumps(out))
`;
  const raw = execFileSync("python3", ["-c", script], {
    cwd: bioDir,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(raw) as FixtureSet;
}

async function startBioService(): Promise<ChildProcess> {
  const bioDir = resolve(__dirname, "../../BiometricService");
  const proc = spawn("python3", ["-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", String(BIO_PORT)], {
    cwd: bioDir,
    env: { ...process.env, BIOMETRIC_SERVICE_KEY: BIO_KEY },
    stdio: "ignore",
  });
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${BIO_PORT}/health`);
      if (r.ok) return proc;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  proc.kill();
  throw new Error("BiometricService failed to start in time.");
}

async function enrollAll5(fx: FixtureSet) {
  const items: [Layer5Component, any][] = [
    ["left_eye", { images: fx.alice.left_eye_enroll }],
    ["right_eye", { images: fx.alice.right_eye_enroll }],
    ["left_palm", { images: fx.alice.left_palm_enroll, handedness: "left" }],
    ["right_palm", { images: fx.alice.right_palm_enroll, handedness: "right" }],
    ["signature", { samples: fx.alice.sig_enroll }],
  ];
  for (const [comp, body] of items) {
    const r = mockRes();
    r.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "enrollment_flow" };
    await Layer5Controller.enroll(mockReq({ component: comp }, body), r.res);
    assert.equal(r.out.status, 200, `Enroll ${comp} failed: ${JSON.stringify(r.out.body)}`);
    assert.equal(r.out.body.data.enrolled, true);
  }
}

async function issueChallenge(comp: Layer5Component): Promise<string> {
  const r = mockRes();
  r.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "login_flow", approvalId: APPROVAL_ID, challengeId: CHALLENGE_ID };
  await Layer5Controller.createLoginChallenge(mockReq({ approvalId: APPROVAL_ID, component: comp }, {}), r.res);
  assert.equal(r.out.status, 200, `Challenge ${comp} failed: ${JSON.stringify(r.out.body)}`);
  return r.out.body.data.challenge;
}

async function verifyFactor(comp: Layer5Component, challenge: string, payload: any, userId = USER_ID) {
  const r = mockRes();
  r.res.locals.flowAuth = { userId, deviceId: LAPTOP_ID, purpose: "login_flow", approvalId: APPROVAL_ID, challengeId: CHALLENGE_ID };
  await Layer5Controller.verifyLogin(
    mockReq({ approvalId: APPROVAL_ID, component: comp }, { challenge, ...payload }),
    r.res
  );
  return r;
}

async function main() {
  const fx = generateFixtures();
  const proc = await startBioService();
  const results: string[] = [];

  async function run(name: string, fn: () => Promise<void>) {
    resetState();
    await fn();
    results.push(`PASS: ${name}`);
  }

  try {
    await run("Correct enrolled person accepted across all 5 factors + final login succeeds", async () => {
      await enrollAll5(fx);
      const payloads: [Layer5Component, any][] = [
        ["left_eye", { images: fx.alice.left_eye_live }],
        ["right_eye", { images: fx.alice.right_eye_live }],
        ["left_palm", { images: fx.alice.left_palm_live, handedness: "left" }],
        ["right_palm", { images: fx.alice.right_palm_live, handedness: "right" }],
        ["signature", { strokes: fx.alice.sig_live }],
      ];
      for (const [comp, p] of payloads) {
        const ch = await issueChallenge(comp);
        const r = await verifyFactor(comp, ch, p);
        assert.equal(r.out.status, 200, `${comp} genuine failed: ${JSON.stringify(r.out.body)}`);
        assert.equal(r.out.body.verified, true);
        // Never leak scores/distances/templates
        assert.equal(r.out.body.score, undefined);
        assert.equal(r.out.body.diagnostics, undefined);
        assert.equal(r.out.body.template, undefined);
      }

      const finalCh = await ApprovalModel.issueFinalChallenge(APPROVAL_ID);
      assert.ok(finalCh);
      const finalMsg = JSON.stringify([
        "ZEROKey-FINAL-LOGIN-v1",
        APPROVAL_ID,
        CHALLENGE_ID,
        USER_ID,
        LAPTOP_ID,
        finalCh.challenge,
        "login",
        "confirm",
      ]);
      const sig = sign(null, Buffer.from(finalMsg, "utf8"), laptopKeys.privateKey);
      const session = await ApprovalModel.completeFinalLogin(APPROVAL_ID, finalCh.challenge, sig);
      assert.ok(session && session.token.length === 43);
    });

    await run("Different person's left eye, right eye, left palm, right palm, and signature rejected", async () => {
      await enrollAll5(fx);
      const impostors: [Layer5Component, any][] = [
        ["left_eye", { images: fx.bob.left_eye_live }],
        ["right_eye", { images: fx.bob.right_eye_live }],
        ["left_palm", { images: fx.bob.left_palm_live, handedness: "left" }],
        ["right_palm", { images: fx.bob.right_palm_live, handedness: "right" }],
        ["signature", { strokes: fx.bob.sig_live }],
      ];
      for (const [comp, p] of impostors) {
        const ch = await issueChallenge(comp);
        const r = await verifyFactor(comp, ch, p);
        assert.equal(r.out.status, 401, `Impostor ${comp} must be rejected: ${JSON.stringify(r.out.body)}`);
        assert.equal(r.out.body.verified, false);
        assert.equal(r.out.body.score, undefined);
        assert.equal(r.out.body.diagnostics, undefined);
      }
      assert.equal(await ApprovalModel.issueFinalChallenge(APPROVAL_ID), null);
    });

    await run("Left/right eye and left/right palm substitution rejected", async () => {
      await enrollAll5(fx);
      const chEye = await issueChallenge("left_eye");
      const rEyeSwap = await verifyFactor("left_eye", chEye, { images: fx.alice.right_eye_live });
      assert.equal(rEyeSwap.out.status, 401);

      const chPalm = await issueChallenge("left_palm");
      // Explicit chirality mismatch
      const rPalmChir = await verifyFactor("left_palm", chPalm, { images: fx.alice.right_palm_live, handedness: "right" });
      assert.equal(rPalmChir.out.status, 400);
      // Even if attacker lies about handedness, CompCode orientation rejects the right palm!
      const rPalmLie = await verifyFactor("left_palm", chPalm, { images: fx.alice.right_palm_live, handedness: "left" });
      assert.equal(rPalmLie.out.status, 401);
    });

    await run("Replay attempts (challenge replay, enrollment frame replay, signature replay) rejected", async () => {
      await enrollAll5(fx);
      // Static identical photo spoof rejected
      const chSpoof = await issueChallenge("left_eye");
      const rSpoof = await verifyFactor("left_eye", chSpoof, { images: [fx.alice.left_eye_live[0], fx.alice.left_eye_live[0]] });
      assert.equal(rSpoof.out.status, 401);

      // Replayed enrollment eye frame rejected
      const rFrameRep = await verifyFactor("left_eye", chSpoof, { images: [fx.alice.left_eye_enroll[0], fx.alice.left_eye_live[1]] });
      assert.equal(rFrameRep.out.status, 401);

      // Replayed enrollment signature rejected
      const chSig = await issueChallenge("signature");
      const rSigRep = await verifyFactor("signature", chSig, { strokes: fx.alice.sig_enroll[0] });
      assert.equal(rSigRep.out.status, 401);

      // Genuine verify succeeds, second submit with same challenge returns 409
      const ok = await verifyFactor("signature", chSig, { strokes: fx.alice.sig_live });
      assert.equal(ok.out.status, 200);
      const replay = await verifyFactor("signature", chSig, { strokes: fx.alice.sig_live });
      assert.equal(replay.out.status, 409);
    });

    await run("Incorrect user ID & cross-user AES-256-GCM AAD template copy rejected", async () => {
      await enrollAll5(fx);
      // Wrong user ID rejected
      const ch = await issueChallenge("left_eye");
      const wrongUser = await verifyFactor("left_eye", ch, { images: fx.alice.left_eye_live }, OTHER_USER_ID);
      assert.equal(wrongUser.out.status, 403);

      // Simulate DB attacker copying Alice's encrypted right_eye template onto left_eye slot
      const rightTpl = state.credentials.get(`${USER_ID}:right_eye`)!;
      state.credentials.set(`${USER_ID}:left_eye`, { ...rightTpl, component: "left_eye" });
      const tampered = await verifyFactor("left_eye", ch, { images: fx.alice.left_eye_live });
      assert.equal(tampered.out.status, 500, "AES-256-GCM AAD mismatch must fail closed");
    });

    await run("Poor-quality blank images rejected during enrollment", async () => {
      const r = mockRes();
      r.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "enrollment_flow" };
      await Layer5Controller.enroll(
        mockReq({ component: "left_palm" }, { images: [fx.blank, fx.blank, fx.blank], handedness: "left" }),
        r.res
      );
      assert.equal(r.out.status, 400);
    });

    await run("Missing enrollment & legacy weak credentials rejected (fail closed)", async () => {
      // Missing enrollment blocks challenge
      const miss = mockRes();
      miss.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "login_flow", approvalId: APPROVAL_ID, challengeId: CHALLENGE_ID };
      await Layer5Controller.createLoginChallenge(mockReq({ approvalId: APPROVAL_ID, component: "left_eye" }, {}), miss.res);
      assert.equal(miss.out.status, 404);

      // Legacy component names rejected
      for (const legacy of ["both_eyes_iris", "normal_signature", "custom_dynamic_pattern"]) {
        const le = mockRes();
        le.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "enrollment_flow" };
        await Layer5Controller.enroll(mockReq({ component: legacy }, { samples: [] }), le.res);
        assert.equal(le.out.status, 403);
      }

      // Legacy row marked is_legacy=true does NOT satisfy signup completion or final login
      for (const comp of LAYER5_COMPONENTS) {
        state.credentials.set(`${USER_ID}:${comp}`, {
          id: randomUUID(),
          user_id: USER_ID,
          component: comp,
          encrypted_template: Buffer.alloc(1),
          encryption_nonce: Buffer.alloc(12),
          encryption_tag: Buffer.alloc(16),
          encryption_key_version: "v1",
          modality_type: "legacy",
          is_experimental: true,
          is_legacy: true,
          is_authoritative: false,
          validation_status: "legacy_disabled",
          feature_version: "v1",
          algorithm_version: null,
          aad_version: null,
          quality_score: null,
          has_real_pressure: false,
          sample_count: 1,
          status: "active",
        });
      }
      const signup = mockRes();
      signup.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "enrollment_flow", tokenId: randomUUID() };
      await EnrollmentController.completeSignup(mockReq({}, {}), signup.res);
      assert.equal(signup.out.status, 409);
      assert.equal(await ApprovalModel.issueFinalChallenge(APPROVAL_ID), null);
    });

    await run("Attempt limit lockout blocks brute-force & refresh", async () => {
      await enrollAll5(fx);
      const ch = await issueChallenge("signature");
      for (let i = 0; i < 4; i++) {
        const r = await verifyFactor("signature", ch, { strokes: fx.bob.sig_live });
        assert.equal(r.out.status, 401);
      }
      const fifth = await verifyFactor("signature", ch, { strokes: fx.bob.sig_live });
      assert.equal(fifth.out.status, 429);

      const refresh = mockRes();
      refresh.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "login_flow", approvalId: APPROVAL_ID, challengeId: CHALLENGE_ID };
      await Layer5Controller.createLoginChallenge(mockReq({ approvalId: APPROVAL_ID, component: "signature" }, {}), refresh.res);
      assert.equal(refresh.out.status, 429);
    });

    await run("BiometricService unavailable fails closed (HTTP 503, no weak fallback)", async () => {
      const savedUrl = process.env.BIOMETRIC_SERVICE_URL;
      process.env.BIOMETRIC_SERVICE_URL = "http://127.0.0.1:19999";
      try {
        const r = mockRes();
        r.res.locals.flowAuth = { userId: USER_ID, deviceId: LAPTOP_ID, purpose: "enrollment_flow" };
        await Layer5Controller.enroll(mockReq({ component: "left_eye" }, { images: fx.alice.left_eye_enroll }), r.res);
        assert.equal(r.out.status, 503);
      } finally {
        process.env.BIOMETRIC_SERVICE_URL = savedUrl;
      }
    });

    console.log(results.join("\n"));
    console.log(`\nTotal: ${results.length} passed, 0 failed.`);
  } finally {
    proc.kill("SIGTERM");
  }
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  process.exit(1);
});
