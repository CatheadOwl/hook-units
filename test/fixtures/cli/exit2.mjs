// General-protocol provider that blocks with exit code 2 and a reason on stderr.
process.stdin.resume()
console.error("the provider blocks this call")
process.exit(2)
