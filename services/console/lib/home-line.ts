const OTHER_DOORS: Record<string, string> = { slack: "Slack", telegram: "Telegram" };

/** "Your Chief of Staff · also on Slack and Telegram": the line under the agent's name on Home. */
export function agentLine(role: string, doorKinds: readonly string[]): string {
  const names = doorKinds.map((k) => OTHER_DOORS[k]).filter((n): n is string => Boolean(n));
  const list = names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}` : names[0];
  return `Your ${role}${list ? ` · also on ${list}` : ""}`;
}
