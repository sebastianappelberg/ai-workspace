#!/usr/bin/env python3
"""Local-only checks: no cloud requests, SSH, Docker, or service mutations.

Runs the tests in operations_tests/, and takes unittest's options and names: -k WORDS, or LaunchTests.test_NAME."""
import importlib
from pathlib import Path
import unittest


def adopt_tests():
    """Each test class as if it were defined in this file, so names and -k patterns need no module."""
    for file in sorted((Path(__file__).resolve().parent / "operations_tests").glob("test_*.py")):
        module = importlib.import_module(f"operations_tests.{file.stem}")
        for name, value in list(vars(module).items()):
            # A module also has the classes it imports, which are not its own.
            if isinstance(value, type) and issubclass(value, unittest.TestCase) and value.__module__ == module.__name__:
                if name in globals():
                    raise RuntimeError(f"Two test classes are named {name}")
                globals()[name] = value
                value.__module__ = __name__


adopt_tests()

if __name__ == "__main__":
    unittest.main()
