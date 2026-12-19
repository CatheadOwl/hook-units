// Copies stdin to stdout, optionally writes stderr, exits with ECHO_EXIT.
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
process.stdout.write(Buffer.concat(chunks));
if (process.env.ECHO_STDERR) process.stderr.write(process.env.ECHO_STDERR);
process.exit(Number(process.env.ECHO_EXIT ?? "0"));
