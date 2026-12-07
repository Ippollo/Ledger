# Ledger — Personal Finance Tracker

Import bank CSV exports → auto-categorize transactions → generate an HTML dashboard with charts. All data stays local on your machine.

## What It Does

1. **Reads CSV exports** from your banks (auto-detects the format from column headers)
2. **Categorizes transactions** by matching vendor names to keywords you define
3. **Generates markdown notes** — one per category per month, plus monthly rollups and account balance files
4. **Builds an HTML dashboard** with net worth, cash flow, spending breakdown, and budget-vs-actual charts

The markdown notes are plain `.md` files with YAML metadata. You can read them with any text editor, or use a tool like [Obsidian](https://obsidian.md) for a richer experience (filterable views, link graphs, etc.). The dashboard is a standalone HTML file you open in any browser — no server needed.

## Quick Start

```bash
# 1. Clone and install (required — the dashboard inlines its charting library)
npm install

# 2. Copy example configs and edit them (see Setup below)
cp config/settings.example.json config/settings.json
cp config/banks.example.json config/banks.json
cp config/categories.example.json config/categories.json

# 3. Import a bank CSV
node import.js path/to/your-export.csv --account "My Chequing"

# 4. Check the setup
npm run doctor

# 5. View dashboard
open output/dashboard.html    # macOS
start output/dashboard.html   # Windows
```

## Setup

After cloning, copy the three example configs:

```bash
cp config/settings.example.json config/settings.json
cp config/banks.example.json config/banks.json
cp config/categories.example.json config/categories.json
```

Then edit each one:

1. **`config/settings.json`** — Set `vaultFinanceDir` to a folder where you want your finance data stored. This is where Ledger writes the markdown notes. Create the folder if it doesn't exist.
2. **`config/categories.json`** — Add vendor keywords that match your bank statements. When a transaction description contains a keyword, it's assigned to that category.
3. **`config/banks.json`** — Pre-configured for several Canadian banks. If yours isn't listed, add an entry with the CSV column headers your bank uses (see existing entries for the pattern).

## Monthly Workflow

1. **Download statements** — Log into each bank, export the month's transactions as CSV
2. **Import** — Run the import for each file:
   ```bash
   node import.js downloads/march-chequing.csv --account "My Chequing"
   node import.js downloads/march-visa.csv --account "My Visa"
   ```
   Or drop all CSVs into your finance folder's `imports/` directory and batch import:
   ```bash
   node import.js --batch
   ```
3. **Review uncategorized** — The importer flags transactions it couldn't categorize. Add new keywords to `config/categories.json` and re-import.
4. **View dashboard** — Open `output/dashboard.html` in your browser.

### Version history (optional)

Ledger can commit each import to git, so a bad re-import can be undone with `git restore`. It's off by default. To turn it on:

1. Make your finance folder a git repo: `git init` inside it.
2. Set `"autoCommit": true` in `config/settings.json`.

From then on, every import and `--balance` update commits the notes it changed in `monthly/` and `accounts/`. Edits elsewhere in the folder are left for you to commit. Pass `--no-commit` to skip it for one run.

The commit stays local; Ledger never pushes. But if your finance folder is inside a repo that something else pushes (a GitHub remote, or the Obsidian Git plugin), your financial notes go wherever that repo goes. `npm run doctor` warns when `autoCommit` is on and the repo has a remote.

### Other Commands

```bash
# Manually set an account balance
node import.js --balance my-savings 12500.00

# Clean up import files after review
node import.js --cleanup-only
```

## How Bank Detection Works

Ledger auto-detects your bank by matching CSV column headers. When you import a file, it compares the header row against patterns defined in `config/banks.json`. No configuration needed for banks already in the config — just import the CSV and it figures out the format.

To add a new bank, add an entry to `config/banks.json` with:
- `detect.headers` — the exact column names from your bank's CSV
- `mapping` — which columns map to date, description, amount, etc.
- `dateFormat` — how dates are formatted (`YYYY-MM-DD`, `MM/DD/YYYY`, etc.)

See the example config for the full pattern.

## Configuration

| File | Purpose |
|---|---|
| `config/settings.json` | Where to write finance data (your vault/output folder) |
| `config/banks.json` | Bank CSV format detection and column mapping |
| `config/categories.json` | Keyword → category rules for auto-categorization |
| `budget-targets.md` | Monthly budget limits per category (in your finance folder) |

## File Structure

```
ledger/                                  (this repo)
├── import.js                            CLI entry point
├── config/
│   ├── settings.example.json            Finance folder path (template)
│   ├── banks.example.json               Bank CSV format mappings (template)
│   ├── categories.example.json          Category keyword rules (template)
│   ├── settings.json                    ← your local config (gitignored)
│   ├── banks.json                       ← your local config (gitignored)
│   └── categories.json                  ← your local config (gitignored)
├── scripts/doctor.mjs                   Setup checker (npm run doctor)
├── lib/parser.js                        CSV parser
├── lib/xlsx-reader.js                   XLSX reader (dependency-free)
├── lib/categorizer.js                   Transaction categorizer
├── lib/writer.js                        Markdown note generator
├── lib/dashboard.js                     Dashboard HTML generator
├── test/                                Sample files + tests (npm test)
└── output/dashboard.html                Generated dashboard (gitignored)

<your finance folder>/                   (path set in settings.json)
├── monthly/                             Category + rollup notes per month
├── accounts/                            Account notes with balances
├── imports/                             Drop CSVs here for batch import
└── budget-targets.md                    Budget limits per category
```

## Privacy & Security

Ledger is built to keep financial data on the machine that generated it.

- **Nothing is sent over the network.** The importer makes no network calls, and the generated dashboard makes none either — the charting library is inlined into `dashboard.html` at generation time and the page uses system fonts, so opening it contacts no CDN, font host, or analytics service. It works fully offline.
- **No third-party spreadsheet parser.** XLSX files are read by `lib/xlsx-reader.js`, which has no dependencies. The `xlsx` npm package was removed: its npm-published line is frozen at 0.18.5 with unpatched advisories (prototype pollution, ReDoS) and no fix available on the registry.
- **Nothing financial is committed.** `.gitignore` covers your three `config/*.json` files (bank and vendor details), `data/` (net worth history, including every account balance), and `output/` (the dashboard). Only code and the `*.example.json` templates are tracked.
- **Untrusted values stay inert.** Vendor names, account labels and category names are escaped for both HTML and JavaScript contexts before reaching the dashboard, and spreadsheet cells cannot reach inherited object keys.

**Where your vault lives is the biggest remaining decision.** Ledger writes plaintext balances to `vaultFinanceDir`. If that path sits inside a folder synced by Obsidian Sync, iCloud, Dropbox, or OneDrive, your balances leave the machine through that service regardless of anything the code does. To keep everything local, point `vaultFinanceDir` at a directory outside any synced folder — see "Keeping Data Local" below. Full-disk encryption is worth having either way.

### Keeping Data Local

If you use Obsidian Sync but want the finance folder excluded:

1. Move the finance folder out of the synced vault (or add it to Obsidian Sync's excluded folders).
2. Update `vaultFinanceDir` in `config/settings.json` to the new path.
3. Re-run `node import.js --batch` to regenerate the dashboard from the new location.

Note that `output/` and `data/` live inside this repo, so keep the repo itself outside synced folders too.

## Checking Your Setup

After moving the repo or the finance folder, or when something behaves oddly:

```bash
npm run doctor
```

It verifies dependencies, that the three configs parse (including the Windows
backslash-escaping trap), that `vaultFinanceDir` resolves and has the
`monthly/`, `accounts/` and `imports/` subfolders, and that nothing containing
financial data is sitting in a cloud-synced folder or visible to git.

## Running Tests

```bash
npm test
```

## Error Handling

- **Unknown CSV format** → Error with the column headers found vs expected, no files written
- **Duplicate import** → Skipped with log message
- **Missing columns** → Error naming the missing column
- **Missing settings.json** → Error with setup instructions
