---
name: Git Release Management
description: Use for any Git workflow in AI Organization workspaces - repository discovery, safe initialization, branch/diff/working-tree inspection, verified staging, conventional commits, history/tag/release preparation, conflict and recovery handling, secret scanning, .gitignore hygiene, and read-only GitHub CLI checks.
---

# Git Release Management

Permanent operating procedure for Git and release hygiene in AI Organization.
This skill is deliberately conservative: a verified local commit is not a
publication, and publication to GitHub always requires explicit user approval.

## 1. Non-negotiable safety rules

1. Never run `git add .`, `git add -A`, `git add --all`, `git add -u`, or
   stage a directory without first listing and reviewing every path.
2. Never commit secrets, tokens, credentials, `.env` files, authentication
   files, private keys, session cookies, or raw user data.
3. Never commit transient files: SQLite `-wal`/`-shm`/`-journal`, test
   databases, caches, build outputs, logs, editor swap files, random binaries.
4. Never delete or rewrite history (`reset --hard` to old commits,
   `git rebase` of shared history, `filter-branch`, `reflog expire`,
   `gc --prune=now`) without explicit written user approval.
5. Never force-push (`--force`, `--force-with-lease`, `+refspec`) without
   explicit written user approval.
6. Never resolve a conflict by discarding "theirs" or "ours" in bulk.
   Conflicts require human/author inspection; never commit conflict markers.
7. Never run `git push`, `gh repo create`, `gh pr create`, `gh release create`,
   visibility changes, or any publishing command without separate explicit
   approval. A local commit does not authorize publication.
8. Never modify global Git settings (`git config --global`) or global
   OpenCode configuration. Use repository-local config only.
9. Work only inside the explicitly authorized workspace. Never initialize Git
   in `$HOME`, the Obsidian Vault "Мозг", Volta/Volta-vault-2, the OpenCode
   config directory, or any other existing project.
10. If a commit fails, report the actual error; do not claim success and do
    not hide uncommitted changes.

## 2. Repository discovery

1. Establish the authorized workspace root first (`pwd`, explicit absolute path).
2. Check whether it is already a repository:
   - `git -C <root> rev-parse --show-toplevel`
   - `git -C <root> rev-parse --is-inside-work-tree`
3. If a parent repository is reported and the workspace is not its root, stop:
   do not create nested repos or commit into an unrelated parent.
4. Inventory state before touching anything:
   - `git status --short --branch`
   - `git branch -vv`
   - `git remote -v`
   - `git rev-parse HEAD` (if a commit exists)
   - `git config --local --list`
   - `git config --get user.name; git config --get user.email`
5. Record discovery output as evidence when the phase requires an audit.

## 3. Git initialization (only for an authorized new workspace)

1. Confirm the path is the new isolated workspace, not HOME/Vault/Volta/config.
2. Initialize with an explicit branch: `git init -b main`.
3. Use repository-local identity only:
   - `git config --local user.name "<name>"`
   - `git config --local user.email "<address>"`
4. Create/update `.gitignore` before staging anything.
5. Never copy `.git` directories from another workspace.

## 4. Working tree and diff inspection

1. `git status --short --branch` - know staged vs unstaged vs untracked.
2. `git diff --stat` and `git diff` - review every unstaged change.
3. `git diff --cached --stat` and `git diff --cached` - review the exact
   staged patch before committing.
4. `git diff --check` - catch whitespace errors and conflict markers.
5. Inspect new untracked files by name and content before staging.
6. Confirm the workspace boundary (no symlinks escaping the authorized root,
   no unrelated files copied in).

## 5. Branch management

1. Branch listing is always safe: `git branch --all -vv`.
2. Create feature branches with explicit names:
   `git switch -c feat/<phase>-<topic>` or `git switch -c fix/<topic>`.
3. Do not rename, delete, or force-move branches on shared remotes without
   approval. Local cleanup only after verifying merged state.
4. Never commit to a detached HEAD unless explicitly instructed; if detached,
   create a named branch first.
5. Before phase close, record current branch in the final report.

## 6. Staging

1. Stage explicit paths only, after diff review:
   - `git add -- path/to/file another/path`
   - `git add -N path/to/new-file` for intent-to-add when preparing partial diffs.
2. For deletions use explicit paths (`git rm -- path` only after confirming).
3. Re-run `git status --short` and `git diff --cached --stat` immediately after.
4. Re-run the secret scan on the staged diff (section 11).
5. Avoid staging generated evidence files unless they are intentional
   deliverables required by the phase manifest.

## 7. Commit preparation and format

Format:

```
type(scope): description
```

Allowed types:

| Type | Use |
|---|---|
| `feat` | new capability |
| `fix` | corrected behavior or review finding |
| `test` | tests only |
| `docs` | documentation only |
| `refactor` | behavior-preserving restructuring |
| `security` | security hardening / boundary changes |
| `build` | build / packaging / dependency metadata |
| `chore` | workspace, release, housekeeping |

Rules for the message:

- scope is a short lowercase area (`sqlite`, `coordinator`, `git`, `release`,
  `project`, `docs`, ...);
- description is imperative, lowercase, no trailing period, <= 72 chars;
- explain why in the body when the change is non-obvious;
- reference review findings (e.g. `Fixes review A-02`) in the body;
- never create an empty commit (`git commit --allow-empty` is forbidden);
- never bypass hooks (`--no-verify` is forbidden unless explicitly approved).

## 8. Pre-commit verification checklist

Run every applicable step and keep the output as evidence:

1. `git status --short --branch`
2. `git diff` and `git diff --cached`
3. Check staged file list: `git diff --cached --name-status`
4. Confirm no ignored/transient files are staged
   (`git ls-files --cached | ...` against `.gitignore` classes)
5. Run required tests for the changed area (and regression suites required by
   the phase). Do not commit with failing mandatory tests.
6. Secret scan (section 11).
7. Confirm workspace boundary.
8. Prepare the `type(scope): description` message.
9. Commit explicitly (`git add` already done, then `git commit -m ...`).
10. Verify the commit actually exists:
    - `git log -1 --stat --oneline`
    - `git show --stat --oneline HEAD`
    - `git status --short --branch` (must be clean relative to scope)

## 9. Commit verification and history inspection

- `git log --oneline --decorate -n 20`
- `git log --stat -n <N>`
- `git show --format=fuller --stat <hash>`
- `git log --follow -- path`
- `git ls-files` to confirm tracked inputs/docs/evidence
- `git status --porcelain=v1` must show exactly the intended changes
- Record commit hash, branch, count, and working-tree state for reports.

## 10. Tag management (local only unless approved)

1. List: `git tag --list --format='%(refname:short) %(objectname:short) %(contents:subject)'`
2. Annotated local tag after a verified release commit:
   `git tag -a v<version> -m "AI Organization Phase <phase>"`
3. Verify: `git show v<version> --stat` and `git rev-parse v<version>^{commit}`.
4. Never move/delete a published tag, never force-push tags, never create a
   GitHub release without separate approval.

## 11. Secret and sensitive data scanning

Scan working tree and staged diff before every commit:

```sh
git diff --cached --check
git diff --cached | grep -nEi \
  '(ghp_[A-Za-z0-9]{20,}|github_pat_|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Authorization:[[:space:]]*Bearer|password[[:space:]]*[=:][[:space:]]*[^[:space:]]+|token[[:space:]]*[=:][[:space:]]*[^[:space:]]+)' || true
git ls-files | grep -E '(^|/)(\.env|\.netrc|\.git-credentials|id_rsa|id_ed25519|.*\.(pem|key|p12|pfx|keystore|jks))$' && echo 'review required' || true
```

Also use the read-only `grep` tool across tracked files. Check `.env*`,
credentials, auth files, private keys, API keys, SQLite WAL/SHM, cookies.
If anything sensitive is found: stop, do not commit, report the path (never
the secret value), and ask how to proceed. If a secret was ever committed,
treat it as exposed: rotate it externally; history rewrite requires approval.

## 12. `.gitignore` management

Must exclude at minimum:

- `.env`, `.env.*` (except `.env.example`), tokens, keys, credentials, auth files
- SQLite `-wal`, `-shm`, `-journal`, transient `.db`/`.sqlite` test files
- runtime caches, dependency directories, temporary build outputs
- random binaries, archives, media, OS/editor noise

Must **not** exclude source code, tests, documentation, required evidence,
manifests, or `.gitignore` itself. When in doubt, prefer a narrow pattern and
verify with `git check-ignore -v <path>`.

## 13. Conflict handling

1. Detect: `git status --short` shows `UU`, `AA`, `DD`, `AU`, `UA`, `DU`.
2. Stop and list every conflicted path with `git diff --name-only --diff-filter=U`.
3. Inspect both sides (`git ours`/`theirs` via `git show :2:path`,
   `git show :3:path`); never blindly `--ours`/`--theirs` or `checkout --theirs`.
4. Resolve semantically with the file owner/human; remove conflict markers;
   verify tests; stage explicit paths; record the resolution decision.
5. `git merge --abort` / `git rebase --abort` are safe escapes that preserve
   pre-merge state; never continue a half-resolved conflict.

## 14. Recovery procedures

- Wrong message on an unpushed commit: `git commit --amend` only when the
  commit is local, unpushed, and no other work depends on it; verify hash.
- Staged but not committed: `git restore --staged -- <path>` (keeps worktree).
- Unstaged experiment to discard: inspect diff first; `git restore -- <path>`
  only with explicit user approval.
- Accidentally staged secret: unstage, remove from worktree if appropriate,
  rotate if ever committed; scan history if committed.
- Lost local work: inspect `git reflog --date=iso`, create a recovery branch,
  never run destructive gc. Reflog is diagnostic, not a backup.
- Failed commit: fix the actual cause, re-run verification, report honestly.
- Dirty tree before release: never hide changes with stash/commit unless the
  phase requires it; record untracked/ignored state in the report.

## 15. GitHub CLI workflow (read-only by default)

Availability/auth audit:

```sh
gh --version
gh auth status 2>&1 | sed -E 's/(Token:).*/\1 <redacted>/'
```

Allowed read-only commands:

- `gh repo view <owner/repo>`
- `gh pr list`
- `gh pr view <number>`
- `gh release view <tag>`
- `gh repo view --json nameWithOwner,visibility,defaultBranchRef`

Never print tokens or full auth config. Forbidden without separate approval:

- `git push` / `gh repo create` / `gh pr create` / `gh release create`
- visibility changes, publishing source, uploading assets, editing remotes.

## 16. Release preparation

1. Freeze the reviewed revision and create a SHA-256 manifest of deliverables
   (exclude `.git/`), verify it.
2. Verify baseline manifests, regression tests, Core/Coordinator unchanged,
   config/Vault/Volta untouched, no secrets, no unplanned dependencies.
3. Draft release notes from history: `git log <prevTag>..HEAD --oneline`
   grouped by type; include test counts, limitations, and known NOT_RUN items.
4. Draft PR description text only; do not call `gh pr create`.
5. Create the final phase commit after the manifest; verify clean tree and
   record branch, commit count, last hash, remotes, push status (`NOT_PUSHED`).
6. Publication to GitHub is a separate explicit user decision.

## 17. Mandatory stop points

- Missing/ambiguous authorization to write, commit, tag, push, or publish.
- Baseline manifest mismatch or unexpected pre-existing changes.
- Secret/sensitive data detected.
- Mandatory tests failing.
- Merge conflict needing semantic judgement.
- Repository discovered outside the authorized workspace.
