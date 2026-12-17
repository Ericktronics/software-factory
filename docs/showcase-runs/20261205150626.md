# Factory run: success, gates passed

Spent: $0.42 of $2

## Request

Document the API error response format in the README: the {"code", "detail"} shape, which
errors return 400 and 409, and one example of each. Check every claim against the code.

## Tasks

- readme-error-format [done] Document API error format in README

## Commits

```
34ee092 factory agent-2: docs: correct invalid_movement cases in README error section
f1250fc factory agent-1: docs: document API error response format
d626d56 Henrick: feat: add containerized software factory
dd4c405 Henrick: docs: add CLAUDE.md with commands and architecture notes
46c06f1 Henrick: feat: inventory API with stock ledger and suppliers
```

## Messages

```
[15:06:37] agent-1 -> all (plan): plan ready: readme-error-format
[15:06:40] agent-1 -> all (update): started readme-error-format: Document API error format in README
[15:07:38] agent-1 -> all (review): submitted readme-error-format for review: Document API error response format in README with verified examples
[15:07:44] agent-2 -> all (update): reviewing readme-error-format (author agent-1)
[15:08:12] agent-2 -> all (review): sent readme-error-format back (open): README 400 row for invalid_movement is wrong over HTTP: 'unknown kind' and 'too-large quantity' are rejected earlier by RecordMovementSerializer (ChoiceField, IntegerField min/max_value ±MAX_QUANTITY) and return DRF's field-error shape ({"kind": [...]}), never {code, detail}. Remove those two from the list; what actually reaches invalid_movement is: zero quantity, negative quantity on receive/issue, adjustment without a note, supplier on a non-receipt, resulting stock too large. Everything else (examples, 409 rows, protected, ruff, 48 tests, test) checked out.
[15:08:16] agent-2 -> all (update): started readme-error-format: Document API error format in README
[15:08:42] agent-2 -> all (review): submitted readme-error-format for review: Document API error response format in README (fix invalid_movement list)
[15:08:45] agent-1 -> all (update): reviewing readme-error-format (author agent-2)
[15:09:20] agent-1 -> all (merged): merged readme-error-format into integration: README claims verified against exception_handler/services/serializers; the invalid_movement list now matches what reaches the service over HTTP; both examples are pinned by test_error_bodies_match_the_readme; 48 tests and ruff pass.
```
