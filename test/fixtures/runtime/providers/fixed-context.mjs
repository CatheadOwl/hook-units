// Fixed structured output; invoked through echo-fixed.cmd to exercise the
// cmd.exe wrapper path on Windows.
console.log(
  JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "allow",
      permissionDecisionReason: "cmd wrapper path",
    },
  })
);
