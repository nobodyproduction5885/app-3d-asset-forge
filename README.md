# 3D Asset Forge

**Application** · Source under review

Explore procedural 3D asset families, preview variations and review export benchmarks.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

## Try a small example

Start with [`examples/single-bit-utility-axe.forgeasset.json`](examples/single-bit-utility-axe.forgeasset.json).

Inspect the seed and part definitions, then compare two builds of the same family. The [roadmap](src/data/roadmap.ts) labels benchmark status individually. Export and engine import need separate checks.

## Scope and data

The roadmap labels individual benchmarks as available, active, planned or future. Start with one static family. Engine import requires separate testing.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the available checks. Start in a clean checkout at the repository root.

```sh
npm ci --ignore-scripts
npm run build
```

Use Rust 1.99 for the locked desktop dependencies. Some require a newer toolchain than the crate’s own language minimum. Web checks do not certify Unity or Unreal imports.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[Source-available evaluation](LICENSE.md) applies to the original project material. Third-party components retain their own terms.
