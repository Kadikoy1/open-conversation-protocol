"""Every example record validates against its schema; every schema is valid draft 2020-12."""
import json
import pathlib

import pytest
from jsonschema import Draft202012Validator, FormatChecker

ROOT = pathlib.Path(__file__).resolve().parents[2] / "docs" / "integration"
PAIRS = {"engineering-task.example.json": "engineering-task.json", "approval.example.json": "approval.json",
         "execution-receipt.example.json": "execution-receipt.json",
         "context.example.json": "context-manifest.json"}


@pytest.mark.parametrize("schema", sorted(p.name for p in (ROOT / "schemas").glob("*.json")))
def test_schema_valid(schema):
    Draft202012Validator.check_schema(json.loads((ROOT / "schemas" / schema).read_text(encoding="utf-8")))


@pytest.mark.parametrize("example,schema", PAIRS.items())
def test_example_valid(example, schema):
    s = json.loads((ROOT / "schemas" / schema).read_text(encoding="utf-8"))
    errors = list(Draft202012Validator(s, format_checker=FormatChecker()).iter_errors(
        json.loads((ROOT / "examples" / example).read_text(encoding="utf-8"))))
    assert not errors, [e.message for e in errors]
