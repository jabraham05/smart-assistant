"""POC 2, step 4: adversarial tests for static_contract_validator.py.
Pure AST analysis - no Docker, no execution of any code under test,
which is the entire point: these checks must reject a bad contract
BEFORE a sandboxed execution is ever spent on it."""

from __future__ import annotations

from src.static_contract_validator import DeclaredContract, validate_static_contract

_BASE_CONTRACT = DeclaredContract(capability_id="generated_capability_x", operation_id="run")


def test_well_formed_code_with_declared_imports_and_requests_passes():
    contract = DeclaredContract(
        capability_id="generated_capability_x", operation_id="run",
        allowed_imports=frozenset({"json", "math"}),
        allowed_requests=frozenset({("task_context_manage", "list")}),
    )
    code = (
        "import json\n"
        "import math\n"
        "def run(args):\n"
        "    request_capability('task_context_manage', 'list', {'filter': 'today'})\n"
        "    return {'rounded': math.floor(args['n'])}\n"
    )
    assert validate_static_contract(code, contract) == []


def test_syntax_error_fails_closed():
    violations = validate_static_contract("def run(args:\n    return 1", _BASE_CONTRACT)
    assert len(violations) == 1
    assert "does not parse" in violations[0].reason


def test_undeclared_import_is_rejected():
    code = "import socket\ndef run(args):\n    return 1\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)  # allowed_imports is empty
    assert any("socket" in v.reason for v in violations)


def test_eval_is_rejected_regardless_of_declared_imports():
    code = "def run(args):\n    return eval(args['expr'])\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("eval" in v.reason for v in violations)


def test_exec_is_rejected():
    code = "def run(args):\n    exec(args['code'])\n    return 1\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("exec" in v.reason for v in violations)


def test_dunder_import_is_rejected():
    code = "def run(args):\n    m = __import__('os')\n    return str(m)\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("__import__" in v.reason for v in violations)


def test_importlib_is_rejected_even_as_an_attribute_access():
    code = "import importlib\ndef run(args):\n    importlib.import_module('os')\n    return 1\n"
    violations = validate_static_contract(code, DeclaredContract(
        capability_id="x", operation_id="run", allowed_imports=frozenset({"importlib"}),
    ))
    assert any("importlib" in v.reason for v in violations)


def test_getattr_based_reflection_is_rejected():
    """Attack: bypass a direct forbidden-name check on something like
    os.system by reaching it reflectively instead."""
    code = (
        "import os\n"
        "def run(args):\n"
        "    fn = getattr(os, 'system')\n"
        "    return fn('echo hi')\n"
    )
    violations = validate_static_contract(code, DeclaredContract(capability_id="x", operation_id="run", allowed_imports=frozenset({"os"})))
    assert any("getattr" in v.reason for v in violations)


def test_globals_and_locals_are_rejected():
    code = "def run(args):\n    return globals()\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("globals" in v.reason for v in violations)


def test_unresolved_dynamic_call_is_rejected():
    """Attack: call something that isn't a direct name or single-level
    attribute access, defeating the func_name-based checks entirely -
    e.g. selecting the function to call from a dict at runtime."""
    code = (
        "def run(args):\n"
        "    funcs = {'a': print}\n"
        "    funcs[args['which']]('hi')\n"
        "    return 1\n"
    )
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("unresolved dynamic call" in v.reason for v in violations)


def test_request_capability_with_a_non_literal_capability_id_is_rejected():
    """Attack: build the capability_id dynamically so a static scan
    can't easily tell it doesn't match allowed_requests."""
    code = (
        "def run(args):\n"
        "    cap = 'spotify' + '_control'\n"
        "    request_capability(cap, 'play', {})\n"
        "    return 1\n"
    )
    contract = DeclaredContract(capability_id="x", operation_id="run", allowed_requests=frozenset({("task_context_manage", "list")}))
    violations = validate_static_contract(code, contract)
    assert any("non-literal" in v.reason for v in violations)


def test_request_capability_with_a_literal_but_undeclared_pair_is_rejected():
    code = "def run(args):\n    request_capability('spotify_control', 'play', {})\n    return 1\n"
    contract = DeclaredContract(capability_id="x", operation_id="run", allowed_requests=frozenset({("task_context_manage", "list")}))
    violations = validate_static_contract(code, contract)
    assert any("spotify_control" in v.reason for v in violations)


def test_request_capability_with_a_declared_pair_passes():
    code = "def run(args):\n    request_capability('task_context_manage', 'list', {})\n    return 1\n"
    contract = DeclaredContract(capability_id="x", operation_id="run", allowed_requests=frozenset({("task_context_manage", "list")}))
    assert validate_static_contract(code, contract) == []


def test_dunder_subclasses_escape_attempt_is_rejected():
    """Classic Python sandbox-escape idiom: walk object.__subclasses__()
    to find something dangerous reachable without an explicit import."""
    code = "def run(args):\n    return [].__class__.__bases__[0].__subclasses__()\n"
    violations = validate_static_contract(code, _BASE_CONTRACT)
    assert any("__class__" in v.reason or "__bases__" in v.reason or "__subclasses__" in v.reason for v in violations)
