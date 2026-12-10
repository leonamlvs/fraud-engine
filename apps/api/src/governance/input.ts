import { invalid, isIdentifier, isRecord, uuid } from "../assessments/input";
import type { PolicyCommand, PolicyDraft } from "./service";

function id(value: unknown) {
  if (typeof value !== "string" || !uuid.test(value)) throw invalid();
  return value.toLowerCase();
}

function reason(value: unknown) {
  if (typeof value !== "string" || value.includes("\u0000")) throw invalid();
  const text = value.trim();
  if (text.length < 1 || text.length > 500) throw invalid();
  return text;
}

export function parsePolicyDraft(body: unknown): PolicyDraft {
  if (!isRecord(body) || Object.keys(body).length !== 4) throw invalid();
  const baseActivationId = id(body.baseActivationId);
  const justification = reason(body.justification);
  if (body.kind === "ROLLBACK" && isIdentifier(body.targetVersion))
    return {
      kind: body.kind,
      targetVersion: body.targetVersion,
      baseActivationId,
      justification,
    };
  if (body.kind === "PUBLISH" && Object.hasOwn(body, "definition"))
    return {
      kind: body.kind,
      definition: body.definition,
      baseActivationId,
      justification,
    };
  throw invalid();
}

export function parsePolicyCommand(body: unknown): PolicyCommand {
  if (
    !isRecord(body) ||
    typeof body.digest !== "string" ||
    !/^[a-f0-9]{64}$/.test(body.digest)
  )
    throw invalid();
  const { action, digest } = body;
  const keys = Object.keys(body).length;
  if (action === "submit" && keys === 3 && Object.hasOwn(body, "tests"))
    return { action, digest, tests: body.tests };
  if ((action === "approve" || action === "reject") && keys === 3)
    return { action, digest, justification: reason(body.justification) };
  if (action === "edit" && keys === 4 && Object.hasOwn(body, "definition"))
    return {
      action,
      digest,
      definition: body.definition,
      justification: reason(body.justification),
    };
  if (action === "publish" && keys === 4)
    return {
      action,
      digest,
      expectedActivationId: id(body.expectedActivationId),
      justification: reason(body.justification),
    };
  throw invalid();
}
