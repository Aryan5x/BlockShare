# Contributing to BlockShare

Thanks for your interest in BlockShare. This guide explains how to pick an issue, set up the project, and get a pull request merged. If you are taking part in **OSDC Winter of Code**, read the [event rules](#osdc-winter-of-code) first.

By taking part you agree to follow our [Code of Conduct](CODE_OF_CONDUCT.md).

## Contents

- [OSDC Winter of Code](#osdc-winter-of-code)
- [Finding an issue](#finding-an-issue)
- [Setting up the project](#setting-up-the-project)
- [Where things live](#where-things-live)
- [Making a change](#making-a-change)
- [Running the tests](#running-the-tests)
- [Opening a pull request](#opening-a-pull-request)
- [Getting help](#getting-help)

## OSDC Winter of Code

BlockShare is a project in **OSDC Winter of Code 2026**, run by the Open Source Developers Community (OSDC). Coding runs from **15 December 2026 to 1 January 2027, 11:59 PM IST**. The full rules are at [woc.osdc.dev](https://woc.osdc.dev); this section covers what matters for this repository.

1. **Claim the issue on [woc.osdc.dev](https://woc.osdc.dev), not in a GitHub comment.** Sign in with GitHub, submit your contributor application, then claim the issue. A mentor approves claims, and the issue then shows *Assigned to @you for OSDC Winter of Code*. Do not start before your claim is approved: only the approved contributor scores for an issue.
2. **At most 2 active claims** per contributor at a time.
3. **Reference the issue in your pull request.** The description must contain `Fixes #<number>` (or `Closes` or `Resolves`). Without it, the pull request does not score. Only the first merged pull request for an issue scores, and it must be merged inside the coding window.
4. **Keep it moving.** If there is no pull request 5 days after your claim was approved, you get a reminder, and the issue may then be reassigned. If you are stuck, say so on the issue or on the project's channel on the OSDC Discord; that is completely fine.
5. **Your own work.** You must understand, run and test every change you submit. Pull requests that look auto-generated, do not run, or change unrelated files will be closed.
6. **Stay in scope.** Change only what the issue asks for. Separate pull requests that only change whitespace or wording are not accepted.

## Finding an issue

Each issue has one difficulty label, which sets its points:

| Label | Points | What it means |
|---|---|---|
| `easy` | 10 | Small and well scoped. The issue points to the exact files. |
| `medium` | 25 | Needs you to understand one part of the project before changing it. |
| `hard` | 50 | Spans several parts of the project or needs design work. Discuss your approach on the issue before you write code. |

Found a bug or have an idea that is not listed? [Open an issue](https://github.com/PragnyaKhandelwal/BlockShare/issues/new/choose) using one of the templates before starting work, so we can agree on it first.

## Setting up the project

You need **Python 3.11+**, **Node.js 18+** and **Git**.

```bash
# 1. Fork the repository on GitHub, then clone your fork
git clone https://github.com/<your-username>/BlockShare.git
cd BlockShare
git remote add upstream https://github.com/PragnyaKhandelwal/BlockShare.git

# 2. Python environment
python -m venv .venv
.venv\Scripts\activate            # Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt

# 3. Smart-contract tooling (only needed for blockchain mode and contract work)
cd blockchain && npm install && cd ..

# 4. Start everything: local chain, 3 storage nodes, monitor and Django
python scripts/dev.py
```

Open http://127.0.0.1:8000 and sign in as `admin` / `admin12345`, or as the demo users `alice`, `bob` or `charlie` with password `blockshare123`.

If you only work on the Django side and do not want the blockchain, run `python scripts/dev.py --no-chain`. The app then stays in conventional mode.

Prefer containers? `docker compose up --build` runs every component as its own container.

### Common setup problems

| Symptom | Fix |
|---|---|
| `No storage nodes are available` when uploading | The storage nodes are not running. Start the stack with `scripts/dev.py` rather than `manage.py runserver` on its own. |
| Ports 8000, 8545, 9101–9103 or 10101–10103 already in use | Stop the other process, or an earlier `dev.py` that did not shut down. |
| Blockchain mode fails to turn on | Check that `npm install` ran inside `blockchain/` and that nothing else is using port 8545. |
| Errors after pulling new changes | Run `pip install -r requirements.txt` and `python manage.py migrate` again. |

Local data lives in `var/` (database and node chunk stores). Deleting that folder gives you a fresh start.

## Where things live

```
Browser / REST client / CLI
        │
  web/ (pages)   api/ (REST)          ← thin views: parse input, call services, render output
        └────┬─────┘
       files/services.py              ← every use case: upload, download, share, restore, verify
        ┌────┴──────────────┐
 coordination/            storage/controller.py   ← chunking, placement, replication, repair
 conventional.py  (DB)            │
 blockchain.py    (contracts)     ▼
        │                 storage_node/            ← asyncio TCP server, BSP/1 protocol, UDP gossip
 blockchain/contracts/
```

| Path | Contents |
|---|---|
| `files/services.py` | The use cases shared by the web UI and the REST API. Start here for most backend issues. |
| `coordination/` | The `Coordinator` interface and its two implementations: conventional (Django DB) and blockchain (smart contracts). |
| `storage/` | Consistent-hash ring, storage controller, node monitor. |
| `storage_node/` | Storage node server, the BSP/1 wire protocol, and the node client. |
| `blockchain/` | Hardhat project: Solidity contracts, tests, deploy and ABI-export scripts. |
| `web/`, `templates/`, `static/` | Server-rendered pages, CSS and JavaScript. |
| `api/` | Django REST Framework views and serializers. Interactive docs at `/api/docs/`. |
| `cli/` | Command-line client that works with only the chain and the storage nodes. |
| `tests/` | Python and Node tests. |
| `docs/` | In-depth write-ups on the blockchain, networking and full-stack parts. |

A rule worth knowing: **anything that decides ownership or permissions must go through the active coordinator** (`get_coordinator()`), so it behaves the same in both modes. Do not read `Share` rows or `file.owner` directly to make an access decision.

## Making a change

1. Sync with upstream and create a branch from `main`:
   ```bash
   git fetch upstream
   git switch -c fix/download-filename upstream/main
   ```
   Name the branch `fix/…`, `feature/…`, `docs/…`, `test/…` or `chore/…`.
2. Keep the change focused on one issue. Small pull requests are reviewed faster.
3. Follow the style of the surrounding code: type hints on new functions, lines up to about 120 characters, and comments that explain *why*, not *what*.
4. Add or update tests for what you changed.
5. Update documentation (README, `docs/`, `.env.example`) when behaviour or settings change.

Specific situations:

- **Changed a model?** Run `python manage.py makemigrations` and commit the migration. CI fails if a migration is missing.
- **Changed a Solidity contract?** Run `cd blockchain && npm run export-abi` and commit the updated files in `coordination/contracts/`. CI fails if they are out of date.
- **Changed the BSP/1 protocol?** Update `docs/COMPUTER_NETWORKS.md` and keep older frames working unless the issue says otherwise.
- **Adding a dependency?** Ask on the issue first. We keep the dependency list short on purpose.

Write commit messages in the imperative mood, describing the effect: `Escape quotes in download filenames`, not `fixed bug`.

## Running the tests

CI runs all of these on every pull request; run them locally before you push.

```bash
# Smart contracts
cd blockchain && npx hardhat test && cd ..

# Browser upload progress and cancellation logic
node --test tests/*.test.js

# Django, networking and API (starts its own storage nodes)
python manage.py test tests
```

The Python suite also runs the blockchain-mode tests when a chain is reachable on `http://127.0.0.1:8545`; start one with `cd blockchain && npx hardhat node`. Without a chain those tests are skipped, and CI still runs them.

To run a single test file or test case:

```bash
python manage.py test tests.test_preview
python manage.py test tests.test_app.ConventionalModeTests.test_full_user_story
```

## Opening a pull request

1. Push your branch to your fork and open a pull request against `main`.
2. Fill in the pull request template, and include `Fixes #<issue number>` in the description. OSDC Winter of Code only scores pull requests that reference their issue this way, and it also closes the issue when the pull request merges.
3. For UI changes, add before and after screenshots in light and dark mode.
4. Make sure CI passes. If it fails, open the failing job, fix the cause and push again. You do not need to open a new pull request.
5. A maintainer will review, usually within a few days. Reply to each comment, either with a change or an explanation. Push follow-up commits rather than force-pushing, so the review history stays readable.

## Getting help

- Questions about an issue: ask in a comment on that issue.
- Stuck on setup: open an issue with the **Bug report** template and include the full error output.
- Security problems: do **not** open a public issue. Follow [SECURITY.md](SECURITY.md).

Happy hacking!
