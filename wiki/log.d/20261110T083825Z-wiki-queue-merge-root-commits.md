# 2026-11-10 — Wiki refresh queues merge and root commits

`.llm-wiki/post-commit-refresh.sh` computed a commit's changed paths with a
bare `git diff-tree -r <commit>`, which prints nothing for merge commits
and for a repository's root commit, so such commits were never queued for
wiki refresh. Changed paths are now computed against the first parent
(`--root` against the empty tree when there is no parent) at both the
post-commit queueing site and the interrupted-queue-write recovery site.
`test/post-commit-refresh-queue.test.mjs` covers root, normal, merge, and
empty commits plus queue-temp recovery for root and merge commits.
