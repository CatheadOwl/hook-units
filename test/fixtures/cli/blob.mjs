// General-protocol provider for the output-cap tests: answers with a structured
// result whose additionalContext is sized by BLOB_BYTES, so the entry's
// translated stdout crosses or stays under the host's declared output cap.
let text = ""
process.stdin.setEncoding("utf8")
process.stdin.on("data", (chunk) => { text += chunk })
process.stdin.on("end", () => {
  const envelope = JSON.parse(text)
  const fill = "x".repeat(Number(process.env.BLOB_BYTES ?? 0))
  const out = {
    hookSpecificOutput: {
      hookEventName: envelope.hook_event_name,
      additionalContext: fill,
    },
  }
  process.stdout.write(JSON.stringify(out))
})
