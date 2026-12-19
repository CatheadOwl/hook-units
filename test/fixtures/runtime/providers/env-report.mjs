// Reports the runtime-guaranteed environment as additionalContext.
const parts = [
  `CLAUDE_PROJECT_DIR=${process.env.CLAUDE_PROJECT_DIR ?? ""}`,
  `HOOK_UNITS_HOST=${process.env.HOOK_UNITS_HOST ?? ""}`,
  `HOOK_UNITS_UNIT_ID=${process.env.HOOK_UNITS_UNIT_ID ?? ""}`,
  `HOOK_UNITS_CWD=${process.env.HOOK_UNITS_CWD ?? ""}`,
];
console.log(
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: parts.join("|") },
  })
);
