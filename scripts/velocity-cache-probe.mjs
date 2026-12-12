import { createHash } from "node:crypto";
import { createClient } from "@redis/client";

const hour = 3_600_000_000;
const maxSequence = 50_000;
const maxTime = Number.MAX_SAFE_INTEGER - hour;
const digest = (value) => createHash("sha256").update(value).digest("hex");

export function identityFor(scope, customerRef) {
  return [
    scope.tenant_id,
    scope.session_id,
    scope.generation,
    scope.integration_id,
    digest(customerRef),
  ];
}

function part(value, width) {
  return String(value).padStart(width, "0");
}

export function encodeOccurrence({ accepted_us, accepted_seq, assessment_id }) {
  const time = Number(accepted_us);
  const sequence = Number(accepted_seq);
  if (
    !/^\d+$/.test(String(accepted_us)) ||
    !/^\d+$/.test(String(accepted_seq)) ||
    !Number.isSafeInteger(time) ||
    time < hour ||
    time > maxTime ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1 ||
    sequence > maxSequence ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(assessment_id)
  )
    return undefined;
  return part(time, 16) + ":" + part(sequence, 5) + ":" + assessment_id;
}

const redisHelpers = `
  local key = KEYS[1]
  local hour = ${hour}
  local function time(member)
    return tonumber(string.sub(member, 1, 16))
  end
  local function sequence(member)
    return tonumber(string.sub(member, 18, 22))
  end
  local function head()
    local newest = redis.call("ZRANGE", key, -1, -1)[1]
    if newest and sequence(newest) == redis.call("ZCARD", key) then return newest end
  end
  local function lower(cutoff)
    -- A discrete microsecond at the excluded bound is followed by the first allowed microsecond.
    return string.format("%016.0f:", cutoff - hour + 1)
  end
`;

const append =
  redisHelpers +
  `
  local member = ARGV[1]
  local newest = head()
  if newest then
    if redis.call("ZSCORE", key, member) then return "duplicate" end
    if sequence(member) <= sequence(newest) or time(member) < time(newest) then
      return "conflict"
    end
    if sequence(member) ~= sequence(newest) + 1 then return "gap" end
  else
    if redis.call("EXISTS", key) == 1 then return "incomplete" end
    if sequence(member) ~= 1 then return "gap" end
  end
  redis.call("ZADD", key, 0, member)
  redis.call("EXPIRE", key, 7200)
  return "applied"
`;

const historical =
  redisHelpers +
  `
  local cutoff = ARGV[1]
  if not head() or not redis.call("ZSCORE", key, cutoff) then return false end
  return redis.call("ZLEXCOUNT", key, "[" .. lower(time(cutoff)), "[" .. cutoff)
`;

const prefetch =
  redisHelpers +
  `
  local newest = head()
  if not newest then return false end
  local cutoff = math.max(time(newest), tonumber(ARGV[1]))
  local bound = lower(cutoff)
  local firstIncluded = redis.call("ZRANGE", key, "[" .. bound, "+", "BYLEX", "LIMIT", 0, 1)[1]
  local lastExcluded = redis.call("ZRANGE", key, "(" .. bound, "-", "BYLEX", "REV", "LIMIT", 0, 1)[1]
  local from = time(newest)
  if lastExcluded then from = math.max(from, time(lastExcluded) + hour) end
  local untilExclusive = firstIncluded and time(firstIncluded) + hour or 0
  local count = redis.call("ZLEXCOUNT", key, "[" .. bound, "+")
  return { newest, from, untilExclusive, count }
`;

export async function createVelocityProbe(url, namespace) {
  const client = createClient({
    url,
    disableClientInfo: true,
    disableOfflineQueue: true,
    commandsQueueMaxLength: 256,
    socket: { connectTimeout: 500, reconnectStrategy: false },
  });
  client.on("error", () => {});
  await client.connect();

  const key = (identity) =>
    "velocity-probe:" + namespace + ":" + digest(JSON.stringify(identity));
  async function run(script, identity, argument) {
    if (!client.isReady || argument === undefined) return undefined;
    let timer;
    try {
      return await Promise.race([
        client.eval(script, { keys: [key(identity)], arguments: [argument] }),
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Velocity probe timeout")),
            100,
          ).unref();
        }),
      ]);
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    client,
    key,
    append: (identity, row) => run(append, identity, encodeOccurrence(row)),
    async historical(identity, row) {
      const count = await run(historical, identity, encodeOccurrence(row));
      return typeof count === "number" && count > 0 ? count : undefined;
    },
    async prefetch(identity, at = Date.now() * 1000) {
      if (!Number.isSafeInteger(at) || at < hour || at > maxTime)
        return undefined;
      const proof = await run(prefetch, identity, String(at));
      if (!Array.isArray(proof)) return undefined;
      const [head, from, until, count] = proof;
      const [accepted_us, accepted_seq, assessment_id] = head.split(":");
      return {
        accepted_us,
        accepted_seq,
        assessment_id,
        from,
        until: until === 0 ? null : until,
        count,
      };
    },
    close() {
      if (client.isOpen) client.destroy();
    },
  };
}

export async function recordCandidate(trx, identity, assessmentId, proof) {
  await trx.raw("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
    JSON.stringify(["assessment-velocity", ...identity]),
  ]);
  const result = await trx.raw(
    `
    WITH measured AS (SELECT clock_timestamp() AS observed_at),
    prior AS MATERIALIZED (
      SELECT accepted_at, accepted_seq, assessment_id
      FROM public.velocity_occurrence
      WHERE tenant_id = ? AND session_id = ? AND generation = ? AND integration_id = ? AND subject_hash = ?
      ORDER BY accepted_at DESC, accepted_seq DESC LIMIT 1
    ), cutoff AS (
      INSERT INTO public.velocity_occurrence
        (tenant_id, session_id, generation, integration_id, subject_hash, assessment_id, accepted_at, accepted_seq, observed_at)
      SELECT ?, ?, ?, ?, ?, ?, greatest(measured.observed_at, prior.accepted_at),
        coalesce(prior.accepted_seq, 0) + 1, measured.observed_at
      FROM measured LEFT JOIN prior ON true
      RETURNING tenant_id, session_id, generation, integration_id, subject_hash, assessment_id,
        accepted_at, accepted_seq, extract(epoch FROM accepted_at) * 1000000 AS accepted_us
    ), proof AS (
      SELECT ?::uuid AS assessment_id, ?::bigint AS accepted_seq, ?::bigint AS accepted_us,
        ?::bigint AS valid_from, ?::bigint AS valid_until, ?::bigint AS count
    ), checked AS (
      SELECT cutoff.*, COALESCE(
        prior.assessment_id = proof.assessment_id AND prior.accepted_seq = proof.accepted_seq AND
        extract(epoch FROM prior.accepted_at) * 1000000 = proof.accepted_us AND
        proof.count BETWEEN 0 AND prior.accepted_seq AND
        cutoff.accepted_us >= proof.valid_from AND
        (proof.valid_until IS NULL OR cutoff.accepted_us < proof.valid_until), false
      ) AS hit, proof.count AS prefetched
      FROM cutoff LEFT JOIN prior ON true CROSS JOIN proof
    )
    SELECT assessment_id, accepted_seq::text, accepted_us::bigint::text, hit, (1 + CASE
      WHEN hit THEN prefetched
      ELSE (
        SELECT count(*) FROM public.velocity_occurrence AS earlier
        WHERE earlier.tenant_id = checked.tenant_id AND earlier.session_id = checked.session_id
          AND earlier.generation = checked.generation AND earlier.integration_id = checked.integration_id
          AND earlier.subject_hash = checked.subject_hash
          AND earlier.accepted_at > checked.accepted_at - interval '1 hour'
          AND (earlier.accepted_at, earlier.accepted_seq) < (checked.accepted_at, checked.accepted_seq)
      )
    END)::text AS count FROM checked
  `,
    [
      ...identity,
      ...identity,
      assessmentId,
      proof?.assessment_id ?? null,
      proof?.accepted_seq ?? null,
      proof?.accepted_us ?? null,
      proof?.from ?? null,
      proof?.until ?? null,
      proof?.count ?? null,
    ],
  );
  const row = result.rows[0];
  return { ...row, count: Number(row.count) };
}
