// Static capability descriptor and permission modes for the built-in `claude` driver.
// Kept in a standalone leaf module so `session-manager.mjs` and `drivers/claude.mjs` have no import cycle.

export const CLAUDE_PERMISSION_MODES = Object.freeze([
  { id: "default", label: "Default", description: "Ask before edits and commands" },
  { id: "acceptEdits", label: "Accept edits", description: "Allow file edits, ask before commands" },
  { id: "plan", label: "Plan mode", description: "Read and plan only, no edits or commands" },
  { id: "auto", label: "Auto", description: "Let Claude classify safe actions" },
  { id: "dontAsk", label: "Don't ask", description: "Deny anything not already pre-approved" },
]);

export const CLAUDE_CAPABILITIES = Object.freeze({
  images: true,
  files: true,
  interrupt: true,
  steer: false,
  resume: true,
  fork: true,
  rename: true,
  delete: true,
  rewind: true,
  models: true,
  effort: true,
  permissionModes: CLAUDE_PERMISSION_MODES,
  approvals: "ask",
  alwaysAllow: "native",
  denyWithReason: true,
  askUser: true,
  planMode: true,
  subagents: true,
  todos: true,
  usage: true,
  contextUsage: true,
  rateLimits: true,
  cost: true,
  commands: true,
  mcpStatus: true,
  skills: true,
  claudeOnly: true,
});
