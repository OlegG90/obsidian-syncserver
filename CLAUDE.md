Canonical instructions for this repository live in `AGENTS.md` (this file only imports them
for Claude Code).

@AGENTS.md

## Claude Code

- Talk to the maintainer in Ukrainian; everything written into the repository stays in English.
- Step 5 of the workflow is `/code-review` against `main`, and step 6 is `/simplify`. Tell their
  sub-agents that the project uses no formatters.
- Sub-agents and parallel sessions never switch branches in a shared checkout; work that needs its own
  branch gets its own worktree.
- Installing tools or packages needs the maintainer's approval.
