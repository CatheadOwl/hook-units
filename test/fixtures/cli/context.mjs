// General-protocol provider used by the CLI tests: reads the general envelope and answers
// with a Claude Code shaped decision, which the shim translates for the host.
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => { text += chunk })
process.stdin.on("end", () => {
  const envelope = JSON.parse(text)
  const out = {
    hookSpecificOutput: {
      hookEventName: envelope.hook_event_name,
      additionalContext: `seen ${envelope.tool_profile?.name ?? "event"} on ${envelope.host?.id ?? "?"}`,
    },
  }
  process.stdout.write(`${JSON.stringify(out)}\n`)
})
