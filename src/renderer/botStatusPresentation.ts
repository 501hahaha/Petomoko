/** Renderer-only presentation helpers for Bot status text. Status DTOs keep their account IDs for routing. */
export function collectBotStatusIdentifiers(values: Array<string | null | undefined>): string[] {
  const identifiers = new Set<string>();
  for (const value of values) {
    const normalized = value?.trim();
    if (normalized) identifiers.add(normalized);
  }
  return [...identifiers].sort((left, right) => right.length - left.length);
}

/** Hides known account identifiers without changing the status data used by channel routing. */
export function presentBotStatusDetail(
  detail: string,
  identifiers: readonly string[],
  _state?: string,
): string {
  const trimmed = detail.trim();
  if (_state === "connected" && isLegacyConnectedIdentifierDetail(trimmed)) return "已连接";

  let presentation = detail;
  for (const identifier of collectBotStatusIdentifiers([...identifiers])) {
    presentation = presentation.split(identifier).join("***");
  }
  return presentation;
}

function isLegacyConnectedIdentifierDetail(detail: string): boolean {
  return /^已连接(?:\s*·\s*(?:AppID|Client\s*ID)\s+[^\s)）,，;；·]+|\s*[（(]\s*Bot\s*[:：]\s*[^\s)）,，;；·]+[）)])$/i.test(detail);
}
