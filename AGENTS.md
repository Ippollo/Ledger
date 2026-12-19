# Ledger — the personal finance importer

A Node CLI that reads bank CSV and XLSX exports, sorts transactions into categories, writes markdown notes into the finance vault, and builds an offline HTML dashboard. This is code. The data it writes lives in [C:\Projects\Finances](../Finances/AGENTS.md), the `vaultFinanceDir` set in `config/settings.json`. Full usage, setup and the privacy design: [README.md](README.md).

## Where things live

| Path | What it is | Tracked in git? |
|---|---|---|
| `import.js` | CLI entry point | yes |
| `lib/` | `parser`, `xlsx-reader` (no dependencies), `categorizer`, `writer` (vault notes), `dashboard`, `vault-git` (auto-commit) | yes |
| `scripts/doctor.mjs` | Setup checker | yes |
| `test/` | Tests and synthetic sample files | yes |
| `config/*.example.json` | Config templates | yes |
| `config/settings.json`, `banks.json`, `categories.json` | Real configs, with bank and vendor details | **no** |
| `data/networth-history.json` | Every account balance over time | **no** |
| `output/dashboard.html` | Generated dashboard | **no** |

## Commands (run from this folder)

| Command | What it does |
|---|---|
| `npm test` | Run the tests. Run before every commit |
| `npm run doctor` | Check dependencies, configs, vault paths, and that nothing financial is synced or visible to git |
| `node import.js --batch` | Import every file in the vault's `imports/` folder |
| `node import.js <file> --account "<name>"` | Import one file |
| `node import.js --balance <account-slug> <amount>` | Set an account balance by hand |

## Rules

- The repo has a GitHub remote, so anything committed leaves this machine. Never commit or quote the real `config/*.json`, `data/` or `output/`. Put shared config changes in the `*.example.json` templates.
- A transaction that lands in the wrong category is a keyword problem: fix it in `config/categories.json` and re-import. Don't hand-edit the generated notes in Finances.
- Keep the privacy guarantees in the README: no network calls in the importer or the dashboard, no third-party spreadsheet parser, and untrusted values escaped for HTML and JS.
- Use only synthetic sample files in `test/`, never a real export.
