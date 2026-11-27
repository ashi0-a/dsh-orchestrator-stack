# DSH Orchestrator Stack

Managed workspace for the DeepSeek Harness (`dsh web`) orchestrator profile, local forked `@sshirkit/dsh-orchestrator` plugin, systemd unit, and CLI helper (`dsh-mode`).

## Structure
- `plugins/dsh-orchestrator/`: Local hardened fork of `@sshirkit/dsh-orchestrator` (`thinking-guard`, read-only `writeScope: []`, wave concurrency guard, dynamic runtime manifest, reasoning-safe anomaly supervision, empty-text retry).
- `profile/`: Active `cordis.patch*.yml`, `cordis.yml`, `package.json`, `pnpm-workspace.yaml` templates deployed to `~/.dsh/profiles/web/`.
- `bin/dsh-mode`: Mode switcher (`orchestrator` / `gemini`) and service health helper deployed to `~/.gemini/antigravity/bin/dsh-mode`.
- `systemd/dsh-web.service`: User service unit deployed to `~/.config/systemd/user/dsh-web.service`.
- `scripts/deploy.sh`: Deploys the plugin, profile configs, CLI tool, and systemd unit and validates with `dsh web --dump-config`.
- `tests/`: Local unit and profile verification helpers.
