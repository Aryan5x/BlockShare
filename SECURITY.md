# Security Policy

## Reporting a vulnerability

Please **do not** report security problems in public issues, pull requests or discussions.

Report them privately through GitHub instead:

1. Open the [Security tab](https://github.com/PragnyaKhandelwal/BlockShare/security) of this repository.
2. Click **Report a vulnerability**.
3. Describe the problem, the affected files or endpoints, and the steps to reproduce it.

We aim to acknowledge a report within 3 days and to agree on a fix and disclosure timeline with you. Once a fix is merged, we credit the reporter in the advisory unless you prefer to stay anonymous.

## Supported versions

Only the latest code on the `main` branch, and the live demo deployed from it, receive security fixes.

## Known, intentional weaknesses

BlockShare is a teaching project, and some settings are insecure on purpose so it runs with zero configuration. These are **not** vulnerabilities:

- The demo accounts (`alice`, `bob`, `charlie` / `blockshare123`) and the local admin login (`admin` / `admin12345`) are public.
- The default blockchain operator key is Hardhat/Anvil development account #0, which is public and only valid on a local development chain.
- The default `SECRET_KEY` and `CLUSTER_KEY` are development values. Real deployments must set their own; see [`.env.example`](.env.example).
- Administrators can deliberately corrupt replicas, take nodes offline and add latency from the UI. These are demonstration features.

A problem that is still exploitable after those defaults are replaced is in scope, as is anything that lets one user read, change or delete another user's files or permissions.
