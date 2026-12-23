# Agents

## Kiorly: read the Clinic handoff first
- Start with `_docs/LLM_HANDOFF.md` and `_docs/agent-mailbox/README.md` in `mshall/kiorly-clinic`; design in `_docs/architecture-hardening/PROVIDER_SITES_PLATFORM_DESIGN_2026-12-24.md`.
- Work only in a worktree under `/Users/shall/Documents/Peraonal/Work/_worktrees/kiorly-provider-sites/<agent>-<task>`; claim paths first; no force-push; merge on exact-head green.
- Public repo: no secrets, no real data, no PHI, no account ids, IPs or emails. Providers stay mock. Evidence labels only.
- Shared code lives once in `kiorly-ui-components`, `kiorly-backend-components`, `kiorly-contracts`; never copy it here.
- No destructive operation on shared or production data without separate founder approval (P7).
