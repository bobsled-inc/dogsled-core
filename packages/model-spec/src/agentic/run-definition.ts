/** What a resumed run compares with the definition it was saved with. */
/**
 * Spend caps and the deprecated per-assignment limits may change between invocations of
 * one run. Everything else, including the timeout, must match the saved definition.
 */
export function comparableDefinition(definition: unknown): unknown {
  const copy = structuredClone(definition) as {
    tokensPerAssignment?: unknown;
    resolved?: {
      model?: { limits?: Record<string, unknown>; plan?: { steps?: { limits?: unknown }[] } };
      steps?: { step?: { limits?: unknown } }[];
    };
  };
  delete copy.tokensPerAssignment;
  const model = copy.resolved?.model;
  if (model?.limits) {
    model.limits =
      model.limits['timeout_seconds'] == null
        ? {}
        : { timeout_seconds: model.limits['timeout_seconds'] };
  }
  for (const step of model?.plan?.steps ?? []) delete step.limits;
  for (const resolved of copy.resolved?.steps ?? []) delete resolved.step?.limits;
  return copy;
}
