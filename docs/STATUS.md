# 3D Asset Forge · Current scope

Explore procedural 3D asset families, preview variations and review export benchmarks.

The roadmap labels individual benchmarks as available, active, planned or future. Start with one static family. Engine import requires separate testing.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../examples/single-bit-utility-axe.forgeasset.json). Compare the observed result with the expected behavior before relying on it.

The native crate requires Rust 1.89 or newer. Web checks do not certify Unity or Unreal imports.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Roadmap and limits

The status labels below come from source or project notes. An available benchmark describes the example itself. It does not certify every host or export target.

- **Roadmap · available** · Sample Workshop demand ledger [Source](../src/data/roadmap.ts)
- **Roadmap · active** · Single-bit utility axe [Source](../src/data/roadmap.ts)
- **Roadmap · available** · Hard-surface starter pack [Source](../src/data/roadmap.ts)
- **Roadmap · active** · Offline foothold kit [Source](../src/data/roadmap.ts)
- **Roadmap · planned** · Fortification starter kit [Source](../src/data/roadmap.ts)
- **Roadmap · planned** · Settlement automation pack [Source](../src/data/roadmap.ts)
- **Roadmap · planned** · Grounded fantasy material library [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Neutral human base [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Worker profession family [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Armor weight families [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Canid family [Source](../src/data/roadmap.ts)
- **Roadmap · future** · MVP creature ladder [Source](../src/data/roadmap.ts)
- **Roadmap · available** · Single-mast sloop [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Naval complexity ladder [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Combat and destruction pack [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Hero benchmark suite [Source](../src/data/roadmap.ts)
- **Roadmap · future** · Sample Workshop production coverage [Source](../src/data/roadmap.ts)

## Test references

- [`tests/appShellNavigation.test.ts`](../tests/appShellNavigation.test.ts)
- [`tests/buildContract.test.ts`](../tests/buildContract.test.ts)
- [`tests/candidates.test.ts`](../tests/candidates.test.ts)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.
