# Contributing

Run the following commands from this directory before proposing a change:

```sh
npm ci
npm test
npm run scan:public
```

Keep host-specific behavior in `profiles/` and add a test vector with every
profile change. Keep the runtime free of production dependencies. Do not add
real home directories, carrier snapshots, credentials, or private repository
names to the publication surface.

