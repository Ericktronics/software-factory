# Factory run: success, gates passed

Spent: $0.01 of $2

## Request

Add the missing test that pins the API's error response bodies. Change nothing else.

## Tasks

- error-body-test [done] Test the error bodies of a refused stock movement

## Commits

```
bacdfcc factory ada: test: pin error response bodies of a refused stock movement
8db5886 Henrick: Merge pull request #14 from Ericktronics/factory/20261205171913
543cdc8 factory grace: feat: name the application on the sign-in page and centre it vertically
027dd49 Henrick: Merge pull request #13 from Ericktronics/chore/add-mit-license
9aa4bde Henrick: Merge pull request #12 from Ericktronics/refactor/factory-typescript
80dd4ca factory linus: docs: wrap cd command lines in subshells and state they run from the repo root
dee7f12 Henrick: chore: add the MIT license
5e5c12e factory ada: fix: keep stock and low-stock badge visible on narrow screens
415c157 Henrick: refactor: convert the factory to TypeScript and require evidence from reviewers
7c3fde3 factory linus: style: accent checkbox, flex-wrap item summary
d11750f Henrick: Merge pull request #11 from Ericktronics/fix/factory-ci-wait
4a9f2ab Henrick: fix: wait for the CI runs of the verified commit, and size runs from the plan
efba608 Henrick: Merge pull request #10 from Ericktronics/worktree-claude-md-reading-rules
fa02376 Henrick: docs: add file-reading rules to CLAUDE.md
810e376 Henrick: Merge pull request #9 from Ericktronics/fix/ci-frontend-uv
6bdee4f Henrick: fix: install uv in the frontend CI job and require CI before a factory merge
5d84ee9 Henrick: Merge pull request #8 from Ericktronics/factory/20261205164702
2e0db64 factory ada: docs: rewrite README, mention CI, formatting, styles and screenshots in docs
a0108dc factory ada: ci: add GitHub Actions workflow for backend, frontend, bruno and e2e
45f7d2a factory ada: style: format frontend, bruno and e2e with Prettier
```

## Messages

```
[17:35:52] ada -> all (update): started error-body-test: Test the error bodies of a refused stock movement
[17:37:01] ada -> all (review): submitted error-body-test for review: Add test pinning error bodies (insufficient_stock, invalid_movement) of refused stock movements
[17:37:05] linus -> all (update): reviewing error-body-test (author ada)
[17:38:10] linus -> all (merged): merged error-body-test into integration: Ran 'manage.py test catalog.tests.test_api.MovementTests' (6 OK, new test passes against the API unchanged) and ruff check/format on test_api.py (clean). Both bodies match services.py/exceptions.py exactly. Note: README.md and docs/ do not contain these bodies, so the name 'match_the_readme' is inaccurate; not blocking.
```
