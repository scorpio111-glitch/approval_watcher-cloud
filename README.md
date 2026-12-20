# Company updates watcher

The GitHub Actions workflow scans the public company API every 10 minutes and sends Telegram alerts for approvals, newly opened or increased internships, and new companies. The first successful scan saves a baseline without sending alerts.

## Setup

1. Add `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` under **Repository Settings → Secrets and variables → Actions → New repository secret**.
2. Ensure Actions are enabled and grant the workflow permission to write repository contents.
3. Run **Actions → Watch company updates → Run workflow** to start the baseline scan.

The workflow commits updated `state.json` automatically. It can also be started manually with `workflow_dispatch`.
